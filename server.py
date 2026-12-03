"""Local JLPT workbook. Run with Python 3.10+."""

import argparse
import json
import mimetypes
import os
import re
import sqlite3
import threading
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from urllib.parse import unquote, urlsplit

from explanations import ExplanationError, Explanations

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"


def settings():
    values = {}
    env_file = ROOT / ".env"
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8-sig").splitlines():
            key, sep, path = line.partition("=")
            if sep and not key.lstrip().startswith("#"):
                value = path.strip()
                if value[:1] in {'"', "'"} and value.endswith(value[0]):
                    value = value[1:-1]
                values[key.strip()] = value
    return {**values, **os.environ}


def configured_bank():
    value = settings().get("JLPT_ZIP_PATH")
    if not value:
        raise ValueError("請在專案 .env 設定 JLPT_ZIP_PATH，或用 --zip 指定題庫。")
    return ROOT / Path(value).expanduser()


class Bank:
    def __init__(self, archive):
        self.archive = archive
        self.papers = {}
        self.media = {}
        self.audio_lock = threading.Lock()
        self.audio_name = None
        self.audio_data = None
        for name in archive.namelist():
            path = PurePosixPath(name)
            if len(path.parts) < 4:
                continue
            paper = path.parts[2]
            if not re.fullmatch(r"\d{4}-\d{2}_N[1-5](?:_vietnam)?", paper):
                continue
            if path.suffix == ".json" and len(path.parts) == 4:
                self.papers[paper] = name
            elif path.suffix in {".mp3", ".jpg"}:
                self.media["/".join(path.parts[2:])] = name

    def read(self, name):
        if not name.endswith(".mp3"):
            return self.archive.read(name)
        with self.audio_lock:
            if name != self.audio_name:
                self.audio_data = self.archive.read(name)
                self.audio_name = name
            return self.audio_data


def byte_range(header, size):
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", header)
    if not match or not any(match.groups()) or not size:
        raise ValueError
    first, last = match.groups()
    if first:
        start = int(first)
        end = min(int(last), size - 1) if last else size - 1
    else:
        start, end = max(0, size - int(last)), size - 1
    if start > end:
        raise ValueError
    return start, end


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            self.explain()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def explain(self):
        if self.path != "/api/explanation":
            self.send_error(404)
            return
        port = self.server.server_port
        host = self.headers.get("Host", "")
        if (
            host not in {f"127.0.0.1:{port}", f"localhost:{port}"}
            or self.headers.get("Origin", f"http://{host}") != f"http://{host}"
        ):
            self.send_error(403)
            return
        streaming = disconnected = False

        def emit(event):
            nonlocal streaming, disconnected
            if disconnected:
                return
            try:
                if not streaming:
                    streaming = True
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                self.wfile.write(("data: " + json.dumps(event, ensure_ascii=False) + "\n\n").encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                disconnected = True

        try:
            if self.headers.get_content_type() != "application/json":
                raise ExplanationError(415, "請使用 JSON 格式。")
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 2048:
                raise ExplanationError(400, "請求大小錯誤。")
            args = json.loads(self.rfile.read(size))
            if not isinstance(args, dict):
                raise ExplanationError(400, "請求格式錯誤。")
            config = settings()
            text = self.server.explanations.lookup(
                self.server.bank,
                args,
                config.get("OPENAI_MODEL") or "gpt-6.2-sol",
                config.get("OPENAI_API_KEY"),
                emit if args.get("generate") is True and args.get("stream") is True else None,
            )
            status, result = 200, {"explanation": text}
        except ExplanationError as exc:
            status, result = exc.status, {"error": str(exc)}
        except (ValueError, UnicodeError):
            status, result = 400, {"error": "請求資料無法讀取。"}
        except (sqlite3.Error, OSError):
            status, result = 500, {"error": "本機設定、題庫或解析快取無法讀寫。"}
        if streaming:
            emit({"done": True, **result} if status == 200 else result)
            return
        data = json.dumps(result, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_HEAD(self):
        self.serve(False)

    def do_GET(self):
        try:
            self.serve(True)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # Browsers can cancel an audio request when seeking.

    def serve(self, body):
        path = unquote(urlsplit(self.path).path)
        bank = self.server.bank
        audio = False
        member = None
        if path == "/api/papers":
            data = json.dumps(sorted(bank.papers, reverse=True)).encode()
            mime = "application/json"
        elif path.startswith("/api/paper/") and path[11:] in bank.papers:
            member = bank.papers[path[11:]]
            mime = "application/json"
        elif path.startswith("/media/") and path[7:] in bank.media:
            member = bank.media[path[7:]]
            audio = member.endswith(".mp3")
            mime = "audio/mpeg" if audio else "image/jpeg"
        elif path in {"/", "/app.js", "/style.css"}:
            file = WEB / (path[1:] or "index.html")
            data = file.read_bytes()
            mime = mimetypes.guess_type(file)[0] or "application/octet-stream"
        else:
            self.send_error(404)
            return
        etag = None
        if member:
            info = bank.archive.getinfo(member)
            size = info.file_size
            etag = f'"{info.CRC:08x}-{size:x}"'
            tags = self.headers.get("If-None-Match", "").split(",")
            if "Range" not in self.headers and any(
                tag.strip().removeprefix("W/") in {etag, "*"} for tag in tags
            ):
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                return
        else:
            size = len(data)
        status, start, end = 200, 0, size - 1
        if_range = self.headers.get("If-Range")
        if audio and "Range" in self.headers and (if_range is None or if_range.strip() == etag):
            try:
                start, end = byte_range(self.headers["Range"], size)
            except ValueError:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            status = 206
        if body and member:
            data = bank.read(member)
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Cache-Control", "no-cache")
        if etag:
            self.send_header("ETag", etag)
        if audio:
            self.send_header("Accept-Ranges", "bytes")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if body:
            self.wfile.write(memoryview(data)[start : end + 1])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--zip", type=Path)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--open-browser", action="store_true", help="Open the exam in the default browser")
    args = parser.parse_args()
    try:
        with zipfile.ZipFile(args.zip or configured_bank()) as archive:
            bank = Bank(archive)
            if not bank.papers:
                parser.exit(1, "No supported JLPT papers found in the ZIP.\n")
            with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
                server.bank = bank
                server.explanations = Explanations(ROOT / "explanations.sqlite3")
                url = f"http://127.0.0.1:{server.server_port}"
                print(f"{url} | {len(bank.papers)} papers", flush=True)
                if args.open_browser:
                    webbrowser.open(url)
                server.serve_forever()
    except (OSError, ValueError, zipfile.BadZipFile) as exc:
        parser.exit(1, f"{exc}\n")
    except KeyboardInterrupt:
        pass
