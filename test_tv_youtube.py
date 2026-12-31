"""Escolha do vídeo e leitura das respostas do YouTube (sem rede)."""
import json
import unittest
from pathlib import Path

import tv_youtube as tv


def video(vid, title, channel, length):
    return {"videoRenderer": {"videoId": vid, "title": {"runs": [{"text": title}]}, "ownerText": {"runs": [{"text": channel}]},
                              "lengthText": {"simpleText": length}}}


class Videos(unittest.TestCase):
    song = {"title": "Canção", "artist": "Artista Um", "duration": 200}

    def test_le_os_resultados_pela_ordem(self):
        page = "var ytInitialData = " + json.dumps({"contents": {"a": [video("a" * 11, "Um", "X", "3:20"), {"b": video("b" * 11, "Dois", "Y", "1:02:03")},
                                                                       video("a" * 11, "Um", "X", "3:20"), video("curto", "Z", "Z", "1:00")]}}) + ";</script>"
        self.assertEqual([(v["id"][0], v["duration"]) for v in tv.parse_videos(page)], [("a", 200), ("b", 3723)])
        with self.assertRaises(RuntimeError):
            tv.parse_videos("sem resultados")

    def best(self, *rows, **song):
        return tv.best_video([dict(zip(("id", "title", "channel", "duration"), r)) for r in rows], {**self.song, **song})["id"]

    def test_prefere_a_versao_certa(self):
        self.assertEqual(self.best(("vivo", "Artista Um - Canção (Ao Vivo)", "Artista Um", 201), ("certa", "Artista Um - Canção", "Artista Um", 202)), "certa")
        self.assertEqual(self.best(("outro", "Canção", "Outra Pessoa", 200), ("certa", "Artista Um - Canção", "Letras", 201)), "certa")
        self.assertEqual(self.best(("longa", "Canção 1 hora", "Artista Um", 3600), ("certa", "Canção", "Artista Um", 199)), "certa")

    def test_a_versao_pedida_nao_e_castigada(self):
        self.assertEqual(self.best(("vivo", "Artista Um - Canção (Live)", "Artista Um", 230), ("estudio", "Artista Um - Canção", "Artista Um", 200),
                                   title="Canção (Live)", duration=230), "vivo")

    def test_sem_resultados(self):
        with self.assertRaises(ValueError):
            tv.best_video([], self.song)


class Respostas(unittest.TestCase):
    def test_cortadas_em_qualquer_sitio(self):
        rows = [[[1, ["nowPlaying", {"videoId": "x", "t": "ação [1]"}]]], [[2, ["noop"]], [3, ["onStateChange", {"state": "2"}]]]]
        raw = "".join(f"{len(json.dumps(r))}\n{json.dumps(r, ensure_ascii=False)}\n" for r in rows).encode()
        for size in (1, 2, 7, 1000):
            chunks, out = tv.Chunks(), []
            for i in range(0, len(raw), size):
                out += chunks.feed(raw[i:i + size])
            self.assertEqual(out, rows[0] + rows[1])

    def test_a_tv_esta_na_sala(self):
        self.assertTrue(tv.has_screen({"devices": '[{"type": "LOUNGE_SCREEN"}]'}))
        self.assertFalse(tv.has_screen({"devices": '[{"type": "REMOTE_CONTROL"}]'}))
        self.assertFalse(tv.has_screen({}))


class Anuncios(unittest.IsolatedAsyncioTestCase):
    """O fim do anúncio tem de chegar ao painel e à fila mesmo sem outro aviso da TV."""

    def setUp(self):
        test = self
        self.states, self.commands = [], []

        class Music:
            def on_player(self, entity, now, state, attrs):
                test.states.append((state, bool(attrs.get("ad"))))

        class Lounge:
            async def command(self, name, **args):
                test.commands.append(name)

        self.tv = tv.TvYouTube(Music(), "", lambda: "", Path("nao-existe.json"))
        self.tv.lounge = Lounge()
        self.tv.known["v"] = {"title": "Canção", "artist": "Artista", "cover": "", "music": True}

    async def send(self, *events):
        for name, args in events:
            await self.tv._on_event(name, args)

    def video(self, state, at="60"):
        return "nowPlaying", {"videoId": "v", "state": state, "currentTime": at, "duration": "200"}

    async def test_a_meio_da_musica(self):
        await self.send(self.video("1"), ("onAdStateChange", {"adState": "1", "currentTime": "0"}),
                        ("onAdStateChange", {"adState": "0", "currentTime": "15"}))
        self.assertEqual(self.states, [("playing", False), ("paused", True), ("playing", False)])
        self.assertEqual(self.commands, ["getNowPlaying"])       # a posição ficou velha: pergunta-se à TV

    async def test_saltado(self):
        await self.send(self.video("1"), ("onAdStateChange", {"adState": "1", "currentTime": "0"}),
                        ("onAdStateChange", {"adState": "1082", "currentTime": "6"}))
        self.assertEqual((self.states[-1], self.commands), (("playing", False), ["getNowPlaying"]))
        await self.send(("onStateChange", {"state": "1081"}), ("onStateChange", {"state": "1082"}))
        self.assertEqual((self.states[-1], self.commands), (("playing", False), ["getNowPlaying"] * 2))

    async def test_antes_da_musica(self):
        await self.send(self.video("1081", "0"), ("onAdStateChange", {"adState": "0", "currentTime": "15"}))
        self.assertEqual(self.commands, ["getNowPlaying"])
        await self.send(self.video("1", "0"))                    # a resposta da TV
        self.assertEqual(self.states[-1], ("playing", False))

    async def test_depois_da_musica_a_fila_pode_avancar(self):
        await self.send(self.video("1", "150"), self.video("0", "200"), ("onAdStateChange", {"adState": "1", "currentTime": "0"}),
                        ("onAdStateChange", {"adState": "0", "currentTime": "15"}))
        self.assertEqual(self.states[-2:], [("paused", True), ("idle", False)])

    async def test_zero_no_inicio_nao_e_o_fim(self):
        await self.send(self.video("1"), ("onAdStateChange", {"adState": "1", "currentTime": "0"}),
                        ("onAdStateChange", {"adState": "0", "currentTime": "0"}))
        self.assertEqual((self.states[-1], self.commands), (("paused", True), []))

    async def test_fim_repetido_ou_sem_anuncio_nao_faz_nada(self):
        await self.send(self.video("1"), ("onAdStateChange", {"adState": "0", "currentTime": "15"}),
                        ("onAdStateChange", {"adState": "1082", "currentTime": "15"}))
        self.assertEqual((self.states, self.commands), ([("playing", False)], []))


if __name__ == "__main__":
    unittest.main()
