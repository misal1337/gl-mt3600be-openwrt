#!/usr/bin/env python3
"""Fake GitHub API and asset server for the cortex-update host tests.

argv[1] is a directory with the assets (firmware.bin, SHA256SUMS). Prints
the port, then serves until killed:

  /repos/o/r/releases/latest   the release JSON (asset URLs point back
                               here); 304 when If-None-Match matches the
                               ETag; counts requests in /stats
  /mode/<name>                 switch the API's answer: ok, ratelimit,
                               notfound, prerelease, badsums (SHA256SUMS
                               with a wrong hash), newtag (tag v2026.12.9),
                               cut (the image 100000 bytes at a time)
  /assets/<file>               the files from argv[1]
  /stats                       {"api": n, "assets": n}
"""
import hashlib, http.server, json, os, socketserver, sys, threading

ASSET = 'openwrt-econet-en7528-nokia_g-2425g-squashfs-sysupgrade.bin'
root = sys.argv[1]
state = {'mode': 'ok', 'api': 0, 'assets': 0}
lock = threading.Lock()


def release(port):
    img = open(os.path.join(root, 'firmware.bin'), 'rb').read()
    tag = 'v2026.12.9' if state['mode'] == 'newtag' else 'v2026.12.2'
    base = 'http://127.0.0.1:%d/assets/' % port
    return {
        'tag_name': tag,
        'name': 'OpenWrt for the Nokia G-2425G ' + tag,
        'draft': False,
        'prerelease': state['mode'] == 'prerelease',
        'published_at': '2026-12-01T20:33:13Z',
        'html_url': 'https://github.com/o/r/releases/tag/' + tag,
        'body': "## What's new in %s\n\n- cortex: a <script>alert(1)</script> fix\n- [link](javascript:alert(1))\n\n## Install\n" % tag,
        'assets': [
            {'name': 'install.sh', 'size': 10, 'browser_download_url': base + 'install.sh'},
            {'name': ASSET, 'size': len(img), 'browser_download_url': base + 'firmware.bin'},
            {'name': 'SHA256SUMS', 'size': 100, 'browser_download_url': base + 'SHA256SUMS'},
        ],
    }


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body=b'', headers=()):
        self.send_response(code)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        p = self.path
        port = self.server.server_address[1]
        if p.startswith('/mode/'):
            state['mode'] = p[6:]
            return self.send(200, b'ok')
        if p == '/stats':
            return self.send(200, json.dumps({'api': state['api'], 'assets': state['assets']}).encode())
        if p == '/repos/o/r/releases/latest':
            with lock:
                state['api'] += 1
            if state['mode'] == 'ratelimit':
                return self.send(403, b'{"message":"API rate limit exceeded"}',
                                 [('X-RateLimit-Remaining', '0'), ('X-RateLimit-Reset', '4102444800')])
            if state['mode'] == 'notfound':
                return self.send(404, b'{"message":"Not Found"}')
            body = json.dumps(release(port)).encode()
            etag = '"%s"' % hashlib.sha1(body).hexdigest()
            if self.headers.get('If-None-Match') == etag:
                return self.send(304, b'', [('ETag', etag)])
            return self.send(200, body, [('ETag', etag), ('Content-Type', 'application/json'),
                                         ('X-RateLimit-Remaining', '59')])
        if p.startswith('/assets/'):
            with lock:
                state['assets'] += 1
            name = p[8:]
            if name == 'SHA256SUMS':
                img = open(os.path.join(root, 'firmware.bin'), 'rb').read()
                h = hashlib.sha256(img).hexdigest()
                if state['mode'] == 'badsums':
                    h = '0' * 64
                body = ('%s  install.sh\n%s  %s\n' % ('1' * 64, h, ASSET)).encode()
                return self.send(200, body)
            f = os.path.join(root, os.path.basename(name))
            if os.path.isfile(f):
                body = open(f, 'rb').read()
                if state['mode'] == 'cut':
                    # 100000 bytes, then the line drops; continued by Range
                    r = self.headers.get('Range', '')
                    at = int(r[6:].split('-')[0]) if r.startswith('bytes=') else 0
                    self.send_response(206 if r else 200)
                    if r:
                        self.send_header('Content-Range', 'bytes %d-%d/%d' % (at, len(body) - 1, len(body)))
                    self.send_header('Content-Length', str(len(body) - at))
                    self.end_headers()
                    self.wfile.write(body[at:at + 100000])
                    self.close_connection = True
                    return
                return self.send(200, body)
            return self.send(404, b'')
        self.send(404, b'')


class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


srv = S(('127.0.0.1', int(os.environ.get('PORT', '0'))), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
