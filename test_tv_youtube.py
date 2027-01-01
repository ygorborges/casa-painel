"""Escolha do vídeo, leitura das respostas do YouTube e fila na TV (sem rede)."""
import asyncio
import json
import unittest
from pathlib import Path
from unittest import mock

import music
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


class Fila(unittest.IsolatedAsyncioTestCase):
    """A fila verdadeira com a TV: as músicas pedidas tocam por ordem, sem vídeos pelo meio."""

    def setUp(self):
        self.clock = 1_800_000_000.0
        patch = mock.patch("time.time", lambda: self.clock)
        patch.start()
        self.addCleanup(patch.stop)
        test, self.sent = self, []

        class Lounge:
            async def command(self, name, **args):
                if name == "setPlaylist":
                    test.sent.append(args["videoId"])

        self.music = music.Music(None, "", lambda: "", Path("nao-existe.json"))
        self.music.save = lambda: None
        self.tv = tv.TvYouTube(self.music, "", lambda: "", Path("nao-existe.json"))
        self.music.attach(tv.ENTITY, self.tv)
        self.tv.lounge, self.tv.tv, self.tv.tv_state, self.tv.tv_attrs = Lounge(), "media_player.tv", "on", {"app_name": "YouTube"}
        self.tv.data["screen_id"] = "ecra"
        self.tv.data["videos"] = {music.song_key(f"Canção {n}", f"Artista {n}"): f"v{n}" for n in range(1, 5)}
        self.tv.known["outro"] = {"title": "Outro vídeo", "artist": "Alguém", "cover": "", "music": False}

    def song(self, n):
        return {"title": f"Canção {n}", "artist": f"Artista {n}", "cover": "", "duration": 100}

    async def event(self, vid, state, at=0, length=100):
        await self.tv._on_event("nowPlaying", {"videoId": vid, "state": str(state), "currentTime": str(at), "duration": str(length)})

    async def ad(self, state, at=0):
        await self.tv._on_event("onAdStateChange", {"adState": str(state), "currentTime": str(at)})

    async def wait(self, secs):
        for _ in range(round(secs * 4)):
            self.clock += 0.25
            await self.music._tick(tv.ENTITY)
        await asyncio.sleep(0)

    async def begin(self, vid):
        """Como a TV faz: o primeiro aviso traz posição e duração a zero."""
        await self.event(vid, 3, 0, 0)
        await self.wait(1)
        await self.event(vid, 1, 0, 100)

    async def start(self, *queued):
        await self.music.play(tv.ENTITY, self.song(1))
        await self.begin("v1")
        for n in queued:
            self.music.add(tv.ENTITY, self.song(n))

    async def test_toca_todas_por_ordem(self):
        await self.start(2, 3, 4)
        for n in (2, 3, 4):
            await self.wait(94)
            self.assertEqual(len(self.sent), n - 1)              # a meio da música não pede nada
            await self.wait(5)
            self.assertEqual(self.sent, [f"v{i}" for i in range(1, n + 1)])
            await self.begin(f"v{n}")
        await self.wait(120)
        self.assertEqual(len(self.sent), 4)
        self.assertEqual([k.split("|")[0] for _, k, _ in self.music.data["requests"]], [f"cancao {n}" for n in (1, 2, 3, 4)])

    async def begin_with_ad(self, vid, secs=6):
        """A sequência vista na TV em 2026-12-31: pelo meio vem a duração do anúncio."""
        await self.event(vid, 3, 0, 0)
        await self.wait(1)
        await self.event(vid, -1, 0, 0)
        await self.wait(1)
        await self.event(vid, -1, 0, secs)
        await self.wait(1)
        await self.event(vid, 1081, 0, secs)
        await self.wait(secs)
        await self.event(vid, -1, 0, secs)
        await self.wait(2)
        await self.event(vid, 1, 0.2, 100)

    async def test_todas_com_anuncio(self):
        await self.music.play(tv.ENTITY, self.song(1))
        for n in (2, 3, 4):
            self.music.add(tv.ENTITY, self.song(n))
        for n, secs in ((1, 6), (2, 15), (3, 40), (4, 6)):
            await self.begin_with_ad(f"v{n}", secs)
            await self.wait(94)
            self.assertEqual(self.sent, [f"v{i}" for i in range(1, n + 1)])
            await self.wait(5)

    async def test_por_na_fila_enquanto_a_tv_carrega(self):
        await self.music.play(tv.ENTITY, self.song(1))
        await self.event("v1", 3, 0, 0)
        await self.wait(1)
        await self.event("v1", -1, 0, 0)
        self.music.add(tv.ENTITY, self.song(2))
        await self.wait(2)
        await self.event("v1", 1081, 0, 6)
        await self.wait(6)
        await self.event("v1", 1, 0, 100)
        await self.wait(50)
        self.assertEqual(self.sent, ["v1"])

    async def test_anuncio_antes_da_musica(self):
        await self.music.play(tv.ENTITY, self.song(1))
        await self.event("v1", 1081, 0, 15)
        self.music.add(tv.ENTITY, self.song(2))
        await self.wait(15)
        await self.ad(0, 15)
        await self.event("v1", 1, 0, 100)
        await self.wait(94)
        self.assertEqual(self.sent, ["v1"])
        await self.wait(5)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_por_na_fila_antes_de_a_pedida_comecar_nao_a_atropela(self):
        await self.music.play(tv.ENTITY, self.song(1))
        self.music.add(tv.ENTITY, self.song(2))
        await self.wait(20)                                      # a app da TV ainda a abrir
        self.assertEqual(self.sent, ["v1"])
        await self.begin("v1")
        await self.wait(94)
        self.assertEqual(self.sent, ["v1"])
        await self.wait(5)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_a_pedida_nunca_comeca_e_a_fila_segue(self):
        await self.music.play(tv.ENTITY, self.song(1))
        self.music.add(tv.ENTITY, self.song(2))
        await self.wait(46)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_anuncio_a_meio_nao_adianta_a_fila(self):
        await self.start(2)
        await self.wait(60)
        for state in (-1, 1081, -1):
            await self.event("v1", state, 0, 15)
            await self.wait(5)
        self.assertEqual(self.sent, ["v1"])
        await self.event("v1", 1, 60, 100)
        await self.wait(34)
        self.assertEqual(self.sent, ["v1"])
        await self.wait(5)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_um_anuncio_nao_faz_a_musica_voltar_ao_inicio(self):
        await self.start()
        await self.wait(60)
        await self.ad(1)
        self.assertAlmostEqual(self.tv.attrs["media_position"], 60, delta=1)
        await self.wait(20)
        await self.ad(0, 20)
        self.assertAlmostEqual(self.tv.attrs["media_position"], 60, delta=1)

    async def test_anuncio_nos_ultimos_segundos(self):
        await self.start(2)
        await self.wait(95)
        await self.ad(1)
        await self.wait(30)
        self.assertEqual(self.sent, ["v1"])
        await self.event("v1", 0, 100)
        await self.wait(2)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_a_tv_passa_sozinha_a_outro_video(self):
        for state in (3, 1081):                                  # a começar, ou com um anúncio primeiro
            with self.subTest(state=state):
                self.setUp()
                await self.start(2, 3)
                await self.wait(93)
                await self.event("outro", state, 0, 0)
                await self.wait(1)
                self.assertEqual(self.sent, ["v1", "v2"])
                await self.begin("v2")
                await self.wait(50)
                self.assertEqual(self.sent, ["v1", "v2"])        # a nossa também veio a seguir a outra: não se salta

    async def test_video_escolhido_por_alguem_fica_ate_ao_fim(self):
        await self.start(2)
        await self.wait(40)
        await self.begin("outro")
        await self.wait(94)
        self.assertEqual(self.sent, ["v1"])
        await self.wait(5)
        self.assertEqual(self.sent, ["v1", "v2"])

    async def test_por_na_fila_nao_interrompe_a_reproducao_automatica(self):
        await self.start()
        await self.wait(97)
        await self.begin("outro")
        self.music.add(tv.ENTITY, self.song(2))
        await self.wait(50)
        self.assertEqual(self.sent, ["v1"])

    async def test_anuncio_longo_nao_perde_a_musica_nem_estraga_a_antecedencia(self):
        await self.start(2, 3)
        await self.wait(98)
        self.assertEqual(self.sent, ["v1", "v2"])
        lead = self.music.lead(tv.ENTITY)
        await self.ad(1)                                         # a TV ainda não disse que mudou de vídeo
        await self.wait(60)
        self.assertEqual(self.sent, ["v1", "v2"])
        await self.begin("v2")
        await self.wait(10)
        self.assertEqual((self.sent, self.music.lead(tv.ENTITY)), (["v1", "v2"], lead))
        self.assertEqual([i["title"] for i in self.music.queue(tv.ENTITY)["items"]], ["Canção 3"])

    async def test_o_echo_continua_igual(self):
        echo, said = "media_player.echo", []

        async def say(entity, text):
            said.append(text)

        self.music.send_text = say
        self.music.players[echo] = music.Player(self.music.record)

        def state(title, at, stamp):
            self.music.on_player(echo, self.clock, "playing", {"media_title": title, "media_artist": "Rádio", "media_duration": 100,
                                                               "media_position": at, "media_position_updated_at": stamp})

        async def wait(secs):
            for _ in range(round(secs * 4)):
                self.clock += 0.25
                await self.music._tick(echo)

        state("Uma", 0, "a")
        await wait(95)
        state("Duas", 0, "b")                                    # a rádio seguiu, antes de haver fila
        self.music.add(echo, self.song(1))
        await wait(90)
        self.assertEqual(said, [])
        await wait(9)
        self.assertEqual(said, ["toca a música Canção 1 de Artista 1"])


if __name__ == "__main__":
    unittest.main()
