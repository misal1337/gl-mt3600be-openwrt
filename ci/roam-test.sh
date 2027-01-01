#!/bin/sh
# How the repeater picks its next access point (neophoenix-roam): made-up scan
# results, among them 5 and 6 GHz side by side as on the Slate 7 Pro. Run by
# lint.sh: sh ci/roam-test.sh; nothing real is touched.
set -- "${1:-$(dirname "$0")/../packages/luci-app-cortex/root/usr/sbin/neophoenix-roam}"
# (dash passes no arguments to a sourced file: "lib" goes in as $1)
R=$1; set -- lib; . "$R"
t=$(printf '\t'); r="bssid / frequency / signal level / flags / ssid"
F=0; ok() { if [ "$2" = "$3" ]; then echo "PASS roam: $1"; else echo "FAIL roam: $1: '$2', not '$3'"; F=1; fi; }
b() { printf '%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "[WPA2]" "${4:-Hotel WiFi}"; }
S="Hotel WiFi"
ok "same channel, 8 dB better" "$(b 02:00:00:00:00:02 5180 -62 | pick "$S" me 5180 -70 0 0)" "02:00:00:00:00:02 -62 5180"
ok "same channel, 7 dB: stays" "$(b 02:00:00:00:00:02 5180 -63 | pick "$S" me 5180 -70 1 0)" ""
ok "another name never" "$(b 02:00:00:00:00:02 5180 -40 Other | pick "$S" me 5180 -70 1 1)" ""
ok "another channel only when allowed" "$(b 02:00:00:00:00:03 5745 -50 | pick "$S" me 5180 -72 0 0)" ""
ok "another channel" "$(b 02:00:00:00:00:03 5745 -50 | pick "$S" me 5180 -72 1 0)" "02:00:00:00:00:03 -50 5745"
ok "radar channel only at the end" "$(b 02:00:00:00:00:03 5500 -50 | pick "$S" me 5180 -72 1 0)" ""
ok "radar channel, very weak" "$(b 02:00:00:00:00:03 5500 -50 | pick "$S" me 5180 -82 1 1)" "02:00:00:00:00:03 -50 5500"
ok "5 GHz never to 6 GHz" "$(b 02:00:00:00:00:06 5975 -40 | pick "$S" me 5180 -80 1 1)" ""
ok "6 GHz never to 5 GHz" "$(b 02:00:00:00:00:05 5180 -40 | pick "$S" me 5975 -80 1 1)" ""
ok "6 GHz to 6 GHz" "$( (b 02:00:00:00:00:05 5180 -40; b 02:00:00:00:00:06 6055 -55) | pick "$S" me 5975 -75 1 0)" "02:00:00:00:00:06 -55 6055"
ok "never to 2.4 GHz" "$(b 02:00:00:00:00:01 2412 -30 | pick "$S" me 5180 -80 1 1)" ""
ok "channels seen, own band only" "$( (b a:1 5745 -80; b a:2 5745 -70; b a:3 2412 -50; b a:4 5975 -50; b a:5 5220 -90; b a:6 5180 -60) | seen "$S" 5180)" "5745,5220"
ok "merge" "$(merge 5180 5745,5180,5220)" "5180,5745,5220"; ok "merge empty" "$(merge "" "")" ""
iw() { printf '\t* 5180 MHz [36] \n\t* 5955 MHz [1] \n\t* 5975 MHz [5] \n\t* 6055 MHz [21] \n\t* 6135 MHz [37] (disabled)\n\t* 2412 MHz [1] \n'; }
ok "6 GHz scan: preferred, allowed channels" "$(band_freqs x 6)" "5975,6055"; ok "bands" "$(band_of 2412)$(band_of 5885)$(band_of 5955)" "256"
# the band: hours of made-up signal, 4 s a turn. s6, s5, s2: what the scans see
# ("" = nothing), sg: the link's own signal; on6..: the band the repeater is on
ok "strongest" "$(printf 'BSS a\n\tfreq: 5180.0\n\tsignal: -70.00 dBm\n\tSSID: Hotel WiFi\nBSS b\n\tfreq: 5745\n\tsignal: -61.00 dBm\n\tSSID: Hotel WiFi\nBSS c\n\tfreq: 5180\n\tsignal: -30.00 dBm\n\tSSID: Other\nBSS d\n\tfreq: 2412\n\tsignal: -20.00 dBm\n\tSSID: Hotel WiFi\n' | strongest "$S" 5)" -61
uptime_s() { now=$T; }; log() { :; };
section_of() { sec=trm_uplink1_${on}g; }; uci() { echo x; }
LK=$(mktemp); trap 'rm -f "$LK"' EXIT; looks() { wc -l < "$LK" | tr -d " "; }
look_at() { echo >> "$LK"; eval "echo \"\$s$3\""; }
change_band() { bwant=$2; [ "$refuse" = "${2##*_}" ] || { on=${2##*_}; on=${on%g}; }; [ "$refuse" != "${2##*_}" ] || bsec=; hist="$hist$T:$on "; lastband=$now lown=0 upn=0 look=60 lastlook=-999; }
run() { # seconds
	local e=$((T + $1))
	while [ $T -lt $e ]; do T=$((T + 4)); eval "sg=\$s$on"; [ -n "$wave" ] && sg=$((sg + (T / 4 * 7) % (2 * wave + 1) - wave)); other_band nix "$S" "$on" "$sg" || :; done
}
start() { : > "$LK"; T=1000 on=$1 hist= wave= refuse= lown=0 lastband=-9999 upn=0 upat=0 uphold=0 downs=0 lastlook=-999 look=60 bsec= bwant=; }
bands() { echo "$hist" | sed 's/[0-9]*://g; s/ $//'; }
start 6; s6=-79 s5=-50 s2=-40; run 36000; ok "6 GHz at -79 dBm stays for ten hours" "$(bands)" ""; ok "and nothing is scanned" "$(looks)" 0
start 6; s6=-76 s5=-50 s2=-40 wave=6; run 36000; ok "between -70 and -82 dBm, up and down: stays" "$(bands)" ""
start 6; s6=-85; run 32; s6=-70; run 3600; ok "a dip of half a minute: stays" "$(bands)" ""
start 6; s6=-84 s5=-60 s2=-50; run 120; ok "as good as lost: 5 GHz" "$(bands)" 5; ok "after 40 s" "$hist" "1040:5 "
start 6; s6=-84 s5=-77 s2=-60; run 120; ok "5 GHz weak too: 2.4 GHz" "$(bands)" 2
start 6; s6=-84 s5=-80 s2=-82; run 3600; ok "nothing better: stays" "$(bands)" ""; n=$(looks); [ $n -ge 10 ] && [ $n -le 32 ]; ok "and looks less and less often ($n)" $? 0
start 5; s6= s5=-85 s2=-65; run 120; ok "5 GHz lost: 2.4 GHz" "$(bands)" 2
start 5; s6=-66 s5=-50 s2=-40; run 36000; ok "6 GHz at -66 dBm: stays on 5 GHz" "$(bands)" ""
start 5; s6=-60 s5=-50 s2=-40; run 800; ok "6 GHz strong, not long enough" "$(bands)" ""; run 400; ok "6 GHz strong for a while: up" "$(bands)" 6
start 6; s6=-84 s5=-60 s2=-50; run 60; s6=-55; run 1700; ok "back within 30 minutes: stays" "$(bands)" 5; run 900; ok "then up again" "$(bands)" "5 6"
start 5; s6=-60 refuse=6g; run 86400; n=$(bands | wc -w); [ "$n" -le 9 ]; ok "6 GHz strong but refuses: $n tries in a day" $? 0
start 5; s5=-60 s2=-50; i=0; while [ $i -lt 1440 ]; do s6=-60; [ $on = 6 ] && s6=-85; run 60; i=$((i + 1)); done; n=$(bands | wc -w); [ "$n" -le 12 ]; ok "the worst case, strong in scans and lost when joined: $n changes in a day" $? 0
exit $F
