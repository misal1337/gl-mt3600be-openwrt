#!/bin/sh
# Host-side tests: helpers, and a short run (library and the CLI "run"
# command) against a local fake speedtest.net server.
set -ef
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$here")
top=$(cd "$pkg/../.." && pwd)
UCODE=${UCODE:-$top/openwrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode)
LIBS="-L $pkg/files/lib/*.uc -L $top/openwrt/staging_dir/hostpkg/lib/ucode/*.so"

tmp=$(mktemp -d)
python3 "$here/fake_server.py" > "$tmp/port" &
srv=$!
trap 'kill $srv 2>/dev/null; rm -rf "$tmp"' EXIT
while [ ! -s "$tmp/port" ]; do sleep 0.1; done
port=$(cat "$tmp/port")

FAKE_PORT=$port "$UCODE" -S $LIBS "$here/test.uc"

# the CLI worker end to end: status file and one history line. --kdev
# points the kernel engine at a missing device (no modprobe on the host),
# so "auto" must fall back to the userspace engine and say so.
"$UCODE" -S $LIBS "$pkg/files/cortex-speedtest.uc" run --job t1 --host "127.0.0.1:$port" \
	--streams 2 --duration 2 --state "$tmp/run" --history "$tmp/h.jsonl" --kdev "$tmp/no-device"
# --engine kernel without the module: a failed test, not a silent fallback
! "$UCODE" -S $LIBS "$pkg/files/cortex-speedtest.uc" run --job t2 --host "127.0.0.1:$port" \
	--streams 1 --duration 1 --state "$tmp/run2" --history "$tmp/h.jsonl" --kdev "$tmp/no-device" --engine kernel
python3 - "$tmp" <<'PY'
import json, sys
t = sys.argv[1]
s = json.load(open(t + '/run/status.json'))
s2 = json.load(open(t + '/run2/status.json'))
h = [json.loads(l) for l in open(t + '/h.jsonl')]
assert s['state'] == 'done' and s['progress'] == 1, s
assert s['down'] > 0 and s['up'] > 0 and s['latency'] is not None, s
assert len(s['live']['down']) >= 4 and len(s['live']['up']) >= 4, s['live']
assert s['engine'] == 'userspace' and s['engines'] == {'down': 'userspace', 'up': 'userspace'}, s
assert s2['state'] == 'failed' and 'kernel engine' in s2['error'], s2
assert len(h) == 2 and h[0]['id'] == 't1' and h[0]['down'] == s['down'] and h[0]['engine'] == 'userspace', h
assert h[0]['engines'] == {'down': 'userspace', 'up': 'userspace'}, h
assert h[1]['id'] == 't2' and h[1]['error'], h
print('cli run: down %s up %s Mbit/s, latency %s ms, jitter %s ms, engine %s' % (s['down'], s['up'], s['latency'], s['jitter'], s['engine']))
print('cli run, kernel engine forced without the module: %s' % s2['error'])
PY
