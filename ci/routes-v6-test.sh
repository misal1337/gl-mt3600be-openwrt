# A device chosen by its IPv4 address (Policy Table > Route) has its IPv6 to
# the Internet refused once it has sent IPv4. Runs in the smoke test's VM.
ip netns add t8 2>/dev/null || { echo SKIP; exit 0; }
ip link add br-t8 type bridge; ip link add t8a type veth peer name t8b; ip link add t8c type veth peer name t8d
ip link set t8a master br-t8; ip link set t8b address 02:00:00:00:00:08; ip link set t8b netns t8
for d in br-t8 t8a t8c t8d; do ip link set $d up; done
ip addr add 198.18.9.1/24 dev br-t8; ip -6 addr add 2001:db8:9::1/64 dev br-t8 nodad; ip -6 addr add 2001:db8:a::1/64 dev t8c nodad
sysctl -qw net.ipv6.conf.all.forwarding=1
N="ip netns exec t8"
$N ip link set t8b up; $N ip addr add 198.18.9.2/24 dev t8b; $N ip -6 addr add 2001:db8:9::2/64 dev t8b nodad; $N ip -6 route add default via 2001:db8:9::1
# br-t8 is in no firewall zone: the router's answer to a neighbour lookup never comes
$N ip -6 neigh replace 2001:db8:9::1 lladdr "$(cat /sys/class/net/br-t8/address)" dev t8b
cp /etc/config/neophoenix /tmp/np8.sav
uci -q get network.wan >/dev/null || { uci set network.wan=interface; uci set network.wan.proto=none; uci set network.wan.device=eth9; uci set network.wan.np_smoke=1; uci commit network; }
uci set neophoenix.t8=route; uci set neophoenix.t8.name=T8; uci set neophoenix.t8.iface=wan; uci set neophoenix.t8.strict=1; uci add_list neophoenix.t8.src=ip:198.18.9.2; uci commit neophoenix
/usr/sbin/neophoenix-routes apply
cnt() { nft list chain inet np_routes v6 | sed -n 's/.*m6_t8.*packets \([0-9]*\).*/\1/p'; }
$N ping -6 -c 1 -W 1 2001:db8:a::5 >/dev/null 2>&1; [ "$(cnt)" = 0 ] && echo R6_BEFORE
$N ping -4 -c 2 -W 1 198.18.9.1 >/dev/null 2>&1; nft list set inet np_routes m6_t8 | grep -q 02:00:00:00:00:08 && echo R6_LEARNED
$N ping -6 -c 2 -W 1 2001:db8:a::5 >/dev/null 2>&1; c=$(cnt); [ "${c:-0}" -ge 1 ] && echo R6_REFUSED
# applied again with another route next to it: the device stays known
uci set neophoenix.t7=route; uci set neophoenix.t7.iface=wan; uci set neophoenix.t7.strict=1; uci add_list neophoenix.t7.src=mac:02:00:00:00:00:07; uci commit neophoenix; /usr/sbin/neophoenix-routes apply
nft list set inet np_routes m6_t8 | grep -q 02:00:00:00:00:08 && echo R6_KEPT
uci delete neophoenix.t8; uci commit neophoenix; /usr/sbin/neophoenix-routes apply; nft list set inet np_routes m6_t8 >/dev/null 2>&1 || echo R6_GONE
nft list table inet np_routes | tail -20
mv /tmp/np8.sav /etc/config/neophoenix; /usr/sbin/neophoenix-routes apply
[ "$(uci -q get network.wan.np_smoke)" = 1 ] && { uci delete network.wan; uci commit network; ubus call network reload; }
ip link del br-t8; ip link del t8c; ip netns del t8
