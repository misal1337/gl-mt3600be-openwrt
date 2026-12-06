#!/bin/sh
# Default Wi-Fi names: "Beryl 2.4G" and "Beryl 5.0G" instead of OpenWrt's
# "OpenWrt". Only networks still called "OpenWrt" are renamed, and only
# once per fresh flash (the marker), so a name you set is never touched.
MARK=/etc/beryl7-ssids-done
[ -f "$MARK" ] && exit 0
. /lib/functions.sh

done=0
rename() {
	local s=$1 dev band
	[ "$(uci -q get wireless.$s.ssid)" = OpenWrt ] || return 0
	dev=$(uci -q get wireless.$s.device)
	band=$(uci -q get wireless.$dev.band)
	case "$band" in
		2g) uci set wireless.$s.ssid='Beryl 2.4G' ;;
		5g) uci set wireless.$s.ssid='Beryl 5.0G' ;;
		*) return 0 ;;
	esac
	done=1
}
config_load wireless
config_foreach rename wifi-iface
[ $done = 1 ] && { uci commit wireless; touch "$MARK"; }
exit 0
