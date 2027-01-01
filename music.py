"""Música na Alexa e na TV: busca, ranking das mais pedidas e fila.

- Busca: catálogo público do Deezer (sem conta nem chave), só para o título, o artista e a capa.
- Pedidos: quem toca é a Alexa, no serviço de música predefinido da conta, com um comando de texto.
- Ranking: conta uma música quando foi pedida (por voz ou pelo painel) e começou mesmo a tocar. As
  que a rádio ou uma playlist escolhem sozinhas não contam. Os pedidos por voz vêm da entidade
  "Evento de voz" do Echo.
- Fila: a integração não dá acesso à fila da Alexa, por isso vive aqui. O servidor segue a posição
  da música e pede a seguinte um pouco antes de a atual acabar.
- TV: entra como mais um leitor (`attach`); quem fala com ela é o tv_youtube.py.

Só saem para o Deezer o texto pesquisado e o título e artista das músicas pedidas (para a capa).
"""
import asyncio
import json
import logging
import os
import re
import secrets
import time
import unicodedata
from collections import Counter, deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from aiohttp import ClientTimeout, WSMsgType

log = logging.getLogger("casa")

DEEZER = "https://api.deezer.com/search"


async def search(session, query: str, limit: int = 20) -> list[dict]:
    async with session.get(DEEZER, params={"q": query, "limit": str(limit)},
                           headers={"User-Agent": "casa-painel"}, timeout=ClientTimeout(total=8)) as r:
        r.raise_for_status()
        raw = await r.json(content_type=None)
    if raw.get("error"):
        raise RuntimeError(raw["error"].get("message") or "erro do Deezer")
    out, seen = [], set()
    for t in raw.get("data") or []:
        artist, album = t.get("artist") or {}, t.get("album") or {}
        title = t.get("title") or ""
        key = (title.lower(), (artist.get("name") or "").lower())
        if not title or key in seen:  # a mesma música aparece em vários álbuns
            continue
        seen.add(key)
        out.append({"title": title, "artist": artist.get("name") or "", "album": album.get("title") or "",
                    "cover": album.get("cover_medium") or "", "duration": t.get("duration") or 0})
    return out


_ANSI = re.compile(r"\x1b\[[0-9;]*m")
_STAMP = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?[+-]\d\d:\d\d)")


def amazon_refusal(log_text: str, since: float) -> dict | None:
    """Procura no registo do HA um comando para a Alexa recusado pela Amazon depois de `since` (epoch).

    O send_text_command responde logo com sucesso; a recusa só aparece mais tarde no registo, como
    "[aioamazondevices] Failed to send batch" seguido do erro (ex.: "Too Many Requests").
    """
    lines = [_ANSI.sub("", l) for l in log_text.splitlines()]
    for i, line in enumerate(lines):
        if "[aioamazondevices] Failed to send batch" not in line:
            continue
        m = _STAMP.match(line)
        if not m or datetime.fromisoformat(m.group(1)).timestamp() < since:
            continue
        detail = ""
        for nxt in lines[i + 1:i + 40]:
            if _STAMP.match(nxt):
                break
            if nxt.strip() and not nxt[0].isspace() and not nxt.startswith("Traceback"):
                detail = nxt.split(": ", 1)[-1].strip()   # a última linha do traceback: "módulo.Erro: texto"
        return {"kind": "rate" if "Too Many Requests" in detail else "other", "detail": detail[:200]}
    return None


# ---------- nomes das músicas ----------

_BRACKETS = re.compile(r"\s*[(\[][^()\[\]]*[)\]]")
_FEAT = re.compile(r"\s*[(\[](feat|ft|with|com|part)\b[^)\]]*[)\]]", re.I)


def _plain(text: str) -> str:
    text = "".join(c for c in unicodedata.normalize("NFKD", text or "") if not unicodedata.combining(c))
    return " ".join(re.findall(r"\w+", text.casefold()))


def title_key(title: str) -> str:
    """'Deja Vu (feat. JAY-Z) [Homecoming Live]' -> 'deja vu': as versões contam como a mesma música."""
    return _plain(_BRACKETS.sub("", title or "")) or _plain(title)


def main_artist(artist: str) -> str:
    return re.split(r"\s*[,&;]\s*|\s+(?:feat|ft)\.?\s+", artist or "", maxsplit=1)[0].strip()


def song_key(title: str, artist: str) -> str:
    return f"{title_key(title)}|{_plain(main_artist(artist))}"


def spoken(song: dict) -> str:
    """O comando para a Alexa. 'Música (feat. Fulano)' e listas de artistas confundem o pedido."""
    title = _FEAT.sub("", song["title"]).strip() or song["title"]
    artist = main_artist(song.get("artist", ""))
    return f"toca a música {title} de {artist}" if artist else f"toca a música {title}"


# ---------- seguir um Echo ----------

@dataclass
class Track:
    title: str
    artist: str
    album: str
    duration: float
    start: float            # quando se viu começar (epoch)
    counted: bool = False   # já entrou no ranking
    natural: bool = False   # veio a seguir a outra que tocou até ao fim (rádio, álbum, playlist)
    stray: bool = False     # a TV pô-la sozinha (reprodução automática): ninguém a pediu aqui


TEXT_COMMAND = re.compile(r"toca a música (.+) de (.+)", re.I)
VOICE_LAG = 480       # o evento de um comando de texto chega até ~6 min depois; o de voz, quase logo
SPEECH_WINDOW = 25


class Player:
    """O que um Echo está a tocar e que músicas foram pedidas. Sem rede: também serve para o histórico."""

    def __init__(self, record):
        self.record = record                    # record(t, música, via)
        self.state = "idle"
        self.track: Track | None = None
        self.recent: deque[Track] = deque(maxlen=8)
        self.pos, self.pos_at, self.pos_stamp = 0.0, 0.0, None
        self.ended_at = 0.0                     # quando parou depois de tocar até ao fim (0 = não foi o caso)
        self.last_playing = 0.0
        self.ad = False                         # em pausa por causa de um anúncio (só na TV)
        self.asked: list[tuple[float, dict, str]] = []     # pedidos do painel à espera de começar
        self.voice: tuple[float, dict] | None = None       # pedido por voz à espera de começar

    def elapsed(self, now: float) -> float:
        return self.pos + (max(0.0, now - self.pos_at) if self.state == "playing" else 0.0)

    def remaining(self, now: float) -> float | None:
        if self.state != "playing" or not self.track or not self.track.duration:
            return None
        return self.track.duration - self.elapsed(now)

    def busy(self, now: float) -> bool:
        """A tocar, com um anúncio pelo meio, ou em pausa há pouco (ainda pode ser retomada)."""
        return self.state == "playing" or self.ad or (self.state == "paused" and now - self.last_playing < 600)

    def on_state(self, now: float, state: str, a: dict, live: bool = True) -> Track | None:
        """Novo estado do media_player. Devolve a música, se começou uma agora."""
        before, old = self.state, self.track
        played = self.elapsed(now)
        # Um anúncio nos últimos segundos põe a música em pausa: também conta como ter chegado ao fim.
        finished = bool(old and old.duration and (before == "playing" or self.ad)
                        and played >= max(old.duration - 8, old.duration / 2))
        if before == "playing" or self.ad:
            self.last_playing = now
        self.ad = bool(a.get("ad"))

        title, artist = a.get("media_title") or "", a.get("media_artist") or ""
        stamp, pos = a.get("media_position_updated_at"), a.get("media_position")
        new_pos = None
        if isinstance(pos, (int, float)) and stamp and stamp != self.pos_stamp:
            # Ao vivo conta desde agora (não depende de o relógio do HA estar certo com o deste PC).
            new_pos, self.pos_stamp = float(pos), stamp
            at = now if live else datetime.fromisoformat(stamp).timestamp()

        fresh = bool(title) and (
            not old or (title, artist) != (old.title, old.artist)
            or (state == "playing" and before not in ("playing", "paused"))
            or (state == "playing" and new_pos is not None and new_pos < 5 and played > 20))
        self.state = state
        if new_pos is not None:
            self.pos, self.pos_at = new_pos, at
        elif fresh:
            self.pos, self.pos_at = 0.0, now
        elif before == "playing" != state or state == "playing" != before:
            self.pos, self.pos_at = played, now
        if state == "playing":
            self.last_playing, self.ended_at = now, 0.0
        elif state != "paused" and finished:
            self.ended_at = now
        if not title:
            self.track = None
            return None
        duration = float(a.get("media_duration") or 0)
        if not fresh:
            # O primeiro aviso da TV vem sem duração (ou traz um anúncio); a certa só chega depois.
            old.duration = duration or old.duration
            return None

        natural = finished or bool(self.ended_at and now - self.ended_at < 3)
        track = Track(title, artist, a.get("media_album_name") or "", duration, now, natural=natural,
                      stray=natural and a.get("asked") is False)
        self.track = track
        self.recent.append(track)
        self._match_asked(track, now)
        if self.voice and not track.counted and now - self.voice[0] <= SPEECH_WINDOW:
            self._match_voice(*self.voice, [track])
        return track

    # ----- que músicas foram pedidas -----

    def ask(self, now: float, song: dict, via: str) -> None:
        self.asked.append((now, song, via))

    def _count(self, track: Track, song: dict, via: str) -> None:
        track.counted = True
        self.record(track.start, {**song, "duration": song.get("duration") or track.duration}, via)

    def _match_asked(self, track: Track, now: float) -> None:
        self.asked = [x for x in self.asked if now - x[0] < 60]
        for same in (lambda s: title_key(s["title"]) == title_key(track.title),
                     lambda s: _plain(main_artist(s["artist"])) == _plain(main_artist(track.artist))):
            for x in self.asked:
                if same(x[1]):
                    self.asked.remove(x)
                    self._count(track, x[1], x[2])
                    return

    def on_voice(self, now: float, a: dict) -> None:
        if a.get("intent") != "PlayMusicIntent":
            return
        text_only = not a.get("voice_reply")    # comandos de texto (os do painel) não têm resposta falada
        since = now - (VOICE_LAG if text_only else SPEECH_WINDOW)
        if not self._match_voice(now, a, [t for t in reversed(self.recent) if t.start >= since]):
            self.voice = (now, a)

    def _match_voice(self, now: float, a: dict, tracks: list[Track]) -> bool:
        said, reply = a.get("voice_command") or "", a.get("voice_reply") or ""
        by_text = None if reply else TEXT_COMMAND.fullmatch(said.strip())
        if by_text:
            song = {"title": by_text[1], "artist": by_text[2]}
            hits = [t for t in tracks if title_key(t.title) == title_key(song["title"])] or \
                   [t for t in tracks if _plain(main_artist(t.artist)) == _plain(main_artist(song["artist"]))]
        else:
            # "Bumbum de Ouro de Gloria Groove na conta de…" é uma música; "Chill lo-fi na conta de…"
            # é uma playlist: só conta se a resposta (ou o pedido) disser o título do que começou a tocar.
            song = None
            heard = f" {_plain(_BRACKETS.sub('', reply) or said)} "
            hits = [t for t in tracks if title_key(t.title)
                    and (heard.startswith(f" {title_key(t.title)} ") if reply else f" {title_key(t.title)} " in heard)]
        if not hits:
            return False
        if not hits[0].counted:
            t = hits[0]
            self._count(t, song or {"title": t.title, "artist": t.artist}, "painel" if by_text else "voz")
        self.voice = None
        return True


# ---------- ligação ao Home Assistant, ranking e fila ----------

LEAD_START, LEAD_MIN, LEAD_MAX = 3.0, 0.5, 8.0   # segundos antes do fim a que se pede a música seguinte
START_TIMEOUT = 25       # sem começar ao fim disto, o pedido falhou
AD_TIME = 90             # na TV, com um anúncio a passar, espera-se mais isto
SETTLE = 4               # a TV diz "parada" por instantes entre a música e o anúncio
IDLE_OFF = 30 * 60       # sem música há mais do que isto, a fila deixa de avançar sozinha
MAX_QUEUE = 50
TV_PLATFORMS = ("vidaa", "hisense_tv")
HISTORY_DAYS = 10        # o que o Home Assistant guarda por defeito


def clean_song(raw) -> dict:
    if not isinstance(raw, dict) or not str(raw.get("title") or "").strip():
        raise ValueError("falta o título da música")
    cover = str(raw.get("cover") or "")
    try:
        duration = max(0, min(36000, int(raw.get("duration") or 0)))
    except (TypeError, ValueError):
        duration = 0
    return {"title": str(raw["title"]).strip()[:200], "artist": str(raw.get("artist") or "").strip()[:200],
            "cover": cover[:300] if cover.startswith("https://") else "", "duration": duration}


class Music:
    def __init__(self, session, ha_url: str, token, path):
        self.session, self.ha_url, self.token, self.path = session, ha_url, token, path
        self.players: dict[str, Player] = {}
        self.devices: dict[str, str] = {}        # media_player -> device_id
        self.voice_of: dict[str, str] = {}       # evento de voz -> media_player
        self.remotes: dict[str, object] = {}     # leitores que não são da Alexa (a TV)
        self.tv = ""                             # media_player da TV no Home Assistant
        self.inflight: dict[str, dict] = {}      # pedido da fila à espera de começar a tocar
        self.asking: dict[str, float] = {}       # pedido direto ("tocar agora") que ainda não começou
        self.start_now: set[str] = set()
        self.wait_until: dict[str, float] = {}
        self.notices: dict[str, dict] = {}
        self.tasks: set[asyncio.Task] = set()
        self.since = time.time()
        self.data = self._load()

    # ----- ficheiro -----

    def _load(self) -> dict:
        base = {"songs": {}, "requests": [], "queues": {}, "lead": LEAD_START, "leads": {}, "imported": False}
        try:
            return {**base, **json.loads(self.path.read_text(encoding="utf-8"))}
        except FileNotFoundError:
            return base
        except Exception as exc:
            log.error("Música: %s ilegível (%s); guardado como .estragado", self.path.name, exc)
            os.replace(self.path, self.path.with_suffix(".estragado"))
            return base

    def save(self) -> None:
        self.path.parent.mkdir(exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, self.path)

    # ----- ranking -----

    def record(self, t: float, song: dict, via: str) -> None:
        key = song_key(song["title"], song["artist"])
        known = self.data["songs"].get(key)
        if not known or (song.get("cover") and not known.get("cover")):
            self.data["songs"][key] = {"title": song["title"], "artist": main_artist(song["artist"]) if via == "voz" else song["artist"],
                                       "cover": song.get("cover", ""), "duration": round(song.get("duration") or 0)}
        self.data["requests"].append([round(t), key, via])
        self.save()
        log.info("Música pedida (%s): %s, de %s", via, song["title"], song["artist"])
        if not self.data["songs"][key]["cover"]:
            self._spawn(self._find_cover(key))

    def top(self, days: int | None, limit: int = 30) -> list[dict]:
        since = time.time() - days * 86400 if days else 0
        count, last = Counter(), {}
        for t, key, _via in self.data["requests"]:
            if t >= since:
                count[key] += 1
                last[key] = max(t, last.get(key, 0))
        order = sorted(count, key=lambda k: (-count[k], -last[k]))[:limit]
        return [{**self.data["songs"][k], "count": count[k], "last": last[k]} for k in order if k in self.data["songs"]]

    async def _find_cover(self, key: str) -> None:
        """Capa (e nome certo) no catálogo do Deezer. Sem resultado certo fica sem capa."""
        song = self.data["songs"][key]
        if song.get("looked"):
            return
        title = _BRACKETS.sub("", song["title"]).strip() or song["title"]
        try:
            found = await search(self.session, f"{title} {main_artist(song['artist'])}", 10)
        except Exception as exc:
            log.info("Música: sem capa para %s (%s)", song["title"], exc)
            return
        song["looked"] = True
        for r in found:
            if song_key(r["title"], r["artist"]) == key:
                song.update(cover=r["cover"], artist=r["artist"], duration=song["duration"] or r["duration"])
                break
        self.save()

    def _spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    # ----- pedidos -----

    def attach(self, entity: str, remote) -> None:
        """Junta um leitor que não é da Alexa: precisa de send(), check_queue() e on_tv()."""
        self.players[entity], self.remotes[entity] = Player(self.record), remote

    def on_player(self, entity: str, now: float, state: str, attrs: dict) -> None:
        track = self.players[entity].on_state(now, state, attrs)
        if track:
            self.asking.pop(entity, None)
            self._started(entity, track, now)
            q = self.queue(entity)
            if track.stray and q["active"] and q["items"] and entity not in self.inflight:
                self._spawn(self.play_from_queue(entity, why="a TV passou sozinha a outro vídeo"))

    async def _send(self, entity: str, song: dict | None, text: str = "") -> None:
        if entity in self.remotes:
            await self.remotes[entity].send(song, text)
        else:
            await self.send_text(entity, spoken(song) if song else f"toca {text}")

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token() or ''}"}

    async def send_text(self, entity: str, text: str) -> None:
        async with self.session.post(f"{self.ha_url}/api/services/alexa_devices/send_text_command", headers=self._headers(),
                                     json={"device_id": self.devices[entity], "text_command": text},
                                     timeout=ClientTimeout(total=15)) as r:
            if r.status >= 400:
                raise RuntimeError(f"HTTP {r.status}")

    async def refusal(self, since: float) -> dict | None:
        async with self.session.get(f"{self.ha_url}/api/hassio/core/logs", params={"lines": "1500"},
                                    headers=self._headers(), timeout=ClientTimeout(total=10)) as r:
            r.raise_for_status()
            return amazon_refusal(await r.text(errors="replace"), since)

    async def play(self, entity: str, song: dict | None, text: str = "") -> None:
        """Toca já. Uma música do catálogo, ou texto livre ("toca …": artistas, álbuns, playlists)."""
        now = self.asking[entity] = time.time()
        if song:
            self.players[entity].ask(now, song, "painel")
        try:
            await self._send(entity, song, text)
        except BaseException:
            self.asking.pop(entity, None)
            raise

    # ----- fila -----

    def lead(self, entity: str) -> float:
        remote = self.remotes.get(entity)
        return self.data["leads"].get(entity, remote.lead) if remote else self.data["lead"]

    def _start_limit(self, entity: str) -> float:
        """Quanto se espera por uma música pedida. Na TV, um anúncio conta à parte."""
        remote = self.remotes.get(entity)
        return START_TIMEOUT if not remote else remote.start_timeout + (AD_TIME if self.players[entity].ad else 0)

    def _asking(self, entity: str, now: float) -> bool:
        return now - self.asking.get(entity, 0) < self._start_limit(entity)

    def queue(self, entity: str) -> dict:
        return self.data["queues"].setdefault(entity, {"items": [], "active": False})

    def add(self, entity: str, song: dict, top: bool = False) -> dict:
        q = self.queue(entity)
        if entity in self.remotes:
            self.remotes[entity].check_queue()
        if len(q["items"]) >= MAX_QUEUE:
            raise ValueError(f"a fila já tem {MAX_QUEUE} músicas")
        q["items"].insert(0 if top else len(q["items"]), {"id": secrets.token_hex(4), **song})
        place = 1 if top else len(q["items"])
        q["active"] = True
        self.notices.pop(entity, None)
        self.save()
        now, player = time.time(), self.players[entity]
        if not player.busy(now) and entity not in self.inflight:
            self.start_now.add(entity)
            return {"starting": place == 1 and not self._asking(entity, now), "position": place}
        return {"starting": False, "position": place, "paused": player.state == "paused"}

    def remove(self, entity: str, item_id: str) -> None:
        q = self.queue(entity)
        q["items"] = [i for i in q["items"] if i["id"] != item_id]
        self.save()

    def clear(self, entity: str) -> None:
        self.queue(entity)["items"] = []
        self.notices.pop(entity, None)
        self.save()

    def move(self, entity: str, item_id: str, to: int) -> None:
        items = self.queue(entity)["items"]
        item = next((i for i in items if i["id"] == item_id), None)
        if item:
            items.remove(item)
            items.insert(max(0, to), item)
            self.save()

    async def skip(self, entity: str, item_id: str | None = None) -> bool:
        """Alguém tocou em 'seguinte' (ou numa música da fila)."""
        self.notices.pop(entity, None)
        return await self.play_from_queue(entity, item_id, "pedido na app")

    async def play_from_queue(self, entity: str, item_id: str | None = None, why: str = "") -> bool:
        """Toca já a música seguinte da fila (ou a escolhida); a fila continua depois dela."""
        q = self.queue(entity)
        if item_id:
            self.move(entity, item_id, 0)
        if not q["items"] or entity in self.inflight:
            return False
        q["active"] = True
        item = q["items"].pop(0)
        self.save()
        self.start_now.discard(entity)
        self.wait_until.pop(entity, None)
        player, now = self.players[entity], time.time()
        left = player.remaining(now)
        self.inflight[entity] = {"item": item, "sent": now, "near_end": left is not None and left <= LEAD_MAX + 1}
        log.info("Fila: a pedir %s (%s)", item["title"], why or "a seguinte")
        player.ask(now, item, "fila")
        try:
            await self._send(entity, item)
        except Exception as exc:
            log.warning("Fila: pedido falhou (%s): %s", item["title"], exc)
            await self._failed(entity, str(exc) if isinstance(exc, ValueError) else
                               "O Home Assistant não aceitou o pedido. Volto a tentar daqui a pouco.", 30)
        return True

    async def _failed(self, entity: str, text: str, wait: float) -> None:
        """Devolve a música à fila e espera; ao fim de 3 falhas seguidas a fila para."""
        fl = self.inflight.pop(entity, None)
        if not fl:
            return
        q, item = self.queue(entity), fl["item"]
        item["tries"] = item.get("tries", 0) + 1
        q["items"].insert(0, item)
        if item["tries"] >= 3:
            item.pop("tries")
            q["active"] = False
            text = self.remotes[entity].refused if entity in self.remotes else \
                "A fila parou: a Amazon recusou os pedidos. Tenta mais tarde."
        else:
            self.wait_until[entity] = time.time() + wait
            self.start_now.add(entity)
        self.notices[entity] = {"t": time.time(), "text": text, "until_start": True}
        self.save()

    def _started(self, entity: str, track: Track, now: float) -> None:
        """Começou uma música: era a que a fila pediu?"""
        fl = self.inflight.get(entity)
        if not fl:
            return
        item = fl["item"]
        if title_key(item["title"]) != title_key(track.title) and \
                _plain(main_artist(item["artist"])) != _plain(main_artist(track.artist)):
            # Pode ser a rádio a continuar enquanto a nossa não chega, ou a Alexa a tocar outra coisa.
            fl["other"] = not track.natural
            return
        del self.inflight[entity]
        if self.notices.get(entity, {}).get("until_start"):
            del self.notices[entity]
        if fl["near_end"] and not (entity in self.remotes and now - fl["sent"] > LEAD_MAX):
            # Acerta a antecedência com o tempo que a Alexa (ou a TV) demora mesmo a responder.
            # Na TV, uma demora maior é um anúncio pelo meio: não conta.
            took = min(max(now - fl["sent"], LEAD_MIN), LEAD_MAX)
            lead = round(0.6 * self.lead(entity) + 0.4 * took, 2)
            if entity in self.remotes:
                self.data["leads"][entity] = lead
            else:
                self.data["lead"] = lead
        self.save()

    async def _tick(self, entity: str) -> None:
        now, player, q = time.time(), self.players[entity], self.queue(entity)
        fl = self.inflight.get(entity)
        if fl:
            remote, refused = self.remotes.get(entity), None
            if now - fl["sent"] < self._start_limit(entity):
                return
            if not remote:
                try:
                    refused = await self.refusal(fl["sent"] - 2)
                except Exception as exc:
                    log.info("Fila: não consegui ler o registo do HA: %s", exc)
            if entity not in self.inflight:
                return
            if refused:
                tries = fl["item"].get("tries", 0) + 1
                log.warning("Fila: a Amazon recusou %s (%s)", fl["item"]["title"], refused["detail"])
                await self._failed(entity, "A Amazon recusou o pedido. Volto a tentar daqui a uns minutos.", 120 * tries)
                return
            del self.inflight[entity]
            if not fl.get("other"):
                log.info("Fila: %s não começou a tocar", fl["item"]["title"])
                self.notices[entity] = {"t": now, "text": f"A TV não começou “{fl['item']['title']}”; passei à frente." if remote else
                                        f"A Alexa não encontrou “{fl['item']['title']}”; passei à frente."}
            if not player.busy(now):
                self.start_now.add(entity)
            return
        if not q["items"]:
            self.start_now.discard(entity)
            return
        if not q["active"] or now < self.wait_until.get(entity, 0) or self._asking(entity, now):
            return
        if entity in self.start_now:
            if entity in self.remotes and not player.busy(now) and now - player.last_playing < SETTLE:
                return
            self.start_now.discard(entity)
            if not player.busy(now):       # se entretanto pôs outra coisa a tocar, espera que acabe
                await self.play_from_queue(entity, why="nada a tocar")
            return
        if player.state == "playing":
            left = player.remaining(now)
            if left is not None and left <= self.lead(entity):
                await self.play_from_queue(entity, why=f"faltam {left:.1f} s para o fim")
        elif player.state != "paused" and player.ended_at and 1 <= now - player.ended_at < 120:
            await self.play_from_queue(entity, why="a anterior já acabou")      # sem dar tempo de pedir antes do fim
        elif now - max(player.last_playing, self.since) > IDLE_OFF:
            q["active"] = False
            self.save()

    async def _queue_loop(self) -> None:
        while True:
            for entity in list(self.players):
                try:
                    await self._tick(entity)
                except Exception:
                    log.exception("Fila: erro em %s", entity)
            await asyncio.sleep(0.25)

    def public(self) -> dict:
        out = {}
        for entity in self.players:
            q, fl = self.queue(entity), self.inflight.get(entity)
            note = self.notices.get(entity)
            out[entity] = {"items": [{k: v for k, v in i.items() if k != "tries"} for i in q["items"]],
                           "active": q["active"],
                           "starting": fl["item"] if fl else None,
                           "notice": note["text"] if note and time.time() - note["t"] < 600 else ""}
        return out

    # ----- ligação -----

    async def run(self) -> None:
        loop_task = asyncio.create_task(self._queue_loop())
        down = False
        try:
            while True:
                try:
                    await self._listen()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if not down:
                        log.warning("Música: sem ligação ao Home Assistant (%s); a tentar de novo", exc or type(exc).__name__)
                    down = True
                else:
                    down = False
                await asyncio.sleep(5)
        finally:
            loop_task.cancel()

    async def _listen(self) -> None:
        ws = await asyncio.wait_for(self.session.ws_connect(self.ha_url.replace("http", "ws", 1) + "/api/websocket",
                                                            max_msg_size=0, heartbeat=30), 20)
        async with ws:
            await ws.receive_json(timeout=15)
            await ws.send_json({"type": "auth", "access_token": self.token() or ""})
            if (await ws.receive_json(timeout=15)).get("type") != "auth_ok":
                raise RuntimeError("token recusado")
            await ws.send_json({"id": 1, "type": "config/entity_registry/list"})
            reg = (await ws.receive_json(timeout=30)).get("result") or []
            echos = [e for e in reg if e.get("platform") == "alexa_devices" and not e.get("disabled_by")]
            self.devices = {e["entity_id"]: e["device_id"] for e in echos if e["entity_id"].startswith("media_player.")}
            by_device = {d: p for p, d in self.devices.items()}
            self.voice_of = {e["entity_id"]: by_device[e["device_id"]] for e in echos
                             if e.get("translation_key") == "voice_event" and e.get("device_id") in by_device}
            for entity in self.devices:
                self.players.setdefault(entity, Player(self.record))
            self.tv = next((e["entity_id"] for e in reg if self.remotes and e.get("platform") in TV_PLATFORMS
                            and e["entity_id"].startswith("media_player.") and not e.get("disabled_by")), "")
            if not self.devices and not self.tv:
                await asyncio.sleep(300)     # sem Echo nem TV: volta a ver mais tarde
                return
            if self.devices and not self.data["imported"]:
                await self._import_history()
            await ws.send_json({"id": 2, "type": "subscribe_entities", "entity_ids": [*self.devices, *self.voice_of, *filter(None, [self.tv])]})
            states: dict[str, dict] = {}
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    break
                data = json.loads(msg.data)
                if data.get("type") == "event":
                    self._on_event(states, data["event"])
            raise RuntimeError("a ligação fechou")

    def _on_event(self, states: dict, ev: dict) -> None:
        now = time.time()
        for entity, s in (ev.get("a") or {}).items():
            states[entity] = {"s": s.get("s"), "a": dict(s.get("a") or {})}
            if entity in self.players:
                self.players[entity].on_state(now, states[entity]["s"], states[entity]["a"], live=False)
            elif entity == self.tv:
                self._on_tv(states[entity])
        for entity, diff in (ev.get("c") or {}).items():
            cur = states.get(entity)
            if not cur:
                continue
            plus = diff.get("+") or {}
            cur["s"] = plus.get("s", cur["s"])
            cur["a"].update(plus.get("a") or {})
            for k in (diff.get("-") or {}).get("a") or []:
                cur["a"].pop(k, None)
            if entity in self.players:
                self.on_player(entity, now, cur["s"], cur["a"])
            elif entity == self.tv:
                self._on_tv(cur)
            elif entity in self.voice_of and "s" in plus:
                self._on_voice(self.voice_of[entity], now, cur["a"])

    def _on_tv(self, st: dict) -> None:
        for remote in self.remotes.values():
            remote.on_tv(self.tv, st["s"], dict(st["a"]))

    def _on_voice(self, entity: str, now: float, a: dict) -> None:
        self.players[entity].on_voice(now, a)
        # "Alexa, próxima" com músicas na fila: avança a fila, não a rádio.
        if a.get("intent") in ("NextIntent", "MusicControlIntent") and "proxima" in _plain(a.get("voice_command")).split():
            q = self.queue(entity)
            if q["active"] and q["items"] and entity not in self.inflight:
                self._spawn(self.play_from_queue(entity, why="pedido por voz"))

    async def _import_history(self) -> None:
        """Na primeira vez, preenche o ranking com o que o Home Assistant ainda guarda (~10 dias)."""
        end = datetime.now(timezone.utc)
        start = end - timedelta(days=HISTORY_DAYS + 1)
        for player_id in self.devices:
            voice_ids = [v for v, p in self.voice_of.items() if p == player_id]
            async with self.session.get(
                    f"{self.ha_url}/api/history/period/{start:%Y-%m-%dT%H:%M:%SZ}", headers=self._headers(),
                    params={"end_time": f"{end:%Y-%m-%dT%H:%M:%SZ}", "filter_entity_id": ",".join([player_id, *voice_ids]),
                            "significant_changes_only": "0"}, timeout=ClientTimeout(total=60)) as r:
                r.raise_for_status()
                rows = [row for series in await r.json() for row in series]
            self.replay(player_id, rows)
        self.data["imported"] = True
        self.save()
        log.info("Música: %d pedidos importados do histórico", len(self.data["requests"]))

    def replay(self, player_id: str, rows: list[dict]) -> None:
        player = Player(self.record)
        for row in sorted(rows, key=lambda x: x["last_updated"]):
            t = datetime.fromisoformat(row["last_updated"]).timestamp()
            if row["entity_id"] == player_id:
                player.on_state(t, row["state"], row["attributes"], live=False)
            elif row["state"] not in ("unknown", "unavailable"):
                player.on_voice(t, row["attributes"])
        self.data["requests"].sort()
