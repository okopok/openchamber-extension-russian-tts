import io
import json
import threading
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer

import pytest

import tts_server


def _make_wav(seconds=0.5, rate=8000):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(b"\x00\x00" * int(rate * seconds))
    return buf.getvalue()


def _wav_seconds(data):
    with wave.open(io.BytesIO(data), "rb") as w:
        return w.getnframes() / w.getframerate()


@pytest.fixture(scope="module")
def server_url():
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), tts_server.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{port}"
    httpd.shutdown()
    httpd.server_close()


def _get(url, path):
    with urllib.request.urlopen(url + path, timeout=30) as r:
        return r.status, r.headers.get("Content-Type", ""), r.read()


def _post(url, path, payload):
    req = urllib.request.Request(
        url + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return r.status, r.headers.get("Content-Type", ""), r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("Content-Type", ""), e.read()


def test_health(server_url):
    status, _, body = _get(server_url, "/health")
    assert status == 200
    assert json.loads(body)["ok"] is True


def test_voices(server_url):
    status, _, body = _get(server_url, "/v1/audio/voices")
    assert status == 200
    voices = json.loads(body)["voices"]
    for name in ("baya", "aidar", "kseniya", "xenia", "eugene"):
        assert name in voices


def test_models(server_url):
    status, _, body = _get(server_url, "/v1/models")
    assert status == 200
    ids = [m["id"] for m in json.loads(body)["data"]]
    assert "baya" in ids


def test_empty_input_400(server_url):
    status, _, _ = _post(server_url, "/v1/audio/speech", {"input": ""})
    assert status == 400
    status, _, _ = _post(server_url, "/v1/audio/speech", {"input": "   "})
    assert status == 400
    status, _, _ = _post(server_url, "/v1/audio/speech", {})
    assert status == 400


def test_emoji_only_400(server_url):
    status, _, _ = _post(server_url, "/v1/audio/speech", {"input": "😀🎉🔥", "response_format": "mp3"})
    assert status == 400


def test_unsupported_format_400(server_url):
    status, _, _ = _post(server_url, "/v1/audio/speech", {"input": "Привет", "response_format": "ogg"})
    assert status == 400


def test_dictionary_replacement_is_literal(server_url, monkeypatch):
    captured = {}

    def fake_synth(text, speaker, auto_language=True):
        captured["text"] = text
        captured["speaker"] = speaker
        return _make_wav()

    monkeypatch.setattr(tts_server, "synthesize_text", fake_synth)
    monkeypatch.setattr(tts_server, "DATA_DIR", tts_server.Path("/nonexistent-test-dir"))
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Привет .* $1 API",
        "voice": "aidar",
        "dictionary": {".*": "точка", "$1": "доллар", "API": "апи"},
        "response_format": "wav",
    })
    assert status == 200
    assert ctype.startswith("audio/wav")
    assert body[:4] == b"RIFF"
    assert captured["text"] == "Привет точка доллар апи"
    assert captured["speaker"] == "aidar"


def test_settings_voice_speed_dictionary(server_url, monkeypatch, tmp_path):
    captured = {}

    def fake_synth(text, speaker, auto_language=True):
        captured["text"] = text
        captured["speaker"] = speaker
        return _make_wav(seconds=1.0)

    monkeypatch.setattr(tts_server, "synthesize_text", fake_synth)
    monkeypatch.setattr(tts_server, "DATA_DIR", tmp_path)
    (tmp_path / "settings.json").write_text(json.dumps({
        "voice": "kseniya",
        "speed": 1.5,
        "dictionary": {"API": "апи"},
    }), encoding="utf-8")
    status, _, body = _post(server_url, "/v1/audio/speech", {
        "input": "API тест",
        "response_format": "wav",
    })
    assert status == 200
    assert captured["text"] == "апи тест"
    assert captured["speaker"] == "kseniya"
    assert _wav_seconds(body) == pytest.approx(1.0 / 1.5, abs=0.1)


def test_dictionary_does_not_touch_inside_words():
    assert tts_server.apply_dictionary("MAIL BUILD digital", {"AI": "эй ай", "UI": "ю ай", "git": "гит"}) == "MAIL BUILD digital"
    assert tts_server.apply_dictionary("AI и UI, git-репозиторий", {"AI": "эй ай", "UI": "ю ай", "git": "гит"}) == "эй ай и ю ай, гит-репозиторий"


def test_english_preview_honours_explicit_voice(server_url, monkeypatch):
    calls = {}

    def fake_ru(text, speaker):
        calls["ru"] = (text, speaker)
        return _make_wav()

    def fake_en(text):
        calls["en"] = text
        return _make_wav()

    monkeypatch.setattr(tts_server, "synth_ru", fake_ru)
    monkeypatch.setattr(tts_server, "synth_english", fake_en)
    monkeypatch.setattr(tts_server, "DATA_DIR", tts_server.Path("/nonexistent-test-dir"))
    status, _, _ = _post(server_url, "/v1/audio/speech", {
        "input": "Hello! This is a preview of the custom TTS server.",
        "voice": "eugene",
        "response_format": "wav",
    })
    assert status == 200
    assert "en" not in calls
    assert calls["ru"][1] == "eugene"
    assert calls["ru"][0].startswith("хелло")


def test_english_without_silero_voice_uses_piper(server_url, monkeypatch):
    calls = {}

    def fake_ru(text, speaker):
        calls["ru"] = (text, speaker)
        return _make_wav()

    def fake_en(text):
        calls["en"] = text
        return _make_wav()

    monkeypatch.setattr(tts_server, "synth_ru", fake_ru)
    monkeypatch.setattr(tts_server, "synth_english", fake_en)
    monkeypatch.setattr(tts_server, "DATA_DIR", tts_server.Path("/nonexistent-test-dir"))
    status, _, _ = _post(server_url, "/v1/audio/speech", {
        "input": "Hello preview",
        "voice": "nova",
        "response_format": "wav",
    })
    assert status == 200
    assert "ru" not in calls
    assert calls["en"] == "Hello preview"


def test_mp3_conversion_without_models(server_url, monkeypatch):
    monkeypatch.setattr(tts_server, "synthesize_text", lambda text, speaker, auto_language=True: _make_wav())
    monkeypatch.setattr(tts_server, "DATA_DIR", tts_server.Path("/nonexistent-test-dir"))
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Привет",
        "response_format": "mp3",
    })
    assert status == 200
    assert ctype.startswith("audio/mpeg")
    assert len(body) > 200


def test_chunk_text_limit():
    text = " ".join(["слово"] * 500)
    chunks = tts_server.chunk_text(text, 500)
    assert chunks
    assert all(len(c) <= 500 for c in chunks)
    assert " ".join(chunks) == text


def test_chunk_text_hard_cut_and_sentences():
    long_word = "а" * 1200
    chunks = tts_server.chunk_text(long_word, 500)
    assert [len(c) for c in chunks] == [500, 500, 200]
    merged = tts_server.chunk_text("Первое. Второе. Третье.", 500)
    assert merged == ["Первое. Второе. Третье."]


def test_atempo_filter():
    assert tts_server.atempo_filter(1.0) == ""
    assert tts_server.atempo_filter(1.5) == "atempo=1.5000"
    assert tts_server.atempo_filter(3.0) == "atempo=2.0,atempo=1.5000"
    assert tts_server.atempo_filter(0.25) == "atempo=0.5,atempo=0.5000"


requires_models = pytest.mark.skipif(
    not tts_server.models_available(),
    reason="Silero/Piper models or torch/soundfile not available",
)


@requires_models
def test_speech_russian_wav(server_url):
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Привет, это проверка русского голоса.",
        "voice": "baya",
        "response_format": "wav",
        "speed": 1.0,
    })
    assert status == 200
    assert ctype.startswith("audio/wav")
    assert body[:4] == b"RIFF"
    assert len(body) > 1000


@requires_models
def test_speech_russian_mp3(server_url):
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Привет, это проверка mp3.",
        "voice": "baya",
        "response_format": "mp3",
        "speed": 1.2,
    })
    assert status == 200
    assert ctype.startswith("audio/mpeg")
    assert len(body) > 1000


@requires_models
def test_speech_english_wav(server_url):
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Hello world",
        "response_format": "wav",
    })
    assert status == 200
    assert ctype.startswith("audio/wav")
    assert body[:4] == b"RIFF"
    assert len(body) > 1000


@requires_models
def test_speech_mixed_text(server_url):
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": "Привет OpenChamber API!",
        "voice": "baya",
        "response_format": "wav",
    })
    assert status == 200
    assert ctype.startswith("audio/wav")
    assert body[:4] == b"RIFF"
    assert len(body) > 1000


@requires_models
def test_speech_long_text_chunked(server_url):
    text = " ".join(["Это длинный текст для проверки нарезки на куски."] * 40)
    status, ctype, body = _post(server_url, "/v1/audio/speech", {
        "input": text,
        "response_format": "wav",
    })
    assert status == 200
    assert ctype.startswith("audio/wav")
    assert len(body) > 1000
