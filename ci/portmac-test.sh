#!/bin/sh
# Flint 2: a MAC address of its own for each LAN port that is a WAN
# (26-neophoenix-portmac), on made-up configs; and netifd: an address in a
# port's device section comes with the reload and goes with the next one.
# Runs on a router; the script is given in $S.
T=/tmp/np-pm; F=0; rm -rf $T; mkdir -p $T/net/eth0
echo 94:83:c4:a1:f2:03 > $T/net/eth0/address
ok() { if [ "$2" = "$3" ]; then echo "PASS port MAC: $1"; else echo "FAIL port MAC: $1: '$2', not '$3'"; F=1; fi; }
u() { command uci -c $T/c -t $T/s "$@"; }
# a config, then the script on it
run() { ( uci() { u "$@"; }; SYS=$T/net; UCI_CONFIG_DIR=$T/c; . "$S" ); }
new() { rm -rf $T/c $T/s; mkdir -p $T/c $T/s; cat > $T/c/network; }
dev() { u show network | grep -c "macaddr='$1'"; }

new <<'E'
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
config interface 'wan'
	option device 'eth1'
	option proto 'dhcp'
E
sum=$(md5sum < $T/c/network); run
ok "an address per port" "$(for n in 1 2 3 4 5; do u -q get neophoenix.portmac.lan$n; done | tr '\n' ' ')" "96:83:c4:b1:f2:03 96:83:c4:c1:f2:03 96:83:c4:d1:f2:03 96:83:c4:e1:f2:03 96:83:c4:f1:f2:03 "
ok "no LAN port is a WAN: network as it was" "$(u show network | grep -c macaddr)" 0
u set neophoenix.portmac.lan2=02:00:00:00:00:02; u commit neophoenix; run
ok "again: the addresses stay" "$(u get neophoenix.portmac.lan2)" 02:00:00:00:00:02

new <<'E'
config interface 'wan2'
	option device 'lan2'
	option proto 'dhcp'
config interface 'wan3'
	option device 'lan3.35'
	option proto 'pppoe'
config interface 'wan4'
	option device 'lan4'
	option macaddr '02:11:22:33:44:55'
config interface 'wan5'
	option device 'lan5'
	option cortex_lan '1'
config device 'mtu'
	option name 'lan3'
	option mtu '1508'
E
run; run
ok "WANs from before: lan2, and lan3 with its VLAN and MTU" "$(dev 96:83:c4:c1:f2:03)$(u -q get network.mtu.macaddr)" 196:83:c4:d1:f2:03
ok "MAC Address Clone and a parked WAN stay as they are" "$(dev 96:83:c4:e1:f2:03)$(dev 96:83:c4:f1:f2:03)" 00
ok "one device section more, also when run again" "$(u show network | grep -c '=device$')" 2
rm $T/net/eth0/address; new </dev/null; run
ok "no address to start from: nothing made up" "$(u show neophoenix | grep -c lan)" 0

# netifd, with a made-up port
if ip link add npm0 type veth peer name npm1 2>/dev/null; then
	mac() { cat /sys/class/net/npm0/address; }
	was=$(mac)
	uci set network.npmi=interface; uci set network.npmi.proto=static; uci set network.npmi.device=npm0; uci set network.npmi.ipaddr=192.0.2.77/30
	uci set network.npmd=device; uci set network.npmd.name=npm0; uci set network.npmd.macaddr=96:83:c4:b1:f2:03; uci commit network
	ubus call network reload; sleep 4
	ok "netifd sets it" "$(mac)" 96:83:c4:b1:f2:03
	uci delete network.npmd; uci delete network.npmi; uci commit network; ubus call network reload; sleep 4
	ok "and puts the port's own back" "$(mac)" "$was"
	ip link del npm0
fi
rm -rf $T; exit $F
