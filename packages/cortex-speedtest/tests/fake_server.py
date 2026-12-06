#!/usr/bin/env python3
"""Minimal speedtest.net (Ookla) TCP protocol server for the tests:
HI, PING, DOWNLOAD n, UPLOAD n 0, QUIT, plus STATS (JSON counters, for
the tests). Prints the port, then serves until killed. Optional rate cap
(bytes/s per connection) as argv[1]; BIND and PORT from the environment.

It checks the upload framing strictly, as a real server would rely on it:
each UPLOAD body must fill the request to exactly n bytes and end in
"\\n", and the next line must again be a command. Violations are counted
in STATS.errors."""
import json, os, socket, sys, threading, time

CAP = int(sys.argv[1]) if len(sys.argv) > 1 else 0
COMMANDS = (b'HI', b'PING', b'DOWNLOAD', b'UPLOAD', b'QUIT', b'STATS')
lock = threading.Lock()
stats = {'conns': 0, 'downloads': 0, 'uploads': 0, 'down_bytes': 0, 'up_bytes': 0, 'errors': 0, 'last_error': None}


def count(**kw):
    with lock:
        for k, v in kw.items():
            if k == 'last_error':
                stats[k] = v
            else:
                stats[k] += v


def serve(c):
    f = c.makefile('rb')
    count(conns=1)
    try:
        while True:
            line = f.readline()
            if not line:
                return
            w = line.split()
            if not w:
                continue
            if w[0] not in COMMANDS:
                count(errors=1, last_error='bad command %r' % line[:40])
                return
            if w[0] == b'HI':
                c.sendall(b'HELLO 2.11 (2.11.0) fake\n')
            elif w[0] == b'PING':
                c.sendall(b'PONG %d\n' % int(time.time() * 1000))
            elif w[0] == b'STATS':
                with lock:
                    c.sendall(json.dumps(stats).encode() + b'\n')
            elif w[0] == b'DOWNLOAD':
                n = int(w[1]); head = b'DOWNLOAD '; sent = 0
                count(downloads=1)
                chunk = b'x' * 65536
                while sent < n:
                    m = min(len(chunk), n - sent)
                    data = (head + chunk)[:m] if sent == 0 else chunk[:m]
                    if sent + m == n:
                        data = data[:-1] + b'\n'
                    c.sendall(data); sent += m
                    count(down_bytes=m)
                    if CAP: time.sleep(m / CAP)
            elif w[0] == b'UPLOAD':
                n = int(w[1]); left = n - len(line); last = b''
                while left > 0:
                    d = f.read1(min(65536, left)) if hasattr(f, 'read1') else f.read(min(65536, left))
                    if not d:
                        return
                    left -= len(d); last = d[-1:]
                    count(up_bytes=len(d))
                    if CAP: time.sleep(len(d) / CAP)
                if last != b'\n':
                    count(errors=1, last_error='upload body does not end in a newline')
                count(uploads=1)
                c.sendall(b'OK %d %d\n' % (n, int(time.time() * 1000)))
            elif w[0] == b'QUIT':
                return
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass
    finally:
        c.close()

s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind((os.environ.get('BIND', '127.0.0.1'), int(os.environ.get('PORT', '0')))); s.listen(64)
print(s.getsockname()[1], flush=True)
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
