"""Busca de músicas para a folha "Música" do painel.

Usa o catálogo público do Deezer (sem conta nem chave) só para encontrar o título, o artista e a
capa. Quem toca é a Alexa, no serviço de música predefinido da conta, com um comando de texto
enviado pelo navegador ao Home Assistant. Só o texto pesquisado sai para o Deezer.
"""
import re
from datetime import datetime

from aiohttp import ClientTimeout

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
