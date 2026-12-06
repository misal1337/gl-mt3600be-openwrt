#!/usr/bin/env python3
"""Fake servers for the cortex-latency host tests. Prints one JSON line
with the ports, then serves until killed:

  tcp   a listener that accepts and closes at once (TCP connect timing)
  full  a listener with a full accept queue that never accepts: further
        handshakes get no SYN-ACK, so connects time out
  https a small HTTPS site (self-signed cert from argv[1], key argv[2])
        with pages and icons for the favicon fetcher:
          /            icon links: SVG (skipped), mask-icon, 16 px, 48 px,
                       apple-touch-icon -> the 48 px PNG wins
          /svgonly/    rel=icon -> /evil.png: an SVG served as image/png
          /huge/       rel=icon -> /huge.png: a 150 KB PNG (over the cap)
          /redirect    302 -> /
          /to-http     302 -> http:// (refused: HTTPS only)
          /big-page/   a 600 KB page with the icon link at the top
          /favicon.ico a two-image ICO
"""
import http.server, json, os, socket, socketserver, ssl, struct, sys, threading, zlib


def png(w, h, pad=0):
    def chunk(t, d):
        return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    raw = b''.join(b'\x00' + b'\x80\x40\x20\xff' * w for _ in range(h))
    out = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw))
    if pad:
        out += chunk(b'tEXt', b'pad\x00' + os.urandom(pad // 2).hex().encode()[:pad])
    return out + chunk(b'IEND', b'')


def ico():
    p = png(16, 16)
    return struct.pack('<HHH', 0, 1, 2) + \
        struct.pack('<BBBBHHII', 16, 16, 0, 0, 1, 32, len(p), 6 + 32) + \
        struct.pack('<BBBBHHII', 16, 16, 0, 0, 1, 32, len(p), 6 + 32 + len(p)) + p + p


SVG = b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>'
PAGES = {
    '/': b'''<!doctype html><html><head><title>t</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<link rel="mask-icon" href="/mask.png" color="#000">
<link rel="icon" sizes="16x16" href="/i16.png">
<LINK REL="Icon" Sizes="48x48" HREF="/i48.png?v=1&amp;x=2">
<link href='/apple.png' rel='apple-touch-icon'>
</head><body>hello</body></html>''',
    '/svgonly/': b'<html><head><link rel="shortcut icon" href="/evil.png"></head></html>',
    '/huge/': b'<html><head><link rel="icon" href="/huge.png"></head></html>',
    '/big-page/': b'<html><head><link rel="icon" href="/i48.png?big"></head><body>' + b'x' * 600000 + b'</body></html>',
}
FILES = {
    '/i16.png': ('image/png', png(16, 16)),
    '/i48.png': ('image/png', png(48, 48)),
    '/apple.png': ('image/png', png(180, 180)),
    '/mask.png': ('image/png', png(8, 8)),
    '/icon.svg': ('image/svg+xml', SVG),
    '/evil.png': ('image/png', SVG),
    '/huge.png': ('image/png', png(8, 8, 150000)),
    '/favicon.ico': ('image/x-icon', ico()),
}
hits = []


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        hits.append(self.path)
        path = self.path.split('?')[0]
        if path == '/hits':
            return self.send(200, 'application/json', json.dumps(hits).encode())
        if path == '/redirect':
            return self.redirect('/')
        if path == '/to-http':
            return self.redirect('http://%s/' % self.headers['Host'])
        if path in PAGES:
            return self.send(200, 'text/html', PAGES[path])
        if path in FILES:
            return self.send(200, *FILES[path])
        self.send(404, 'text/plain', b'not found')

    def redirect(self, to):
        self.send_response(302)
        self.send_header('Location', to)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def send(self, code, ctype, body):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass


class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def tcp_accept_close(ls):
    while True:
        c, _ = ls.accept()
        c.close()


def main():
    ports = {}

    t = socket.socket()
    t.bind(('127.0.0.1', 0))
    t.listen(64)
    ports['tcp'] = t.getsockname()[1]
    threading.Thread(target=tcp_accept_close, args=(t,), daemon=True).start()

    # backlog 0: one pending connection fills the queue; we never accept
    f = socket.socket()
    f.bind(('127.0.0.1', 0))
    f.listen(0)
    ports['full'] = f.getsockname()[1]
    fill = []
    for _ in range(3):
        c = socket.socket()
        c.setblocking(False)
        c.connect_ex(('127.0.0.1', ports['full']))
        fill.append(c)

    if len(sys.argv) > 2:
        srv = S(('127.0.0.1', 0), H)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(sys.argv[1], sys.argv[2])
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
        ports['https'] = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()

    print(json.dumps(ports), flush=True)
    threading.Event().wait()


main()
