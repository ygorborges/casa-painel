"""Escolha do vídeo e leitura das respostas do YouTube (sem rede)."""
import json
import unittest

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


if __name__ == "__main__":
    unittest.main()
