# The IPv6 check with two IPv6 connections, on the test router (smoke.sh):
# each has its own provider (a network namespace) and only the first holds the
# main table's default route, the second one's goes by its source address, as
# 35-neophoenix-v6src sets it up. 2.4 asked by device and took the second for
# dead. Prints BOTH (none marked), DEADB (only the one that is down), BACK.
R=/var/run/neophoenix; C=${1:-/usr/sbin/neophoenix-ip6check}
modprobe veth 2>/dev/null
for x in a b; do
	ip netns add np6$x && ip link add np6$x type veth peer name np6p && ip link set np6p netns np6$x || { echo SKIP; exit 0; }
	n=$([ $x = a ] && echo 1 || echo 2)
	ip link set np6$x up; ip -6 addr add 2001:db8:$n::2/64 dev np6$x nodad
	ip netns exec np6$x sh -c "ip link set lo up; ip link set np6p up; ip -6 addr add 2001:db8:$n::1/64 dev np6p nodad; ip -6 addr add 2606:4700:4700::1111/128 dev lo nodad"
	# the firewall knows no such connection: neighbours by hand
	ip -6 neigh replace 2001:db8:$n::1 lladdr $(ip netns exec np6$x cat /sys/class/net/np6p/address) dev np6$x nud permanent
	ip netns exec np6$x ip -6 neigh replace 2001:db8:$n::2 lladdr $(cat /sys/class/net/np6$x/address) dev np6p nud permanent
	ip -6 route add default via 2001:db8:$n::1 dev np6$x table 99$n; ip -6 rule add from 2001:db8:$n::2 lookup 99$n pref 890
	echo "{\"l3_device\":\"np6$x\"}" > /tmp/np6$x.json
done
ip -6 route add 2606:4700:4700::1111 via 2001:db8:1::1 dev np6a
# the network's answers and settings, for this check only
mkdir -p /tmp/np6bin
printf '#!/bin/sh\nfor a; do case "$a" in network.interface.np6*) cat /tmp/${a##*.}.json; exit;; esac; done\nexit 1\n' > /tmp/np6bin/ubus
printf '#!/bin/sh\ncase "$*" in *dhcp.lan.ra*) echo relay;; *"show network"*) echo "network.np6a.proto='"'dhcpv6'"'"; echo "network.np6b.proto='"'dhcpv6'"'";; esac\n' > /tmp/np6bin/uci
chmod +x /tmp/np6bin/*; mkdir -p /tmp/np6save; mv $R/v6bad-* $R/v6good-* /tmp/np6save/ 2>/dev/null
sed 's,/usr/sbin/beryl7-ip6mode sync,true,' "$C" > /tmp/np6check
run() { PATH=/tmp/np6bin:$PATH sh /tmp/np6check; }
sleep 1
run; ls $R/v6bad-* >/dev/null 2>&1 || echo BOTH
rm -f $R/v6bad-*; ip netns exec np6b ip -6 addr del 2606:4700:4700::1111/128 dev lo
run; [ "$(echo $R/v6bad-*)" = "$R/v6bad-np6b" ] && echo DEADB
ip netns exec np6b ip -6 addr add 2606:4700:4700::1111/128 dev lo nodad
run; run; [ -e $R/v6bad-np6b ] && { run; run; run; [ -e $R/v6bad-np6b ] || echo BACK; }
rm -f $R/v6bad-* $R/v6good-*; mv /tmp/np6save/* $R/ 2>/dev/null
for n in 1 2; do ip -6 rule del from 2001:db8:$n::2 lookup 99$n pref 890; done
ip netns del np6a; ip netns del np6b; ip link del np6a 2>/dev/null; ip link del np6b 2>/dev/null; rm -rf /tmp/np6*
