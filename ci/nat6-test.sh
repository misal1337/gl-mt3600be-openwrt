# The devices' IPv6 leaves by the Primary (neophoenix-nat6). On a test router
# (smoke.sh): two providers (network namespaces) that advertise their network
# by RA and delegate nothing, and a device that sets itself up by RA. Neither
# provider knows a way back to the device's private address, so an answer
# proves the address was changed. Both hold the same "Internet" address; which
# one was asked is read from its own counters.
A=2606:4700:4700::1111
N6=${N6:-/usr/sbin/neophoenix-nat6}
modprobe veth 2>/dev/null; modprobe dummy 2>/dev/null
# (the Primary is this test's: the router's own follower would name its real one)
/etc/init.d/cron stop 2>/dev/null; chmod -x /usr/sbin/neophoenix-wanfollow
mkdir -p /tmp/n6t; for f in network dhcp firewall; do cp /etc/config/$f /tmp/n6t/; done
cp /var/run/neophoenix/primary /tmp/n6t/primary 2>/dev/null
cat > /tmp/n6t/ra.uc <<'U'
// router advertisements for one /64, every second: ra.uc <device> <prefix bytes, hex>
import * as socket from 'socket';
const s = socket.create(socket.AF_INET6, socket.SOCK_RAW, 58);
s.setopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, ARGV[0]);
s.setopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_HOPS, 255);
const p = hexdec('860000004000012c0000000000000000' + '030440c000000e1000000e1000000000' + ARGV[1] + '0000000000000000');
while (true) { s.send(p, 0, { address: 'ff02::1', port: 0, interface: ARGV[0] }); sleep(1000); }
U
for i in 1 2; do
	ip netns add n6isp$i 2>/dev/null || { echo SKIP; chmod +x /usr/sbin/neophoenix-wanfollow; exit 0; }
	ip link add n6up$i type veth peer name e0 netns n6isp$i
	ip netns exec n6isp$i sh -c "sysctl -qw net.ipv6.conf.all.forwarding=1; ip link set lo up; ip link set e0 up; ip -6 addr add 2001:db8:$i::1/64 dev e0 nodad; ip -6 addr add $A/128 dev lo nodad; ip addr add 198.18.$i.1/24 dev e0"
	ip netns exec n6isp$i ucode /tmp/n6t/ra.uc e0 20010db8000${i}0000 >/tmp/n6t/ra$i.log 2>&1 &
	uci batch <<-U
		set network.n6up$i=interface
		set network.n6up$i.proto=static
		set network.n6up$i.device=n6up$i
		set network.n6up$i.ipaddr=198.18.$i.2/24
		set network.n6up$i.gateway=198.18.$i.1
		set network.n6up$i.metric=${i}00
		set network.n6up${i}6=interface
		set network.n6up${i}6.proto=dhcpv6
		set network.n6up${i}6.device=@n6up$i
	U
	z=$(uci show firewall | sed -n "s/^firewall\.\(.*\)\.name='wan'$/\1/p" | head -n1)
	uci add_list firewall.$z.network=n6up$i; uci add_list firewall.$z.network=n6up${i}6
done
ip netns add n6dev; ip link add n6lan type veth peer name e0 netns n6dev
ip netns exec n6dev sh -c 'ip link set lo up; sysctl -qw net.ipv6.conf.e0.accept_ra=2; ip link set e0 up'
z=$(uci show firewall | sed -n "s/^firewall\.\(.*\)\.name='lan'$/\1/p" | head -n1)
uci batch <<U
set network.n6lan=interface
set network.n6lan.proto=static
set network.n6lan.device=n6lan
set network.n6lan.ipaddr=198.18.9.1/24
set network.n6lan.ip6assign=64
add_list firewall.$z.network=n6lan
set dhcp.n6lan=dhcp
set dhcp.n6lan.interface=n6lan
set dhcp.n6lan.ignore=1
set dhcp.n6lan.ra=server
set dhcp.n6lan.dhcpv6=server
set dhcp.n6lan.ra_default=1
commit
U
[ -n "$(uci -q get network.globals.ula_prefix)" ] || { uci set network.globals=globals; uci set network.globals.ula_prefix=fd66:6666:6666::/48; uci commit network; }
/etc/init.d/network reload; /etc/init.d/firewall reload >/dev/null 2>&1; /etc/init.d/odhcpd restart
D="ip netns exec n6dev"
sleep 3; rm -f /var/run/neophoenix/nat6-asked-n6lan; $N6 apply n6up1
for t in $(seq 30); do sleep 1; $D ip -6 route 2>/dev/null | grep -q ^default && $D ip -6 addr show dev e0 scope global | grep -q 'inet6 fd.*' && ! $D ip -6 addr show dev e0 | grep -q tentative &&
	ip -6 route | grep -q 'default from 2001:db8:1' && ip -6 route | grep -q 'default from 2001:db8:2' && break; done
echo "device: $($D ip -6 -o addr show dev e0 scope global | awk '{ print $4 }' | tr '\n' ' ')after ${t}s"
$D ip -6 addr show dev e0 scope global | grep -q 'inet6 [23]' || echo ONLY_PRIVATE
# (only the device's questions, 147 bytes: the router's own checks, ip6check
# and the status for the pages, ask the same address at any moment)
for i in 1 2; do ip netns exec n6isp$i nft 'table inet c { chain i { type filter hook prerouting priority 0; icmpv6 type echo-request meta length 147 counter; }; }'; done
echos() { ip netns exec n6isp$1 nft list table inet c | sed -n 's/.*packets \([0-9]*\).*/\1/p'; }
# asks from the device; prints which provider was asked and whether it answered
ask() {
	local a b r
	a=$(echos 1); b=$(echos 2)
	$D ping -6 -s 99 -c 2 -W 1 ${1:-$A} >/dev/null 2>&1 && r=ok || r=none
	[ "$(echos 1)" = "$a" ] || r="$r isp1"; [ "$(echos 2)" = "$b" ] || r="$r isp2"
	echo $r
}
back1() { local t; for t in $(seq 20); do sleep 1; ip -6 route show dev n6up1 | grep -q 'default from 2001:db8:1' && [ -n "$(ifstatus n6up16 | jsonfilter -e '@["ipv6-address"][0].address')" ] && break; done; sleep 1; }
$N6 off; echo "before: $(ask)"
$N6 apply n6up1; echo "primary1: $(ask)"
$N6 apply n6up2; echo "failover: $(ask)"
$N6 apply n6up1; echo "back: $(ask)"
k=$(ip -6 rule show pref 999; nft -s list table inet np_nat6; ip -6 route show table 80); $N6 apply n6up1
[ "$k" = "$(ip -6 rule show pref 999; nft -s list table inet np_nat6; ip -6 route show table 80)" ] && echo STEADY
ip -6 route flush table 80; $N6 apply n6up1; echo "healed: $(ask)"
# nothing has changed: nothing is set again, and no connection is cut
$N6 apply n6up1; $D ping -6 -c 1 -W 2 $A >/dev/null 2>&1
c0=$(conntrack -L -f ipv6 --src-nat 2>/dev/null | grep -c .); m0=$(ls -l --full-time /var/run/neophoenix/nat6.key 2>/dev/null || date -r /var/run/neophoenix/nat6.key +%s); l0=$(logread | grep -c "IPv6: .*n6lan by"); sleep 2
$N6 apply n6up1; $N6 apply n6up1
c1=$(conntrack -L -f ipv6 --src-nat 2>/dev/null | grep -c .); m1=$(ls -l --full-time /var/run/neophoenix/nat6.key 2>/dev/null || date -r /var/run/neophoenix/nat6.key +%s); l1=$(logread | grep -c "IPv6: .*n6lan by")
[ "$c0" -gt 0 ] && [ "$c1" -ge "$c0" ] && [ "$m0" = "$m1" ] && [ "$l0" = "$l1" ] && echo UNTOUCHED || echo "touched: $c0/$c1 $l0/$l1"
# a device that still has a public address of the provider's own network (from
# Passthrough): withdrawn, and it goes on with its private one
S1=2001:db8:1:0:$($D ip -6 -o addr show dev e0 scope global | sed -n 's/.* inet6 fd[^/]*:\([0-9a-f]*:[0-9a-f]*:[0-9a-f]*:[0-9a-f]*\)\/64.*/\1/p' | head -n1)
$D ip -6 addr add $S1/64 dev e0 valid_lft 9000 preferred_lft 9000 nodad noprefixroute; $D ip -6 route del 2001:db8:1::/64 dev e0 2>/dev/null
echo "stale: $($D ip -6 route get $A | grep -o 'src 2001' ) $(ask)"
ip -6 neigh replace $S1 lladdr $($D cat /sys/class/net/e0/address) dev n6lan; $N6 apply n6up1; sleep 1
echo "withdrawn: $($D ip -6 addr show dev e0 | grep -A1 "$S1" | grep -o 'preferred_lft 0sec') $(ask)"
$D ip -6 addr del $S1/64 dev e0; ip -6 neigh del $S1 dev n6lan
# a connection chosen on the Networks page
uci add_list network.n6lan.ip6class=n6up26; uci add_list network.n6lan.ip6class=local; uci commit network
$N6 apply n6up1; echo "chosen2: $(ask)"
uci delete network.n6lan.ip6class; uci commit network; $N6 apply n6up1
# the Primary without IPv6: refused, not by the other one
: > /var/run/neophoenix/v6bad-n6up16; $N6 apply n6up1; echo "bad1: $(ask)"
$D curl -6 -s -m 3 -o /dev/null "http://[$A]/"; [ $? = 7 ] && echo REFUSED_AT_ONCE
rm -f /var/run/neophoenix/v6bad-n6up16; $N6 apply n6up1
# a Primary with no IPv6 at all: the devices keep their private addresses, are
# refused at once (IPv4 then), never sent by the other provider; works by itself
# as soon as the provider gives IPv6
uci set network.n6up16.disabled=1; uci commit network; ubus call network reload; ifdown n6up16; sleep 2; $N6 apply n6up1
$D curl -6 -s -m 3 -o /dev/null "http://[$A]/"; c=$?; echo "none: $($D ip -6 -o addr show dev e0 scope global | grep -q 'inet6 fd' && echo private) $([ $c = 7 ] && echo refused) $(ask)"
uci delete network.n6up16.disabled; uci commit network; ubus call network reload; ifup n6up16; back1; $N6 apply n6up1; echo "enabled: $(ask)"
# what the pages show
cp /var/run/neophoenix/primary /tmp/n6t/p2 2>/dev/null; echo n6up1 > /var/run/neophoenix/primary
ip neigh replace 198.18.9.77 lladdr $($D cat /sys/class/net/e0/address) dev n6lan
ask >/dev/null; $N6 check; echo "check: $(cat /var/run/neophoenix/ip6.json)"
# a delegated prefix leaves unchanged, by its own connection only; by another
# one as the router's address; a question from outside is answered the way it came
uci set network.n6up1.ip6prefix=2001:db8:100::/56; uci commit network; ubus call network reload; sleep 2; back1
G=$($D ip -6 -o addr show dev e0 scope global | awk '{ sub(/\/.*/, "", $4); if ($4 ~ /^2001:db8:100/) { print $4; exit } }'); echo "delegated: ${G:-none}"
ip netns exec n6isp1 ip -6 route add 2001:db8:100::/56 via $(ip -6 addr show dev n6up1 scope link | sed -n 's/.*inet6 \([^/]*\).*/\1/p' | head -n1) dev e0
$N6 apply n6up1; nft reset counters >/dev/null 2>&1; echo "pd1: $(ask "-I $G $A") nat=$(nft list chain inet np_nat6 out | sed -n 's/.*"n6up1".*packets \([0-9]*\).*/\1/p')"
$N6 apply n6up2; echo "pd2: $(ask "-I $G $A")"
ip netns exec n6isp1 ping -6 -c 2 -W 1 $G >/dev/null 2>&1 && echo INBOUND
uci delete network.n6up1.ip6prefix; uci commit network; ubus call network reload; sleep 2; back1; $N6 apply n6up1
echo "own: $(nft list table inet np_nat6 | grep 'oifname "n6up1"')"
# ZeroTier, the tailnet, an exit node and a VPN's IPv6 come first
ip link add tailscale0 type dummy 2>/dev/null && ts=1; ip link set tailscale0 up
ip -6 route add fd7a:115c:a1e0::/48 dev tailscale0 table 52
via() { ip -6 route get "$1" from $($D ip -6 -o addr show dev e0 scope global | awk '{ sub(/\/.*/, "", $4); print $4; exit }') iif n6lan 2>&1 | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1; }
echo "tailnet: $(via fd7a:115c:a1e0::9)"
ip -6 route add default dev tailscale0 table 52; echo "exitnow: $(via $A)"; ip -6 rule add pref 992 fwmark 0x0/0xff0000 lookup 52
echo "exitnode: $(via $A)"
U=$($D ip -6 -o addr show dev e0 scope global | sed -n 's/.* inet6 \(fd[^/]*\).*/\1/p' | head -n1)
# (as tailscaled does with "allow LAN access": the router's networks stay out of it)
ip -6 route add throw $(uci -q get network.globals.ula_prefix) table 52
$D curl -6 -s -m 3 --interface "$U" -o /dev/null "http://[$A]/"; echo "exit6 unchecked: $?"
$N6 check; $D curl -6 -s -m 3 --interface "$U" -o /dev/null "http://[$A]/"; [ $? = 7 ] && echo "exit6: refused"
ip -6 rule del pref 992; ip -6 route del default dev tailscale0 table 52; ip -6 route del throw $(uci -q get network.globals.ula_prefix) table 52
ip -6 route add fdaa:bbbb::/64 dev tailscale0; ip -6 rule add pref 985 to fdaa:bbbb::/64 lookup main; echo "zerotier: $(via fdaa:bbbb::5)"; ip -6 rule del pref 985; ip -6 route del fdaa:bbbb::/64 dev tailscale0
$N6 check; echo "plain: $(via $A)"; echo "exit6off: $(ask)"
# tailnet devices that use this router as their exit node
$N6 apply n6up1; ip -6 rule show pref 999 | grep -q 'iif tailscale0' && echo TAILNET_EXIT
nft list chain inet np_nat6 back | grep -q tailscale0 && ts0=1
[ "$ts" = 1 ] && ip link del tailscale0; $N6 apply n6up1
# (the networks in the rules follow too)
[ "$ts0$ts" != 11 ] || nft list chain inet np_nat6 back | grep -q tailscale0 || echo BACKNETS
# a VPN that carries all traffic: its IPv6 block holds
( RUN=/var/run/neophoenix; . /lib/functions/neophoenix.sh; . /usr/lib/neophoenix/vpnguard-v6.sh; v6_load "n6up1 n6up2" "" "" )
echo "vpnblock: $(ask)"; nft delete table inet np_vpn6 2>/dev/null
# a VPN that carries IPv6: the devices' goes through it, not by the Primary
# (its server is at the second provider, the Primary is the first)
if modprobe wireguard 2>/dev/null && command -v wg >/dev/null; then
	umask 077; wg genkey > /tmp/n6t/k1; wg genkey > /tmp/n6t/k2
	ip link add n6vpn type wireguard; ip -6 addr add fd55::2/64 dev n6vpn nodad
	wg set n6vpn private-key /tmp/n6t/k1 peer $(wg pubkey < /tmp/n6t/k2) endpoint 198.18.2.1:51999 allowed-ips ::/0
	ip netns exec n6isp2 ip link add n6srv type wireguard
	ip netns exec n6isp2 sh -c "ip -6 addr add fd55::1/64 dev n6srv nodad; wg set n6srv listen-port 51999 private-key /tmp/n6t/k2 peer $(wg pubkey < /tmp/n6t/k1) allowed-ips fd55::2/128; ip link set n6srv up"
	ip link set n6vpn up
	z=$(uci show firewall | sed -n "s/^firewall\.\(.*\)\.name='wan'$/\1/p" | head -n1)
	uci add_list firewall.$z.device=n6vpn; uci commit firewall; /etc/init.d/firewall reload >/dev/null 2>&1
	( RUN=/var/run/neophoenix; . /lib/functions/neophoenix.sh; . /usr/lib/neophoenix/vpnguard-v6.sh; V6_TABLE=97; V6_BACK=96
	v6_load "n6up1 n6up2" "" n6vpn; v6_rules n6vpn; ip -6 rule add pref 997 fwmark 0x0/0x1000 lookup 97 )
	$N6 apply n6up1; echo "vpn6: $(ask) $(wg show n6vpn latest-handshakes | awk '{ print ($2 > 0 ? "tunnel" : "no-handshake") }')"
	# the tunnel gone: blocked, not by the Primary
	ip link del n6vpn; echo "vpn6down: $(ask)"
	( RUN=/var/run/neophoenix; . /lib/functions/neophoenix.sh; . /usr/lib/neophoenix/vpnguard-v6.sh; V6_TABLE=97; V6_BACK=96; v6_rules "" )
	while ip -6 rule del pref 997 2>/dev/null; do :; done
	nft delete table inet np_vpn6; echo "vpn6off: $(ask)"; umask 022
fi
# Passthrough: nothing of ours is left
uci set dhcp.n6lan.ra=relay; o=$(uci show dhcp | sed -n "s/^\(dhcp\.[^.]*\.ra\)='server'$/\1/p"); for x in $o; do uci set $x=disabled; done
$N6 apply n6up1; ip -6 rule show pref 999 | grep -q . || { nft list table inet np_nat6 >/dev/null 2>&1 || echo PASSTHROUGH_OFF; }
uci revert dhcp
kill $(pgrep -f /tmp/n6t/ra.uc) 2>/dev/null
for f in network dhcp firewall; do cp /tmp/n6t/$f /etc/config/$f; done
for x in n6isp1 n6isp2 n6dev; do ip netns del $x; done; ip link del n6up1 2>/dev/null; ip link del n6up2 2>/dev/null; ip link del n6lan 2>/dev/null
/etc/init.d/network reload; /etc/init.d/firewall reload >/dev/null 2>&1; /etc/init.d/odhcpd restart
chmod +x /usr/sbin/neophoenix-wanfollow; /etc/init.d/cron start 2>/dev/null
$N6 off; cat /tmp/n6t/ra*.log; rm -rf /tmp/n6t; logread | grep 'neophoenix: IPv6' | tail -n 12
