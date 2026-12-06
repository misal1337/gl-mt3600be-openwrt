#!/bin/sh
# Host-side tests: helpers, probes and the favicon fetcher against the fake
# servers (fake_server.py), then the CLI: two daemon cycles and an icon
# fetch, checked through the files the rpcd object reads.
set -ef
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$here")
top=$(cd "$pkg/../.." && pwd)
UCODE=${UCODE:-$top/openwrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode)
LIBS="-L $pkg/files/lib/*.uc -L $top/openwrt/staging_dir/hostpkg/lib/ucode/*.so"

tmp=$(mktemp -d)
srv=
trap 'kill $srv 2>/dev/null; rm -rf "$tmp"' EXIT

# a throwaway self-signed certificate for the fake HTTPS site
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=fav.example.com \
	-addext subjectAltName=DNS:fav.example.com -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null

python3 "$here/fake_server.py" "$tmp/cert.pem" "$tmp/key.pem" > "$tmp/ports" &
srv=$!
while [ ! -s "$tmp/ports" ]; do sleep 0.1; done
FAKE=$(cat "$tmp/ports")
tcp=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["tcp"])' "$tmp/ports")
https=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["https"])' "$tmp/ports")

FAKE=$FAKE CACERT=$tmp/cert.pem "$UCODE" -S $LIBS "$here/test.uc"

cli() { "$UCODE" -S $LIBS "$pkg/files/cortex-latency.uc" "$@"; }

# the daemon: two cycles over a TCP target (the fake port), a loopback
# ICMP target and a disabled one; status file and history as rpcd reads them
cat > "$tmp/cfg.json" <<EOF
{ "settings": { "interval": "30", "count": "3" },
  "targets": [
    { "id": "tcp", "name": "Fake", "host": "127.0.0.1", "method": "tcp" },
    { "id": "loop", "name": "Loop", "host": "::1", "method": "auto" },
    { "id": "off", "name": "Off", "host": "off.example.com", "enabled": "0" },
    { "id": "bad", "name": "Bad", "host": "http://x.example.com" } ] }
EOF
cli daemon --config "$tmp/cfg.json" --run "$tmp/run" --port "$tcp" --cycles 2 --sleep-ms 50 --no-icons 1 --quiet 1

# favicons through the CLI (as rpcd starts it), into a bounded directory
mkdir -p "$tmp/icons"
echo stale > "$tmp/icons/gone.img"
cat > "$tmp/icfg.json" <<EOF
{ "targets": [ { "id": "fav", "name": "Fav", "host": "fav.example.com" } ] }
EOF
cli icons --config "$tmp/icfg.json" --run "$tmp/run" --icons "$tmp/icons" --cacert "$tmp/cert.pem" \
	--resolve "fav.example.com:$https:127.0.0.1,fav.example.com:443:127.0.0.1" --base "https://fav.example.com:$https/" --no-http --quiet 1
hits() { curl -s --cacert "$tmp/cert.pem" --resolve "fav.example.com:$https:127.0.0.1" "https://fav.example.com:$https/hits" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))'; }
before=$(hits)
# not due again: no second fetch
cli icons --config "$tmp/icfg.json" --run "$tmp/run" --icons "$tmp/icons" --cacert "$tmp/cert.pem" \
	--resolve "fav.example.com:$https:127.0.0.1" --base "https://fav.example.com:$https/" --no-http --quiet 1

python3 - "$tmp" <<'PY'
import json, os, sys
t = sys.argv[1]
s = json.load(open(t + '/run/status.json'))
ts = s['targets']
assert set(ts) == {'tcp', 'loop'}, ts.keys()
f = ts['tcp']
assert f['method'] == 'tcp' and f['last']['sent'] == 3 and f['last']['lost'] == 0, f
assert f['stats']['samples'] == 2 and f['stats']['loss'] == 0 and 0 < f['stats']['avg'] < 100, f
assert len(f['spark']) == 2 and f['spark'][1][1] is not None, f['spark']
h = open(t + '/run/hist/tcp').read().splitlines()
assert h[0] == '# 127.0.0.1' and len(h) == 3 and h[1].endswith(' t'), h
assert sorted(os.listdir(t + '/run/hist')) == ['loop', 'tcp'], os.listdir(t + '/run/hist')
lp = ts['loop']
print('daemon: tcp %.2f ms over %d cycles; ::1 by %s (%s)' % (f['stats']['avg'], f['stats']['samples'], lp['method'], lp['error'] or '%.2f ms' % lp['stats']['avg']))
m = json.load(open(t + '/icons/fav.json'))
assert m['ok'] and m['type'] == 'png' and m['host'] == 'fav.example.com', m
img = open(t + '/icons/fav.img', 'rb').read()
assert img[:8] == b'\x89PNG\r\n\x1a\n' and len(img) == m['size'], len(img)
assert sorted(os.listdir(t + '/icons')) == ['fav.img', 'fav.json'], os.listdir(t + '/icons')
assert not os.listdir(t + '/run/pending'), os.listdir(t + '/run/pending')
print('icons: %s, %d bytes from %s' % (m['type'], m['size'], m['url']))
PY
# the second run fetched nothing (only the /hits request itself in between)
after=$(hits)
[ "$after" -eq $((before + 1)) ] || { echo "FAIL icons fetched again ($before -> $after)"; exit 1; }
echo "cli: ok"
