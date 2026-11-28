"""Mantém o IP das Tapo (integração TP-Link do Home Assistant) atualizado.

Sem reserva de IP no router, cada falta de luz baralha os IPs e o HA continua a
falar com os endereços antigos: umas Tapo ficam indisponíveis e outras passam a
apontar para o aparelho errado. Aqui, de tempos a tempos:

1. pergunta ao HA o MAC de cada Tapo (registo de dispositivos);
2. descobre o IP atual de cada MAC na rede local (tabela ARP do Windows, depois
   de "acordar" a rede com um pacote UDP para cada endereço);
3. abre o fluxo "Reconfigurar" de cada Tapo para ler o host guardado e, se for
   diferente do IP atual, grava o novo; se for igual, cancela o fluxo.

Só mexe quando há uma única correspondência MAC→IP e a porta 80 do aparelho
responde, para nunca trocar por um palpite.
"""
import asyncio
import ipaddress
import logging
import re
import socket
import subprocess
import time
from urllib.parse import urlparse

log = logging.getLogger("casa.tapo")

CHECK_EVERY = 5 * 60        # verificação leve: há alguma Tapo indisponível?
FULL_EVERY = 30 * 60        # verificação completa (apanha IPs trocados entre Tapo "vivas")
FIRST_DELAY = 90
NO_WINDOW = 0x08000000      # CREATE_NO_WINDOW: sem janela piscando sob pythonw


class TapoIpKeeper:
    def __init__(self, session, ha_url: str, token_fn, dry_run: bool = False):
        self.session = session
        self.ha_url = ha_url.rstrip("/")
        self.token_fn = token_fn
        self.dry_run = dry_run
        self.last_full = 0.0

    # ---------- Home Assistant ----------

    def _headers(self):
        return {"Authorization": f"Bearer {self.token_fn()}", "Content-Type": "application/json"}

    async def _ws_many(self, messages):
        """Abre o WebSocket, autentica e devolve os resultados das mensagens, por ordem."""
        url = self.ha_url.replace("http", "ws", 1) + "/api/websocket"
        async with self.session.ws_connect(url) as ws:
            await ws.receive_json()
            await ws.send_json({"type": "auth", "access_token": self.token_fn()})
            if (await ws.receive_json()).get("type") != "auth_ok":
                raise RuntimeError("HA recusou o HA_TOKEN")
            out = []
            for i, msg in enumerate(messages, 1):
                await ws.send_json({"id": i, **msg})
                while True:
                    r = await ws.receive_json()
                    if r.get("id") == i:
                        if not r.get("success"):
                            raise RuntimeError(f"{msg['type']}: {r.get('error')}")
                        out.append(r["result"])
                        break
            return out

    async def _devices(self):
        """[(entry_id, título, mac, estado da entrada, alguma entidade indisponível?)]"""
        entries, devices, entities, states = await self._ws_many([
            {"type": "config_entries/get", "domain": "tplink"},
            {"type": "config/device_registry/list"},
            {"type": "config/entity_registry/list"},
            {"type": "get_states"},
        ])
        state_of = {s["entity_id"]: s["state"] for s in states}
        out = []
        for e in entries:
            eid = e["entry_id"]
            dev = next((d for d in devices if eid in d["config_entries"]), None)
            mac = next((c[1] for c in (dev or {}).get("connections", []) if c[0] == "mac"), None)
            ents = [x["entity_id"] for x in entities if x.get("config_entry_id") == eid and not x.get("disabled_by")]
            dead = any(state_of.get(x) == "unavailable" for x in ents)
            out.append((eid, e["title"], mac.lower() if mac else None, e["state"], dead))
        return out

    async def _flow(self, method, path, body=None):
        async with self.session.request(method, self.ha_url + path, headers=self._headers(), json=body) as r:
            r.raise_for_status()
            return await r.json(content_type=None)

    # ---------- rede local ----------

    async def _lan_prefix(self):
        """A /24 desta máquina na rede da casa (a mesma do HA)."""
        host = urlparse(self.ha_url).hostname
        loop = asyncio.get_running_loop()
        info = await loop.getaddrinfo(host, 80, family=socket.AF_INET)
        ha_ip = info[0][4][0]
        return ipaddress.ip_network(f"{ha_ip}/24", strict=False)

    async def _arp_map(self, net):
        """MAC → [IPs] vistos na rede, depois de acordar todos os endereços."""
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.setblocking(False)
            for ip in net.hosts():
                try:
                    s.sendto(b"\0", (str(ip), 9))  # porta "discard": só serve para provocar o ARP
                except OSError:
                    pass
        await asyncio.sleep(2.5)
        proc = await asyncio.create_subprocess_exec(
            "arp", "-a", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=NO_WINDOW)
        out, _ = await proc.communicate()
        seen = {}
        for line in out.decode("latin-1").splitlines():
            m = re.match(r"\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})\s", line)
            if not m:
                continue
            ip, mac = m.group(1), m.group(2).lower().replace("-", ":")
            if ipaddress.ip_address(ip) in net:
                seen.setdefault(mac, set()).add(ip)
        return seen

    @staticmethod
    async def _port_open(ip, port=80):
        try:
            _, w = await asyncio.wait_for(asyncio.open_connection(ip, port), 2)
            w.close()
            return True
        except Exception:
            return False

    # ---------- ciclo ----------

    async def check(self, full: bool):
        devices = await self._devices()
        broken = [d for d in devices if d[4] or d[3] != "loaded"]
        if not full and not broken:
            return
        why = "verificação completa" if full and not broken else f"{len(broken)} Tapo com problema"
        arp = await self._arp_map(await self._lan_prefix())
        for eid, title, mac, _, _ in devices:
            if not mac:
                continue
            ips = arp.get(mac, set())
            if len(ips) != 1:
                if ips or (eid, title, mac) in [(b[0], b[1], b[2]) for b in broken]:
                    log.warning("Tapo %s (%s): IP atual %s, não mexo", title, mac, "ambíguo " + str(sorted(ips)) if ips else "não encontrado na rede")
                continue
            new_ip = next(iter(ips))
            flow = await self._flow("POST", "/api/config/config_entries/flow",
                                    {"handler": "tplink", "show_advanced_options": False, "entry_id": eid})
            fid = flow.get("flow_id")
            try:
                if flow.get("step_id") != "reconfigure":
                    log.warning("Tapo %s: o HA não abriu o reconfigurar (%s)", title, flow.get("reason") or flow.get("type"))
                    continue
                old_ip = (flow.get("data_schema") or [{}])[0].get("description", {}).get("suggested_value")
                if old_ip == new_ip:
                    continue
                if not await self._port_open(new_ip):
                    log.warning("Tapo %s: mudou de %s para %s, mas a porta 80 não responde; tento de novo mais tarde", title, old_ip, new_ip)
                    continue
                if self.dry_run:
                    log.info("[ensaio] Tapo %s: mudaria %s -> %s (%s)", title, old_ip, new_ip, why)
                    continue
                r = await self._flow("POST", f"/api/config/config_entries/flow/{fid}", {"host": new_ip})
                if r.get("type") == "form":
                    # O HA quer mais um passo (ex.: credenciais). Não fica pendurado: o
                    # `finally` cancela o fluxo; senão o próximo reconfigurar dá
                    # already_in_progress até reiniciar o HA.
                    log.warning("Tapo %s: o HA pediu o passo '%s' ao mudar %s -> %s (%s); cancelei",
                                title, r.get("step_id"), old_ip, new_ip, r.get("errors"))
                    continue
                fid = None
                if r.get("reason") == "reconfigure_successful":
                    log.info("Tapo %s: IP atualizado %s -> %s (%s)", title, old_ip, new_ip, why)
                else:
                    log.warning("Tapo %s: mudar %s -> %s não deu certo: %s", title, old_ip, new_ip, r.get("reason") or r.get("type"))
            finally:
                if fid:
                    try:
                        await self._flow("DELETE", f"/api/config/config_entries/flow/{fid}")
                    except Exception:
                        pass

    async def run(self):
        await asyncio.sleep(FIRST_DELAY)
        while True:
            try:
                full = time.monotonic() - self.last_full >= FULL_EVERY
                await self.check(full)
                if not self.last_full:
                    log.info("Verificação dos IPs das Tapo ativa (leve a cada %d min, completa a cada %d min)", CHECK_EVERY // 60, FULL_EVERY // 60)
                if full:
                    self.last_full = time.monotonic()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                log.warning("Verificação dos IPs das Tapo falhou: %s", exc)
            await asyncio.sleep(CHECK_EVERY)
