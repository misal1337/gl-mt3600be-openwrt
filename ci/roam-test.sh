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
exit $F
