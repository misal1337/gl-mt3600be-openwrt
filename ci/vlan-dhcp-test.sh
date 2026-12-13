#!/bin/sh
# Runs INSIDE the smoke VM (ci/smoke.sh: S 'sh -s' < this file).
#
# DHCP through a VLAN-filtering bridge on the real netifd of the OpenWrt
# base, on a throwaway bridge (br-t<n>, a new one per layout; a veth port;
# the client in a network namespace) so the VM's own LAN and SSH are never touched:
#   L1 plain bridge, network on br-t1                        -> lease
#   L2 the 1.5 layout: VLAN 1 with local_pvid, network on br-t2
#      (25.12's netifd has no local_pvid: the bridge is a tagged-only
#      member, untagged DHCP never reaches the network)       -> no lease
#   L3 the 1.6 layout: VLAN 1, network on br-t3.1            -> lease
# Prints "L<n> yes|no" per layout. Everything is removed at the end.

apk add kmod-veth ip-full >/dev/null 2>&1

cleanup() {
	ip netns del npt_c 2>/dev/null
	ip link del vt0 2>/dev/null
	uci -q delete network.npt_br
	uci -q delete network.npt_v1
	uci -q delete network.npt
	uci -q delete dhcp.npt
	uci -q del_list firewall.@zone[0].network=npt
	uci commit network; uci commit dhcp; uci commit firewall
}

cleanup
ip link add vt0 type veth peer name vt1 || { echo "L0 no-veth"; exit 0; }
ip netns add npt_c
ip link set vt1 netns npt_c
ip netns exec npt_c ip link set lo up
ip netns exec npt_c ip link set vt1 up

uci set network.npt=interface
uci set network.npt.proto=static
uci set network.npt.ipaddr=10.77.0.1
uci set network.npt.netmask=255.255.255.0
uci set dhcp.npt=dhcp
uci set dhcp.npt.interface=npt
uci set dhcp.npt.start=100
uci set dhcp.npt.limit=50
uci set dhcp.npt.leasetime=1h
# the lan zone (input ACCEPT) lets DHCP in
uci add_list firewall.@zone[0].network=npt
uci commit firewall
/etc/init.d/firewall reload >/dev/null 2>&1

layout() {
	# a new bridge each time: OpenWrt 25.12's netifd sets a bridge's VLAN
	# handling up when it creates it
	br=br-t$1
	uci -q delete network.npt_v1
	uci -q delete network.npt_br
	uci set network.npt_br=device
	uci set network.npt_br.name=$br
	uci set network.npt_br.type=bridge
	uci add_list network.npt_br.ports=vt0
	case "$1" in
	1) uci set network.npt.device=$br ;;
	2|3)
		uci set network.npt_v1=bridge-vlan
		uci set network.npt_v1.device=$br
		uci set network.npt_v1.vlan=1
		uci add_list network.npt_v1.ports='vt0:u*'
		if [ "$1" = 2 ]; then
			uci set network.npt_v1.local_pvid=1
			uci set network.npt.device=$br
		else
			uci set network.npt.device=$br.1
		fi
		;;
	esac
	uci commit network; uci commit dhcp
	/etc/init.d/network reload; sleep 10
	/etc/init.d/dnsmasq restart; sleep 4
	if ip netns exec npt_c udhcpc -i vt1 -n -q -t 5 -T 2 -s /bin/true >/dev/null 2>&1; then r=yes; else r=no; fi
	echo "L$1 $r"
	bridge vlan show 2>/dev/null | grep -A3 -E "^($br|vt0)" | sed 's/^/   /'
}

layout 1
layout 2
layout 3
cleanup
/etc/init.d/network reload; /etc/init.d/firewall reload >/dev/null 2>&1; /etc/init.d/dnsmasq restart
exit 0
