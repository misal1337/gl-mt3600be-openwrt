#!/bin/sh
# Host-side tests: the library (test.uc), the CLI end to end against a fake
# GitHub API and asset server (fake_server.py) with stand-ins for
# sysupgrade, and the web UI's Markdown renderer
# (md-test.js, with gjs or node when one is installed).
set -ef
here=$(cd "$(dirname "$0")" && pwd)
pkg=$(dirname "$here")
top=$(cd "$pkg/../.." && pwd)
UCODE=${UCODE:-$top/openwrt/staging_dir/hostpkg/bin/ucode}
[ -x "$UCODE" ] || UCODE=$(command -v ucode)
FWTOOL=${FWTOOL:-$top/openwrt/staging_dir/host/bin/fwtool}
LIBS="-L $pkg/files/lib/*.uc -L $top/openwrt/staging_dir/hostpkg/lib/ucode/*.so"

"$UCODE" -S $LIBS "$here/test.uc"

tmp=$(mktemp -d)
srv=
trap 'kill $srv 2>/dev/null; [ -n "$KEEP" ] || rm -rf "$tmp"' EXIT

# a small "image" with fwtool metadata for the board
mkdir -p "$tmp/assets"
head -c 300000 /dev/urandom > "$tmp/assets/firmware.bin"
echo '{ "metadata_version": "1.1", "compat_version": "1.0", "supported_devices": ["nokia,g-2425g"], "version": {} }' > "$tmp/meta.json"
"$FWTOOL" -I "$tmp/meta.json" "$tmp/assets/firmware.bin"

python3 "$here/fake_server.py" "$tmp/assets" > "$tmp/port" &
srv=$!
while [ ! -s "$tmp/port" ]; do sleep 0.1; done
port=$(cat "$tmp/port")
base=http://127.0.0.1:$port
mode() { curl -fsS "$base/mode/$1" >/dev/null; }

# stand-ins: sysupgrade -T passes unless $tmp/T-fail exists; sysupgrade -v
# only records its arguments, and fails to save the settings as many times as
# $tmp/V-fail says
cat > "$tmp/sysupgrade" <<EOF
#!/bin/sh
if [ "\$1" = -T ]; then [ -e "$tmp/T-fail" ] && { echo "Image check failed."; exit 1; }; exit 0; fi
echo "\$@" >> "$tmp/sysupgrade.log"
n=\$(cat "$tmp/V-fail" 2>/dev/null || echo 0)
[ "\$n" -gt 0 ] || exit 0
echo \$((n - 1)) > "$tmp/V-fail"
echo etc/config/network; echo 'tar: etc/x.json: No such file or directory'; echo 'Failed to create the configuration backup.'
exit 1
EOF
chmod +x "$tmp/sysupgrade"
printf 'RELEASE=v2026.12.1\nFLAVOUR=release\n' > "$tmp/rel"
printf 'RELEASE=dev-0123456789\nFLAVOUR=dev\n' > "$tmp/rel-dev"
: > "$tmp/nokey"
echo 'ssh-ed25519 AAAA test' > "$tmp/key"
printf 'MemAvailable:   87976 kB\n' > "$tmp/mem"
printf 'MemAvailable:   300 kB\n' > "$tmp/mem-low"

# how the CLI runs itself in the background (no globs through the shell)
cat > "$tmp/self" <<EOF
#!/bin/sh
exec "$UCODE" -S -L '$pkg/files/lib/*.uc' -L '$top/openwrt/staging_dir/hostpkg/lib/ucode/*.so' "$pkg/files/cortex-update.uc" "\$@"
EOF
chmod +x "$tmp/self"

S=$tmp/run
cli() {
	# the defaults first: a later --option overrides them
	"$UCODE" -S $LIBS "$pkg/files/cortex-update.uc" --state "$S" --api "$base/repos/o/r/releases/latest" \
		--allow-http --no-log --sysupgrade "$tmp/sysupgrade" --settle 0 --fwtool "$FWTOOL" \
		--meminfo "$tmp/mem" --cacert "$tmp/none" --self "$tmp/self" --spawn-log "$tmp/spawn.log" "$@"
}
j() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$@"; }
check() { if eval "$1"; then echo "ok   $2"; else echo "FAIL $2"; exit 1; fi; }
age() { python3 - "$S/state.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d['last_attempt'] -= 120; json.dump(d, open(p, 'w'))
PY
}
REL="--release-file $tmp/rel --rom-key $tmp/nokey"
DEV="--release-file $tmp/rel-dev --rom-key $tmp/key"

# check: the state file
cli check $REL > "$tmp/o"
check '[ "$(j $S/state.json "d[\"release\"][\"tag\"]")" = v2026.12.2 ]' 'check: state.json has the tag'
check '[ "$(j $S/state.json "d[\"error\"]")" = None ] && [ "$(j $S/state.json "d[\"last_check\"] > 0")" = True ]' 'check: last_check set, no error'
check '[ "$(j $S/state.json "d[\"release\"][\"asset\"][\"size\"]")" -gt 300000 ]' 'check: asset size'
check '[ "$(j $S/state.json "\"<script>\" in d[\"release\"][\"body\"]")" = True ]' 'check: changelog body stored raw (the UI escapes it)'
check '[ "$(j $S/state.json "d[\"etag\"] is not None")" = True ]' 'check: ETag kept'
cli status $REL > "$tmp/o"
check '[ "$(j $tmp/o "d[\"installed\"][\"release\"]")" = v2026.12.1 ]' 'status: installed release'

# the cache: a second check within the minute makes no request; then a 304
n0=$(curl -fsS "$base/stats" | python3 -c 'import json,sys; print(json.load(sys.stdin)["api"])')
cli check --force $REL > "$tmp/o"
n1=$(curl -fsS "$base/stats" | python3 -c 'import json,sys; print(json.load(sys.stdin)["api"])')
check '[ "$n0" = "$n1" ] && [ "$(j $tmp/o "d[\"cached\"]")" = True ]' 'check: cached within a minute, no request'
cli check --max-age 3600 $REL > "$tmp/o"
check '[ "$(j $tmp/o "d.get(\"cached\")")" = True ]' 'check --max-age: served from the cache'
age
lc0=$(j $S/state.json 'd["last_check"]')
sleep 1
cli check $REL > "$tmp/o"
check '[ "$(j $S/state.json "d[\"last_check\"]")" -gt "$lc0" ] && [ "$(j $S/state.json "d[\"release\"][\"tag\"]")" = v2026.12.2 ]' 'check: 304 Not Modified keeps the release'

# rate limit: recorded, and no further request until the reset
age; mode ratelimit
cli check $REL > "$tmp/o" || true
check '[ "$(j $S/state.json "d[\"rate_reset\"]")" = 4102444800 ]' 'check: rate limit recorded'
check '[ "$(j $S/state.json "d[\"release\"][\"tag\"]")" = v2026.12.2 ]' 'check: rate limit keeps the known release'
n0=$(curl -fsS "$base/stats" | python3 -c 'import json,sys; print(json.load(sys.stdin)["api"])')
age; cli check --force $REL > "$tmp/o" || true
n1=$(curl -fsS "$base/stats" | python3 -c 'import json,sys; print(json.load(sys.stdin)["api"])')
check '[ "$n0" = "$n1" ]' 'check: no request while rate-limited'
mode ok
python3 - "$S/state.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d.pop('rate_reset'); d['last_attempt'] -= 120; json.dump(d, open(p, 'w'))
PY

# download: not enough memory
cli download --wait $REL --meminfo "$tmp/mem-low" > "$tmp/o" || true
check '[ "$(j $tmp/o "\"not enough free memory\" in d[\"error\"]")" = True ]' 'download: refused under 2x the image size in RAM'

# download: SHA-256 mismatch
mode badsums
cli download --wait $REL > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"error\"].startswith(\"SHA-256 mismatch\")")" = True ]' 'download: SHA-256 mismatch refused'
check '[ ! -e $S/firmware.bin ] && [ "$(j $S/progress.json "d[\"phase\"]")" = failed ]' 'download: mismatching image deleted'
cli install --force-flavour --wait $REL > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"ok\"]")" = False ] && [ ! -e $tmp/sysupgrade.log ]' 'install: refused without a verified image'
mode ok

# download: sysupgrade -T refuses
touch "$tmp/T-fail"
cli download --wait $REL > "$tmp/o" || true
check '[ "$(j $tmp/o "\"sysupgrade -T refused\" in d[\"error\"]")" = True ]' 'download: sysupgrade -T failure refused'
rm -f "$tmp/T-fail"

# download: wrong board
cli download --wait $REL --board other,board > "$tmp/o" || true
check '[ "$(j $tmp/o "\"not for this router\" in d[\"error\"]")" = True ]' 'download: other board refused (fwtool metadata)'

# download: a line that drops is continued where it stopped
mode cut
cli download --wait $REL --retry-wait 0 > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"ok\"]")" = True ]' 'download: continued after the line dropped'
rm -f "$S/firmware.bin" "$S/progress.json"
mode ok
cli cancel > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"error\"]")" = "no download is running" ]' 'cancel: nothing to cancel'

# download in the background, then ready
cli download $REL > "$tmp/o"
check '[ "$(j $tmp/o "d[\"started\"]")" = True ]' 'download: started in the background'
for _ in $(seq 100); do [ "$(j $S/progress.json 'd["phase"]')" = ready ] && break; sleep 0.1; done
check '[ "$(j $S/progress.json "d[\"phase\"]")" = ready ] && [ "$(j $S/progress.json "d[\"percent\"]")" = 100 ]' 'download: verified, 100 %'
check '[ "$(j $S/progress.json "d[\"sha256\"]")" = "$(sha256sum $tmp/assets/firmware.bin | cut -c1-64)" ]' 'download: SHA-256 recorded'

# install: dev flavour refused without --force-flavour
cli install --wait $DEV > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"error\"]")" = flavour ] && [ ! -e $tmp/sysupgrade.log ]' 'install: dev build refused without --force-flavour'
cli install $DEV > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"error\"]")" = flavour ]' 'install (background): dev refusal is immediate'

# install: a tampered image is refused at install time
cp "$S/firmware.bin" "$tmp/good.bin"
printf 'X' | dd of="$S/firmware.bin" bs=1 seek=1000 conv=notrunc 2>/dev/null
cli install --wait $REL > "$tmp/o" || true
check '[ "$(j $tmp/o "d[\"error\"].startswith(\"SHA-256 mismatch\")")" = True ] && [ ! -e $tmp/sysupgrade.log ]' 'install: image changed since the download refused'

# a fresh download, then install on a dev box with the confirmation
cli download --wait $REL > "$tmp/o"
cli install --force-flavour --wait $DEV > "$tmp/o"
check '[ "$(j $tmp/o "d[\"installing\"]")" = True ]' 'install: dev build with --force-flavour'
check 'grep -qx -- "-v $S/firmware.bin" $tmp/sysupgrade.log' 'install: sysupgrade -v FILE (settings kept)'
check '[ "$(j $S/progress.json "d[\"phase\"]")" = installing ]' 'install: phase installing'
rm -f "$tmp/sysupgrade.log"

# sysupgrade cannot save the settings: once is tried again, twice is said
cli download --wait $REL > "$tmp/o"
echo 1 > "$tmp/V-fail"
cli install --force-flavour --wait $DEV > "$tmp/o"
check '[ "$(j $tmp/o "d[\"installing\"]")" = True ] && [ "$(wc -l < $tmp/sysupgrade.log)" = 2 ]' 'install: the settings are saved at the second try'
cli download --wait $REL > "$tmp/o"
echo 2 > "$tmp/V-fail"
cli install --force-flavour --wait $DEV > "$tmp/o" || true
check '[ "$(j $S/progress.json "d[\"phase\"]")" = failed ] && [ "$(j $S/progress.json "\"No such file\" in d[\"error\"]")" = True ]' 'install: a stopped install is failed, with the reason'
check '[ ! -e $S/install.lock ]' 'install: the lock is released after it'
rm -f "$tmp/V-fail" "$tmp/sysupgrade.log"

# the auto-install gate, through "auto" (cron)
mode newtag; age
AUTO_ON='{"auto_install":"1"}'
cli auto $DEV --settings "$AUTO_ON" > "$tmp/o" || true
check '[ ! -e $tmp/sysupgrade.log ] && [ "$(j $tmp/o "d[\"install\"]")" = False ]' 'auto: dev build never installs'
check '[ "$(j $S/state.json "d[\"release\"][\"tag\"]")" = v2026.12.9 ]' 'auto: the check ran'
age
cli auto --release-file "$tmp/rel-dev" --rom-key "$tmp/nokey" --settings "$AUTO_ON" > "$tmp/o" || true
check '[ ! -e $tmp/sysupgrade.log ]' 'auto: dev-* installed version never installs'
age
cli auto $REL --settings '{"auto_install":"0"}' > "$tmp/o" || true
check '[ ! -e $tmp/sysupgrade.log ] && [ "$(j $tmp/o "d[\"reason\"]")" = "automatic installation is off" ]' 'auto: off by default'
age
cli auto $REL --settings '{"enabled":"0","auto_install":"1"}' > "$tmp/o" || true
check '[ ! -e $tmp/sysupgrade.log ] && [ -n "$(j $tmp/o "d[\"skipped\"]")" ]' 'auto: checks off, nothing runs'
age
cli auto $REL --settings "$AUTO_ON" > "$tmp/o"
check 'grep -qx -- "-v $S/firmware.bin" $tmp/sysupgrade.log' 'auto: release build, older v-tag, auto_install=1 installs'
check '[ "$(j $S/progress.json "d[\"tag\"]")" = v2026.12.9 ]' 'auto: installed the new tag'

# the run dir must be a private directory of ours: a symlink or a
# world-writable directory is refused before anything runs
ln -s "$S" "$tmp/run-link"
cli status $REL --state "$tmp/run-link" > "$tmp/o" || true
check '[ "$(j $tmp/o "\"not a directory\" in d[\"error\"]")" = True ]' 'run dir: symlink refused'
mkdir "$tmp/run-open"; chmod 0777 "$tmp/run-open"
cli status $REL --state "$tmp/run-open" > "$tmp/o" || true
check '[ "$(j $tmp/o "\"writable by others\" in d[\"error\"]")" = True ]' 'run dir: world-writable refused'
cli status $REL --state "$tmp/run-new" > "$tmp/o"
check '[ "$(stat -c %a "$tmp/run-new")" = 700 ]' 'run dir: created 0700'

# download: the URLs in state.json are checked again before curl runs
cp "$S/state.json" "$tmp/state.good"
python3 - "$S/state.json" <<'PY2'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d['release']['asset']['url'] = 'file:///etc/passwd'; json.dump(d, open(p, 'w'))
PY2
rm -f "$S/progress.json"
cli download --wait $REL > "$tmp/o" || true
check '[ "$(j $tmp/o "\"download links\" in d[\"error\"]")" = True ]' 'download: a non-release URL in state.json refused'
cp "$tmp/state.good" "$S/state.json"

# the Markdown renderer of the web UI (escaping)
js=$(command -v gjs || command -v node || true)
if [ -n "$js" ]; then
	"$js" "$here/md-test.js" "$top/packages/luci-app-cortex/htdocs/luci-static/resources/cortex/update.js"
else
	echo "skip md-test.js (no gjs or node)"
fi

echo "cortex-update: all tests passed"
