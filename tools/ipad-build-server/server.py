"""Serve signed BellBot device builds from a single operator-selected checkout."""

import argparse
import base64
import hmac
import html
import json
import logging
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ROOT = Path(__file__).resolve().parents[2]


class Builder:
    def __init__(self, state, derived):
        self.derived = derived
        self.products = derived / "Build/Products/Release-iphoneos"
        self.log = state / "build.log"
        self.receipt = state / "ready.json"
        self.lock = threading.Lock()
        self.running = False
        self.downloads = 0
        self.message = "Ready to build."
        self.ready = None
        if self.receipt.exists() and (self.products / "Concierge.app").is_dir():
            receipt = json.loads(self.receipt.read_text())
            if receipt["derived"] == str(derived):
                self.ready = receipt["description"]

    def start(self, web_ui=False):
        with self.lock:
            if self.running or self.downloads:
                return False
            self.receipt.unlink(missing_ok=True)
            self.ready = None
            self.running = True
            self.message = "Building and signing BellBot…"
        threading.Thread(target=self.build, args=(web_ui,), daemon=True).start()
        return True

    def build(self, web_ui):
        try:
            revision = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"],
                                               cwd=ROOT, text=True).strip()
            if subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT):
                revision += " with local changes"
            with self.log.open("w") as log:
                subprocess.run([ROOT / "scripts/build-shared-ipad.sh", self.derived],
                               cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True,
                               env={**os.environ, "BELLBOT_WEB_UI_DEFAULT": "YES" if web_ui else "NO"})
            built_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
            interface = "Web UI" if web_ui else "Native UI"
            description = f"{revision} · {interface} · {built_at}"
            tmp = self.receipt.with_suffix(".tmp")
            tmp.write_text(json.dumps({"description": description, "derived": str(self.derived)}))
            tmp.replace(self.receipt)
            with self.lock:
                self.ready = description
                self.message = "Build succeeded."
        except Exception:
            logging.exception("Build failed")
            with self.lock:
                self.message = "Build failed. The Mac operator can check .build-ipad-server/build.log."
        finally:
            with self.lock:
                self.running = False


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, data=b"", content_type="text/plain; charset=utf-8", headers=()):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def authenticated(self):
        supplied = self.headers.get("Authorization", "").encode("utf-8")
        if hmac.compare_digest(supplied, self.server.authorization):
            return True
        self.reply(401, b"Sign in with the team build password.\n",
                   headers=[("WWW-Authenticate", 'Basic realm="BellBot iPad builds"')])
        return False

    def do_GET(self):
        if not self.authenticated():
            return
        builder = self.server.builder
        if self.path == "/BellBot.ipa":
            self.download(builder)
            return
        if self.path != "/":
            self.reply(404)
            return
        with builder.lock:
            message = html.escape(builder.message)
            ready = html.escape(builder.ready or "")
            disabled = " disabled" if builder.running or builder.downloads else ""
            refresh = '<meta http-equiv="refresh" content="5">' if builder.running or builder.downloads else ""
        artifact = f'<p><a href="/BellBot.ipa">Download signed IPA</a><br><small>{ready}</small></p>' if ready else ""
        page = f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">{refresh}
<title>BellBot iPad builds</title><style>
body{{font:1.1rem/1.5 -apple-system,system-ui,sans-serif;max-width:38rem;margin:12vh auto;padding:0 1.5rem;color:#202830}}
button{{font:inherit;padding:.5em 1em}}small{{color:#53606c}}</style></head>
<body><main><h1>BellBot iPad builds</h1><p>{message}</p>
<form method="post" action="/build"><button{disabled}>Build with native UI</button>
<button formaction="/build/web"{disabled}>Build with web UI</button></form>
{artifact}</main></body></html>"""
        self.reply(200, page.encode(), "text/html; charset=utf-8")

    def do_POST(self):
        if not self.authenticated():
            return
        if self.path not in ("/build", "/build/web"):
            self.reply(404)
            return
        if (self.headers.get("Origin") != "https://" + self.headers.get("Host", "")
                and self.headers.get("X-BellBot-Build") != "1"):
            self.reply(403, b"Submit the build form on this server.\n")
            return
        if not self.server.builder.start(web_ui=self.path == "/build/web"):
            self.reply(409, b"A build or download is in progress. Try again when it finishes.\n")
            return
        self.reply(303, headers=[("Location", "/")])

    def download(self, builder):
        with builder.lock:
            available = builder.ready and not builder.running
            if available:
                builder.downloads += 1
        if not available:
            self.reply(409, b"Build a signed app first.\n")
            return
        try:
            # Stream the ZIP so the Mac does not need a second GB for each IPA.
            command = ["/usr/bin/tar", "-cf", "-", "--format", "zip", "--no-mac-metadata",
                       "--no-xattrs", "--options", "zip:compression=store",
                       "-s", r"|^Concierge\.app|Payload/Concierge.app|", "Concierge.app"]
            with subprocess.Popen(command, cwd=builder.products, stdout=subprocess.PIPE) as archive:
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", 'attachment; filename="BellBot.ipa"')
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                try:
                    shutil.copyfileobj(archive.stdout, self.wfile, length=256 * 1024)
                finally:
                    archive.stdout.close()
                if archive.wait():
                    logging.error("Failed to finish streaming the IPA")
        finally:
            with builder.lock:
                builder.downloads -= 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--derived-data", required=True, type=Path)
    parser.add_argument("--host", required=True)
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    os.umask(0o077)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(args.state / "cert.pem", args.state / "key.pem")
    token = (args.state / "token").read_text().strip()
    if not token:
        parser.error("Empty build password")
    with ThreadingHTTPServer((args.host, args.port), Handler) as server:
        server.authorization = b"Basic " + base64.b64encode(f"team:{token}".encode())
        server.builder = Builder(args.state, args.derived_data.resolve())
        # Complete TLS handshakes on worker threads, bounded by a socket timeout.
        def accept():
            sock, address = server.socket.accept()
            sock.settimeout(30)
            return tls.wrap_socket(sock, server_side=True, do_handshake_on_connect=False), address
        server.get_request = accept
        server.serve_forever()


if __name__ == "__main__":
    main()
