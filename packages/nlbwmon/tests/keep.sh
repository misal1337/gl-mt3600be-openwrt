#!/bin/sh
# nlbwmon-keep with made-up files: sh keep.sh [path of nlbwmon-keep]
K="${1:-$(dirname "$0")/../files/nlbwmon-keep.sh}"
W=$(mktemp -d /tmp/keep.XXXXXX); export NP_KEEP="$W/flash" NP_RAM="$W/ram" NP_NLBW=true
bad=0; ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; bad=1; fi; }
ino() { ls -i "$1" | awk '{ print $1 }'; }
mkdir -p "$NP_RAM" "$NP_KEEP"; F=20270101.db.gz
sh "$K" restore; ok "nothing saved yet" '[ -z "$(ls "$NP_RAM")" ]'
echo one | gzip > "$NP_RAM/$F"; sh "$K" save; ok "saved" 'cmp -s "$NP_RAM/$F" "$NP_KEEP/$F"'
i=$(ino "$NP_KEEP/$F"); sh "$K" save; ok "unchanged: not written again" '[ "$(ino "$NP_KEEP/$F")" = "$i" ]'
rm -rf "$NP_RAM"; sh "$K" restore; ok "back after a reboot" '[ "$(gzip -dc < "$NP_RAM/$F")" = one ]'
echo two | gzip > "$NP_RAM/$F"; sh "$K" restore; ok "a newer file in RAM stays" '[ "$(gzip -dc < "$NP_RAM/$F")" = two ]'
head -c 9 "$NP_KEEP/$F" > "$NP_RAM/$F"; sh "$K" save; ok "a damaged file never replaces a good one" '[ "$(gzip -dc < "$NP_KEEP/$F")" = one ]'
rm -rf "$NP_RAM"; head -c 9 "$NP_KEEP/$F" > "$NP_KEEP/20261201.db.gz"; echo x > "$NP_KEEP/$F.new"; sh "$K" restore 2>/dev/null
ok "a damaged file is not loaded, a half copy is removed" '[ "$(ls "$NP_RAM")" = "$F" ] && [ ! -e "$NP_KEEP/$F.new" ]'
for m in 01 02 03 04 05 06 07 08 09 10 11 12; do echo $m | gzip > "$NP_KEEP/2025${m}01.db.gz"; done; sh "$K" save
ok "the oldest periods go" '[ $(ls "$NP_KEEP" | wc -l) = 11 ] && [ -e "$NP_KEEP/$F" ] && [ ! -e "$NP_KEEP/20250101.db.gz" ]'
printf '#!/bin/sh\nexec sleep 60\n' > "$W/hang"; chmod +x "$W/hang"; echo three | gzip > "$NP_RAM/$F"; t=$(date +%s); NP_NLBW="$W/hang" sh "$K" save
ok "nlbwmon does not answer: saved all the same, in time" '[ $(($(date +%s) - t)) -lt 15 ] && [ "$(gzip -dc < "$NP_KEEP/$F")" = three ]'
rm -rf "$W"; exit $bad
