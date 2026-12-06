"""Luzes: transição suave de cores (para todas) e cor real das lâmpadas AiDot.

ColorLoop
    Modo "Transição suave": o servidor percorre o círculo de cores (hs) nas luzes
    escolhidas. Todas as luzes com a mesma velocidade seguem o mesmo relógio, por
    isso ficam sincronizadas. As TP-Link aceitam `transition`, então cada passo é
    um esbatimento contínuo; as AiDot não aceitam, por isso recebem passos curtos
    mais frequentes. Para quando a luz é apagada, fica indisponível ou é bloqueada,
    e faz uma pausa enquanto o script de aviso das luzes do hall está a correr.

AidotSync
    A integração AiDot do HA (2026.12, python-aidot 0.3.59) fixa o color_mode em
    "rgbw" e só o muda com comandos do próprio HA. Quando a lâmpada volta ao branco
    (falta de luz, interruptor, app AiDot, Alexa), ela reporta CCT, mas o HA continua
    a mostrar a última cor que mandou. A biblioteca regista cada relatório da lâmpada
    no log do HA (nível WARNING, "reveive_data"). Este módulo lê esse log, vê o modo
    e o valor reais e, se o HA estiver desatualizado, reenvia à lâmpada exatamente
    o que ela já tem (sem mudança visível), o que acerta o estado no HA.
    As linhas do log trazem a senha local da lâmpada: nunca são guardadas nem
    escritas no nosso log, só o atributo de cor é extraído.
"""

import ast
import colorsys
import asyncio
import ctypes
import logging
import math
import re
import time
from datetime import datetime

from aiohttp import ClientTimeout

log = logging.getLogger("casa.luzes")

FLASH_SCRIPT = "script.piscar_luzes_aviso"
# Uma volta completa (pelo círculo ou pela paleta escolhida), em segundos.
SPEEDS = {"slow": 240, "medium": 90, "fast": 30}
LOOP_SAT = 90
# Nenhuma das lâmpadas faz transição sozinha: o HA anuncia `transition` nas TP-Link, mas a
# python-kasa 0.13 ignora-o nas Tapo (L530, L900: "transition is not supported and will be
# ignored"), e as AiDot nem o anunciam. Por isso o esbatimento é feito com passos pequenos.
# TP-Link (Tapo) aplicam cada cor na hora: passos de 0,4 s para parecer contínuo.
# AiDot: 1 passo por segundo (ligação TCP de cada lâmpada; não testado mais rápido).
STEP_FAST = 0.4
STEP = 1.0
LOOP_GRACE = 12         # depois de começar, não interpretar o modo antigo como "alguém mudou"


def loop_color(now: float, period: float, colors: list | None) -> list[float]:
    """Cor [h, s] num instante. Sem paleta: o círculo inteiro. Com paleta: passa de cor em
    cor, misturando pelo caminho mais curto do círculo. Só depende do relógio, por isso todas
    as luzes com a mesma velocidade e as mesmas cores estão sempre na mesma cor."""
    if not colors:
        return [round((now * 360 / period) % 360, 1), LOOP_SAT]
    n = len(colors)
    pos = (now % period) / period * n
    i, f = int(pos) % n, pos - int(pos)
    f = f * f * (3 - 2 * f)                     # abranda junto de cada cor escolhida
    (h1, s1), (h2, s2) = colors[i], colors[(i + 1) % n]
    dh = ((h2 - h1 + 540) % 360) - 180
    return [round((h1 + dh * f) % 360, 1), round(s1 + (s2 - s1) * f, 1)]

LOG_LINE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+)\+00:00 \w+ \(\w+\) \[aidot\.device_client\] (.*)$")
RECV = re.compile(r"^(\w+):reveive_data : (\{.*\})$")
SEND = re.compile(r"^(\w+) send_action (\{.*\})$")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
QUIET_WINDOW = 5.0      # relatório a menos disto de um comando de cor: é eco desse comando
POKE_AFTER_ON = 4.0


def rgbw_from_int(v: int) -> list[int]:
    u = ctypes.c_uint32(v).value
    return [(u >> 24) & 0xFF, (u >> 16) & 0xFF, (u >> 8) & 0xFF, u & 0xFF]


class LightsHelper:
    def __init__(self, app, ha_url, ha_token, save_state):
        self.app, self.ha_url, self.ha_token, self.save_state = app, ha_url, ha_token, save_state
        self.last_sent: dict[str, float] = {}       # loop: último comando por entidade
        self.aidot: dict[str, str] = {}              # dev_id -> entity_id
        self.aidot_refreshed = 0.0
        self.log_seen = 0.0                          # carimbo da última linha lida
        self.reports: dict[str, dict] = {}           # dev_id -> último relatório de cor
        self.color_cmds: dict[str, float] = {}       # dev_id -> último comando de cor (do HA)
        self.last_report: dict[str, float] = {}      # dev_id -> último relatório de qualquer tipo
        self.on_since: dict[str, float] = {}
        self.last_poke: dict[str, float] = {}
        self.fixes = 0
        self.last_tick = 0.0
        self.loop_groups: list = []
        self.paused = False                  # [(chave, cfg, rápidas, lentas)]
        self.group_sent: dict = {}
        self.sending: dict = {}
        self.rgbw_ents: set = set()                  # luzes em RGBW (AiDot): recebem a cor em RGB, W = 0                      # (chave, tipo) -> tarefa do passo em curso                   # (chave, 'fast'|'slow') -> instante

    # ---------- utilidades ----------

    @property
    def loops(self) -> dict:
        return self.app["state"].setdefault("loops", {})

    def _headers(self):
        return {"Authorization": "Bearer " + (self.ha_token() or ""), "Content-Type": "application/json"}

    async def _states(self) -> dict:
        async with self.app["api"].get(self.ha_url + "/api/states", headers=self._headers()) as r:
            r.raise_for_status()
            return {s["entity_id"]: s for s in await r.json()}

    async def _turn_on(self, entity_id, data: dict) -> None:
        async with self.app["api"].post(self.ha_url + "/api/services/light/turn_on", headers=self._headers(),
                                        json={"entity_id": entity_id, **data}) as r:
            if r.status >= 400:
                raise RuntimeError(f"HTTP {r.status}: {(await r.text())[:200]}")

    # ---------- transição suave ----------

    def set_loop(self, entity_ids: list[str], speed: str | None, colors: list | None = None) -> None:
        loops = self.loops
        for e in entity_ids:
            if speed:
                since = loops.get(e, {}).get("since", time.time())
                loops[e] = {"speed": speed, "colors": colors, "since": since}
            else:
                loops.pop(e, None)
                self.last_sent.pop(e, None)
        self.save_state(self.app["state"])

    def _stop(self, entity_id: str, why: str) -> None:
        if self.loops.pop(entity_id, None) is not None:
            self.last_sent.pop(entity_id, None)
            self.save_state(self.app["state"])
            log.info("Transição suave parada em %s (%s)", entity_id, why)

    async def loop_tick(self, states: dict) -> None:
        self.paused = states.get(FLASH_SCRIPT, {}).get("state") == "on"
        if not self.loops or self.paused:
            return
        now = time.time()
        locks = set(self.app["state"].get("locks", []))
        groups: dict[str, list[str]] = {}            # mesma velocidade + mesmas cores = mesmo comando
        for e, cfg in list(self.loops.items()):
            st = states.get(e)
            if not st or st["state"] in ("unavailable", "unknown"):
                self._stop(e, "indisponível")
                continue
            if st["state"] != "on":
                self._stop(e, "apagada")
                continue
            if e in locks:
                self._stop(e, "bloqueada")
                continue
            a = st["attributes"]
            started = now - cfg.get("since", now) > LOOP_GRACE
            eff = (a.get("effect") or "off").lower()
            if started and eff not in ("off", "none"):
                self._stop(e, f"efeito {a.get('effect')}")
                continue
            if started and a.get("color_mode") == "color_temp" and now - self.last_sent.get(e, 0) > 3:
                self._stop(e, "alguém escolheu branco")
                continue
            key = repr((cfg.get("speed"), cfg.get("colors")))
            fast = bool(a.get("supported_features", 0) & 32)     # TP-Link (anunciam transition)
            if "rgbw" in (a.get("supported_color_modes") or []):
                self.rgbw_ents.add(e)
            else:
                self.rgbw_ents.discard(e)
            groups.setdefault(key, ([], []))[0 if fast else 1].append(e)
        self.loop_groups = [(k, self.loops[(f or l)[0]], f, l) for k, (f, l) in groups.items()]

    async def loop_send(self) -> None:
        """Envia o passo de cor. Um só pedido por grupo e por instante: as luzes que recebem
        no mesmo passo mudam juntas; as AiDot (1 s) e as TP-Link (0,4 s) seguem o mesmo relógio."""
        now = time.time()
        for key, cfg, fast, slow in self.loop_groups:
            hs = loop_color(now, SPEEDS.get(cfg.get("speed"), SPEEDS["medium"]), cfg.get("colors"))
            for kind, lst, step in (("fast", fast, STEP_FAST), ("slow", slow, STEP)):
                busy = self.sending.get((key, kind))
                if not lst or (busy and not busy.done()):
                    continue                          # o passo anterior ainda não acabou
                if now - self.group_sent.get((key, kind), 0) < step - 0.05:
                    continue
                self.group_sent[(key, kind)] = now
                # Em paralelo: as TP-Link não ficam à espera das AiDot (mais lentas).
                self.sending[(key, kind)] = asyncio.create_task(self._send_step(list(lst), hs, now))

    async def _send_step(self, ents: list, hs: list, now: float) -> None:
        # AiDot: com hs_color, o HA converte para RGB + branco (W) e a lâmpada ignora o W (reporta
        # W = 0): a cor ficava saturada em vez de pastel e o estado alternava entre as duas a cada
        # passo (o painel piscava). Mandando já em RGB com W = 0, o que se manda é o que ela mostra.
        rgbw = [e for e in ents if e in self.rgbw_ents]
        other = [e for e in ents if e not in self.rgbw_ents]
        r, g, b = (round(x * 255) for x in colorsys.hsv_to_rgb(hs[0] / 360, hs[1] / 100, 1))
        calls = []
        if other:
            calls.append(self._turn_on(other, {"hs_color": hs}))
        if rgbw:
            calls.append(self._turn_on(rgbw, {"rgbw_color": [r, g, b, 0]}))
        try:
            await asyncio.gather(*calls)
            for e in ents:
                self.last_sent[e] = now
        except Exception as exc:
            log.warning("Transição suave %s: %s", ents, exc)

    # ---------- cor real das AiDot ----------

    async def _refresh_aidot(self) -> None:
        if self.aidot and time.time() - self.aidot_refreshed < 600:
            return
        url = self.ha_url.replace("http", "ws", 1) + "/api/websocket"
        async with self.app["api"].ws_connect(url, timeout=ClientTimeout(total=20)) as ws:
            await ws.receive_json()
            await ws.send_json({"type": "auth", "access_token": self.ha_token()})
            await ws.receive_json()
            await ws.send_json({"id": 1, "type": "config/entity_registry/list"})
            while True:
                msg = await ws.receive_json()
                if msg.get("id") == 1:
                    break
        self.aidot = {e["unique_id"]: e["entity_id"] for e in msg.get("result") or []
                      if e.get("platform") == "aidot" and e["entity_id"].startswith("light.")}
        self.aidot_refreshed = time.time()

    def parse_log(self, text: str) -> None:
        newest = self.log_seen
        for raw in text.splitlines():
            m = LOG_LINE.match(ANSI.sub("", raw).strip())
            if not m:
                continue
            ts = datetime.fromisoformat(m.group(1) + "+00:00").timestamp()
            if ts <= self.log_seen:
                continue
            newest = max(newest, ts)
            body = m.group(2)
            r = RECV.match(body)
            if r:
                dev = r.group(1)
                try:
                    data = ast.literal_eval(r.group(2))
                except Exception:
                    continue
                if data.get("service") == "test":
                    continue
                attr = (data.get("payload") or {}).get("attr") or {}
                if not attr:                      # só a confirmação de um comando
                    continue
                self.last_report[dev] = ts
                has_rgbw, has_cct = "RGBW" in attr, "CCT" in attr
                if has_rgbw == has_cct:          # nenhum ou os dois: não dá para saber o modo
                    continue
                eff = attr.get("EffectMode")
                self.reports[dev] = {"ts": ts, "on": attr.get("OnOff"), "effect": eff,
                                     "mode": "rgbw" if has_rgbw else "cct",
                                     "rgbw": rgbw_from_int(attr["RGBW"]) if has_rgbw else None,
                                     "cct": attr.get("CCT"), "done": False}
                continue
            s = SEND.match(body)
            if s:
                try:
                    data = ast.literal_eval(s.group(2))
                except Exception:
                    continue
                attr = (data.get("payload") or {}).get("attr") or {}
                if "RGBW" in attr or "CCT" in attr:
                    self.color_cmds[s.group(1)] = max(self.color_cmds.get(s.group(1), 0), ts)
        self.log_seen = newest

    async def aidot_tick(self, states: dict) -> None:
        await self._refresh_aidot()
        if not self.aidot:
            return
        async with self.app["api"].get(self.ha_url + "/api/hassio/core/logs",
                                       headers={"Authorization": "Bearer " + (self.ha_token() or "")}) as r:
            r.raise_for_status()
            text = await r.text(errors="replace")
        self.parse_log(text)
        now = time.time()
        busy = states.get(FLASH_SCRIPT, {}).get("state") == "on"
        for dev, ent in self.aidot.items():
            st = states.get(ent)
            on = bool(st) and st["state"] == "on"
            if not on:
                self.on_since.pop(ent, None)
                continue
            self.on_since.setdefault(ent, now)
            if busy or ent in self.loops:
                continue
            rep = self.reports.get(dev)
            if rep and not rep["done"]:
                if now - rep["ts"] < QUIET_WINDOW:
                    continue                          # esperar: pode vir um comando logo a seguir
                rep["done"] = True
                if abs(self.color_cmds.get(dev, 0) - rep["ts"]) < QUIET_WINDOW:
                    continue                          # eco de um comando de cor do HA
                if self.color_cmds.get(dev, 0) > rep["ts"]:
                    continue                          # o HA já mandou outra cor depois
                if rep["on"] == 0 or (rep["effect"] not in (None, 65535)):
                    continue
                await self._fix(ent, st["attributes"], rep)
                continue
            # Acesa (ou de volta) sem ter reportado nada: a lâmpada só reporta quando algo muda
            # (um turn_on numa luz acesa não basta), então mexe-se o brilho 1 % e volta-se.
            seen = max(self.last_report.get(dev, 0), self.last_poke.get(dev, 0))
            since = self.on_since.get(ent, now)
            if seen < since and now - since >= POKE_AFTER_ON:
                self.last_poke[dev] = now
                await self._wiggle(ent)

    async def _wiggle(self, ent: str) -> None:
        fresh = (await self._states()).get(ent)
        if not fresh or fresh["state"] != "on":
            return
        b = fresh["attributes"].get("brightness") or 255
        pct = max(1, min(100, round(b * 100 / 255)))
        other = pct - 1 if pct > 1 else 2
        to_b = lambda p: min(255, math.ceil(p * 255 / 100))   # a biblioteca faz int(b*100/255)
        try:
            await self._turn_on(ent, {"brightness": to_b(other)})
            await asyncio.sleep(1.5)
            await self._turn_on(ent, {"brightness": to_b(pct)})
        except Exception as exc:
            log.warning("Pedido de estado a %s falhou: %s", ent, exc)

    async def _fix(self, ent: str, a: dict, rep: dict) -> None:
        if rep["mode"] == "cct" and rep["cct"]:
            k = int(rep["cct"])
            if a.get("color_mode") == "color_temp" and abs((a.get("color_temp_kelvin") or 0) - k) <= 30:
                return
            data, what = {"color_temp_kelvin": k}, f"branco {k} K"
        elif rep["mode"] == "rgbw" and rep["rgbw"]:
            cur = a.get("rgbw_color") or []
            if a.get("color_mode") == "rgbw" and len(cur) == 4 and all(abs(x - y) <= 3 for x, y in zip(cur, rep["rgbw"])):
                return
            data, what = {"rgbw_color": rep["rgbw"]}, f"cor {rep['rgbw']}"
        else:
            return
        try:
            await self._turn_on(ent, data)
            self.fixes += 1
            log.info("%s: o HA mostrava outra cor; acertado para %s (o que a lâmpada reportou)", ent, what)
        except Exception as exc:
            log.warning("Acertar a cor de %s falhou: %s", ent, exc)

    # ---------- ciclo ----------

    async def run(self) -> None:
        last_aidot = last_check = 0.0
        while True:
            try:
                now = time.time()
                aidot_due = now - last_aidot >= 5
                if (self.loops and now - last_check >= 1) or aidot_due:
                    last_check = now
                    states = await self._states()
                    await self.loop_tick(states)
                    if aidot_due:
                        last_aidot = now
                        await self.aidot_tick(states)
                if not self.loops:
                    self.loop_groups = []
                elif not self.paused:
                    await self.loop_send()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("Luzes: %s", exc)
                await asyncio.sleep(5)
            await asyncio.sleep(0.1 if self.loops else 1)
