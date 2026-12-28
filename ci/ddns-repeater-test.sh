#!/bin/sh
# Which connection a DDNS name follows (neophoenix-wanfollow ddns_follow): cable
# and USB first, the Wi-Fi repeater only when nothing else is up and its address
# is public. Runs on a router: made-up interfaces and uci, nothing real is touched.
T=/tmp/np-ddnsr; rm -rf $T; mkdir -p $T; F=0
W=${W:-/usr/sbin/neophoenix-wanfollow}
. /lib/functions/neophoenix.sh
for f in is_uplink offline primary v6of has_v6 is_repeater ddns_uplinks repeater_for ddns_follow; do sed -n "/^$f() {/,/^}/p" $W; done |
	sed "s#/etc/config/ddns#$T/conf#; s#/etc/init.d/ddns#true#g; s#/usr/sbin/neophoenix-vpnguard#$T/none#g; s#/var/run/mwan3track#$T/track#" > $T/f.sh
. $T/f.sh
log() { :; }
ubus() { case "$3" in network.interface) echo "{\"interface\":[$(cat $T/ifs)]}" ;; *) grep "\"interface\":\"${3#network.interface.}\"" $T/ifs | sed 's/,$//' ;; esac; }
uci() { [ "$1" = -q ] && shift; case "$1" in
	get) sed -n "s/^$2='\(.*\)'$/\1/p" $T/conf | tail -n1 ;;
	show) grep "^$2" $T/conf ;;
	set) echo "${2%%=*}='${2#*=}'" >> $T/conf ;; esac; }
conf() { printf '%s\n' "network.wan.proto='dhcp'" "network.wan6.proto='dhcpv6'" "network.trm_wwan.proto='dhcp'" "network.trm_wwan6.proto='dhcpv6'" \
	"ddns.a=service" "ddns.a.enabled='1'" "ddns.a.ip_source='network'" "ddns.a.ip_network='$1'" \
	"ddns.b=service" "ddns.b.enabled='1'" "ddns.b.use_ipv6='1'" "ddns.b.ip_source='script'" "ddns.b.ip_script='/usr/libexec/neophoenix-ddns-ip6 ${1}6'" "ddns.b.ip_network='${1}6'" > $T/conf; }
v4() { echo "{\"interface\":\"$1\",\"up\":true,\"metric\":$2,\"ipv4-address\":[{\"address\":\"$3\"}],\"route\":[{\"target\":\"0.0.0.0\",\"mask\":0}]}$4"; }
v6() { echo "{\"interface\":\"$1\",\"up\":true,\"ipv6-address\":[{\"address\":\"$2\"}],\"route\":[]}$3"; }
go() { ddns_follow "$(primary)"; echo "$(uci get ddns.a.ip_network) $(uci get ddns.b.ip_network)"; }
ok() { if [ "$2" = "$3" ]; then echo "PASS ddns repeater: $1"; else echo "FAIL ddns repeater: $1: '$2', not '$3'"; F=1; fi; }
conf wan; { v4 trm_wwan 1 203.0.113.9 ,; v6 trm_wwan6 2001:db8::9 ,; v4 wan 5 192.168.1.5 ,; v6 wan6 2001:db8:1::5; } > $T/ifs; ok "a cable is up: stays on it" "$(go)" "wan wan6"
{ v4 trm_wwan 1 203.0.113.9 ,; v6 trm_wwan6 2001:db8::9; } > $T/ifs; ok "only the repeater, public" "$(go)" "trm_wwan trm_wwan6"
{ v4 trm_wwan 1 203.0.113.9 ,; v4 wan 5 192.168.1.5 ,; v6 wan6 2001:db8:1::5; } > $T/ifs; ok "the cable is back: back on it" "$(go)" "wan wan6"
for a in 10.1.2.3 172.20.0.4 192.168.43.7 100.72.0.9; do { v4 trm_wwan 1 $a ,; v6 trm_wwan6 fd00::9; } > $T/ifs; ok "only the repeater, $a and a ULA: stays" "$(go)" "wan wan6"; done
{ v4 trm_wwan 1 192.168.43.7 ,; v6 trm_wwan6 2001:db8::9; } > $T/ifs; ok "private IPv4, public IPv6: only IPv6 moves" "$(go)" "wan trm_wwan6"
ok "its IPv6 finder too" "$(uci get ddns.b.ip_script)" "/usr/libexec/neophoenix-ddns-ip6 trm_wwan6"
conf wan; { v4 trm_wwan 9 192.168.43.7 ,; v6 trm_wwan6 2001:db8::9 ,; v4 wan 1 198.51.100.4; } > $T/ifs; ok "a cable without IPv6 is the Primary: stays" "$(go)" "wan wan6"
{ v4 trm_wwan 1 203.0.113.9 ,; v6 trm_wwan6 2001:db8::9; } > $T/ifs; uci set ddns.b.cortex_fixed=1; uci set ddns.a.cortex_fixed=1; ok "pinned: never moved" "$(go)" "wan wan6"
rm -rf $T; exit $F
