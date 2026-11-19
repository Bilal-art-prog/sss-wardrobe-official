"""SSS AI worker: a small local HTTP service the admin panel calls for
background removal (BiRefNet) and optional enhancement (Real-ESRGAN).

Run:   ai-worker\\.venv\\Scripts\\python.exe ai-worker\\server.py
       (or: npm run worker)

API (same contract a future cloud service can implement):
  GET  /health                    -> {ok, models, busy, version}
  POST /v1/cutout  JSON body:
       {"image": "<base64 jpeg/png/webp>", "box": [ymin,xmin,ymax,xmax] (0-1000, optional),
        "enhance": false}
     -> {"cutout": "<base64 png>", "enhanced": "<base64 png>"|null, "width", "height",
         "origin": [x, y] (cut-out's top-left corner in the original photo),
         "timings": {...}, "notes": [...], "cached": bool}

Security: listens on 127.0.0.1 only; accepts browser requests only from the
origins in SSS_WORKER_ORIGINS; rejects unknown Host headers (DNS rebinding).
It holds no secrets and stores nothing on disk.
Settings (environment): SSS_WORKER_PORT (default 8765),
  SSS_WORKER_ORIGINS (comma separated; default: localhost/127.0.0.1 on ports 3000 and 3001)
"""
import base64
import binascii
import hashlib
import io
import json
import os
import threading
import time
import traceback
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageOps, UnidentifiedImageError

import pipeline

VERSION = "1.1.0"
PORT = int(os.environ.get("SSS_WORKER_PORT", "8765"))
ORIGINS = {o.strip().rstrip("/") for o in os.environ.get("SSS_WORKER_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000,http://localhost:3001,http://127.0.0.1:3001").split(",") if o.strip()}
MAX_BODY = 30 * 1024 * 1024          # base64 of a ~20 MB photo
MAX_PIXELS = 40_000_000
ALLOWED_FORMATS = {"JPEG", "PNG", "WEBP"}
CACHE_SIZE = 16

Image.MAX_IMAGE_PIXELS = MAX_PIXELS

print(f"[worker] loading models ...", flush=True)
PIPE = pipeline.Pipeline()
print(f"[worker] BiRefNet_lite ready in {PIPE.load_seconds:.1f}s", flush=True)

WORK_LOCK = threading.Lock()          # CPU-bound: one photo at a time, others queue
CACHE = OrderedDict()                 # duplicate requests return the saved result
CACHE_LOCK = threading.Lock()
busy = False


def png_b64(img):
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=False)
    return base64.b64encode(buf.getvalue()).decode("ascii")


class Handler(BaseHTTPRequestHandler):
    server_version = "SSSWorker/" + VERSION
    sys_version = ""

    def log_message(self, fmt, *args):  # quieter default log
        pass

    # ---------- helpers ----------
    def _origin_ok(self):
        origin = self.headers.get("Origin")
        return origin is None or origin.rstrip("/") in ORIGINS

    def _host_ok(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0].strip("[]").lower()
        return host in ("localhost", "127.0.0.1")

    def _send(self, status, body):
        data = json.dumps(body).encode("utf-8")
        self.send_response(status)
        origin = self.headers.get("Origin")
        if origin and origin.rstrip("/") in ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def _error(self, status, code, message):
        self._send(status, {"code": code, "message": message})

    def _guard(self):
        if not self._host_ok():
            self._error(403, "not_allowed", "Unknown host")
            return False
        if not self._origin_ok():
            self._error(403, "not_allowed", "This website is not allowed to use the AI worker")
            return False
        return True

    # ---------- routes ----------
    def do_OPTIONS(self):
        if not self._host_ok() or not self._origin_ok():
            self.send_response(403)
            self.end_headers()
            return
        self.send_response(204)
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        if not self._guard():
            return
        if self.path.split("?")[0] == "/health":
            return self._send(200, {"ok": True, "version": VERSION, "busy": busy,
                                    "models": {"birefnet": "BiRefNet_lite", "realesrgan": "realesr-general-x4v3 (loads on first use)"}})
        self._error(404, "not_found", "Not found")

    def do_POST(self):
        global busy
        if not self._guard():
            return
        if self.path.split("?")[0] != "/v1/cutout":
            return self._error(404, "not_found", "Not found")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._error(400, "invalid_request", "Bad Content-Length")
        if length <= 0:
            return self._error(400, "invalid_request", "Empty request")
        if length > MAX_BODY:
            return self._error(413, "too_large", "Photo is too large (max about 20 MB)")
        try:
            body = json.loads(self.rfile.read(length))
            raw = base64.b64decode(body.get("image", ""), validate=True)
        except (ValueError, binascii.Error):
            return self._error(400, "invalid_request", "Request must be JSON with a base64 image")

        def is_box(b):
            return isinstance(b, list) and len(b) == 4 and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in b)

        box = body.get("box")
        if box is not None and not is_box(box):
            return self._error(400, "invalid_request", "box must be [ymin, xmin, ymax, xmax]")
        enhance = body.get("enhance") is True

        try:
            probe = Image.open(io.BytesIO(raw))
            fmt = probe.format
            probe.verify()
            if fmt not in ALLOWED_FORMATS:
                return self._error(400, "invalid_image", "Use a JPG, PNG or WebP photo")
            img = Image.open(io.BytesIO(raw))
            img.load()
            # Phone photos often store their rotation in EXIF. Browsers (and so Gemini's product
            # box and the admin's touch-up) see the rotated photo, so the worker must too.
            img = ImageOps.exif_transpose(img)
        except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
            return self._error(400, "invalid_image", "This file is not a readable photo")

        key = hashlib.sha256(raw + json.dumps([box, enhance, VERSION]).encode()).hexdigest()
        t0 = time.perf_counter()
        with WORK_LOCK:  # queue: one photo at a time; a duplicate waiting here gets the cached result
            with CACHE_LOCK:
                hit = CACHE.get(key)
                if hit:
                    CACHE.move_to_end(key)
            if not hit:
                busy = True
                try:
                    r = PIPE.process(img, box=box, enhance=enhance)
                    hit = {"cutout": png_b64(r["cutout"]), "enhanced": png_b64(r["enhanced"]) if r["enhanced"] else None,
                           "width": r["cutout"].width, "height": r["cutout"].height, "origin": [int(v) for v in r["origin"]],
                           "timings": r["timings"], "notes": r["notes"]}
                except Exception:
                    traceback.print_exc()
                    return self._error(500, "processing_failed", "The photo could not be processed")
                finally:
                    busy = False
                with CACHE_LOCK:
                    CACHE[key] = hit
                    while len(CACHE) > CACHE_SIZE:
                        CACHE.popitem(last=False)
                cached = False
            else:
                cached = True
        out = dict(hit, cached=cached)
        print(f"[worker] {img.width}x{img.height} box={'yes' if box else 'no'} enhance={enhance} -> {out['width']}x{out['height']} in {time.perf_counter() - t0:.1f}s{' (cached)' if cached else ''} {'; '.join(out['notes'])}", flush=True)
        self._send(200, out)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[worker] SSS AI worker on http://127.0.0.1:{PORT}  (allowed origins: {', '.join(sorted(ORIGINS))})", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
