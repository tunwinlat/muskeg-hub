import base64
import hashlib
import http.server
import ssl
from pathlib import Path


class Fixture(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/probe" or self.headers.get("Upgrade", "").lower() != "websocket":
            self.send_error(404)
            return
        key = self.headers.get("Sec-WebSocket-Key", "")
        if not key:
            self.send_error(400)
            return
        accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
        ).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        payload = b"disposable-linux-wsl2"
        self.wfile.write(bytes((0x81, len(payload))) + payload + b"\x88\x00")


with http.server.HTTPServer(("127.0.0.1", 0), Fixture) as server:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("server.pem", "server.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    Path("port").write_text(str(server.server_port))
    server.serve_forever()
