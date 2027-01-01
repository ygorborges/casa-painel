"""Música na TV pela app do YouTube, com a mesma folha e a mesma fila dos Echo.

- Procurar: a música vem do catálogo do Deezer (music.py); aqui escolhe-se o vídeo do YouTube que
  melhor corresponde (título, artista e duração), lendo só a página pública de resultados.
- Tocar: com a app ligada ao painel, o pedido vai direto para ela. Sem ligação, ou com a TV noutra
  app, a integração VIDAA do Home Assistant abre o YouTube já no vídeo.
- Controlar: é a ligação que o telemóvel usa para comandar o YouTube da TV ("ligar com código da TV").
  Diz o que está a tocar e aceita pausa, seguinte e anterior. Não é uma API oficial: pode mudar.

A TV entra em `Music.players` como mais um leitor (ENTITY), por isso a fila e as mais pedidas são as
de sempre. Saem para o YouTube o texto pesquisado e os comandos; a chave da TV fica em data/.
"""
import asyncio
import codecs
import json
import logging
import os
import re
import secrets
import time
from datetime import datetime, timezone

from aiohttp import ClientSession, ClientTimeout, DummyCookieJar

from music import _plain, main_artist, song_key, title_key

log = logging.getLogger("casa")

ENTITY = "media_player.painel_youtube_tv"     # só existe no painel, não no Home Assistant
YOUTUBE = "https://www.youtube.com"
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
INITIAL_DATA = re.compile(r"ytInitialData\s*=\s*")
MAX_VIDEOS = 400
FEATURES = 1 | 16 | 32 | 16384                # pausa, anterior, seguinte, tocar
OFF = ("off", "standby", "unavailable", "unknown", None)


# ---------- escolher o vídeo ----------

def seconds(text: str) -> int:
    total = 0
    for part in (text or "").split(":"):
        if not part.strip().isdigit():
            return 0
        total = total * 60 + int(part)
    return total


def parse_videos(page: str) -> list[dict]:
    """Os vídeos da página de resultados, pela ordem do YouTube."""
    match = INITIAL_DATA.search(page)
    if not match:
        raise RuntimeError("o YouTube não devolveu resultados")
    data, _ = json.JSONDecoder().raw_decode(page, match.end())
    out, seen, stack = [], set(), [data.get("contents") or {}]
    while stack:
        node = stack.pop()
        if isinstance(node, list):
            stack.extend(reversed(node))
        elif isinstance(node, dict):
            v = node.get("videoRenderer")
            vid = v.get("videoId", "") if isinstance(v, dict) else ""
            if VIDEO_ID.fullmatch(vid) and vid not in seen:
                seen.add(vid)
                out.append({"id": vid,
                            "title": "".join(r.get("text", "") for r in (v.get("title") or {}).get("runs") or []),
                            "channel": "".join(r.get("text", "") for r in (v.get("ownerText") or {}).get("runs") or []),
                            "duration": seconds((v.get("lengthText") or {}).get("simpleText", ""))})
            stack.extend(reversed(list(node.values())))
    return out


# Versões que ninguém pediu, a não ser que o título da música também o diga.
OTHER_VERSION = re.compile(r"\b(live|ao vivo|en vivo|cover|karaoke|instrumental|reaction|react|remix|slowed|sped up|"
                           r"nightcore|8d|432 ?hz|choreography|dance practice|bass boosted|tutorial|acoustic|acustico|1 hour|1 hora|mashup|parody|parodia|teaser|trailer)\b")


def score(video: dict, song: dict, place: int) -> float:
    title, channel = _plain(video["title"]), _plain(re.sub(r"vevo$", "", video["channel"], flags=re.I))
    artist, wanted = _plain(main_artist(song["artist"])), title_key(song["title"])
    points = -0.4 * place
    points += 4 if f" {wanted} " in f" {title} " else -3
    if artist:
        same = artist in channel or artist.replace(" ", "") in channel.replace(" ", "")
        points += 3 if same else 1.5 if artist in title else -3
    if song.get("duration") and video["duration"]:
        off = abs(video["duration"] - song["duration"])
        points += 4 if off <= 3 else 2 if off <= 12 else 0 if off <= 45 else -4
    elif not video["duration"]:
        points -= 4                                  # transmissão em direto
    asked = _plain(song["title"])
    points -= 5 * len({w for w in OTHER_VERSION.findall(title) if w not in asked})
    if "official audio" in title or video["channel"].endswith("- Topic"):
        points += 1                                  # só o áudio: sem introduções de videoclipe
    return points


def best_video(videos: list[dict], song: dict) -> dict:
    if not videos:
        raise ValueError("Não encontrei esta música no YouTube.")
    return max(enumerate(videos[:12]), key=lambda x: score(x[1], song, x[0]))[1]


# ---------- ligação à app da TV ----------

class Gone(Exception):
    """A sessão com a TV acabou (app fechada, chave expirada…): é preciso começar outra."""


class Chunks:
    """O YouTube responde aos bocados: '<tamanho>\\n<lista JSON>' repetido, cortado em qualquer sítio."""

    def __init__(self):
        self.text, self.dec, self.json = "", codecs.getincrementaldecoder("utf-8")(), json.JSONDecoder()

    def feed(self, data: bytes) -> list:
        self.text += self.dec.decode(data)
        out = []
        while True:
            head = re.match(r"\s*\d+\n", self.text)
            if not head:
                return out
            try:
                rows, end = self.json.raw_decode(self.text, head.end())
            except json.JSONDecodeError:
                if len(self.text) > 2_000_000:
                    raise Gone("resposta ilegível")
                return out                           # ainda falta uma parte
            self.text = self.text[end:]
            out.extend(rows)


class Lounge:
    """Uma sessão de comando remoto com a app do YouTube."""

    def __init__(self, http: ClientSession, screen_id: str, device_id: str, base: str = YOUTUBE):
        self.http, self.screen_id, self.device_id, self.url = http, screen_id, device_id, base + "/api/lounge"
        self.token = self.sid = self.gsession = ""
        self.last, self.rid, self.ofs = 0, 1, 0

    async def _post(self, path: str, data: dict, params: dict | None = None) -> str:
        async with self.http.post(self.url + path, data=data, params=params, timeout=ClientTimeout(total=15)) as r:
            text = await r.text()
            if r.status in (400, 401, 403, 404, 410):
                raise Gone(f"HTTP {r.status}")
            r.raise_for_status()
            return text

    async def pair(self, code: str) -> dict:
        """Troca o código que a TV mostra pela chave permanente dela."""
        return json.loads(await self._post("/pairing/get_screen", {"pairing_code": code}))["screen"]

    def _who(self) -> dict:
        return {"device": "REMOTE_CONTROL", "app": "web", "id": self.device_id, "name": "Casa", "mdx-version": "3",
                "capabilities": "que,dsdtr,atp", "loungeIdToken": self.token}

    def _session(self) -> dict:
        return {**self._who(), "VER": "8", "CVER": "1", "SID": self.sid, "gsessionid": self.gsession,
                "AID": str(self.last), "auth_failure_option": "send_error"}

    async def connect(self) -> list:
        screens = json.loads(await self._post("/pairing/get_lounge_token_batch", {"screen_ids": self.screen_id})).get("screens")
        if not screens or not screens[0].get("loungeToken"):
            raise Gone("o YouTube não reconheceu a TV")
        self.token, self.last, self.rid, self.ofs = screens[0]["loungeToken"], 0, 1, 0
        text = await self._post("/bc/bind", {**self._who(), "count": "0"},
                                {"RID": "1", "VER": "8", "CVER": "1", "auth_failure_option": "send_error"})
        events = self._read(Chunks().feed(text.encode()))
        if not self.sid or not self.gsession:
            raise Gone("sem sessão")
        return events

    def _read(self, rows: list) -> list:
        out = []
        for number, event in rows:
            self.last = max(self.last, number)
            if event[0] == "c":
                self.sid = event[1]
            elif event[0] == "S":
                self.gsession = event[1]
            else:
                out.append((event[0], event[1] if len(event) > 1 and isinstance(event[1], dict) else {}))
        return out

    async def listen(self):
        """Eventos até o YouTube fechar esta resposta (volta-se a chamar, na mesma sessão)."""
        async with self.http.get(self.url + "/bc/bind", params={**self._session(), "RID": "rpc", "CI": "0", "TYPE": "xmlhttp"},
                                 timeout=ClientTimeout(total=None, sock_connect=10, sock_read=90)) as r:
            if r.status != 200:
                raise Gone(f"HTTP {r.status}")
            chunks = Chunks()
            async for data in r.content.iter_any():
                for event in self._read(chunks.feed(data)):
                    yield event

    async def command(self, name: str, **args) -> None:
        self.rid += 1
        ofs, self.ofs = self.ofs, self.ofs + 1
        await self._post("/bc/bind", {"count": "1", "ofs": str(ofs), "req0__sc": name,
                                      **{f"req0_{k}": str(v) for k, v in args.items()}},
                         {**self._session(), "RID": str(self.rid)})


def has_screen(info: dict) -> bool:
    try:
        return any(d.get("type") == "LOUNGE_SCREEN" for d in json.loads(info.get("devices") or "[]"))
    except (TypeError, ValueError):
        return False


# ---------- a TV como leitor do painel ----------

AD, SKIPPED = "1081", "1082"                  # estados do YouTube: anúncio a passar, anúncio saltado


class TvYouTube:
    lead = 2.0            # segundos antes do fim a que se pede a seguinte (depois acerta-se sozinho)
    start_timeout = 45    # abrir a app do zero demora
    refused = "A fila parou: a TV não respondeu aos pedidos."

    def __init__(self, music, ha_url: str, token, path, base: str = YOUTUBE):
        self.music, self.ha_url, self.token, self.path, self.base = music, ha_url, token, path, base
        self.http: ClientSession | None = None
        self.data = self._load()
        self.tv, self.tv_state, self.tv_attrs = "", None, {}
        self.lounge: Lounge | None = None         # só enquanto a app da TV responde
        self.now: dict = {}                       # vídeo atual: id, title, artist, cover, music
        self.known: dict[str, dict] = {}          # vídeo -> música pedida aqui, ou o nome do vídeo
        self.asked = ""                           # último vídeo pedido por aqui
        self.code, self.pos, self.pos_at, self.duration, self.ad = "", 0.0, time.time(), 0.0, False
        self.state, self.attrs, self.since = "idle", {}, time.time()
        self.try_until = 0.0                      # acabámos de abrir a app: insistir na ligação
        self.wake, self.stop, self.changed, self.rev = asyncio.Event(), asyncio.Event(), asyncio.Event(), 1

    # ----- ficheiro -----

    def _load(self) -> dict:
        base = {"screen_id": "", "device_id": "casa-" + secrets.token_hex(8), "videos": {}}
        try:
            return {**base, **json.loads(self.path.read_text(encoding="utf-8"))}
        except FileNotFoundError:
            return base
        except Exception as exc:
            log.error("YouTube da TV: %s ilegível (%s)", self.path.name, exc)
            return base

    def save(self) -> None:
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, self.path)

    # ----- estado -----

    @property
    def linked(self) -> bool:
        return bool(self.data["screen_id"])

    @property
    def tv_on(self) -> bool:
        return bool(self.tv) and self.tv_state not in OFF

    def _in_app(self) -> bool:
        return "youtube" in f"{self.tv_attrs.get('app_name')} {self.tv_attrs.get('source')}".casefold()

    def _wanted(self) -> bool:
        return self.linked and self.tv_on and (self._in_app() or time.time() < self.try_until)

    def on_tv(self, entity: str, state: str, attrs: dict) -> None:
        """Estado da TV no Home Assistant (ligada? em que app?)."""
        before = (self.tv, self.tv_on, self._in_app())
        self.tv, self.tv_state, self.tv_attrs = entity, state, attrs
        if before == (self.tv, self.tv_on, self._in_app()):
            return
        if self._wanted():
            self.wake.set()
        else:
            self.stop.set()
        self._bump()

    def _bump(self) -> None:
        self.rev += 1
        self.changed.set()
        self.changed = asyncio.Event()

    def _publish(self) -> None:
        """Passa o estado ao painel e à fila, no mesmo formato dos leitores do Home Assistant."""
        now = time.time()
        if not self.now or not self.lounge or self.code in ("-1", ""):
            state, attrs = "idle", {}
        else:
            state = "paused" if self.ad or self.code in ("2", "5") else "idle" if self.code == "0" and self._over() else "playing"
            attrs = {"media_title": self.now["title"], "media_artist": self.now["artist"], "media_duration": round(self.duration),
                     "media_position": round(self.pos, 1), "media_position_updated_at": datetime.now(timezone.utc).isoformat(),
                     "entity_picture": self.now["cover"], "supported_features": FEATURES,
                     "ad": self.ad, "music": self.now["music"], "asked": self.now["id"] == self.asked}
        if state != self.state or attrs.get("media_title") != self.attrs.get("media_title"):
            self.since = now
        self.state, self.attrs = state, attrs
        self.music.on_player(ENTITY, now, state, attrs)
        self._bump()

    def _advance(self) -> None:
        """A TV só diz a posição quando algo muda: antes de publicar, conta o tempo que tocou desde então."""
        now = time.time()
        if self.state == "playing":
            self.pos += now - self.pos_at
        self.pos_at = now

    def _over(self) -> bool:
        return bool(self.duration) and self.pos >= self.duration - 3

    def public(self) -> dict:
        tv = self.tv_attrs.get("friendly_name") or "TV"
        return {"rev": self.rev, "entity": ENTITY, "tv": self.tv, "tv_on": self.tv_on, "linked": self.linked,
                "online": bool(self.lounge), "now": time.time(),
                "state": {"state": self.state, "lc": self.since, "attributes": {**self.attrs, "friendly_name": f"{tv} (YouTube)"}}}

    async def wait_change(self, rev: int, timeout: float = 25) -> dict:
        if rev == self.rev:
            try:
                await asyncio.wait_for(self.changed.wait(), timeout)
            except asyncio.TimeoutError:
                pass
        return self.public()

    # ----- o que a app da TV conta -----

    async def _on_event(self, name: str, a: dict) -> None:
        if name == "loungeScreenDisconnected":
            raise Gone("a app do YouTube fechou")
        if name == "loungeStatus" and not has_screen(a):
            raise Gone("a app do YouTube não está aberta")
        if name in ("onAdStateChange", "adPlaying"):
            state = str(a.get("adState", "1"))
            if state in ("0", SKIPPED):
                if number(a.get("currentTime"), 1.0) > 0:      # o 0 também aparece aos 0 s, quando ele começa
                    await self._ad_over()
            elif state != "-1" and not self.ad:
                self._advance()
                self.ad = True
                self._publish()
            return
        if name not in ("nowPlaying", "onStateChange"):
            return
        vid = a.get("videoId")
        if name == "nowPlaying" and not vid:         # nada a tocar (menu do YouTube)
            self.now, self.code, self.ad = {}, "", False
            self._publish()
            return
        self._advance()
        if vid:
            if vid != self.now.get("id"):
                self.pos = self.duration = 0.0
            self.now = {"id": vid, **await self._describe(vid)}
        code = str(a.get("state") or self.code)
        if code == SKIPPED:
            await self._ad_over()
            return
        self.ad = code == AD
        if not self.ad:
            self.code = code
            if code != "-1":                         # ainda a carregar: os números podem ser os do anúncio
                self.pos = number(a.get("currentTime"), self.pos)
                self.duration = number(a.get("duration"), self.duration) or self.duration
        elif not self.code or vid:
            self.code = "2"
        self._publish()

    async def _ad_over(self) -> None:
        """Acabou o anúncio. A TV pode não dizer mais nada, por isso pergunta-se onde vai a música."""
        if not self.ad:
            return
        self._advance()
        self.ad = False
        self._publish()
        await self.lounge.command("getNowPlaying")

    async def _describe(self, vid: str) -> dict:
        """Nome do vídeo: a música que se pediu aqui, ou o que o YouTube diz dele."""
        if vid not in self.known:
            info = {"title": "Vídeo do YouTube", "artist": "", "cover": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg", "music": False}
            try:
                async with self.http.get(self.base + "/oembed", params={"url": f"https://www.youtube.com/watch?v={vid}", "format": "json"},
                                         timeout=ClientTimeout(total=6)) as r:
                    r.raise_for_status()
                    raw = await r.json(content_type=None)
                info["title"] = str(raw.get("title") or info["title"])[:200]
                author = str(raw.get("author_name") or "")
                info["artist"] = re.sub(r"( - Topic|VEVO)$", "", author)[:100]
                info["music"] = info["artist"] != author[:100]      # canais oficiais de música
            except Exception as exc:
                log.info("YouTube da TV: sem o nome do vídeo (%s)", exc or type(exc).__name__)
                return info                          # não fica guardado: tenta outra vez da próxima
            self.known[vid] = info
        return self.known[vid]

    # ----- ligação -----

    async def run(self) -> None:
        delay, told = 2, ""
        async with ClientSession(cookie_jar=DummyCookieJar(), timeout=ClientTimeout(total=15)) as self.http:
            while True:
                self.wake.clear()
                if not self._wanted():
                    delay = 2
                    # `try_until` passa sozinho, sem ninguém avisar; de resto, espera pela TV.
                    await self.wake.wait()
                    continue
                self.stop.clear()
                started = time.time()
                task, stop = asyncio.create_task(self._talk()), asyncio.create_task(self.stop.wait())
                try:
                    await asyncio.wait({task, stop}, return_when=asyncio.FIRST_COMPLETED)
                    if task.done():
                        why = task.exception() or "fechou"
                        if str(why) != told:
                            told = str(why)
                            log.info("YouTube da TV: sem ligação (%s)", why or type(why).__name__)
                finally:
                    for t in (task, stop):
                        t.cancel()
                    await asyncio.gather(task, stop, return_exceptions=True)
                    self._drop()
                if time.time() - started > 60:
                    delay, told = 2, ""
                try:
                    await asyncio.wait_for(self.wake.wait(), delay)
                    delay = 2
                except asyncio.TimeoutError:
                    delay = min(delay * 2, 15 if time.time() < self.try_until else 60)

    async def _talk(self) -> None:
        lounge = Lounge(self.http, self.data["screen_id"], self.data["device_id"], self.base)
        events = await lounge.connect()
        if not any(n == "loungeStatus" and has_screen(a) for n, a in events):
            raise Gone("a app do YouTube não está aberta")
        self.lounge = lounge
        self.try_until = 0.0                          # daqui em diante vale a app que a TV diz ter aberta
        log.info("YouTube da TV: ligado")
        for name, a in events:
            await self._on_event(name, a)
        await lounge.command("getNowPlaying")
        self._bump()
        while True:
            async for name, a in lounge.listen():
                await self._on_event(name, a)

    def _drop(self) -> None:
        was = self.lounge
        self.lounge, self.now, self.code, self.ad = None, {}, "", False
        if was or self.state != "idle":
            self._publish()

    async def link(self, code: str) -> None:
        digits = re.sub(r"\D", "", code)
        if len(digits) != 12:
            raise ValueError("O código da TV tem 12 algarismos.")
        try:
            screen = await Lounge(self.http, "", self.data["device_id"], self.base).pair(digits)
        except Gone:
            raise ValueError("O YouTube não reconheceu o código. Os códigos duram poucos minutos: gera outro na TV.")
        self.data["screen_id"] = screen["screenId"]
        self.save()
        log.info("YouTube da TV: emparelhado")
        self.try_until = time.time() + 60             # o código acabou de sair da app: está aberta
        self.stop.set()
        self.wake.set()
        self._bump()

    def unlink(self) -> None:
        self.data["screen_id"] = ""
        self.save()
        self.stop.set()
        self._bump()

    # ----- comandos -----

    async def _videos(self, query: str) -> list[dict]:
        # SOCS=CAI: recusa os cookies opcionais; sem isto, na UE, vem a página do consentimento.
        async with self.http.get(self.base + "/results", params={"search_query": query},
                                 headers={"User-Agent": "Mozilla/5.0", "Accept-Language": "pt-PT,pt;q=0.9", "Cookie": "SOCS=CAI"}) as r:
            r.raise_for_status()
            page = await r.text()
        return await asyncio.to_thread(parse_videos, page)

    async def _find(self, song: dict) -> str:
        key = song_key(song["title"], song["artist"])
        vid = self.data["videos"].get(key)
        if not vid:
            vid = best_video(await self._videos(f"{song['title']} {main_artist(song['artist'])}"), song)["id"]
            self.data["videos"][key] = vid
            for old in list(self.data["videos"])[:-MAX_VIDEOS]:
                del self.data["videos"][old]
            self.save()
        self.known[vid] = {"title": song["title"], "artist": song["artist"], "music": True,
                           "cover": song.get("cover") or f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg"}
        return vid

    async def send(self, song: dict | None, text: str = "") -> None:
        """Toca já uma música do catálogo, ou o primeiro resultado do texto."""
        if not self.tv_on:
            raise ValueError("Liga a TV antes de pedir música.")
        if song:
            vid = await self._find(song)
        else:
            videos = await self._videos(text)
            if not videos:
                raise ValueError("Não encontrei nada no YouTube com esse nome.")
            vid = videos[0]["id"]
        self.asked = vid
        if self.lounge and self._in_app():
            try:
                await self.lounge.command("setPlaylist", videoId=vid)
                return
            except Exception as exc:
                log.info("YouTube da TV: pedido direto falhou (%s); a abrir pela TV", exc or type(exc).__name__)
        async with self.music.session.post(self.ha_url + "/api/services/vidaa/launch_app",
                                           headers={"Authorization": f"Bearer {self.token() or ''}"},
                                           json={"entity_id": self.tv, "app": "YouTube", "url": f"https://www.youtube.com/watch?v={vid}"},
                                           timeout=ClientTimeout(total=15)) as r:
            if r.status >= 400:
                raise RuntimeError(f"HTTP {r.status}")
        self.try_until = time.time() + 90
        self.wake.set()

    def check_queue(self) -> None:
        if not self.linked:
            raise ValueError("Para usar a fila, liga primeiro o YouTube da TV ao painel.")
        if not self.tv_on:
            raise ValueError("Liga a TV antes de pedir música.")

    async def control(self, cmd: str) -> None:
        name = {"play": "play", "pause": "pause", "next": "next", "prev": "previous"}.get(cmd)
        if not name:
            raise ValueError("comando inválido")
        if not self.lounge:
            raise ValueError("O YouTube da TV não está ligado ao painel neste momento.")
        await self.lounge.command(name)


def number(value, default: float) -> float:
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return default
