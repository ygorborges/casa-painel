"""Luzes com a música: enquanto a Alexa toca, as luzes escolhidas seguem a música.

- Cores: as da capa. O servidor passa-as devagar pelas luzes, cada luz numa cor diferente.
- Ritmo: só nas Govee com microfone (H6076). Recebem, pela rede local, um dos modos de música delas,
  com as cores da capa. Quem ouve e reage é a própria luminária; o Echo não dá acesso ao som.
- No fim da música as luzes voltam ao que estavam, incluindo as que estavam apagadas.
- Quem mexer numa luz à mão (cor, branco, efeito ou apagar) fica com ela até à próxima sessão.

Os quadros das Govee não são oficiais. Formato e nomes: https://github.com/mikefdy/ha-govee-lan-music e
https://github.com/teh-hippo/ha-govee-led-ble/issues/343 (captura da app com uma H6076).
"""
import asyncio
import base64
import colorsys
import io
import json
import logging
import socket
import time

from aiohttp import ClientTimeout, WSMsgType

from tv_youtube import ENTITY as TV_ENTITY

log = logging.getLogger("casa.luzes")

FLASH_SCRIPT = "script.piscar_luzes_aviso"
STOP_AFTER = 20          # segundos sem música até devolver as luzes (entre faixas a Alexa para uns segundos)
HOLD, FADE = 9.0, 6.0    # cada cor fica HOLD segundos e passa à seguinte em FADE
SONG_FADE = 3.0          # passagem para as cores de outra música
STEP = {"fast": 0.5, "slow": 1.0}   # TP-Link aguentam passos curtos; AiDot, 1 por segundo
WHITE_K = 6500           # cor a repor quando não se sabe a que a luz tinha antes de ser apagada
DEFAULT_PALETTE = [[285, 65], [225, 75], [325, 70]]

# Modos de música da H6076. Os primeiros levam 7 cores; os outros, uma só: recebem uma cor da capa de
# cada vez. Sem cor indicada a luminária escolhe sozinha e não muda com a música.
GOVEE_COVER_MODES = ("50", "4d", "4e", "4f", "51", "32")
GOVEE_SINGLE_MODES = ("04", "00", "02", "06", "08", "07")
GOVEE_MODES = GOVEE_COVER_MODES + GOVEE_SINGLE_MODES
GOVEE_SKU = "H6076"


# ---------- cores ----------

def hs_rgb(hs) -> tuple[int, int, int]:
    return tuple(round(x * 255) for x in colorsys.hsv_to_rgb(hs[0] / 360, hs[1] / 100, 1))


def mix(a, b, f: float) -> list[float]:
    """De a para b pelo caminho mais curto do círculo de cores."""
    dh = ((b[0] - a[0] + 540) % 360) - 180
    return [(a[0] + dh * f) % 360, a[1] + (b[1] - a[1]) * f]


def smooth(f: float) -> float:
    f = max(0.0, min(1.0, f))
    return f * f * (3 - 2 * f)


def wheel(palette: list, now: float, offset: int) -> list[float]:
    """A cor da luz n.º `offset` neste instante: fica numa cor, depois passa à seguinte."""
    pos = now / (HOLD + FADE)
    i, into = int(pos) + offset, (pos - int(pos)) * (HOLD + FADE)
    a, b = palette[i % len(palette)], palette[(i + 1) % len(palette)]
    return mix(a, b, smooth((into - HOLD) / FADE)) if into > HOLD else list(a)


def cover_palette(data: bytes, limit: int = 4) -> list[list[int]]:
    """As cores mais marcantes de uma capa, [matiz, saturação]. Capas sem cor dão um branco quente."""
    from PIL import Image
    img = Image.open(io.BytesIO(data)).convert("RGB")
    img.thumbnail((64, 64))
    raw = img.tobytes()
    bins: dict[int, list] = {}
    total = len(raw) // 3
    for i in range(0, len(raw), 3):
        h, s, v = colorsys.rgb_to_hsv(raw[i] / 255, raw[i + 1] / 255, raw[i + 2] / 255)
        if s < 0.2 or v < 0.15:
            continue
        w = s * v
        b = bins.setdefault(int(h * 24) % 24, [0.0, 0.0, 0.0, 0])
        b[0] += w
        b[1] += (h * 360) * w
        b[2] += s * w
        b[3] += 1
    out: list[list[int]] = []
    top = max((b[0] for b in bins.values()), default=0)
    for b in sorted(bins.values(), key=lambda b: -b[0]):
        if b[3] < total * 0.01 or b[0] < top * 0.06 or len(out) >= limit:
            continue
        hue, sat = b[1] / b[0], b[2] / b[0] * 100
        if all(abs(((hue - o[0] + 540) % 360) - 180) >= 25 for o in out):
            # Numa lâmpada as cores deslavadas da capa parecem todas brancas: puxa pela saturação.
            out.append([round(hue) % 360, round(min(100, 45 + sat * 0.6))])
    if not out:
        return [[32, 45], [28, 25]]
    if len(out) == 1:                      # capa de uma cor só: duas vizinhas, para haver movimento
        h, s = out[0]
        out = [[h, s], [(h + 28) % 360, s], [(h - 28) % 360, s]]
    return out


# ---------- Govee pela rede local ----------

def frame(hexa: str) -> str:
    b = bytes.fromhex(hexa)
    b += bytes(19 - len(b))
    check = 0
    for c in b:
        check ^= c
    return base64.b64encode(b + bytes([check])).decode()


def govee_frames(mode: str, sens: int, palette: list, turn: int = 0) -> list[str]:
    s = f"{max(0, min(99, sens)):02x}"
    if mode in GOVEE_SINGLE_MODES:
        style = "01" if mode == "04" else ""          # o 04 (Ritmo) tem mais um byte: 1 = dinâmico
        return [frame(f"33050f{mode}{s}{style}01" + bytes(hs_rgb(palette[turn % len(palette)])).hex())]
    c = [bytes(hs_rgb(palette[i % len(palette)])).hex() for i in range(7)]
    tail = "020061" if mode == "32" else ""
    return [frame(f"a300010241{mode}07" + "".join(c[:4])), frame("a3ff" + "".join(c[4:]) + tail),
            frame(f"33050f{mode}{s}00")]


def find_govee(host: str) -> dict[str, str]:
    """Pergunta a cada endereço da rede do HA quem é: {id do aparelho: IP}. Demora ~2 s.

    Com sockets simples, numa thread: no Windows, o UDP do asyncio deixa de ler assim que um dos
    endereços sem ninguém devolve um erro.
    """
    net = socket.gethostbyname(host).rsplit(".", 1)[0]
    ask = json.dumps({"msg": {"cmd": "scan", "data": {"account_topic": "reserve"}}}).encode()
    found: dict[str, str] = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.bind(("", 4002))                 # as respostas vêm sempre para esta porta
        s.settimeout(0.3)
        for _ in range(2):
            for i in range(1, 255):
                try:
                    s.sendto(ask, (f"{net}.{i}", 4001))
                except OSError:
                    pass
            end = time.time() + 1
            while time.time() < end:
                try:
                    data, addr = s.recvfrom(4096)
                    msg = json.loads(data)["msg"]
                    if msg["cmd"] == "scan" and msg["data"].get("sku") == GOVEE_SKU:
                        found[msg["data"]["device"]] = addr[0]
                except (OSError, ValueError, KeyError, TypeError):
                    pass
    return found


class Govee:
    """Encontra as luminárias (o IP pode mudar) e manda-lhes o modo de música."""

    def __init__(self, host_url: str):
        self.host = host_url.split("//")[-1].split("/")[0].split(":")[0]
        self.ips: dict[str, str] = {}      # id do aparelho -> IP
        self.scanned = 0.0

    async def scan(self) -> None:
        self.scanned = time.time()
        self.ips.update(await asyncio.to_thread(find_govee, self.host))

    async def play(self, devs: list[str], frames: list[str]) -> list[str]:
        """Manda o modo a cada luminária; devolve as que não se encontraram."""
        if any(d not in self.ips for d in devs) or time.time() - self.scanned > 3600:
            try:
                await self.scan()
            except OSError as exc:
                log.warning("Govee: procura na rede falhou: %s", exc)
        body = json.dumps({"msg": {"cmd": "ptReal", "data": {"command": frames}}}).encode()
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.setblocking(False)
            for d in devs:
                if d in self.ips:
                    s.sendto(body, (self.ips[d], 4003))
        return [d for d in devs if d not in self.ips]


# ---------- a sessão ----------

def snapshot(st: dict) -> dict:
    """O que é preciso para devolver uma luz ao que estava."""
    a, on = st["attributes"], st["state"] == "on"
    if not on:
        return {"on": False}
    out: dict = {"on": True}
    if a.get("brightness"):
        out["brightness"] = a["brightness"]
    mode, eff = a.get("color_mode"), a.get("effect")
    if eff and eff.lower() not in ("off", "none"):
        out["effect"] = eff
    elif mode == "color_temp" and a.get("color_temp_kelvin"):
        out["color_temp_kelvin"] = a["color_temp_kelvin"]
    elif mode == "rgbw" and a.get("rgbw_color"):
        out["rgbw_color"] = list(a["rgbw_color"])
    elif mode == "rgb" and a.get("rgb_color"):
        out["rgb_color"] = list(a["rgb_color"])
    elif a.get("hs_color"):
        out["hs_color"] = list(a["hs_color"])
    return out


def look_of(saved: dict) -> dict:
    """O aspeto de uma luz acesa: o que tinha, ou o último que se lhe viu antes de ser apagada."""
    return {**(saved if saved["on"] else saved.get("was") or {"color_temp_kelvin": WHITE_K}), "on": True}


class MusicLights:
    def __init__(self, app, ha_url, ha_token, save_state):
        self.app, self.ha_url, self.ha_token, self.save_state = app, ha_url, ha_token, save_state
        self.govee = Govee(ha_url)
        self.govee_ids: dict[str, str] = {}      # entity_id -> id do aparelho
        self.registry_at = 0.0
        self.last_on: dict[str, dict] = {}       # como cada luz estava da última vez que se viu acesa
        self.palette = DEFAULT_PALETTE
        self.picture = None                      # capa de que saiu a paleta
        self.changed_at = 0.0
        self.before: dict[str, list] = {}        # cor de cada luz quando mudou a música
        self.sent: dict[str, list] = {}          # entity_id -> [(instante, cor)] mais recentes
        self.sending: dict[str, asyncio.Task] = {}
        self.sent_at = {"fast": 0.0, "slow": 0.0}
        self.kind: dict[str, str] = {}
        self.odd: dict[str, int] = {}            # leituras seguidas com uma cor que não é nossa
        self.last_music = time.time()
        self.quiet_until = 0.0                   # aviso a piscar: não mandar cores nem tirar conclusões
        self.govee_sent: dict[str, tuple] = {}   # luminária -> (quadros, instante) do último envio
        self.missing: list[str] = []
        self.lock = asyncio.Lock()

    # ----- estado guardado -----

    @property
    def conf(self) -> dict:
        c = self.app["state"].setdefault("music_lights", {})
        for k, v in (("enabled", False), ("lights", []), ("mode", GOVEE_MODES[0]), ("sens", 80)):
            c.setdefault(k, v)
        return c

    @property
    def session(self) -> dict | None:
        """{"saved": {luz: como estava}, "released": [luzes que alguém mudou à mão]} ou None."""
        return self.app["state"].get("music_lights_session")

    @property
    def later(self) -> dict:
        """Luzes apagadas à mão a meio: ficaram com a cor da música, repõe-se quando voltarem a acender."""
        return self.app["state"].setdefault("music_lights_later", {})

    def _save(self) -> None:
        self.save_state(self.app["state"])

    def holds(self, entity: str) -> bool:
        return bool(self.session and entity in self.session["saved"]) or entity in self.later

    def public(self) -> dict:
        return {**self.conf, "active": sorted(self.session["saved"]) if self.session else [],
                "palette": self.palette if self.session else [], "govee": sorted(self.govee_ids),
                "cover_modes": GOVEE_COVER_MODES, "single_modes": GOVEE_SINGLE_MODES,
                "missing": self.missing if self.session else []}

    def configure(self, body: dict) -> None:
        c = self.conf
        if "enabled" in body:
            c["enabled"] = bool(body["enabled"])
        if "lights" in body:
            lights = body["lights"]
            if not isinstance(lights, list) or not all(isinstance(e, str) and e.startswith("light.") for e in lights):
                raise ValueError("lights: lista de light.*")
            c["lights"] = list(dict.fromkeys(lights))
        if "mode" in body:
            if body["mode"] not in GOVEE_MODES:
                raise ValueError("modo desconhecido")
            c["mode"] = body["mode"]
        if "sens" in body:
            c["sens"] = max(0, min(99, int(body["sens"])))
        self._save()

    def release(self, entities: list[str]) -> None:
        """Alguém escolheu outra cor à mão: a luz sai da sessão e fica como a pessoa a pôs."""
        s = self.session
        for e in entities if s else []:
            if s["saved"].pop(e, None) is not None:
                s["released"].append(e)
                log.info("Luzes com a música: %s ficou como a puseram", e)
        self._save()

    def take(self, entity: str) -> dict | None:
        """O modo cinema fica com a luz: devolve como estava antes da música."""
        saved = self.session["saved"].pop(entity, None) if self.session else None
        self.sent.pop(entity, None)
        return saved

    # ----- Home Assistant -----

    def _headers(self) -> dict:
        return {"Authorization": "Bearer " + (self.ha_token() or "")}

    async def _states(self) -> dict:
        async with self.app["api"].get(self.ha_url + "/api/states", headers=self._headers()) as r:
            r.raise_for_status()
            states = {s["entity_id"]: s for s in await r.json()}
        tv = self.app.get("tv")
        if tv and tv.attrs.get("music"):          # na TV, só com música: um vídeo qualquer não mexe nas luzes
            states[TV_ENTITY] = {"entity_id": TV_ENTITY, "state": tv.state, "attributes": tv.attrs}
        return states

    async def _light(self, service: str, entities, **data) -> None:
        async with self.app["api"].post(f"{self.ha_url}/api/services/light/{service}", headers=self._headers(),
                                        json={"entity_id": entities, **data}) as r:
            if r.status >= 400:
                raise RuntimeError(f"HTTP {r.status}: {(await r.text())[:200]}")

    async def _registry(self) -> None:
        if time.time() - self.registry_at < 600:
            return
        async with self.app["api"].ws_connect(self.ha_url.replace("http", "ws", 1) + "/api/websocket", max_msg_size=0) as ws:
            await ws.receive_json(timeout=15)
            await ws.send_json({"type": "auth", "access_token": self.ha_token()})
            await ws.receive_json(timeout=15)
            await ws.send_json({"id": 1, "type": "config/entity_registry/list"})
            reg = (await ws.receive_json(timeout=30)).get("result") or []
        self.govee_ids = {e["entity_id"]: e["unique_id"] for e in reg
                          if e.get("platform") == "govee_light_local" and e["entity_id"].startswith("light.")}
        self.registry_at = time.time()

    # ----- capa -----

    async def _cover(self, states: dict, player: str) -> None:
        pic = states.get(player, {}).get("attributes", {}).get("entity_picture")
        if not pic or pic == self.picture:
            return
        url = pic if pic.startswith("http") else self.ha_url + pic
        self.picture = pic
        try:
            async with self.app["api"].get(url, timeout=ClientTimeout(total=10)) as r:
                r.raise_for_status()
                data = await r.read()
            palette = await asyncio.to_thread(cover_palette, data)
        except Exception as exc:
            log.info("Luzes com a música: sem cores da capa (%s)", exc or type(exc).__name__)
            return
        if palette != self.palette:
            self.before = {e: s[-1][1] for e, s in self.sent.items() if s}
            self.palette, self.changed_at = palette, time.time()
            log.info("Luzes com a música: cores da capa %s", palette)

    # ----- entrar e sair -----

    def _join(self, entity: str, st: dict) -> None:
        self.session["saved"][entity] = self.later.pop(entity, None) or snapshot(st)
        if not self.session["saved"][entity]["on"] and entity in self.last_on:
            self.session["saved"][entity]["was"] = self.last_on[entity]
        self.sent.pop(entity, None)
        self.odd.pop(entity, None)
        self.govee_sent.pop(entity, None)
        self._save()

    async def _restore(self, entity: str, saved: dict) -> None:
        look = {k: v for k, v in look_of(saved).items() if k != "on"}
        await self._light("turn_on", entity, **look)
        if not saved["on"]:
            # Uma luz apagada guarda a última cor: repõe-se a dela antes de apagar.
            await asyncio.sleep(1)
            await self._light("turn_off", entity)

    async def _leave(self, entities: list[str], states: dict) -> None:
        async def one(e: str) -> None:
            saved, st = self.session["saved"].get(e), states.get(e)
            if saved is None:
                return
            if st and st["state"] == "unavailable":
                self.later[e] = look_of(saved)     # sem luz ou sem rede: repõe-se quando voltar
            elif e not in self.app["state"].get("locks", []):
                try:
                    await self._restore(e, saved)
                except Exception as exc:
                    log.warning("Luzes com a música: não consegui repor %s: %s", e, exc)
                    self.later[e] = look_of(saved)
            self.session["saved"].pop(e, None)
            self.sent.pop(e, None)
        await self.idle()
        await asyncio.gather(*(one(e) for e in entities))
        self._save()

    async def idle(self) -> None:
        """Espera pelos passos em curso, para nenhum chegar depois da reposição."""
        busy = [t for t in self.sending.values() if not t.done()]
        if busy:
            await asyncio.wait(busy, timeout=20)

    async def _later_tick(self, states: dict) -> None:
        for e, saved in list(self.later.items()):
            if self.session and e in self.conf["lights"]:
                continue                           # volta a entrar na sessão
            if states.get(e, {}).get("state") == "on":
                self.later.pop(e)
                self._save()
                try:
                    await self._restore(e, saved)
                except Exception as exc:
                    log.warning("Luzes com a música: não consegui repor %s: %s", e, exc)

    # ----- ciclo -----

    def _playing(self, states: dict | None = None) -> str | None:
        players = self.app["music"].players
        return next((e for e, p in players.items()
                     if (states.get(e, {}).get("state") if states is not None else p.state) == "playing"), None)

    def _touched(self, entity: str, st: dict, now: float) -> bool:
        """A luz mostra algo que não mandámos? (alguém mexeu nela pela Alexa, pela app da marca, no HA…)"""
        a, sent = st["attributes"], self.sent.get(entity) or []
        if entity in self.govee_ids or not sent or now - sent[0][0] < 5 or now < self.quiet_until + 5:
            return False
        eff = (a.get("effect") or "off").lower()
        if a.get("color_mode") == "color_temp" or eff not in ("off", "none"):
            return True
        rgb = a.get("rgb_color")
        recent = [c for t, c in sent if now - t < 8] or [sent[-1][1]]
        return bool(rgb) and min(max(abs(x - y) for x, y in zip(rgb, hs_rgb(c))) for c in recent) > 70

    async def tick(self) -> None:
        now, c = time.time(), self.conf
        states = await self._states()
        flashing = states.get(FLASH_SCRIPT, {}).get("state") == "on"
        if flashing:
            self.quiet_until = now + 2
            # O script repõe a cor que a luz tinha: a seguir manda-se a nossa outra vez.
            self.sent = {e: x for e, x in self.sent.items() if e in self.govee_ids}
        player = self._playing(states)
        if player:
            self.last_music = now
        if not self.session:
            for e, st in states.items():
                if e.startswith("light.") and st["state"] == "on" and now > self.quiet_until and e not in self.later:
                    self.last_on[e] = snapshot(st)
        if now <= self.quiet_until:
            return
        await self._later_tick(states)

        wanted = [e for e in c["lights"] if e not in self.app["state"].get("locks", [])
                  and not self.app["cinema"].holds(e)] if c["enabled"] else []
        if not self.session:
            if not wanted or not player:
                return
            await self._registry()
            self.app["state"]["music_lights_session"] = {"saved": {}, "released": []}
            self.picture, self.sent, self.missing = None, {}, []
            log.info("Luzes com a música: a começar em %d luzes", len(wanted))
        s = self.session
        if not wanted or (not player and now - self.last_music > STOP_AFTER):
            await self._leave(list(s["saved"]), states)
            self.app["state"]["music_lights_session"] = None
            self._save()
            log.info("Luzes com a música: terminou, luzes como estavam")
            return
        await self._registry()
        if player:
            await self._cover(states, player)

        gone = [e for e in s["saved"] if e not in wanted]
        if gone:
            await self._leave(gone, states)
        s["released"] = [e for e in s["released"] if e in wanted]     # tirada e posta outra vez: volta a entrar
        for e in wanted:
            st = states.get(e)
            if not st or st["state"] not in ("on", "off"):
                continue
            if e not in s["saved"]:
                if e not in s["released"] or (e in self.later and st["state"] == "on"):
                    s["released"] = [x for x in s["released"] if x != e]
                    self._join(e, st)
            elif st["state"] == "off" and now - (self.sent.get(e) or [(now, 0)])[0][0] > 5:
                self.later[e] = look_of(s["saved"].pop(e))   # apagada à mão: fica apagada
                s["released"].append(e)
                self._save()
                log.info("Luzes com a música: %s foi apagada", e)
            elif self._touched(e, st, now):
                self.odd[e] = self.odd.get(e, 0) + 1
                if self.odd[e] >= 2:
                    self.release([e])
            else:
                self.odd.pop(e, None)
            self.kind[e] = "slow" if "rgbw" in (st["attributes"].get("supported_color_modes") or []) else "fast"
        await self._govee_tick(states, now)

    async def _govee_tick(self, states: dict, now: float) -> None:
        """Manda a cada luminária o modo com as cores da música atual, sempre que alguma coisa mude."""
        c, order = self.conf, [e for e in self.conf["lights"] if e in self.session["saved"]]
        todo = {}
        for i, e in enumerate(order):
            if e not in self.govee_ids:
                continue
            frames = govee_frames(c["mode"], c["sens"], self.palette, int(now / (HOLD + FADE)) + i)
            last = self.govee_sent.get(e)
            if not last or last[0] != frames or (e in self.missing and now - last[1] > 60):
                todo[e] = frames
        if not todo:
            return
        off = [e for e in todo if states.get(e, {}).get("state") != "on"]
        if off:
            await self._light("turn_on", off)
            await asyncio.sleep(0.5)
        for again in (False, True):            # o UDP não confirma a entrega: vai duas vezes
            if again:
                await asyncio.sleep(0.3)
            for e, frames in todo.items():
                lost = await self.govee.play([self.govee_ids[e]], frames)
                self.missing = sorted({*self.missing, e} if lost else {*self.missing} - {e})
        for e, frames in todo.items():
            self.govee_sent[e] = (frames, now)
            self.sent.setdefault(e, [(now, self.palette[0])])

    def _step(self) -> None:
        """Manda a cor deste instante. Luzes na mesma cor vão no mesmo pedido."""
        s, now = self.session, time.time()
        if not s or now <= self.quiet_until:
            return
        order = [e for e in self.conf["lights"] if e in s["saved"] and e not in self.govee_ids]
        for kind, step in STEP.items():
            busy = self.sending.get(kind)
            if (busy and not busy.done()) or now - self.sent_at[kind] < step:
                continue
            groups: dict[tuple, list[str]] = {}
            for i, e in enumerate(order):
                if self.kind.get(e) != kind or self.odd.get(e):   # talvez alguém tenha mexido nela: espera
                    continue
                color = wheel(self.palette, now, i)
                if e in self.before and now - self.changed_at < SONG_FADE:
                    color = mix(self.before[e], color, smooth((now - self.changed_at) / SONG_FADE))
                color = (round(color[0]) % 360, round(color[1]))
                last = self.sent.get(e)
                if last and last[-1][1] == color:
                    continue
                groups.setdefault(color, []).append(e)
            if groups:
                self.sent_at[kind] = now
                self.sending[kind] = asyncio.create_task(self._send(kind, groups))

    async def _send(self, kind: str, groups: dict) -> None:
        async def one(color: tuple, ents: list[str]) -> None:
            # AiDot: em RGB com W = 0, porque a lâmpada ignora o branco que o HA junta às cores claras.
            data = {"rgbw_color": [*hs_rgb(color), 0]} if kind == "slow" else {"hs_color": list(color)}
            for e in ents:
                self.sent[e] = [*(self.sent.get(e) or [])[-24:], (time.time(), color)]
            await self._light("turn_on", ents, **data)
        for res in await asyncio.gather(*(one(c, e) for c, e in groups.items()), return_exceptions=True):
            if isinstance(res, Exception):
                log.warning("Luzes com a música: %s", res or type(res).__name__)

    async def _watch(self) -> None:
        """Ouve o HA em direto: uma luz apagada à mão deixa logo de receber cores. Só com a leitura de
        1 em 1 s, um passo de cor a meio de uma passagem voltava a acendê-la."""
        while True:
            ids = list(self.conf["lights"])
            if not self.session or not ids:
                await asyncio.sleep(0.5)
                continue
            try:
                async with self.app["api"].ws_connect(self.ha_url.replace("http", "ws", 1) + "/api/websocket",
                                                      heartbeat=30, max_msg_size=0) as ws:
                    await ws.receive_json(timeout=15)
                    await ws.send_json({"type": "auth", "access_token": self.ha_token()})
                    await ws.receive_json(timeout=15)
                    await ws.send_json({"id": 1, "type": "subscribe_entities", "entity_ids": ids})
                    while self.session and ids == self.conf["lights"]:
                        try:
                            msg = await ws.receive(timeout=2)
                        except asyncio.TimeoutError:
                            continue
                        if msg.type != WSMsgType.TEXT:
                            raise RuntimeError("a ligação fechou")
                        for e, diff in (json.loads(msg.data).get("event", {}).get("c") or {}).items():
                            if (diff.get("+") or {}).get("s") == "off" and e in self.session["saved"]:
                                self.odd[e] = 1          # _step espera; o tick decide a seguir
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.info("Luzes com a música: sem estados em direto (%s)", exc or type(exc).__name__)
                await asyncio.sleep(3)

    async def run(self) -> None:
        watch = asyncio.create_task(self._watch())
        try:
            await self._loop()
        finally:
            watch.cancel()

    async def _loop(self) -> None:
        checked = 0.0
        while True:
            try:
                now = time.time()
                every = 1 if self.session or self.later or (self.conf["enabled"] and self._playing()) else 5
                if now - checked >= every:
                    checked = now
                    await self.tick()
                self._step()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("Luzes com a música: %s", exc or type(exc).__name__)
                await asyncio.sleep(3)
            await asyncio.sleep(0.1 if self.session else 0.5)
