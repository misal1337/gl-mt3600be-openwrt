# The Kill Switch and DNS, on the test router (smoke.sh): a WireGuard tunnel
# that takes all traffic, a device on the LAN (a network namespace), and the
# router's own name for an address, so no Internet is needed.
which wg >/dev/null 2>&1 || { echo SKIP; exit 0; }
cp /etc/config/network /tmp/kn; cp /etc/config/firewall /tmp/kf
uci set network.tks=interface; uci set network.tks.proto=wireguard; uci set network.tks.private_key=$(wg genkey); uci add_list network.tks.addresses=10.77.0.2/32; uci set network.tks.cortex_killswitch=1
p=$(uci add network wireguard_tks); uci set network.$p.public_key=$(wg genkey | wg pubkey); uci set network.$p.endpoint_host=10.0.3.2; uci set network.$p.endpoint_port=51999; uci add_list network.$p.allowed_ips=0.0.0.0/0; uci set network.$p.route_allowed_ips=1; uci commit network; /sbin/reload_config; sleep 10
B=$(uci get network.lan.device); R=$(ip -4 -o addr show dev $B | sed -n 's/.*inet \([0-9.]*\).*/\1/p' | head -n1)
[ -n "$R" ] || { echo "no LAN address on $B"; ip -4 -o addr; }
ip netns add kc || { echo SKIP; exit 0; }; ip link add kc0 type veth peer name kc1; ip link set kc1 netns kc; ip link set kc0 master ${B%.1} up; bridge vlan add dev kc0 vid 1 pvid untagged 2>/dev/null; ip netns exec kc sh -c "ip link set lo up; ip link set kc1 up; ip addr add ${R%.*}.222/24 dev kc1"; sleep 3
dev() { ip netns exec kc nslookup -type=a router.kstest $R 2>&1 | grep -q '10.9.9.9'; }
own() { nslookup -type=a router.kstest 127.0.0.1 2>&1 | grep -q '10.9.9.9'; }
# wait for an answer (or none) to the device, up to 20 seconds
w() { for i in 1 2 3 4 5 6 7 8 9 10; do if [ "$1" = y ]; then dev && return 0; else dev || return 0; fi; sleep 2; done; return 1; }
d=$(uci add dhcp domain); uci set dhcp.$d.name=router.kstest; uci set dhcp.$d.ip=10.9.9.9; /etc/init.d/dnsmasq restart; sleep 3
diag() { echo "-- state:"; for f in /var/run/neophoenix/vpn.*; do echo "$f: $(head -c 600 $f)"; done; ip rule; ip -4 route; wg show 2>&1 | grep -v private; ifstatus tks | head -n 12; ip -br link; nft list table inet neophoenix_ks; logread | grep -iE "VPN|tks" | tail -n 15; ip netns exec kc nslookup -type=a router.kstest $R; }
w y && echo KS_UP || diag
ifdown tks; w n && own && echo KS_DOWN
ifup tks; w y && echo KS_AGAIN
uci delete network.tks.cortex_killswitch; uci commit network; /sbin/reload_config; sleep 2; ifdown tks; sleep 4; dev && echo KS_OFF
ip netns del kc; ip link del kc0 2>/dev/null; cp /tmp/kn /etc/config/network; cp /tmp/kf /etc/config/firewall; uci revert dhcp; /etc/init.d/dnsmasq restart; /sbin/reload_config
