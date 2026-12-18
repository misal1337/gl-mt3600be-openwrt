#!/bin/sh
# Default Wi-Fi: "Beryl 2.4G" and "Beryl 5.0G", on and open (no password,
# set one after logging in), instead of OpenWrt's
# switched-off "OpenWrt". Only networks still called "OpenWrt" are changed, and only
# once per fresh flash (the marker), so a name you set is never touched.
MARK=/etc/beryl7-ssids-done
[ -f "$MARK" ] && exit 0
. /lib/functions.sh

# "Flint 2.4G" and "Flint 5.0G" on the Flint 2
NAME=Beryl
grep -qx 'glinet,gl-mt6000' /tmp/sysinfo/board_name 2>/dev/null && NAME=Flint
# "Slate 2.4G", "Slate 5.0G" and "Slate 6G" on the Slate 7 Pro
grep -qx 'glinet,gl-be10000' /tmp/sysinfo/board_name 2>/dev/null && NAME=Slate

done=0
rename() {
	local s=$1 dev band
	[ "$(uci -q get wireless.$s.ssid)" = OpenWrt ] || return 0
	dev=$(uci -q get wireless.$s.device)
	band=$(uci -q get wireless.$dev.band)
	case "$band" in
		2g) uci set wireless.$s.ssid="$NAME 2.4G" ;;
		5g) uci set wireless.$s.ssid="$NAME 5.0G"
			# 5 GHz at 160 MHz on channel 40 once the radios have a country:
			# without one (world rules) 160 MHz is not allowed and the radio
			# would not start, so beryl7-country switches it then (marker)
			touch /etc/beryl7-5g160 ;;
		6g) uci set wireless.$s.ssid="$NAME 6G" ;;
		*) return 0 ;;
	esac
	# 6 GHz has no unencrypted networks: open there is Enhanced Open (OWE),
	# still without a password
	if [ "$band" = 6g ]; then
		uci set wireless.$s.encryption=owe
		uci set wireless.$s.ieee80211w=2
	else
		uci set wireless.$s.encryption=none
	fi
	uci -q delete wireless.$s.key
	uci set wireless.$s.disabled=0
	uci -q delete wireless.$dev.disabled
	done=1
}
config_load wireless
config_foreach rename wifi-iface
[ $done = 1 ] && {
	uci commit wireless; touch "$MARK"
	# from the hotplug script: wifi may already be up with the old config
	[ "$1" = reload ] && (sleep 2; wifi reload) >/dev/null 2>&1 &
}
exit 0
