# What several NeoPhoenix scripts ask about the network, once
# (. /lib/functions/neophoenix.sh).
#
# Preferences of our ip rules, lowest first. A new one goes into this list:
#   898, 899   neophoenix-v6src: IPv6 answers of the router, addresses next door
#   900        neophoenix-v6src: each connection's IPv6 by its own way
#   970        neophoenix-routes: a device by a chosen connection or VPN
#   984        cortex-extra: the VPN Test of one tunnel
#   985        neophoenix-zerotier: the ZeroTier network
#   986-988    neophoenix-vpnguard: wan4_back, the router's IPv4 answers
#   989        neophoenix-vpnguard: ts_wan, Tailscale's own packets by the WAN
#   990, 991   neophoenix-vpnguard: vpn_rules, a tunnel carries all traffic
#   992        neophoenix-vpnguard: exit_rules, beside a Tailscale exit node
#   993-998    neophoenix-vpnguard: v6_back, v6_rules, v6_block: devices' IPv6
#   999        neophoenix-nat6: the devices' IPv6 by the Primary, as their IPv4
#   1000-3999  mwan3 (its stop deletes all of them); 2001: wan4_back's way out
#   5210-5270  Tailscale
# (smoke.sh compares this list with the scripts)

# the WireGuard, AmneziaWG and OpenVPN interfaces, switched off ones too
np_vpns() {
	uci -q show network | sed -n "s/^network\.\([^.]*\)\.proto='\(wireguard\|amneziawg\|openvpn\)'$/\1/p"
}

# np_vpn_proto <proto>: is it one of those
np_vpn_proto() {
	case "$1" in wireguard|amneziawg|openvpn) return 0 ;; esac
	return 1
}

# from an interface's status on stdin: the metric of its IPv4 default route,
# nothing without one (ubus leaves it out when it is the interface's own)
np_metric4() {
	local s m
	s=$(cat)
	[ -n "$(echo "$s" | jsonfilter -e '@.route[@.target="0.0.0.0" && @.mask=0].target' 2>/dev/null)" ] || return 0
	m=$(echo "$s" | jsonfilter -e '@.route[@.target="0.0.0.0" && @.mask=0].metric' 2>/dev/null | head -n1)
	[ -n "$m" ] || m=$(echo "$s" | jsonfilter -e '@.metric' 2>/dev/null)
	echo "${m:-0}"
}

# np_gw4 <interface>: the gateway of its IPv4 default route; nothing on a
# point-to-point link (PPPoE says 0.0.0.0, which no route takes)
np_gw4() {
	local g
	g=$(ubus -S call "network.interface.$1" status 2>/dev/null | jsonfilter -e '@.route[@.target="0.0.0.0" && @.mask=0].nexthop' 2>/dev/null | head -n1)
	[ "$g" = 0.0.0.0 ] || echo "$g"
}
