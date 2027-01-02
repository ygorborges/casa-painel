"""Sair do modo cinema: a sala volta ao que era mesmo que um pedido falhe (sem rede, com um HA a fingir)."""
import unittest
from unittest import mock

import cinema


class Sair(unittest.IsolatedAsyncioTestCase):
    async def leave(self, fails: dict):
        """Sai do cinema com ``fails`` = {entidade: quantas vezes o HA recusa}. Devolve (estado, pedidos)."""
        state = {"locks": [], "cinema": {"lights": {"switch.a": {"on": True}, "switch.b": {"on": True}}, "covers": {"cover.c": 100}}}
        calls, left = [], dict(fails)

        async def call(service, entity, **data):
            calls.append((service, entity))
            if left.get(entity, 0) > 0:
                left[entity] -= 1
                raise RuntimeError("HTTP 500")

        async def states():
            return {"sun.sun": {"state": "above_horizon"}, "cover.c": {"attributes": {}}}

        c = cinema.Cinema({"state": state}, "", lambda: "", lambda st: None)
        c._call, c._states = call, states
        with mock.patch.object(cinema.asyncio, "sleep", mock.AsyncMock()), self.assertLogs("casa") as self.logs:
            await c.set(False)
        return state, calls

    async def test_sem_falhas_pede_uma_vez(self):
        state, calls = await self.leave({})
        self.assertEqual(sorted(calls), [("open_cover", "cover.c"), ("turn_on", "switch.a"), ("turn_on", "switch.b")])
        self.assertIsNone(state["cinema"])

    async def test_repete_so_o_que_falhou(self):
        state, calls = await self.leave({"switch.b": 1, "cover.c": 2})
        self.assertEqual([calls.count(c) for c in (("turn_on", "switch.a"), ("turn_on", "switch.b"), ("open_cover", "cover.c"))], [1, 2, 3])
        self.assertIsNone(state["cinema"])

    async def test_desiste_e_diz_o_que_ficou_por_repor(self):
        state, calls = await self.leave({"switch.b": 99})
        self.assertEqual(calls.count(("turn_on", "switch.b")), 3)
        self.assertIsNone(state["cinema"])      # senão o cinema ficava ligado e o filme seguinte não escurecia
        self.assertIn("switch.b", " ".join(self.logs.output))
        self.assertNotIn("sala como estava", " ".join(self.logs.output))


if __name__ == "__main__":
    unittest.main()
