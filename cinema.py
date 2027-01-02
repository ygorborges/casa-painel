"""Modo cinema: apaga as luzes da sala, fecha o estore e, ao sair, repõe tudo como estava.

O que estava aceso fica guardado em data/estado.json, por isso sobrevive a um reinício do painel.

Automático com o Plex (integração oficial do HA): com a TV ligada, liga quando um vídeo começa, acende
de leve na pausa e repõe a sala quando acaba. Quem sair do cinema à mão durante um filme não é contrariado.
"""
import asyncio
import json
import logging
import time

from music_lights import look_of, snapshot

log = logging.getLogger("casa")

AREA = "{{ area_id('Sala de Estar') or area_id('Sala') or '' }}"
SET_POSITION = 4        # o estore aceita uma posição
TV = "binary_sensor.tv_ligada"
PLEX = ("{% set ns = namespace(o=[]) %}{% for e in integration_entities('plex') if e.startswith('media_player.') %}"
        "{% set ns.o = ns.o + [[states(e), state_attr(e, 'media_content_type') or '']] %}{% endfor %}"
        "{{ {'tv': states('" + TV + "'), 'players': ns.o, 'plex': integration_entities('plex') | count > 0} | tojson }}")
POLL = 0.5              # com a TV ligada; desligada, basta de vez em quando
POLL_TV_OFF = 5
START_AFTER = 1         # segundos de vídeo até escurecer
PAUSE_AFTER = 1         # segundos em pausa até acender de leve
END_AFTER = 30          # segundos sem vídeo até repor a sala (entre episódios há uma pequena falha)
RETRY_AFTER = (2, 5)    # segundos até voltar a pedir o que o HA recusou ao repor a sala
PAUSE_LOOK = {"brightness_pct": 12, "color_temp_kelvin": 2700}


class Cinema:
    def __init__(self, app, ha_url, ha_token, save_state):
        self.app, self.ha_url, self.ha_token, self.save_state = app, ha_url, ha_token, save_state
        self.lock = asyncio.Lock()
        self.tv_on = True
        self.plex = False           # a integração do Plex está no HA?
        self.now = "stopped"        # o vídeo na TV: playing, paused ou stopped
        self.since = time.time()
        self.skip = False           # saiu do cinema à mão: não voltar a ligar neste filme
        self.dimmed = False

    @property
    def saved(self) -> dict | None:
        """{"since", "lights": {entidade: como estava}, "covers": {entidade: posição}} ou None."""
        return self.app["state"].get("cinema")

    def holds(self, entity: str) -> bool:
        return bool(self.saved) and entity in self.saved.get("room", [])

    def public(self) -> dict:
        return {"active": bool(self.saved), "auto": self.auto, "plex": self.plex}

    @property
    def auto(self) -> bool:
        return self.app["state"].get("cinema_auto", True)

    def set_auto(self, on: bool) -> None:
        self.app["state"]["cinema_auto"] = on
        self.save_state(self.app["state"])

    async def _ha(self, method: str, path: str, body=None):
        async with self.app["api"].request(method, self.ha_url + path, json=body,
                                           headers={"Authorization": "Bearer " + (self.ha_token() or "")}) as r:
            if r.status >= 400:
                raise RuntimeError(f"HTTP {r.status}: {(await r.text())[:200]}")
            text = await r.text()
            return json.loads(text) if path != "/api/template" else text

    async def _call(self, service: str, entity, **data) -> None:
        domain = (entity if isinstance(entity, str) else entity[0]).split(".")[0]
        await self._ha("POST", f"/api/services/{domain}/{service}", {"entity_id": entity, **data})

    async def _states(self) -> dict:
        return {s["entity_id"]: s for s in await self._ha("GET", "/api/states")}

    async def _off(self, entities: list[str]) -> None:
        for domain in ("light.", "switch."):
            group = [e for e in entities if e.startswith(domain)]
            if group:
                await self._call("turn_off", group)

    async def set(self, on: bool, by_plex: bool = False) -> None:
        async with self.lock:
            if on and not self.saved:
                await self._start(by_plex)
            elif not on and self.saved:
                self.skip = not by_plex and self.now != "stopped"
                await self._stop()

    # ----- automático com o Plex -----

    async def _look(self) -> None:
        """Lê o Plex e a TV."""
        data = json.loads(await self._ha("POST", "/api/template", {"template": PLEX}))
        self.plex = data["plex"]            # os leitores só aparecem quando passam o primeiro vídeo
        self.tv_on = data["tv"] != "off"
        # Só conta com a TV ligada (sem esse sensor, conta sempre): um telemóvel também passa vídeos.
        video = [s for s, kind in data["players"] if kind != "music"] if self.tv_on else []
        now = "playing" if "playing" in video else "paused" if "paused" in video else "stopped"
        if now != self.now:
            self.now, self.since = now, time.time()

    async def tick(self) -> None:
        await self._look()
        lasted, mine = time.time() - self.since, bool(self.saved and self.saved.get("auto"))
        if self.now == "stopped":
            if lasted >= END_AFTER:
                self.skip = False
                if mine:
                    await self.set(False, by_plex=True)
            return
        if not self.auto:
            return
        if self.now == "playing":
            if not self.saved and not self.skip and lasted >= START_AFTER:
                await self.set(True, by_plex=True)
            elif mine and self.dimmed:
                await self._dim(False)
        elif mine and not self.dimmed and lasted >= PAUSE_AFTER:
            await self._dim(True)

    async def _dim(self, on: bool) -> None:
        """Luz fraca na pausa, só nas que estavam acesas antes do filme (as outras não se mexem)."""
        async with self.lock:
            if not self.saved:
                return
            lamps = [e for e in self.saved["lights"] if e.startswith("light.") and e not in self.app["state"]["locks"]]
            if lamps:
                await self._call("turn_on" if on else "turn_off", lamps, **(PAUSE_LOOK if on else {}))
            self.dimmed = on

    async def run(self) -> None:
        failed = False
        while True:
            try:
                await self.tick()
                failed = False
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                if not failed:
                    log.warning("Cinema automático: %s", exc or type(exc).__name__)
                failed = True
            await asyncio.sleep(60 if not self.plex else POLL if self.tv_on or self.saved else POLL_TV_OFF)

    async def _start(self, auto: bool = False) -> None:
        st = self.app["state"]
        ids = json.loads(await self._ha("POST", "/api/template", {"template":
                         "{% set a = " + AREA[3:-3] + " %}{{ (area_entities(a) if a else []) | list | tojson }}"}))
        lamps = [e for e in ids if (e.startswith("light.") or e in st.get("as_lights", [])) and e not in st["locks"]]
        shades = [e for e in ids if e.startswith("cover.") and e not in st["locks"]]
        if not lamps and not shades:
            raise ValueError("não encontrei luzes nem estores na sala")
        states, ml = await self._states(), self.app["music_lights"]
        lights = {}
        for e in lamps:
            music = ml.take(e)          # a seguir a música: interessa como estava antes dela
            now = states.get(e, {"state": "unavailable", "attributes": {}})
            if music:
                if music["on"]:
                    lights[e] = music
            elif now["state"] == "on":
                lights[e] = snapshot(now)
        covers = {e: states[e]["attributes"].get("current_position", 100) for e in shades
                  if states.get(e, {}).get("state") in ("open", "opening", "closing")}
        st["cinema"] = {"since": time.time(), "auto": auto, "room": lamps + shades, "lights": lights, "covers": covers}
        self.dimmed = False
        self.save_state(st)
        log.info("Modo cinema: ligado " + ("pelo Plex " if auto else "") + "(%d luzes acesas, %d estores abertos)", len(lights), len(covers))
        await ml.idle()
        if lamps:
            await self._off(lamps)
        if covers:
            await self._call("close_cover", list(covers))
        # Uma cor da música que já ia a caminho pode ter voltado a acender alguma.
        await asyncio.sleep(2)
        states = await self._states()
        again = [e for e in lamps if states.get(e, {}).get("state") == "on"]
        if again:
            await self._off(again)

    async def _stop(self) -> None:
        st, saved = self.app["state"], self.saved
        jobs = []
        for e, look in saved["lights"].items():
            if e not in st["locks"]:
                extra = {} if e.startswith("switch.") else {k: v for k, v in look_of(look).items() if k != "on"}
                jobs.append(("turn_on", e, extra))
        covers = {e: p for e, p in saved["covers"].items() if e not in st["locks"]}
        if covers:
            states = await self._states()
            rain = st.get("rain_event") or {}
            if rain.get("active"):
                # Está a chover: quem os reabre é a automação da chuva, quando passar.
                rain["closed"] = sorted({*rain.get("closed", []), *covers})
            elif states.get("sun.sun", {}).get("state") == "above_horizon":
                for e, pos in covers.items():
                    can = states.get(e, {}).get("attributes", {}).get("supported_features", 0) & SET_POSITION
                    jobs.append(("set_cover_position", e, {"position": pos}) if can and pos < 100 else ("open_cover", e, {}))
        for wait in (*RETRY_AFTER, None):
            results = await asyncio.gather(*(self._call(service, e, **data) for service, e, data in jobs), return_exceptions=True)
            failed = [(job, res) for job, res in zip(jobs, results) if isinstance(res, Exception)]
            jobs = [job for job, _ in failed]
            if not jobs or wait is None:
                break
            await asyncio.sleep(wait)
        # Sai do cinema mesmo que algo tenha falhado: senão o filme seguinte já não escurecia a sala.
        st["cinema"] = None
        self.save_state(st)
        for (_, e, _), res in failed:
            log.warning("Modo cinema: não consegui repor %s: %s", e, res or type(res).__name__)
        log.info("Modo cinema: desligado" + ("" if failed else ", sala como estava"))
