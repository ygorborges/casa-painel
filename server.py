"""Casa: painel da casa sobre o Home Assistant.

Serve a app (pasta static/) e encaminha todo o resto para o Home Assistant,
inclusive o WebSocket da API e as páginas de login. Assim o navegador fala só
com este servidor (mesma origem): o login é o do próprio Home Assistant e não
há token guardado no código nem configuração de CORS no HA.
"""
import asyncio
import json
import logging
import os
import re
import secrets
import sys
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, TCPConnector, WSMsgType, web

HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
HA_URL = os.environ.get("CASA_HA_URL", "http://homeassistant.local").rstrip("/")
PORT = int(os.environ.get("CASA_PORT", "8440"))

# Cabeçalhos que não passam de uma ligação para a outra.
HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailers", "transfer-encoding", "upgrade", "host", "content-length",
}

for _stream in (sys.stdout, sys.stderr):
    if _stream is not None:
        try:
            _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

_handlers = [RotatingFileHandler(HERE / "painel.log", maxBytes=1_000_000, backupCount=2, encoding="utf-8")]
if sys.stdout is not None:
    _handlers.append(logging.StreamHandler(sys.stdout))
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", handlers=_handlers)
log = logging.getLogger("casa")


def asset_version() -> str:
    """Muda sempre que um ficheiro da app muda. Vai no endereço de cada ficheiro (?v=...), por isso
    nenhuma cópia antiga é reaproveitada, nem num atalho do ecrã inicial do iPhone."""
    stamp = max(int(p.stat().st_mtime) for p in STATIC.iterdir() if p.suffix in (".js", ".css", ".html", ".svg"))
    return format(stamp, "x")


NO_STORE = {"Cache-Control": "no-cache, no-store, must-revalidate"}


async def index(request: web.Request) -> web.StreamResponse:
    v = asset_version()
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    html = html.replace("/_casa/app.js", f"/_casa/app.js?v={v}").replace("/_casa/styles.css", f"/_casa/styles.css?v={v}")
    return web.Response(text=html, content_type="text/html", headers=NO_STORE)


async def app_js(request: web.Request) -> web.StreamResponse:
    """app.js importa icons.js; a versão também vai nesse import, senão ficava a cópia antiga dos ícones."""
    v = asset_version()
    js = (STATIC / "app.js").read_text(encoding="utf-8").replace("from './icons.js'", f"from './icons.js?v={v}'", 1)
    return web.Response(text=js, content_type="text/javascript", headers={"Cache-Control": "no-cache"})


async def ws_proxy(request: web.Request) -> web.StreamResponse:
    client = web.WebSocketResponse(max_msg_size=0, autoping=True, heartbeat=30)
    await client.prepare(request)
    session: ClientSession = request.app["session"]
    try:
        upstream = await session.ws_connect(
            HA_URL.replace("http", "ws", 1) + "/api/websocket", max_msg_size=0, autoping=True
        )
    except Exception as exc:
        log.warning("Home Assistant inacessível (WebSocket): %s", exc)
        await client.close(code=1011, message=b"home assistant unreachable")
        return client

    async def pump(src, dst):
        async for msg in src:
            if msg.type == WSMsgType.TEXT:
                await dst.send_str(msg.data)
            elif msg.type == WSMsgType.BINARY:
                await dst.send_bytes(msg.data)
            else:
                break

    tasks = [asyncio.create_task(pump(client, upstream)), asyncio.create_task(pump(upstream, client))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await upstream.close()
        await client.close()
    return client


async def proxy(request: web.Request) -> web.StreamResponse:
    if request.path == "/api/websocket" and request.headers.get("Upgrade", "").lower() == "websocket":
        return await ws_proxy(request)

    session: ClientSession = request.app["session"]
    headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_BY_HOP}
    body = await request.read() if request.body_exists else None
    try:
        upstream = await session.request(
            request.method, HA_URL + str(request.rel_url), headers=headers, data=body, allow_redirects=False
        )
    except Exception as exc:
        log.warning("Home Assistant inacessível (%s %s): %s", request.method, request.path, exc)
        return web.Response(status=502, text="Home Assistant inacessível")

    async with upstream:
        response = web.StreamResponse(
            status=upstream.status,
            headers={k: v for k, v in upstream.headers.items() if k.lower() not in HOP_BY_HOP},
        )
        await response.prepare(request)
        async for chunk in upstream.content.iter_any():
            await response.write(chunk)
        await response.write_eof()
        return response


# ---------- bloqueios e temporizadores ----------
# Guardados neste servidor (data/estado.json) para valerem em todos os aparelhos.
# Os temporizadores correm aqui, mesmo com a app fechada, com o token de longa
# duração do usuário (variável de ambiente HA_TOKEN).

DATA = HERE / "data"
STATE_FILE = DATA / "estado.json"
ACTIONS = {
    "turn_on": None, "turn_off": None,          # domínio do próprio aparelho
    "open_cover": "cover", "close_cover": "cover",
}
LATE_LIMIT = 15 * 60  # temporizador atrasado mais do que isto (servidor desligado) não corre


def ha_token() -> str | None:
    tok = os.environ.get("HA_TOKEN")
    if tok:
        return tok
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as key:
            return winreg.QueryValueEx(key, "HA_TOKEN")[0]
    except Exception:
        return None


def load_state() -> dict:
    data = {}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        pass
    except Exception as exc:
        log.error("estado.json ilegível (%s); a começar vazio", exc)
    return {**{k: list(data.get(k) or []) for k in ("locks", "timers", "as_lights", "critical")},
            **{k: dict(data.get(k) or {}) for k in ("rain", "rain_event", "music_lights", "music_lights_later")},
            "music_lights_session": data.get("music_lights_session"), "tv_favorites": data.get("tv_favorites"),
            "cinema": data.get("cinema"), "cinema_auto": bool(data.get("cinema_auto", True))}


UNLOCK_WORD = "desbloquear"  # equipamento crítico só se desbloqueia com esta palavra


def save_state(state: dict) -> None:
    DATA.mkdir(exist_ok=True)
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, STATE_FILE)


_valid_tokens: dict[str, float] = {}


async def require_auth(request: web.Request) -> None:
    """Aceita só quem tem um token válido do Home Assistant (conferido no próprio HA)."""
    auth = request.headers.get("Authorization", "")
    now = time.monotonic()
    if auth in _valid_tokens and _valid_tokens[auth] > now:
        return
    if not auth.startswith("Bearer "):
        raise web.HTTPUnauthorized()
    try:
        async with request.app["api"].get(HA_URL + "/api/", headers={"Authorization": auth}) as r:
            ok = r.status == 200
    except Exception:
        raise web.HTTPBadGateway(text="Home Assistant inacessível")
    if not ok:
        raise web.HTTPUnauthorized()
    _valid_tokens[auth] = now + 300


def public_state(app: web.Application) -> dict:
    st = app["state"]
    return {"locks": st["locks"], "timers": sorted(st["timers"], key=lambda t: t["due"]),
            "as_lights": st["as_lights"], "critical": st["critical"], "music_lights": app["music_lights"].public(), "cinema": app["cinema"].public(),
            "tv_favorites": st.get("tv_favorites"),
            "music": app["music"].public(), "now": time.time()}


async def api_get(request: web.Request) -> web.Response:
    await require_auth(request)
    return web.json_response(public_state(request.app))


async def api_lock(request: web.Request) -> web.Response:
    await require_auth(request)
    body = await request.json()
    entity_id, locked = str(body.get("entity_id", "")), bool(body.get("locked"))
    if "." not in entity_id:
        raise web.HTTPBadRequest(text="entity_id inválido")
    locks = request.app["state"]["locks"]
    if (not locked and entity_id in locks and entity_id in request.app["state"]["critical"]
            and str(body.get("confirm", "")).strip().lower() != UNLOCK_WORD):
        raise web.HTTPForbidden(text=f"Equipamento crítico: escreve '{UNLOCK_WORD}' para desbloquear")
    if locked and entity_id not in locks:
        locks.append(entity_id)
    if not locked and entity_id in locks:
        locks.remove(entity_id)
    save_state(request.app["state"])
    log.info("%s %s", "Bloqueado" if locked else "Desbloqueado", entity_id)
    return web.json_response(public_state(request.app))


async def api_as_light(request: web.Request) -> web.Response:
    """Marca uma tomada (switch) como luz: entra em 'Apagar/Acender luzes' e nas luzes da divisão."""
    await require_auth(request)
    body = await request.json()
    entity_id, is_light = str(body.get("entity_id", "")), bool(body.get("light"))
    if not entity_id.startswith("switch."):
        raise web.HTTPBadRequest(text="só tomadas (switch.*) podem ser marcadas como luz")
    lst = request.app["state"]["as_lights"]
    if is_light and entity_id not in lst:
        lst.append(entity_id)
    if not is_light and entity_id in lst:
        lst.remove(entity_id)
    save_state(request.app["state"])
    log.info("%s %s", "Marcado como luz:" if is_light else "Deixou de ser luz:", entity_id)
    return web.json_response(public_state(request.app))


async def api_critical(request: web.Request) -> web.Response:
    """Equipamento crítico: bloqueado, só sai do bloqueio com a palavra-chave. Ao marcar, bloqueia já."""
    await require_auth(request)
    body = await request.json()
    entity_id, critical = str(body.get("entity_id", "")), bool(body.get("critical"))
    if "." not in entity_id:
        raise web.HTTPBadRequest(text="entity_id inválido")
    st = request.app["state"]
    if critical:
        if entity_id not in st["critical"]:
            st["critical"].append(entity_id)
        if entity_id not in st["locks"]:
            st["locks"].append(entity_id)
    else:
        if entity_id in st["locks"]:
            raise web.HTTPConflict(text="Desbloqueia primeiro (com a palavra-chave) para deixar de ser crítico")
        if entity_id in st["critical"]:
            st["critical"].remove(entity_id)
    save_state(st)
    log.info("%s %s", "Crítico:" if critical else "Deixou de ser crítico:", entity_id)
    return web.json_response(public_state(request.app))


async def api_timer_add(request: web.Request) -> web.Response:
    await require_auth(request)
    body = await request.json()
    entity_id, action = str(body.get("entity_id", "")), str(body.get("action", ""))
    try:
        due = float(body.get("due"))
    except (TypeError, ValueError):
        raise web.HTTPBadRequest(text="due inválido")
    if "." not in entity_id or action not in ACTIONS:
        raise web.HTTPBadRequest(text="pedido inválido")
    if due < time.time() - 5 or due > time.time() + 7 * 86400:
        raise web.HTTPBadRequest(text="hora fora do intervalo (até 7 dias)")
    timer = {"id": secrets.token_hex(6), "entity_id": entity_id, "action": action, "due": due, "created": time.time()}
    request.app["state"]["timers"].append(timer)
    save_state(request.app["state"])
    log.info("Temporizador %s: %s %s às %s", timer["id"], action, entity_id, time.strftime("%d/%m %H:%M", time.localtime(due)))
    return web.json_response(public_state(request.app))


async def api_timer_delete(request: web.Request) -> web.Response:
    await require_auth(request)
    tid = request.match_info["tid"]
    st = request.app["state"]
    st["timers"] = [t for t in st["timers"] if t["id"] != tid]
    save_state(st)
    log.info("Temporizador %s cancelado", tid)
    return web.json_response(public_state(request.app))


async def run_timer(app: web.Application, timer: dict) -> None:
    entity_id, action = timer["entity_id"], timer["action"]
    if entity_id in app["state"]["locks"]:
        log.info("Temporizador %s ignorado: %s está bloqueado", timer["id"], entity_id)
        return
    token = ha_token()
    if not token:
        log.error("Sem HA_TOKEN: não consigo executar o temporizador %s", timer["id"])
        return
    domain = ACTIONS[action] or entity_id.split(".")[0]
    try:
        async with app["api"].post(
            f"{HA_URL}/api/services/{domain}/{action}",
            headers={"Authorization": f"Bearer {token}"},
            json={"entity_id": entity_id},
        ) as r:
            log.info("Temporizador %s: %s.%s %s -> HTTP %d", timer["id"], domain, action, entity_id, r.status)
    except Exception as exc:
        log.error("Temporizador %s falhou: %s", timer["id"], exc)


async def timer_loop(app: web.Application) -> None:
    while True:
        try:
            now = time.time()
            st = app["state"]
            due = [t for t in st["timers"] if t["due"] <= now]
            if due:
                st["timers"] = [t for t in st["timers"] if t["due"] > now]
                save_state(st)
                for t in due:
                    if now - t["due"] > LATE_LIMIT:
                        log.warning("Temporizador %s perdido (%.0f min atrasado)", t["id"], (now - t["due"]) / 60)
                    else:
                        await run_timer(app, t)
        except Exception:
            log.exception("Erro no ciclo dos temporizadores")
        await asyncio.sleep(1)


async def health_loop(app: web.Application) -> None:
    """Sai do processo se passar 10 min sem conseguir falar com o HA.

    Em 2026-12-11 o Wi-Fi caiu 2 s e o processo nunca mais conseguiu ligar-se a
    nada (nem ao HA nem à internet), embora o resto da máquina tenha recuperado.
    A tarefa agendada 'Casa Painel' volta a arrancá-lo em até 15 min.
    """
    last_ok = time.time()
    while True:
        await asyncio.sleep(60)
        try:
            async with app["api"].get(HA_URL + "/api/", headers={"Authorization": f"Bearer {ha_token()}"},
                                      timeout=ClientTimeout(total=10)) as r:
                if r.status < 500:
                    last_ok = time.time()
        except Exception:
            pass
        if time.time() - last_ok > 600:
            log.error("Sem resposta do HA há %.0f min: a terminar para a tarefa agendada reiniciar o painel",
                      (time.time() - last_ok) / 60)
            logging.shutdown()
            os._exit(1)


async def on_startup(app: web.Application) -> None:
    # Sem descompressão: o corpo passa tal como o HA o mandou (com o Content-Encoding dele).
    app["session"] = ClientSession(
        auto_decompress=False,
        timeout=ClientTimeout(total=None, sock_connect=10),
        connector=TCPConnector(ttl_dns_cache=60),
    )
    app["api"] = ClientSession(timeout=ClientTimeout(total=20))
    app["state"] = load_state()
    log.info("Painel a arrancar; HA em %s", HA_URL)
    if not ha_token():
        log.warning("HA_TOKEN não encontrado: os temporizadores não vão conseguir executar")
    app["timer_task"] = asyncio.create_task(timer_loop(app))
    app["health_task"] = asyncio.create_task(health_loop(app))
    # Corrige sozinho o IP das Tapo quando o router os baralha (ex.: depois de uma falta de luz).
    from tapo_ip import TapoIpKeeper
    app["tapo_task"] = asyncio.create_task(TapoIpKeeper(app["api"], HA_URL, ha_token).run())
    # Previsão de chuva e automação de mau tempo (estores, luzes, aviso pela Alexa).
    from rain import Rain
    app["rain"] = Rain(app, HA_URL, ha_token, save_state)
    app["rain_task"] = asyncio.create_task(app["rain"].run())

    # Ranking das músicas pedidas e fila de música da Alexa e da TV.
    from music import Music
    app["music"] = Music(app["api"], HA_URL, ha_token, DATA / "musica.json")
    # A TV entra como mais um leitor, pela app do YouTube.
    from tv_youtube import ENTITY, TvYouTube
    app["tv"] = TvYouTube(app["music"], HA_URL, ha_token, DATA / "tv_youtube.json")
    app["music"].attach(ENTITY, app["tv"])
    app["music_task"] = asyncio.create_task(app["music"].run())
    app["tv_task"] = asyncio.create_task(app["tv"].run())

    # Modo cinema (sala às escuras).
    from cinema import Cinema
    app["cinema"] = Cinema(app, HA_URL, ha_token, save_state)
    app["cinema_task"] = asyncio.create_task(app["cinema"].run())

    # Luzes com a música, e a cor real das lâmpadas AiDot.
    from music_lights import MusicLights
    app["music_lights"] = MusicLights(app, HA_URL, ha_token, save_state)
    app["music_lights_task"] = asyncio.create_task(app["music_lights"].run())
    from lights import LightsHelper
    app["lights"] = LightsHelper(app, HA_URL, ha_token)
    app["lights_task"] = asyncio.create_task(app["lights"].run())


async def api_rain(request: web.Request) -> web.Response:
    await require_auth(request)
    rain = request.app["rain"]
    try:
        await rain.refresh()
    except Exception as exc:
        rain.error = str(exc)
    return web.json_response(rain.public())


async def api_tv_youtube(request: web.Request) -> web.Response:
    """O que o YouTube da TV está a tocar. Com ?rev=N espera (até 25 s) por uma mudança."""
    await require_auth(request)
    try:
        rev = int(request.query.get("rev", "-1"))
    except ValueError:
        raise web.HTTPBadRequest(text="rev inválido")
    return web.json_response(await request.app["tv"].wait_change(rev))


async def api_tv_youtube_do(request: web.Request) -> web.Response:
    """link {code}: emparelha com o código que a TV mostra · unlink · cmd {cmd: play|pause|next|prev}."""
    await require_auth(request)
    tv, action = request.app["tv"], request.match_info["action"]
    body = await request.json() if request.can_read_body else {}
    try:
        if action == "link":
            await tv.link(str(body.get("code") or ""))
        elif action == "unlink":
            tv.unlink()
        else:
            await tv.control(str(body.get("cmd") or ""))
    except ValueError as exc:
        raise web.HTTPBadRequest(text=str(exc))
    except Exception as exc:
        log.warning("YouTube da TV (%s): %s", action, exc or type(exc).__name__)
        raise web.HTTPBadGateway(text="O YouTube da TV não respondeu")
    return web.json_response(tv.public())


async def api_music_search(request: web.Request) -> web.Response:
    """Procura músicas no catálogo do Deezer. ?q=texto"""
    await require_auth(request)
    query = request.query.get("q", "").strip()[:120]
    if len(query) < 2:
        return web.json_response({"results": []})
    import music
    try:
        return web.json_response({"results": await music.search(request.app["api"], query)})
    except Exception as exc:
        log.warning("Busca de música falhou: %s", exc)
        raise web.HTTPBadGateway(text="A busca de músicas não respondeu")


async def api_music_refusal(request: web.Request) -> web.Response:
    """A Amazon recusou algum comando da Alexa desde ?since=<epoch>? (lido no registo do HA)."""
    await require_auth(request)
    try:
        since = float(request.query.get("since", "0"))
    except ValueError:
        raise web.HTTPBadRequest(text="since inválido")
    try:
        return web.json_response({"refusal": await request.app["music"].refusal(since)})
    except Exception as exc:
        log.warning("Não consegui ler o registo do HA: %s", exc)
        return web.json_response({"refusal": None, "unknown": True})


def music_reply(app: web.Application, **extra) -> web.Response:
    return web.json_response({"queues": app["music"].public(), **extra})


async def api_music(request: web.Request) -> web.Response:
    """Filas de todos os Echo e as mais pedidas dos últimos ?days=N dias (sem days: desde sempre)."""
    await require_auth(request)
    days = request.query.get("days", "")
    return music_reply(request.app, top=request.app["music"].top(int(days) if days.isdigit() else None))


async def api_music_do(request: web.Request) -> web.Response:
    """Pedidos à Alexa e fila. Corpo: {entity_id, ...}.

    play {song} ou {text}: toca já · add {song, top?}: põe no fim (ou no topo) da fila · next {id?}: toca já a seguinte (ou essa)
    remove {id} · move {id, to} · clear
    """
    await require_auth(request)
    import music
    m, action, body = request.app["music"], request.match_info["action"], await request.json()
    entity, item_id = str(body.get("entity_id", "")), str(body.get("id") or "")
    if entity not in m.players:
        raise web.HTTPBadRequest(text="Leitor desconhecido ou Home Assistant sem ligação")
    try:
        if action == "add":
            return music_reply(request.app, **m.add(entity, music.clean_song(body.get("song")), bool(body.get("top"))))
        if action == "play":
            text = str(body.get("text") or "").strip()[:120]
            await m.play(entity, None if text else music.clean_song(body.get("song")), text)
        elif action == "next":
            return music_reply(request.app, sent=await m.skip(entity, item_id or None))
        elif action == "remove":
            m.remove(entity, item_id)
        elif action == "move":
            m.move(entity, item_id, int(body.get("to", 0)))
        elif action == "clear":
            m.clear(entity)
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text=str(exc))
    except Exception as exc:
        log.warning("Música (%s): %s", action, exc)
        raise web.HTTPBadGateway(text="O pedido não foi aceite")
    return music_reply(request.app)


async def api_energy(request: web.Request) -> web.Response:
    """Total de energia de um mês (?month=AAAA-MM), igual ao da folha Consumo. Usado pelo Casa em Dia."""
    await require_auth(request)
    import energy
    month = request.query.get("month", "")
    if not energy.MONTH.fullmatch(month):
        raise web.HTTPBadRequest(text="month inválido (AAAA-MM)")
    try:
        return web.json_response(await energy.month_total(request.app["api"], HA_URL, ha_token() or "", month))
    except Exception as exc:
        log.warning("Energia do mês %s: %s", month, exc)
        raise web.HTTPBadGateway(text="O Home Assistant não respondeu")


async def api_rain_settings(request: web.Request) -> web.Response:
    await require_auth(request)
    body = await request.json()
    cur = request.app["rain"].settings()
    if "enabled" in body:
        cur["enabled"] = bool(body["enabled"])
    if body.get("level") in ("moderate", "heavy"):
        cur["level"] = body["level"]
    if "announce" in body:
        cur["announce"] = bool(body["announce"])
    if body.get("reopen") in ("sun", "window"):
        cur["reopen"] = body["reopen"]
    for k in ("reopen_from", "reopen_to"):
        if k in body:
            if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(body[k])):
                raise web.HTTPBadRequest(text="hora inválida (HH:MM)")
            cur[k] = body[k]
    request.app["state"]["rain"] = cur
    save_state(request.app["state"])
    log.info("Automação de chuva: %s", cur)
    return web.json_response(request.app["rain"].public())


async def api_music_lights(request: web.Request) -> web.Response:
    """Luzes com a música. Corpo: {enabled?, lights?: [light.*], mode?, sens?: 0-99}."""
    await require_auth(request)
    try:
        request.app["music_lights"].configure(await request.json())
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text=str(exc))
    return web.json_response(public_state(request.app))


async def api_music_lights_release(request: web.Request) -> web.Response:
    """Alguém escolheu outra cor à mão: essas luzes deixam de seguir a música. Corpo: {entity_ids}."""
    await require_auth(request)
    body = await request.json()
    request.app["music_lights"].release([str(e) for e in body.get("entity_ids") or []])
    return web.json_response(public_state(request.app))


async def api_cinema(request: web.Request) -> web.Response:
    """Liga ou desliga o modo cinema {on}, ou o automático com o Plex {auto}."""
    await require_auth(request)
    body = await request.json()
    try:
        if "auto" in body:
            request.app["cinema"].set_auto(bool(body["auto"]))
        if "on" in body:
            await request.app["cinema"].set(bool(body["on"]))
    except ValueError as exc:
        raise web.HTTPConflict(text=str(exc))
    except Exception as exc:
        log.warning("Modo cinema: %s", exc)
        raise web.HTTPBadGateway(text="O Home Assistant não aceitou o pedido")
    return web.json_response(public_state(request.app))


async def api_tv_favorites(request: web.Request) -> web.Response:
    """Fontes favoritas da televisão. Corpo: {sources: [nome, ...]}."""
    await require_auth(request)
    sources = (await request.json()).get("sources")
    if not isinstance(sources, list) or len(sources) > 60 or not all(isinstance(s, str) and 0 < len(s) <= 80 for s in sources):
        raise web.HTTPBadRequest(text="sources: lista de nomes")
    request.app["state"]["tv_favorites"] = list(dict.fromkeys(sources))
    save_state(request.app["state"])
    return web.json_response(public_state(request.app))


async def on_cleanup(app: web.Application) -> None:
    app["timer_task"].cancel()
    app["tapo_task"].cancel()
    app["rain_task"].cancel()
    app["lights_task"].cancel()
    app["music_task"].cancel()
    app["tv_task"].cancel()
    app["music_lights_task"].cancel()
    app["cinema_task"].cancel()
    await app["api"].close()
    await app["session"].close()


async def no_cache_static(request: web.Request, response: web.StreamResponse) -> None:
    """Os ficheiros da app (app.js, styles.css...) são sempre conferidos com o servidor (304 se iguais).
    Sem isto o navegador guardava-os por heurística e uma versão nova só aparecia dias depois."""
    if request.path.startswith("/_casa/") and not request.path.startswith("/_casa/api/"):
        response.headers["Cache-Control"] = "no-cache"


def make_app() -> web.Application:
    app = web.Application(client_max_size=50 * 1024 * 1024)
    app.on_response_prepare.append(no_cache_static)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    app.router.add_get("/", index)
    app.router.add_get("/_casa/app.js", app_js)
    app.router.add_get("/_casa/api/state", api_get)
    app.router.add_post("/_casa/api/locks", api_lock)
    app.router.add_post("/_casa/api/as-light", api_as_light)
    app.router.add_post("/_casa/api/critical", api_critical)
    app.router.add_get("/_casa/api/rain", api_rain)
    app.router.add_get("/_casa/api/energy", api_energy)
    app.router.add_get("/_casa/api/music", api_music)
    app.router.add_get("/_casa/api/music/search", api_music_search)
    app.router.add_get("/_casa/api/tv-youtube", api_tv_youtube)
    app.router.add_post("/_casa/api/tv-youtube/{action:link|unlink|cmd}", api_tv_youtube_do)
    app.router.add_get("/_casa/api/music/refusal", api_music_refusal)
    app.router.add_post("/_casa/api/music/{action:play|add|next|remove|move|clear}", api_music_do)
    app.router.add_post("/_casa/api/rain-settings", api_rain_settings)
    app.router.add_post("/_casa/api/timers", api_timer_add)
    app.router.add_post("/_casa/api/cinema", api_cinema)
    app.router.add_post("/_casa/api/tv-favorites", api_tv_favorites)
    app.router.add_post("/_casa/api/music-lights", api_music_lights)
    app.router.add_post("/_casa/api/music-lights/release", api_music_lights_release)
    app.router.add_delete("/_casa/api/timers/{tid}", api_timer_delete)
    app.router.add_static("/_casa/", STATIC, append_version=False)
    app.router.add_route("*", "/{tail:.*}", proxy)
    return app


def already_running() -> bool:
    """A tarefa agendada tenta arrancar de 15 em 15 min: se a porta já está ocupada, sai em silêncio."""
    import socket
    with socket.socket() as s:
        s.settimeout(1)
        return s.connect_ex(("127.0.0.1", PORT)) == 0


if __name__ == "__main__":
    if already_running():
        sys.exit(0)
    log.info("Casa a servir em http://0.0.0.0:%d (Home Assistant: %s)", PORT, HA_URL)
    web.run_app(make_app(), host="0.0.0.0", port=PORT, print=None, access_log=None)
