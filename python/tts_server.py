#!/usr/bin/env python3
"""OpenAI-compatible local TTS server: Silero (Russian) + Piper (English)."""
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from normalize import normalize, strip_markup
from translit import translit_latin

HOST = os.environ.get("TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("TTS_PORT", "8765"))
SAMPLE_RATE = 48000
MAX_CHUNK = 500
DEFAULT_VOICE = "baya"
VOICES = {
    "baya": "baya",
    "aidar": "aidar",
    "kseniya": "kseniya",
    "xenia": "xenia",
    "eugene": "eugene",
    "dmitri": "baya",  # old Piper voice name kept as alias
}

DATA_DIR = Path(
    os.environ.get("TTS_DATA_DIR")
    or (Path.home() / ".config/openchamber/extension-data/openchamber-tts")
)
VOICES_DIR = Path(os.environ.get("TTS_VOICES_DIR") or (DATA_DIR / "voices"))


def _find_en_model():
    override = os.environ.get("TTS_EN_MODEL")
    if override:
        return Path(override)
    candidates = [
        VOICES_DIR / "en_US-lessac-medium.onnx",
        Path.home() / ".local/share/oc-piper/voices/en_US-lessac-medium.onnx",
    ]
    for p in candidates:
        if p.exists():
            return p
    return candidates[0]


def _find_piper():
    override = os.environ.get("TTS_PIPER_BIN")
    if override:
        return override
    for base in (Path(sys.executable).parent, Path(sys.executable).resolve().parent):
        sibling = base / "piper"
        if sibling.exists():
            return str(sibling)
    return shutil.which("piper") or "piper"


def _find_ffmpeg():
    override = os.environ.get("TTS_FFMPEG")
    if override:
        return override
    return shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"


EN_MODEL = _find_en_model()
PIPER = _find_piper()
FFMPEG = _find_ffmpeg()


def models_available():
    """True when torch/soundfile, cached Silero model, Piper and its voice exist."""
    try:
        import soundfile  # noqa: F401
        import torch  # noqa: F401
    except ImportError:
        return False
    torch_home = Path(os.environ.get("TORCH_HOME") or (Path.home() / ".cache/torch"))
    hub = torch_home / "hub" / "snakers4_silero-models_master"
    silero_cached = (hub / "src/silero/model/v4_ru.pt").exists() or (hub / "files/v4_ru.pt").exists()
    piper_ok = Path(PIPER).exists() or shutil.which(PIPER) is not None
    return silero_cached and piper_ok and EN_MODEL.exists() and Path(FFMPEG).exists()


# ---------- text pipeline ----------

def apply_dictionary(text, dictionary):
    """Word-aware literal replacement, longest keys first; regex chars have no special meaning."""
    if not isinstance(dictionary, dict):
        return text
    items = [(str(k), "" if v is None else str(v)) for k, v in dictionary.items() if str(k)]
    for src, dst in sorted(items, key=lambda kv: len(kv[0]), reverse=True):
        pattern = re.escape(src)
        if src[0].isalnum() or src[0] == "_":
            pattern = r"(?<!\w)" + pattern
        if src[-1].isalnum() or src[-1] == "_":
            pattern += r"(?!\w)"
        text = re.sub(pattern, lambda _: dst, text)
    return text


def load_settings():
    try:
        data = json.loads((DATA_DIR / "settings.json").read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def chunk_text(text, limit=MAX_CHUNK):
    """Split text into chunks of at most `limit` chars, preferring sentence boundaries."""
    text = text.strip()
    if not text:
        return []
    sentences = [s.strip() for s in re.split(r"(?<=[.!?;:])\s+", text) if s.strip()]
    pieces = []
    for s in sentences:
        while len(s) > limit:
            cut = s.rfind(" ", 0, limit + 1)
            if cut <= 0:
                cut = limit
            pieces.append(s[:cut].strip())
            s = s[cut:].strip()
        if s:
            pieces.append(s)
    merged, buf = [], ""
    for p in pieces:
        if not buf:
            buf = p
        elif len(buf) + 1 + len(p) <= limit:
            buf += " " + p
        else:
            merged.append(buf)
            buf = p
    if buf:
        merged.append(buf)
    return merged


def atempo_filter(speed):
    """Build an ffmpeg atempo chain for any positive speed."""
    speed = float(speed)
    if speed <= 0:
        raise ValueError("speed must be positive")
    filters = []
    while speed > 2.0:
        filters.append("atempo=2.0")
        speed /= 2.0
    while speed < 0.5:
        filters.append("atempo=0.5")
        speed /= 0.5
    if abs(speed - 1.0) > 1e-6:
        filters.append(f"atempo={speed:.4f}")
    return ",".join(filters)


# ---------- models ----------

_model = None
_lock = threading.Lock()


def get_model():
    global _model
    if _model is None:
        import torch
        _model = torch.hub.load(
            repo_or_dir="snakers4/silero-models", model="silero_tts",
            language="ru", speaker="v4_ru", trust_repo=True,
        )[0]
    return _model


def _run_ffmpeg(args, data):
    proc = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", *args],
        input=data, capture_output=True, timeout=120,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(proc.stderr.decode(errors="replace")[-500:])
    return proc.stdout


def synth_english(text):
    proc = subprocess.run(
        [PIPER, "-m", str(EN_MODEL), "-f", "-"],
        input=text.encode(), capture_output=True, timeout=120,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(proc.stderr.decode(errors="replace")[-500:])
    return proc.stdout


def synth_ru(text, speaker):
    import soundfile as sf
    import torch
    model = get_model()
    chunks = chunk_text(text)
    if not chunks:
        raise ValueError("empty text")
    audios = [model.apply_tts(text=c, speaker=speaker, sample_rate=SAMPLE_RATE) for c in chunks]
    if len(audios) == 1:
        audio = audios[0]
    else:
        gap = torch.zeros(int(SAMPLE_RATE * 0.15))
        parts = []
        for i, a in enumerate(audios):
            if i:
                parts.append(gap)
            parts.append(a)
        audio = torch.cat(parts)
    buf = io.BytesIO()
    sf.write(buf, audio.numpy(), SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def synthesize_text(text, speaker, auto_language=True):
    # An explicitly requested Silero voice wins even for Latin-only text, so voice previews match the selection.
    if auto_language and not re.search(r"[а-яёА-ЯЁ]", text):
        return synth_english(text)
    return synth_ru(translit_latin(text), speaker)


def prepare_text(raw, dictionary=None):
    """Dictionary -> language-specific cleanup. Returns spoken text or ''."""
    text = apply_dictionary(raw, dictionary)
    if re.search(r"[а-яёА-ЯЁ]", text):
        return normalize(text)
    return strip_markup(text)


def convert_audio(wav_bytes, fmt, speed):
    filters = atempo_filter(speed)
    if fmt == "mp3":
        args = ["-f", "wav", "-i", "pipe:0"]
        if filters:
            args += ["-af", filters]
        args += ["-ar", str(SAMPLE_RATE), "-ac", "1", "-f", "mp3", "-b:a", "128k", "pipe:1"]
        return _run_ffmpeg(args, wav_bytes)
    if fmt == "wav":
        if not filters:
            return wav_bytes
        import wave
        with wave.open(io.BytesIO(wav_bytes), "rb") as w:
            channels, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        raw = _run_ffmpeg(
            ["-f", "wav", "-i", "pipe:0", "-af", filters, "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"],
            wav_bytes,
        )
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(channels)
            w.setsampwidth(width)
            w.setframerate(rate)
            w.writeframes(raw)
        return buf.getvalue()
    raise ValueError(f"unsupported response_format: {fmt}")


# ---------- HTTP ----------

class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, data):
        self._send(code, json.dumps(data, ensure_ascii=False).encode("utf-8"))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/health", "/v1/health"):
            return self._json(200, {"ok": True, "model_loaded": _model is not None})
        if path in ("/models", "/v1/models"):
            return self._json(200, {
                "object": "list",
                "data": [{"id": v, "object": "model"} for v in VOICES],
            })
        if path in ("/audio/voices", "/v1/audio/voices"):
            return self._json(200, {"voices": list(VOICES)})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path not in ("/audio/speech", "/v1/audio/speech"):
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(payload, dict):
                return self._json(400, {"error": "invalid json"})
            raw = payload.get("input")
            if not isinstance(raw, str) or not raw.strip():
                return self._json(400, {"error": "empty input"})
            settings = load_settings()
            fmt = (payload.get("response_format") or "wav").lower()
            if fmt not in ("mp3", "wav"):
                return self._json(400, {"error": f"unsupported response_format: {fmt}"})
            try:
                speed = float(payload.get("speed", settings.get("speed", 1.0)))
            except (TypeError, ValueError):
                return self._json(400, {"error": "invalid speed"})
            if not 0.25 <= speed <= 4.0:
                return self._json(400, {"error": "speed out of range 0.25..4.0"})
            dictionary = payload.get("dictionary")
            if not isinstance(dictionary, dict):
                dictionary = settings.get("dictionary") or {}
            text = prepare_text(raw, dictionary)
            if not text:
                return self._json(400, {"error": "empty input"})
            requested = payload.get("voice")
            if not isinstance(requested, str):
                requested = None
            if requested in VOICES:
                speaker, auto_language = VOICES[requested], False
            else:
                fallback = requested or settings.get("voice")
                speaker, auto_language = VOICES.get(fallback, VOICES[DEFAULT_VOICE]), True
            with _lock:
                audio = synthesize_text(text, speaker, auto_language)
            audio = convert_audio(audio, fmt, speed)
            if fmt == "mp3":
                self._send(200, audio, "audio/mpeg")
            else:
                self._send(200, audio, "audio/wav")
        except Exception as e:
            print("ERR", repr(e), flush=True)
            self._json(500, {"error": str(e)})

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"listening on {HOST}:{server.server_address[1]}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
