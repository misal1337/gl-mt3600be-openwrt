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
#       list dns '1.1.1.1'              (netifd applies it, peerdns style)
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
	local addresses mtu route_allowed_ips nohostroute tunlink

	json_get_values addresses addresses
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
		for allowed in $($AWG show "$config" allowed-ips | cut -f2- | tr '\t ' '\n\n'); do
			case "$allowed" in
				*:*/*) proto_add_ipv6_route "${allowed%%/*}" "${allowed##*/}" ;;
				*.*/*) proto_add_ipv4_route "${allowed%%/*}" "${allowed##*/}" ;;
			esac
		done
	fi

	if [ "$nohostroute" != 1 ]; then
		$AWG show "$config" endpoints | sed -E 's/\[?([0-9.:a-f]+)\]?:([0-9]+)/\1 \2/' |
		while IFS=$'\t ' read -r key address port; do
			[ -n "$port" ] || continue
			proto_add_host_dependency "$config" "$address" "$tunlink"
		done
	fi

	proto_send_update "$config"
}

proto_amneziawg_renew() {
	proto_amneziawg_setup "$1"
}

proto_amneziawg_teardown() {
	ip link del dev "$1" >/dev/null 2>&1
}

[ -n "$INCLUDE_ONLY" ] || {
	add_protocol amneziawg
}
