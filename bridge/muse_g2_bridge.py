#!/usr/bin/env python3
"""Muse G2 bridge: a small HTTP server between the Muse G2 glasses plugin and Muse.

It runs on the machine that holds the Muse Gadget pairing (the `musegadget`
service from Meta's Muse Gadget SDK) and talks to that service over its local
socket. It needs no Muse credentials of its own.

Python standard library only. Settings come from environment variables; see
bridge/env.example.
"""

from __future__ import annotations

import hmac
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BIND = os.environ.get("MUSE_G2_BIND", "127.0.0.1")
PORT = int(os.environ.get("MUSE_G2_PORT", "8794"))
TOKEN_FILE = os.environ.get("MUSE_G2_TOKEN_FILE", "/etc/muse-g2-bridge/token")
GADGET_SOCKET = os.environ.get("MUSE_G2_GADGET_SOCKET", "/run/musegadget/musegadget.sock")
STATE_DIR = Path(os.environ.get("MUSE_G2_STATE_DIR", "/var/lib/muse-g2-bridge"))
WAIT_S = int(os.environ.get("MUSE_G2_WAIT_SECONDS", "90"))
STT_URL = os.environ.get("MUSE_G2_STT_URL", "")
STT_TOKEN_FILE = os.environ.get("MUSE_G2_STT_TOKEN_FILE", "")
STT_MODEL = os.environ.get("MUSE_G2_STT_MODEL", "whisper-1")
PRIMER = os.environ.get(
    "MUSE_G2_PRIMER",
    "This chat comes from smart glasses with a small text display and no speaker. "
    "Answer in plain text with no markdown, lists or emoji, in at most three short "
    "sentences unless I ask for more.",
)

MAX_TEXT_BYTES = 16 * 1024
MAX_AUDIO_BYTES = 2 * 1024 * 1024  # 60 s of 16 kHz 16-bit mono is 1.9 MB
PRIME_WAIT_S = 45
PING_S = 5


class BridgeError(Exception):
    """An error whose message is safe to show on the glasses."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def read_secret(path: str) -> str:
    try:
        return Path(path).expanduser().read_text().strip()
    except OSError:
        return ""


TOKEN = read_secret(TOKEN_FILE)


def gadget_call(request: dict, timeout: float) -> dict:
    """Send one JSON line to the musegadget service and read its one-line answer."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(GADGET_SOCKET)
            sock.sendall(json.dumps(request).encode() + b"\n")
            line = sock.makefile("rb").readline()
    except OSError as exc:
        raise BridgeError(502, f"Cannot reach the Muse gadget service: {exc}") from exc
    try:
        reply = json.loads(line)
    except ValueError as exc:
        raise BridgeError(502, "The Muse gadget service sent an unreadable answer.") from exc
    if not isinstance(reply, dict):
        raise BridgeError(502, "The Muse gadget service sent an unreadable answer.")
    return reply


class Subscription:
    """A live feed of one chat's events from the musegadget service, read line by line."""

    def __init__(self, session_id: str):
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._buffer = b""
        try:
            self._sock.settimeout(10)
            self._sock.connect(GADGET_SOCKET)
            self._sock.sendall(json.dumps({"op": "subscribe_chat", "session_id": session_id}).encode() + b"\n")
            first = self._read(10)
            if not first or first.get("type") != "ready":
                raise OSError("the chat feed did not open")
        except (OSError, ValueError):
            self.close()
            raise

    def _read(self, timeout: float):
        """The next record, or None when nothing arrived in time or the feed ended."""
        self._sock.settimeout(timeout)
        while b"\n" not in self._buffer:
            try:
                chunk = self._sock.recv(65536)
            except socket.timeout:
                return None
            if not chunk:
                return None
            self._buffer += chunk
        line, self._buffer = self._buffer.split(b"\n", 1)
        try:
            record = json.loads(line)
        except ValueError:
            return None
        return record if isinstance(record, dict) else None

    def next_event(self, timeout: float):
        try:
            record = self._read(timeout)
        except OSError:
            return None
        if not record or record.get("type") != "chat_event":
            return None
        event = record.get("event")
        return event if isinstance(event, dict) else None

    def close(self) -> None:
        try:
            self._sock.close()
        except OSError:
            pass


class Chat:
    """The one side chat the glasses use, so answers never mix with the phone's main chat."""

    def __init__(self, state_dir: Path):
        self._file = state_dir / "session.json"
        self.lock = threading.Lock()  # the gadget allows one waiting request per chat
        self._session_id = self._load()

    def _load(self) -> str | None:
        try:
            value = json.loads(self._file.read_text()).get("session_id")
        except (OSError, ValueError, AttributeError):
            return None
        return value if isinstance(value, str) and value else None

    def _save(self, session_id: str | None) -> None:
        self._session_id = session_id
        try:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._file.with_suffix(".tmp")
            tmp.write_text(json.dumps({"session_id": session_id}))
            tmp.replace(self._file)
        except OSError as exc:
            print(f"could not save the chat id: {exc}", file=sys.stderr)

    def _start(self) -> str:
        """Create the side chat with a first message that sets the answer style.

        The gadget can miss the answer to the message that creates a chat, so
        the primer takes that risk instead of the user's first question.
        """
        session_id = str(uuid.uuid4())
        reply = gadget_call(
            {"message": PRIMER, "session_id": session_id, "wait": PRIME_WAIT_S}, PRIME_WAIT_S + 30
        )
        if not reply.get("ok"):
            raise BridgeError(502, str(reply.get("error") or "Muse did not accept the message."))
        self._save(session_id)
        return session_id

    def session(self) -> str:
        """The chat id, creating the chat first if there is none. Call with the lock held."""
        return self._session_id or self._start()

    def reset(self) -> None:
        with self.lock:
            self._save(None)

    def ask(self, text: str) -> dict:
        with self.lock:
            session_id = self.session()
            reply = gadget_call(
                {"message": text, "session_id": session_id, "wait": WAIT_S}, WAIT_S + 30
            )
        if not reply.get("ok"):
            raise BridgeError(502, str(reply.get("error") or "Muse did not accept the message."))
        answer = reply.get("reply")
        if not isinstance(answer, str):
            raise BridgeError(504, "Muse got the message but did not answer in time.")
        return {"reply": answer.strip(), "partial": bool(reply.get("partial"))}


def stream_answer(chat: "Chat", text: str, emit) -> None:
    """Ask Muse and report progress through ``emit(record)`` until the answer is complete.

    ``emit`` returns False once the client has gone. Muse cannot be told to
    stop, so the request then runs to its end in the background and the next
    question waits for it; that keeps one answer from leaking into the next.
    """
    if not chat.lock.acquire(blocking=False):
        emit({"type": "status", "text": "Waiting for the last answer"})
        chat.lock.acquire()
    handed_over = False
    feed = None
    try:
        session_id = chat.session()
        try:
            feed = Subscription(session_id)
        except (OSError, ValueError):
            feed = None  # no live text; the final answer still arrives
        result: dict = {}

        def work() -> None:
            try:
                result["reply"] = gadget_call(
                    {"message": text, "session_id": session_id, "wait": WAIT_S}, WAIT_S + 30
                )
            except BridgeError as exc:
                result["error"] = exc
            finally:
                chat.lock.release()

        worker = threading.Thread(target=work, daemon=True)
        worker.start()
        handed_over = True

        started = False  # true once Muse has begun a message in this turn
        status = ""
        last_sent = time.monotonic()
        while worker.is_alive():
            event = feed.next_event(0.5) if feed else None
            if event is None:
                if not feed:
                    worker.join(0.5)
                if time.monotonic() - last_sent >= PING_S:
                    if not emit({"type": "ping"}):
                        return
                    last_sent = time.monotonic()
                continue
            name, payload = event.get("event"), event.get("payload")
            if not isinstance(payload, dict):
                continue
            record = None
            if name in ("agent.status", "task.status"):
                activity = payload.get("activity_text")
                if isinstance(activity, str) and activity.strip() and activity.strip() != status:
                    status = activity.strip()
                    record = {"type": "status", "text": status[:200]}
            elif name == "delta.message_start":
                if started:
                    record = {"type": "delta", "text": "\n\n"}
                started = True
            elif name == "delta.text_append":
                delta = payload.get("text")
                if isinstance(delta, str) and delta:
                    started = True
                    record = {"type": "delta", "text": delta}
            if record:
                if not emit(record):
                    return
                last_sent = time.monotonic()
        worker.join()
        if "error" in result:
            raise result["error"]
        reply = result.get("reply") or {}
        if not reply.get("ok"):
            raise BridgeError(502, str(reply.get("error") or "Muse did not accept the message."))
        answer = reply.get("reply")
        if not isinstance(answer, str):
            raise BridgeError(504, "Muse got the message but did not answer in time.")
        emit({"type": "done", "reply": answer.strip(), "partial": bool(reply.get("partial"))})
    finally:
        if feed:
            feed.close()
        if not handed_over:
            chat.lock.release()


def transcribe(audio: bytes) -> str:
    """Turn a WAV recording into text with an OpenAI-compatible transcription endpoint."""
    if not STT_URL:
        raise BridgeError(501, "Voice is not set up on the bridge (MUSE_G2_STT_URL is empty).")
    boundary = "----museg2-" + uuid.uuid4().hex
    crlf = b"\r\n"
    edge = b"--" + boundary.encode()

    def field(name: str, value: str) -> bytes:
        head = f'Content-Disposition: form-data; name="{name}"'.encode()
        return edge + crlf + head + crlf + crlf + value.encode() + crlf

    body = field("model", STT_MODEL) + field("response_format", "json")
    body += (
        edge + crlf
        + b'Content-Disposition: form-data; name="file"; filename="audio.wav"' + crlf
        + b"Content-Type: audio/wav" + crlf + crlf
        + audio + crlf + edge + b"--" + crlf
    )
    headers = {"Content-Type": "multipart/form-data; boundary=" + boundary}
    stt_token = read_secret(STT_TOKEN_FILE) if STT_TOKEN_FILE else ""
    if stt_token:
        headers["Authorization"] = "Bearer " + stt_token
    request = urllib.request.Request(STT_URL, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            payload = json.loads(response.read().decode())
    except urllib.error.HTTPError as exc:
        raise BridgeError(502, f"The speech-to-text server answered {exc.code}.") from exc
    except (OSError, ValueError) as exc:
        raise BridgeError(502, "Cannot reach the speech-to-text server.") from exc
    text = payload.get("text") if isinstance(payload, dict) else None
    return text.strip() if isinstance(text, str) else ""


CHAT = Chat(STATE_DIR)


class Handler(BaseHTTPRequestHandler):
    timeout = 30  # drop clients that stall while sending a request
    server_version = "muse-g2-bridge"
    sys_version = ""

    def log_message(self, fmt, *args):  # no request bodies or tokens are ever logged
        print(f"{self.command} {self.path.split('?')[0]} -> {args[1] if len(args) > 1 else ''}",
              file=sys.stderr)

    def _cors(self) -> None:
        # Bearer auth, no cookies, so any origin may call. The Even app's WebView origin varies.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Max-Age", "600")

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _authed(self) -> bool:
        given = self.headers.get("Authorization", "")
        given = given[7:].strip() if given.startswith("Bearer ") else ""
        return bool(TOKEN) and hmac.compare_digest(given.encode(), TOKEN.encode())

    def _body(self, limit: int) -> bytes:
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            raise BridgeError(411, "The request needs a Content-Length.") from None
        if length < 0 or length > limit:
            raise BridgeError(413, "The request is too large.")
        return self.rfile.read(length)

    def _question(self) -> str:
        try:
            text = json.loads(self._body(MAX_TEXT_BYTES)).get("text")
        except (ValueError, AttributeError):
            raise BridgeError(400, 'Send JSON like {"text": "..."}.') from None
        if not isinstance(text, str) or not text.strip():
            raise BridgeError(400, "The message is empty.")
        return text.strip()

    def _stream(self, text: str) -> None:
        """Answers as server-sent events: status, delta and ping records, then done or error."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self._cors()
        self.end_headers()

        def emit(record: dict) -> bool:
            try:
                self.wfile.write(b"data: " + json.dumps(record).encode() + b"\n\n")
                self.wfile.flush()
                return True
            except OSError:
                return False

        try:
            stream_answer(CHAT, text, emit)
        except BridgeError as exc:
            emit({"type": "error", "error": str(exc)})
        except Exception as exc:  # headers are already sent, so report inside the stream
            print(f"unexpected error: {type(exc).__name__}: {exc}", file=sys.stderr)
            emit({"type": "error", "error": "The bridge hit an unexpected error."})

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/health":
            self._json(200, {"ok": True})
            return
        if not self._authed():
            self._json(401, {"error": "Wrong or missing token."})
            return
        try:
            if path == "/v1/status":
                name = gadget_call({"op": "muse_name"}, 10).get("muse_name")
                self._json(200, {"ok": True, "muse_name": name, "voice": bool(STT_URL)})
            else:
                self._json(404, {"error": "Not found."})
        except BridgeError as exc:
            self._json(exc.status, {"error": str(exc)})

    def do_POST(self):
        path = self.path.split("?")[0]
        if not self._authed():
            self._json(401, {"error": "Wrong or missing token."})
            return
        try:
            if path == "/v1/ask":
                self._json(200, CHAT.ask(self._question()))
            elif path == "/v1/ask/stream":
                self._stream(self._question())
            elif path == "/v1/transcribe":
                audio = self._body(MAX_AUDIO_BYTES)
                if len(audio) < 44:
                    raise BridgeError(400, "The recording is empty.")
                self._json(200, {"text": transcribe(audio)})
            elif path == "/v1/new":
                self._body(MAX_TEXT_BYTES)
                CHAT.reset()
                self._json(200, {"ok": True})
            else:
                self._json(404, {"error": "Not found."})
        except BridgeError as exc:
            self._json(exc.status, {"error": str(exc)})
        except Exception as exc:  # keep the server up; never echo internals to the client
            print(f"unexpected error: {type(exc).__name__}: {exc}", file=sys.stderr)
            self._json(500, {"error": "The bridge hit an unexpected error."})


def main() -> int:
    if not TOKEN:
        print(f"No token in {TOKEN_FILE}. Create one before starting the bridge.", file=sys.stderr)
        return 78  # EX_CONFIG
    server = ThreadingHTTPServer((BIND, PORT), Handler)
    server.daemon_threads = True
    print(f"muse-g2-bridge listening on {BIND}:{PORT} at {time.strftime('%H:%M:%S')}", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
