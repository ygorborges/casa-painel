"""Total de energia de um mês: o mesmo número da folha "Consumo" da app.

Serve para outros programas da casa (o Casa em Dia) mostrarem exatamente o valor
que os gráficos mostram: soma dos consumos diários da fonte "Rede elétrica" do
painel de Energia do Home Assistant, vezes o preço lá configurado. As preferências
do painel de Energia só se leem pelo WebSocket da API.
"""
from __future__ import annotations

import re
from datetime import datetime

from aiohttp import ClientSession, ClientTimeout

MONTH = re.compile(r"\d{4}-(0[1-9]|1[0-2])")


def summarize(rows: list[dict], price: float | None, month: str) -> dict:
    """``rows``: linhas diárias do recorder (``start`` em ms, ``change`` em kWh)."""
    days = {}
    for row in rows:
        start = row["start"]
        when = (datetime.fromtimestamp(start / 1000) if isinstance(start, (int, float))
                else datetime.fromisoformat(start).astimezone())
        day = when.strftime("%Y-%m-%d")
        # o HA devolve também o dia que começa exatamente no fim do intervalo
        if day.startswith(month):
            days[day] = max(0.0, row.get("change") or 0.0)
    if not days:
        return {"available": False, "month": month}
    kwh = sum(days.values())
    return {
        "available": True,
        "month": month,
        "kwh": round(kwh, 3),
        "price_per_kwh": price,
        "cost": None if price is None else kwh * price,
        "first_day": min(days),
        "last_day": max(days),
    }


async def month_total(session: ClientSession, ha_url: str, token: str, month: str) -> dict:
    year, number = int(month[:4]), int(month[5:7])
    start = datetime(year, number, 1).astimezone()
    end = datetime(year + number // 12, number % 12 + 1, 1).astimezone()
    async with session.ws_connect(ha_url.replace("http", "ws", 1) + "/api/websocket", max_msg_size=0,
                                  timeout=ClientTimeout(total=15)) as ws:
        await ws.receive_json(timeout=10)  # auth_required
        await ws.send_json({"type": "auth", "access_token": token})
        if (await ws.receive_json(timeout=10)).get("type") != "auth_ok":
            raise RuntimeError("o Home Assistant recusou o token")

        async def ask(number: int, **message):
            await ws.send_json({"id": number, **message})
            while True:
                reply = await ws.receive_json(timeout=15)
                if reply.get("id") == number and reply.get("type") == "result":
                    if not reply.get("success"):
                        raise RuntimeError(str(reply.get("error")))
                    return reply["result"]

        prefs = await ask(1, type="energy/get_prefs")
        grid = next((s for s in prefs.get("energy_sources", [])
                     if s.get("type") == "grid" and s.get("stat_energy_from")), None)
        if grid is None:
            return {"available": False, "month": month}
        stat = grid["stat_energy_from"]
        result = await ask(2, type="recorder/statistics_during_period", start_time=start.isoformat(),
                           end_time=end.isoformat(), statistic_ids=[stat], period="day", types=["change"])
    return summarize(result.get(stat, []), grid.get("number_energy_price"), month)
