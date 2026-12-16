#!/bin/sh
# netifd protocol "amneziawg": an AmneziaWG tunnel from a stored config.
#
# The tunnel's keys, peers and obfuscation settings (Jc, Jmin, Jmax, S1-S4,
# H1-H4, I1-I5 and whatever later AmneziaWG versions add) live in an
# "awg setconf" file, /etc/amneziawg/<interface>.conf (mode 600), exactly
# as imported, so no key is lost. Addresses, MTU and DNS (the wg-quick
# fields) are UCI options of the interface:
#
#   config interface 'awg0'
#       option proto 'amneziawg'
#       list addresses '10.8.1.2/32'
#       option mtu '1280'               (optional)
#       option route_allowed_ips '1'    (route the peers' AllowedIPs here;
#                                        0.0.0.0/0 makes this the default route)
#       option nohostroute '0'          (keep the endpoint routed via the WAN)
#       list cortex_dns '1.1.1.1'       (the configuration's DNS servers, used
#                                        only while route_allowed_ips is on)
#
# Based on OpenWrt's wireguard.sh (Dan Luedtke, Apache-2.0).

AWG=/usr/bin/awg
CONFDIR=/etc/amneziawg

[ -x $AWG ] || {
	logger -t amneziawg "error: missing amneziawg-tools ($AWG)"
	exit 0
}

[ -n "$INCLUDE_ONLY" ] || {
	. /lib/functions.sh
	. ../netifd-proto.sh
	init_proto "$@"
}

proto_amneziawg_init_config() {
	renew_handler=1
	peer_detect=1

	proto_config_add_array "addresses"
	proto_config_add_array "cortex_dns:list(string)"
	proto_config_add_int "mtu"
	proto_config_add_boolean "route_allowed_ips"
	proto_config_add_boolean "nohostroute"
	proto_config_add_string "tunlink"

	available=1
	no_proto_task=1
}

proto_amneziawg_setup() {
	local config="$1"
	local conf="$CONFDIR/$config.conf"
	local addresses cortex_dns mtu route_allowed_ips nohostroute tunlink

	json_get_values addresses addresses
	json_get_values cortex_dns cortex_dns
	json_get_vars mtu route_allowed_ips nohostroute tunlink

	[ -s "$conf" ] || {
		logger -t amneziawg "$config: no configuration ($conf)"
		proto_notify_error "$config" NO_CONFIG
		proto_block_restart "$config"
		exit 1
	}

	modprobe amneziawg 2>/dev/null
	ip -br link show "$config" >/dev/null 2>&1 || ip link add dev "$config" type amneziawg || {
		proto_notify_error "$config" NO_DEVICE
		proto_setup_failed "$config"
		exit 1
	}

	[ -n "$mtu" ] && ip link set mtu "$mtu" dev "$config"

	if ! $AWG setconf "$config" "$conf"; then
		logger -t amneziawg "$config: awg setconf failed"
		ip link del dev "$config" 2>/dev/null
		sleep 5
		proto_setup_failed "$config"
		exit 1
	fi

	proto_init_update "$config" 1

	for address in $addresses; do
		case "$address" in
			*:*/*) proto_add_ipv6_address "${address%%/*}" "${address##*/}" ;;
			*.*/*) proto_add_ipv4_address "${address%%/*}" "${address##*/}" ;;
			*:*)   proto_add_ipv6_address "$address" 128 ;;
			*.*)   proto_add_ipv4_address "$address" 32 ;;
		esac
	done

	if [ "${route_allowed_ips:-1}" = 1 ]; then
		for allowed in $cortex_dns; do proto_add_dns_server "$allowed"; done
		for allowed in $($AWG show "$config" allowed-ips | cut -f2- | tr '\t ' '\n\n'); do
			case "$allowed" in
				*:*/*) proto_add_ipv6_route "${allowed%%/*}" "${allowed##*/}" ;;
				*.*/*) proto_add_ipv4_route "${allowed%%/*}" "${allowed##*/}" ;;
			esac
		done
	fi

	# The server is kept routed through a real connection. Left to netifd
	# (a host dependency without tunlink) it picked the best route it knew,
	# once the tunnel had been up the tunnel's own default route: "185.x dev
	# awg0", every packet for the server back into the tunnel, or no route
	# at all (the handshake got out, nothing after it). And a host
	# dependency ties the tunnel to that one connection: when it went down,
	# netifd took the tunnel down with it, even with another connection up
	# (failover from Internet 1 to 2 stopped the VPN until 1 came back).
	# So the route is set here, through tunlink or the Primary, and
	# neophoenix-wanfollow moves it when the Primary changes (the tunnel
	# stays up, WireGuard roams); teardown removes it. An IPv6 server, or
	# one whose connection is not known, keeps netifd's host dependency.
	if [ "$nohostroute" != 1 ]; then
		$AWG show "$config" endpoints | sed -E 's/\[?([0-9.:a-f]+)\]?:([0-9]+)/\1 \2/' |
		while IFS=$'\t ' read -r key address port; do
			[ -n "$port" ] || continue
			link=$(awg_link "$config" "$address" "$tunlink")
			case "$address" in
			*:*) proto_add_host_dependency "$config" "$address" "$link" ;;
			*) awg_hostroute "$address" "$link" || proto_add_host_dependency "$config" "$address" "$link" ;;
			esac
		done
	fi

	proto_send_update "$config"
}

# the logical interface the server at $2 is reached by (see the setup)
awg_link() {
	local config=$1 address=$2 link=$3 dev i
	if [ -z "$link" ]; then
		link=$(cat /var/run/neophoenix/primary 2>/dev/null)
		if [ -z "$link" ]; then
			case "$address" in *:*) dev=$(ip -6 route get "$address" 2>/dev/null) ;; *) dev=$(ip -4 route get "$address" 2>/dev/null) ;; esac
			dev=$(echo "$dev" | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n1)
			[ -n "$dev" ] && [ "$dev" != "$config" ] &&
				link=$(ubus -S call network.interface dump 2>/dev/null | jsonfilter -e "@.interface[@.l3_device='$dev'].interface" 2>/dev/null | head -n1)
		fi
		case "$address" in *:*)
			for i in "${link}6" "${link}_6"; do
				[ "$(uci -q get "network.$i.proto")" = dhcpv6 ] && { link=$i; break; }
			done ;;
		esac
	fi
	echo "$link"
}

# route the IPv4 server $1 through the logical interface $2 (its gateway
# and metric); 1 when $2 has no device or no default route
awg_hostroute() {
	local st dev gw m
	[ -n "$2" ] || return 1
	st=$(ubus -S call "network.interface.$2" status 2>/dev/null) || return 1
	dev=$(echo "$st" | jsonfilter -e '@.l3_device' 2>/dev/null)
	gw=$(echo "$st" | jsonfilter -e '@.route[@.target="0.0.0.0" && @.mask=0].nexthop' 2>/dev/null | head -n1)
	[ -n "$dev" ] && [ -n "$gw" ] || return 1
	# a point-to-point link (PPPoE) has no gateway: 0.0.0.0
	[ "$gw" = 0.0.0.0 ] && gw=
	m=$(ip -4 route show default dev "$dev" 2>/dev/null | sed -n 's/.* metric \([0-9]*\).*/\1/p' | head -n1)
	while ip -4 route del "$1/32" 2>/dev/null; do :; done
	# (unreachable: when the connection goes, its route goes with it, and the server
	# would be "reached" through the tunnel itself: its packets went round in it)
	ip -4 route add unreachable "$1/32" metric 65000 2>/dev/null
	ip -4 route add "$1/32" ${gw:+via "$gw"} dev "$dev" proto static ${m:+metric "$m"}
}

proto_amneziawg_renew() {
	proto_amneziawg_setup "$1"
}

proto_amneziawg_teardown() {
	local key address port
	# the server's route set at setup (IPv4; netifd removes its own)
	[ "$(uci -q get "network.$1.nohostroute")" = 1 ] ||
	$AWG show "$1" endpoints 2>/dev/null | sed -E 's/\[?([0-9.:a-f]+)\]?:([0-9]+)/\1 \2/' |
	while IFS=$'\t ' read -r key address port; do
		# (another tunnel to the same server keeps it)
		$AWG show all endpoints 2>/dev/null | awk -v n="$1" -v a="$address:" '$1 != n && index($3, a) == 1 { f = 1 } END { exit !f }' && continue
		case "$address" in *:*|"") ;; *) while ip -4 route del "$address/32" 2>/dev/null; do :; done ;; esac
	done
	ip link del dev "$1" >/dev/null 2>&1
}

[ -n "$INCLUDE_ONLY" ] || {
	add_protocol amneziawg
}
