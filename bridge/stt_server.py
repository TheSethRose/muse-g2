#!/usr/bin/env python3
"""Optional local speech-to-text for the Muse G2 bridge.

A tiny server that answers POST /v1/audio/transcriptions the way OpenAI's API
does, using faster-whisper on the CPU. Run it next to the bridge and point
MUSE_G2_STT_URL at it when you have no other transcription server.

Needs the `faster-whisper` package (see bridge/README.md). It listens on
loopback only and has no auth, so never put it behind a public address.
"""

from __future__ import annotations

import io
import json
import os
import sys
import threading
import wave
from email.parser import BytesParser
from email.policy import HTTP
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from faster_whisper import WhisperModel

BIND = os.environ.get("MUSE_G2_STT_BIND", "127.0.0.1")
PORT = int(os.environ.get("MUSE_G2_STT_PORT", "8795"))
MODEL = os.environ.get("MUSE_G2_STT_LOCAL_MODEL", "small.en")
MODEL_DIR = os.environ.get("MUSE_G2_STT_MODEL_DIR") or None
THREADS = int(os.environ.get("MUSE_G2_STT_THREADS", "4"))
MAX_BODY = 3 * 1024 * 1024

print(f"loading {MODEL}", file=sys.stderr)
model = WhisperModel(MODEL, device="cpu", compute_type="int8", cpu_threads=THREADS,
                     download_root=MODEL_DIR)
lock = threading.Lock()  # one transcription at a time keeps latency predictable


def audio_from(content_type: str, body: bytes) -> bytes:
    """Returns the uploaded file from a multipart form, or the body itself when it is raw audio."""
    if not content_type.lower().startswith("multipart/form-data"):
        return body
    head = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode()
    message = BytesParser(policy=HTTP).parsebytes(head + body)
    for part in message.iter_parts():
        if part.get_param("name", header="content-disposition") == "file":
            return part.get_payload(decode=True) or b""
    return b""


def samples_from_wav(audio: bytes) -> np.ndarray:
    """Decodes a 16-bit PCM WAV into the mono 16 kHz float samples the model takes."""
    with wave.open(io.BytesIO(audio), "rb") as wav:
        if wav.getsampwidth() != 2:
            raise ValueError("the WAV must be 16-bit PCM")
        channels, rate = wav.getnchannels(), wav.getframerate()
        data = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").astype(np.float32) / 32768.0
    if channels > 1:
        data = data[: len(data) // channels * channels].reshape(-1, channels).mean(axis=1)
    if rate != 16000 and len(data):
        target = np.linspace(0, len(data) - 1, int(len(data) * 16000 / rate))
        data = np.interp(target, np.arange(len(data)), data).astype(np.float32)
    return data


class Handler(BaseHTTPRequestHandler):
    timeout = 30
    server_version = "muse-g2-stt"
    sys_version = ""

    def log_message(self, fmt, *args):
        print(f"{self.command} {self.path.split('?')[0]} -> {args[1] if len(args) > 1 else ''}",
              file=sys.stderr)

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"ok": True, "model": MODEL})
        else:
            self._json(404, {"error": "Not found."})

    def do_POST(self):
        if self.path.split("?")[0] != "/v1/audio/transcriptions":
            self._json(404, {"error": "Not found."})
            return
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self._json(411, {"error": "The request needs a Content-Length."})
            return
        if length <= 0 or length > MAX_BODY:
            self._json(413, {"error": "The recording is empty or too large."})
            return
        audio = audio_from(self.headers.get("Content-Type", ""), self.rfile.read(length))
        if not audio:
            self._json(400, {"error": "No audio file in the request."})
            return
        try:
            samples = samples_from_wav(audio)
        except (wave.Error, ValueError, EOFError):
            self._json(400, {"error": "Send a 16-bit PCM WAV file."})
            return
        try:
            with lock:
                segments, _ = model.transcribe(samples, beam_size=5, vad_filter=True)
                text = " ".join(segment.text.strip() for segment in segments).strip()
        except Exception as exc:
            print(f"transcription failed: {type(exc).__name__}: {exc}", file=sys.stderr)
            self._json(500, {"error": "Transcription failed."})
            return
        self._json(200, {"text": text})


def main() -> int:
    server = ThreadingHTTPServer((BIND, PORT), Handler)
    server.daemon_threads = True
    print(f"muse-g2-stt listening on {BIND}:{PORT}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
