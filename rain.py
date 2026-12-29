"""Chuva: previsão hora a hora (Open-Meteo) e automação de mau tempo.

Previsão: Open-Meteo (gratuito, sem conta), para as coordenadas da casa configuradas no
Home Assistant, arredondadas a 2 casas (~1 km). Guardada em memória e renovada a cada 10 min.

Automação (opcional, desligada por padrão): quando a chuva do quarto de hora atual ou do
seguinte chega ao nível escolhido (moderada ou forte), fecha os estores abertos, acende as
luzes das mesmas divisões e anuncia pela Alexa. Quando a chuva passa (menos de 0,3 mm/h na
hora seguinte) dentro do horário de reabrir (por padrão, com o sol acima do horizonte; ou
entre duas horas escolhidas), reabre os estores que fechou e apaga as luzes que acendeu.
Aparelhos bloqueados no painel nunca são mexidos.
"""
import asyncio
import json
import logging
import time

log = logging.getLogger("casa.chuva")

OPEN_METEO = "https://api.open-meteo.com/v1/forecast"
REFRESH = 10 * 60          # previsão renovada a cada 10 min
TICK = 60                  # a automação olha a cada minuto
# Intensidade (mm/h): escala usual (leve < 2,5; moderada < 7,6; forte a partir de 7,6).
LEVELS = {"moderate": 2.5, "heavy": 7.6}
DRY = 0.3                  # abaixo disto conta como "parou"
MIN_CLOSED = 30 * 60       # fica fechado pelo menos 30 min antes de pensar em reabrir
ANNOUNCE_CLOSE = "Fechando janelas devido a mau tempo"
# Alerta visual ao fechar: script.piscar_luzes_aviso do HA (acende as luzes, mesmo apagadas, e repõe o estado).
FLASH_SCRIPT = "script.piscar_luzes_aviso"
FLASH_LIGHTS = ["light.hall_luz_do_corredor", "light.hall_luz_da_entrada"]
FLASH_COLOR = [255, 0, 0]
FLASH_SECONDS = 5
ANNOUNCE_OPEN = "A chuva passou. Reabrindo as janelas"

# reopen: "sun" = reabre se a chuva passar com o sol acima do horizonte;
#         "window" = reabre se passar entre reopen_from e reopen_to (hora local desta máquina).
DEFAULT_SETTINGS = {"enabled": False, "level": "heavy", "announce": True,
                    "reopen": "sun", "reopen_from": "08:00", "reopen_to": "20:00"}


class Rain:
    def __init__(self, app, ha_url, ha_token, save_state):
        self.app = app
        self.ha_url = ha_url
        self.ha_token = ha_token
        self._save_state = save_state
        self.data = None          # resposta do Open-Meteo, já reduzida
        self.fetched = 0.0
        self.error = None

    # ---------- estado guardado (data/estado.json) ----------

    @property
    def st(self):
        return self.app["state"]

    def settings(self):
        s = dict(DEFAULT_SETTINGS)
        s.update(self.st.get("rain") or {})
        return s

    def event(self):
        return self.st.get("rain_event") or {}

    def save(self):
        self._save_state(self.st)

    # ---------- HA ----------

    def _headers(self):
        return {"Authorization": "Bearer " + (self.ha_token() or ""), "Content-Type": "application/json"}

    async def _ha(self, method, path, body=None):
        async with self.app["api"].request(method, self.ha_url + path, headers=self._headers(), json=body) as r:
            r.raise_for_status()
            return await r.json(content_type=None)

    async def _service(self, domain, service, data):
        return await self._ha("POST", f"/api/services/{domain}/{service}", data)

    async def _template(self, tpl):
        async with self.app["api"].post(self.ha_url + "/api/template", headers=self._headers(), json={"template": tpl}) as r:
            r.raise_for_status()
            return await r.text()

    # ---------- previsão ----------

    async def refresh(self, force=False):
        if not force and self.data and time.time() - self.fetched < REFRESH:
            return
        cfg = await self._ha("GET", "/api/config")
        lat, lon = round(cfg["latitude"], 2), round(cfg["longitude"], 2)
        params = {
            "latitude": lat, "longitude": lon,
            "hourly": "precipitation,precipitation_probability,weather_code,temperature_2m,apparent_temperature,"
                      "wind_speed_10m,wind_gusts_10m,relative_humidity_2m,cloud_cover,is_day",
            "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,"
                     "precipitation_probability_max,wind_speed_10m_max,sunrise,sunset",
            "minutely_15": "precipitation",
            "timezone": cfg.get("time_zone") or "auto",
            "past_days": 1, "forecast_days": 7,
        }
        async with self.app["api"].get(OPEN_METEO, params=params, headers={"User-Agent": "casa-painel"}) as r:
            r.raise_for_status()
            raw = await r.json()
        h, m, d = raw["hourly"], raw["minutely_15"], raw.get("daily") or {}
        col = lambda src, k, n: src.get(k) or [None] * n
        nh, nd = len(h["time"]), len(d.get("time") or [])
        extra = list(zip(*(col(h, k, nh) for k in ("temperature_2m", "apparent_temperature", "wind_speed_10m",
                                                   "wind_gusts_10m", "relative_humidity_2m", "cloud_cover", "is_day"))))
        self.data = {
            "tz": raw.get("timezone"),
            "utc_offset": raw.get("utc_offset_seconds", 0),
            "hourly": [{"t": t, "mm": p or 0.0, "prob": pr, "code": c,
                        "temp": x[0], "feels": x[1], "wind": x[2], "gust": x[3], "hum": x[4], "cloud": x[5], "day": x[6]}
                       for t, p, pr, c, x in zip(h["time"], h["precipitation"], h["precipitation_probability"], h["weather_code"], extra)],
            "daily": [{"d": t, "code": c, "max": hi, "min": lo, "mm": mm, "prob": pr, "wind": w,
                       "sunrise": sr, "sunset": ss}
                      for t, c, hi, lo, mm, pr, w, sr, ss in zip(*(col(d, k, nd) for k in (
                          "time", "weather_code", "temperature_2m_max", "temperature_2m_min", "precipitation_sum",
                          "precipitation_probability_max", "wind_speed_10m_max", "sunrise", "sunset")))],
            "q15": [{"t": t, "mm": p or 0.0} for t, p in zip(m["time"], m["precipitation"])],
        }
        self.fetched = time.time()
        self.error = None

    def _now_local(self):
        off = (self.data or {}).get("utc_offset", 0)
        return time.strftime("%Y-%m-%dT%H:%M", time.gmtime(time.time() + off))

    def _q15_ahead(self, n):
        """Intensidade (mm/h) do quarto de hora atual e dos n-1 seguintes."""
        now = self._now_local()
        q = self.data["q15"]
        idx = max((i for i, x in enumerate(q) if x["t"] <= now), default=0)
        return [x["mm"] * 4 for x in q[idx:idx + n]]

    def public(self):
        return {
            "forecast": self.data,
            "fetched": self.fetched,
            "error": self.error,
            "settings": self.settings(),
            "event": self.event(),
            "levels": LEVELS,
            "now": self._now_local() if self.data else None,
        }

    # ---------- automação ----------

    async def _sun_up(self):
        s = await self._ha("GET", "/api/states/sun.sun")
        return s.get("state") == "above_horizon"

    async def _may_reopen(self):
        s = self.settings()
        if s.get("reopen") == "window":
            now = time.strftime("%H:%M", time.localtime())
            a, b = s.get("reopen_from", "08:00"), s.get("reopen_to", "20:00")
            return a <= now < b if a <= b else (now >= a or now < b)  # janela que passa da meia-noite
        return await self._sun_up()

    async def _announce(self, text):
        if not self.settings()["announce"]:
            return
        try:
            # Com a TV ligada (auxiliar do HA) a Alexa não fala: ficam as luzes do hall.
            if (await self._template("{{ is_state('binary_sensor.avisos_em_silencio', 'on') }}")).strip() == "True":
                log.info("Alexa em silêncio (TV ligada): %s", text)
                return
            tpl = "{{ states.notify | map(attribute='entity_id') | select('search', '_anunciar$') | list | first | default('') }}"
            ent = (await self._template(tpl)).strip()
            if ent:
                await self._service("notify", "send_message", {"entity_id": ent, "message": text})
                log.info("Alexa (%s): %s", ent, text)
            else:
                log.warning("Sem entidade notify.*_anunciar da Alexa; aviso não enviado")
        except Exception as exc:
            log.warning("Aviso pela Alexa falhou: %s", exc)

    async def _flash(self, locks):
        """Acende a vermelho as luzes do hall (script do HA, repõe o estado depois)."""
        luzes = [e for e in FLASH_LIGHTS if e not in locks]
        if not luzes:
            return
        try:
            await self._service("script", "turn_on", {"entity_id": FLASH_SCRIPT, "variables": {
                "luzes": luzes, "cor": FLASH_COLOR, "segundos": FLASH_SECONDS}})
        except Exception as exc:
            log.warning("Piscar as luzes falhou: %s", exc)

    async def _close(self, why):
        locks = set(self.st["locks"])
        states = await self._ha("GET", "/api/states")
        covers = [s["entity_id"] for s in states if s["entity_id"].startswith("cover.")
                  and s["state"] in ("open", "opening") and s["entity_id"] not in locks]
        lights = []
        if covers:
            # Luzes (e tomadas marcadas como luz) das divisões dos estores fechados.
            tpl = ("{% set ns = namespace(o=[]) %}{% for c in " + repr(covers) + " %}"
                   "{% set a = area_id(c) %}{% if a %}{% set ns.o = ns.o + area_entities(a) | list %}{% endif %}"
                   "{% endfor %}{{ ns.o | unique | list | tojson }}")
            in_areas = json.loads(await self._template(tpl))
            by_id = {s["entity_id"]: s for s in states}
            as_lights = set(self.st.get("as_lights", []))
            lights = [e for e in in_areas if (e.startswith("light.") or e in as_lights)
                      and e not in locks and by_id.get(e, {}).get("state") == "off"]
        ev = {"active": True, "since": time.time(), "closed": covers, "lit": lights, "why": why}
        self.st["rain_event"] = ev
        self.save()
        log.info("Chuva (%s): a fechar %s e a acender %s", why, covers or "nenhum estore", lights or "nenhuma luz")
        if covers or lights:
            await self._announce(ANNOUNCE_CLOSE)
            await self._flash(locks)
        if covers:
            await self._service("cover", "close_cover", {"entity_id": covers})
        for e in lights:
            await self._service(e.split(".")[0], "turn_on", {"entity_id": e})

    async def _end(self, reopen):
        ev = self.event()
        locks = set(self.st["locks"])
        if reopen:
            covers = [c for c in ev.get("closed", []) if c not in locks]
            lights = [e for e in ev.get("lit", []) if e not in locks]
            log.info("Chuva passou: a reabrir %s e a apagar %s", covers or "nada", lights or "nada")
            if covers:
                await self._announce(ANNOUNCE_OPEN)
                await self._service("cover", "open_cover", {"entity_id": covers})
            for e in lights:
                await self._service(e.split(".")[0], "turn_off", {"entity_id": e})
        else:
            log.info("Chuva passou fora do horário de reabrir: estores ficam fechados")
        self.st["rain_event"] = {"active": False, "ended": time.time(), "reopened": reopen}
        self.save()

    async def tick(self):
        try:
            await self.refresh()
        except Exception as exc:
            self.error = str(exc)
            log.warning("Previsão de chuva indisponível: %s", exc)
            return
        s, ev = self.settings(), self.event()
        if not s["enabled"] and not ev.get("active"):
            return
        ahead = self._q15_ahead(4)
        if not ahead:
            return
        threshold = LEVELS.get(s["level"], LEVELS["heavy"])
        if not ev.get("active"):
            if s["enabled"] and max(ahead[:2]) >= threshold:
                await self._close(f"{max(ahead[:2]):.1f} mm/h")
            return
        if time.time() - ev.get("since", 0) >= MIN_CLOSED and max(ahead) < DRY:
            await self._end(reopen=await self._may_reopen())

    async def run(self):
        await asyncio.sleep(20)
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("Automação de chuva falhou: %s", exc)
            await asyncio.sleep(TICK)
