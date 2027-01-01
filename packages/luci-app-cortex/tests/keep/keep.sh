#!/bin/sh
# neophoenix-keep with made-up files: sh keep.sh [path of neophoenix-keep]
K="${1:-$(dirname "$0")/../../root/usr/sbin/neophoenix-keep}"
W=$(mktemp -d /tmp/keep.XXXXXX); export NP_KEEP="$W/flash" NP_RAM="$W/ram" NP_NLBW=true NP_STATE="$W/state" NP_TMP="$W/tmp" NP_UBUS="$W/ubus"
bad=0; ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
ino() { ls -i "$1" | awk '{ print $1 }'; }
k() { sh "$K" "$1" 2>/dev/null; }
# the services' answers: what is in say-flows, say-devices is written; "no": no answer
cat > "$W/ubus" <<'U'
#!/bin/sh
W=$(dirname "$0"); case "$5" in flows_save) n=flows ;; save) n=devices ;; esac
[ "$(cat "$W/say-$n" 2>/dev/null)" != no ] || exit 7
[ ! -s "$W/say-$n" ] || cp "$W/say-$n" "$W/tmp/$n"
U
chmod +x "$W/ubus"
mkdir -p "$NP_RAM" "$NP_KEEP"; F=20270101.db.gz
k restore; ok "nothing saved yet" '[ -z "$(ls "$NP_RAM")$(ls "$NP_TMP")" ]'
echo one | gzip > "$NP_RAM/$F"; k usage; ok "usage saved" 'cmp -s "$NP_RAM/$F" "$NP_KEEP/$F" && [ -z "$(ls "$NP_STATE")" ]'
i=$(ino "$NP_KEEP/$F"); k usage; ok "unchanged: not written again" '[ "$(ino "$NP_KEEP/$F")" = "$i" ]'
mv "$NP_RAM" "$W/gone1"; k restore; ok "back after a reboot" '[ "$(gzip -dc < "$NP_RAM/$F")" = one ]'
echo two | gzip > "$NP_RAM/$F"; k restore; ok "a newer file in RAM stays" '[ "$(gzip -dc < "$NP_RAM/$F")" = two ]'
head -c 9 "$NP_KEEP/$F" > "$NP_RAM/$F"; k usage; ok "a damaged file never replaces a good one" '[ "$(gzip -dc < "$NP_KEEP/$F")" = one ]'
mv "$NP_RAM" "$W/gone2"; head -c 9 "$NP_KEEP/$F" > "$NP_KEEP/20261201.db.gz"; echo x > "$NP_KEEP/$F.new"; k restore
ok "a damaged file and a half copy are not loaded" '[ "$(ls "$NP_RAM")" = "$F" ]'
for m in 01 02 03 04 05 06 07 08 09 10 11 12; do echo $m | gzip > "$NP_KEEP/2025${m}01.db.gz"; done; k usage
ok "the oldest periods go" '[ $(ls "$NP_KEEP" | grep -c "gz$") = 11 ] && [ -e "$NP_KEEP/$F" ] && [ ! -e "$NP_KEEP/20250101.db.gz" ]'
echo list > "$W/say-flows"; echo graphs > "$W/say-devices"; k save
ok "flows and graphs saved, RAM free again" '[ "$(gzip -dc < "$NP_STATE/flows.gz")$(gzip -dc < "$NP_STATE/devices.gz")" = listgraphs ] && [ -z "$(ls "$NP_TMP")" ]'
ok "only root reads them" '[ "$(ls -l "$NP_STATE/flows.gz" | cut -c5-10)" = "------" ] || [ -n "$WINDIR" ]'
k restore; ok "there for the services at boot" '[ "$(cat "$NP_TMP/flows")$(cat "$NP_TMP/devices")" = listgraphs ]'
mv "$NP_TMP" "$W/gone3"; echo no > "$W/say-flows"; k save; ok "no answer: the saved one stays" '[ "$(gzip -dc < "$NP_STATE/flows.gz")" = list ]'
: > "$W/say-flows"; k save; ok "nothing to keep: the saved one goes" '[ ! -e "$NP_STATE/flows.gz" ] && [ -e "$NP_STATE/devices.gz" ]'
head -c 9 "$NP_STATE/devices.gz" > "$W/cut"; cp "$W/cut" "$NP_STATE/devices.gz"; k restore; ok "a damaged one is not used" '[ -z "$(ls "$NP_TMP")" ]'
printf '#!/bin/sh\nexec sleep 60\n' > "$W/hang"; chmod +x "$W/hang"; echo three | gzip > "$NP_RAM/$F"; t=$(date +%s); NP_NLBW="$W/hang" k usage
ok "nlbwmon does not answer: saved all the same, in time" '[ $(($(date +%s) - t)) -lt 15 ] && [ "$(gzip -dc < "$NP_KEEP/$F")" = three ]'
case "$W" in /tmp/keep.?*) rm -r "$W" ;; esac
exit $bad
