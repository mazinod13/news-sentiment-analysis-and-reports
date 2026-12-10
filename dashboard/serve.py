"""Serve the dashboard and proxy the API through the same origin.

    python dashboard/serve.py --api http://192.168.1.220:8000 --port 6789

The page and the API then share one origin, so the API needs no
API_CORS_ORIGINS entry. In the page's API settings, the base URL is this
server's own address (e.g. http://127.0.0.1:6789).

Standard library only; GET only, like the API itself.
"""

from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROXIED = ("/api/", "/healthz")
FORWARD_REQUEST = ("X-API-Key", "Accept", "Accept-Encoding")
FORWARD_RESPONSE = ("Content-Type", "Content-Encoding", "Cache-Control", "ETag")


class Handler(SimpleHTTPRequestHandler):
    upstream = ""

    def do_GET(self) -> None:
        if self.path.startswith(PROXIED):
            self.proxy()
        else:
            super().do_GET()

    def proxy(self) -> None:
        request = urllib.request.Request(self.upstream + self.path, method="GET")
        for name in FORWARD_REQUEST:
            if value := self.headers.get(name):
                request.add_header(name, value)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                self.relay(response.status, response.headers, response.read())
        except urllib.error.HTTPError as exc:   # 4xx/5xx: pass the API's own answer through
            self.relay(exc.code, exc.headers, exc.read())
        except (urllib.error.URLError, TimeoutError) as exc:
            reason = getattr(exc, "reason", exc)
            body = json.dumps({"error": f"API at {self.upstream} unreachable: {reason}"}).encode()
            self.relay(502, {"Content-Type": "application/json"}, body)

    def relay(self, status: int, headers, body: bytes) -> None:
        self.send_response(status)
        for name in FORWARD_RESPONSE:
            if value := headers.get(name):
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--api", required=True, help="API base URL, e.g. http://192.168.1.220:8000")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--bind", default="127.0.0.1", help="0.0.0.0 to serve other machines")
    args = parser.parse_args()

    Handler.upstream = args.api.rstrip("/")
    handler = partial(Handler, directory=str(HERE))
    with ThreadingHTTPServer((args.bind, args.port), handler) as server:
        print(f"dashboard on http://{args.bind}:{args.port}  ->  API {Handler.upstream}")
        server.serve_forever()


if __name__ == "__main__":
    main()
