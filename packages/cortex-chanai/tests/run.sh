#!/bin/sh
# Host-side tests for cortex-chanai: the scorer, planner and the engine on
# fixture phys, surveys and scans (test.uc), then the router glue (sys.uc,
# the daemon CLI and the rpcd plugin) against stub nl80211 / ubus / uci /
# uloop modules (glue.uc). Uses the OpenWrt host ucode unless UCODE is set.
set -ef
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$here")
top=$(cd "$pkg/../.." && pwd)
# the OpenWrt tree: this checkout's, or the one of the checkout a git
# worktree lives in
wrt=$top/openwrt
d=$top
while [ ! -x "$wrt/staging_dir/hostpkg/bin/ucode" ] && [ "$d" != / ]; do
	d=$(dirname "$d")
	wrt=$d/openwrt
done
UCODE=${UCODE:-$wrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode || true)
[ -n "$UCODE" ] || { echo "no host ucode: build the OpenWrt host tools or set UCODE" >&2; exit 1; }
LIBS="-L $pkg/files/lib/*.uc -L $top/packages/cortex-speedtest/files/lib/*.uc"
SO="$wrt/staging_dir/hostpkg/lib/ucode"
[ -d "$SO" ] && LIBS="$LIBS -L $SO/*.so"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "== scorer, planner, engine"
"$UCODE" -S $LIBS -D FIXTURES="$here/fixtures" "$here/test.uc"

echo "== glue: sys env, CLI, rpcd plugin (stub modules)"
"$UCODE" -S -L "$here/stubs/*.uc" $LIBS -D FIXTURES="$here/fixtures" -D TMP="$tmp" -D PKG="$pkg" "$here/glue.uc"

echo "== daemon CLI on the stub router"
cli() { CHANAI_STUB=$tmp/stub.json CHANAI_STUB_LOG=$tmp/stub.log "$UCODE" -S -L "$here/stubs/*.uc" $LIBS "$pkg/files/cortex-chanai.uc" "$@"; }
cli optimize radio1 --run "$tmp/d" > "$tmp/q.json"
cli optimize 'radio1;x' --run "$tmp/d" > "$tmp/bad.json"
cli daemon --run "$tmp/d" --persist "$tmp/d/persist.jsonl" --sysfs "$tmp/ieee80211"
cli status --run "$tmp/d" > "$tmp/status.json"
python3 - "$tmp" <<'PY'
import json, os, sys
t = sys.argv[1]
q = json.load(open(t + '/q.json'))
assert q['ok'] and q['queued'], q
assert json.load(open(t + '/bad.json'))['ok'] is False
s = json.load(open(t + '/status.json'))
r = {x['name']: x for x in s['radios']}
r0 = r['radio0']
assert r0['state'] == 'disabled' and r0['up'] is False, r0
# a radio that is off still reports its phy readout (found by device path)
assert r0['phy_name'] == 'phy0' and r0['width'] == 20, r0
assert [c['channel'] for c in r0['channels'] if c['usable']] == [1, 6, 11], r0['channels']
assert r0['band_default'] is True and r0['scan'] is None and r0['samples'] == [], r0
r1 = r['radio1']
assert r1['up'] and r1['channel'] == 36 and r1['width'] == 80, r1
assert r1['dfs']['available'] is False and r1['dfs']['reason'] == 'no_radar_detection', r1['dfs']
assert r1['width160']['available'] is False, r1['width160']
assert r1['width160']['reasons'] == ['no_radar_detection', 'not_verified'], r1['width160']
assert r1['scan'] == {'supported': True, 'reason': None, 'detail': None}, r1['scan']
assert s['tz_offset'] is not None and s['busy_bytes'] == 1000000, s
assert r1['last_request']['cmd'] == 'optimize' and r1['last_request']['id'] == q['id'], r1['last_request']
usable = [c['channel'] for c in r1['channels'] if c['usable']]
assert usable == [36, 40, 44, 48, 149, 153, 157, 161], usable
assert r1['plan_channels'] == [36, 40, 44, 48, 149, 153, 157, 161], r1['plan_channels']
assert not os.listdir(t + '/d/req'), os.listdir(t + '/d/req')
log = [json.loads(l) for l in open(t + '/stub.log') if l.strip()]
assert not any(e['kind'] == 'subscribe' for e in log), 'hostapd subscription: hostapd would notify every probe request'
assert [e['cmds'] for e in log if e['kind'] == 'nl-listener'] == [[94, 88]], 'nl80211 radar / channel-switch listener'
assert any(e['kind'] == 'nl80211' and e['cmd'] == 33 for e in log), 'optimize did not scan'
bad = [e for e in log if e['kind'] == 'ubus' and (e['method'] not in ('status', 'get_status') or e['obj'] not in ('network.wireless', 'hostapd.phy1-ap0'))]
assert not bad, bad
h = json.load(open(t + '/d/history.json'))
assert h and h[-1]['type'] == 'scan' and h[-1]['trigger'] == 'manual', h
radar = [e for e in h if e['type'] == 'radar']
assert len(radar) == 1 and radar[0]['to']['channel'] == 52 and radar[0]['result'] == 'detected', radar
print('daemon: radio1 ch %d/%d MHz, %s after optimize (%s); radio0 %s; %d ubus calls, none a switch or restart' % (
    r1['channel'], r1['width'], h[-1]['result'], h[-1].get('reason'), r['radio0']['state'],
    sum(1 for e in log if e['kind'] == 'ubus')))
PY
echo "all ok"
