# neophoenix-vpnguard, part: IPv6 while a VPN carries all traffic (blocked,
# or through a tunnel that carries IPv6).
# Loaded by /usr/sbin/neophoenix-vpnguard: its variables and helpers.

# IPv6: the devices' IPv6 addresses are the ISP's (prefix delegation), and
# their source-specific routes take them out by the WAN, real address and
# all, even when the tunnel lists ::/0 (tested: Amnezia India, ::/0 but no
# IPv6 address on the tunnel). While a VPN carries all traffic they get no
# IPv6 to the Internet by a WAN (refused at once: they use IPv4, through the
# VPN), and IPv6 through the tunnel only when it really carries it (v6_tunnel).
#
# A device can have an IPv6 DNS server (typed in, or handed out by the ISP
# with IPv6 Passthrough): blocked too, and Windows tries it for 15 s at
# every name before it asks the next one. So the router answers DNS sent to
# any IPv6 server itself: v6_dns prints the rules, for every network of the
# router with an IPv6 address of its own (not link-local): the question
# goes to that address, and comes from it too, because with Passthrough the
# devices' addresses are not in a network of the router and dnsmasq
# (local-service) would not answer them. conntrack undoes both for the reply.
# A DNS server in one of the router's own networks (a Pi-hole in another
# VLAN, behind a Site-to-Site tunnel or Tailscale) is left alone.
v6_dns() { # $1: Internet devices, $2: the VPN's interface
	local dev addr seen=" $1 $2 lo " to="" from="" list own='"tailscale0"'
	# the ULA first: it stays when the ISP's prefix changes
	list=$(ip -6 -o addr show scope global 2>/dev/null | grep -v -e tentative -e deprecated -e dadfailed |
		awk '{ d = $2; sub(/@.*/, "", d); sub(/\/.*/, "", $4); print d, ($4 ~ /^f[cd]/ ? 0 : 1), $4 }' | sort)
	for dev in $(echo "$list" | cut -d' ' -f1 | uniq); do
		case "$1 $2 lo tailscale0" in "$dev"|"$dev "*|*" $dev"|*" $dev "*) ;; *) own="$own, \"$dev\"" ;; esac
	done
	while read -r dev _ addr; do
		case "$dev" in ""|tailscale*) continue ;; esac
		case "$seen" in *" $dev "*) continue ;; esac
		seen="$seen$dev "
		to="$to
		iifname \"$dev\" ip6 daddr != { fc00::/7, fe80::/10, ff00::/8 } fib daddr type != local fib daddr oifname != { $own } meta l4proto { tcp, udp } th dport 53 dnat ip6 to [$addr]:53"
		from="$from
		iifname \"$dev\" meta nfproto ipv6 ct status dnat meta l4proto { tcp, udp } th dport 53 snat ip6 to $addr"
	done <<-ADDR
	$list
	ADDR
	[ -n "$to" ] || return 0
	printf '%s\n' "	chain v6dns {
		type nat hook prerouting priority dstnat - 5; policy accept;$to
	}
	chain v6dns_from {
		type nat hook input priority 100; policy accept;$from
	}"
}

v6_load() { # $1: Internet devices, $2: v6_dns's chains, $3: a tunnel carrying IPv6
	# (not "fwd": a keyword in nft)
	local nat=""
	# (made here: a "}" inside ${3:+...} would end it)
	[ -z "$3" ] || nat="	chain v6nat {
			type nat hook postrouting priority srcnat; policy accept;
			meta nfproto ipv6 oifname \"$3\" masquerade
		}"
	nft -f - <<-NFT
	table inet np_vpn6
	delete table inet np_vpn6
	table inet np_vpn6 {
		chain v6block {
			type filter hook forward priority -5; policy accept;
			meta nfproto ipv6 oifname { $(echo "$1" | sed 's/\([^ ]*\)/"\1"/g; s/ /, /g') } reject with icmpv6 type admin-prohibited
		}
	$nat
	$2
	}
	NFT
}

# With IPv6 Passthrough the devices have addresses of the WAN's own /64, and
# main routes that /64 to the WAN: answers from the tunnel to a device whose
# address is not known yet (after a WAN change) went out there and were lost.
# So: the addresses known behind the router, then the LAN for all of that /64.
v6_back() {
	local lan r
	lan=$(ubus -S call network.interface.lan status 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)
	[ -n "$lan" ] || return 0
	r=$(ip -6 route show table main 2>/dev/null | awk -v lan="$lan" '
		$1 !~ /^[23]/ || $2 != "dev" { next }
		$3 ~ /^br-/ { print $1, $3; own[$1] = 1; next }
		$1 ~ /\/64$/ && $3 !~ /^(lo|tailscale)/ { wan[$1] = 1 }
		END { for (p in wan) if (!(p in own)) print p, lan }' | sort -u)
	[ "$r" = "$(ip -6 route show table $V6_BACK 2>/dev/null | awk '{ print $1, $3 }' | sort -u)" ] && return 0
	ip -6 route flush table $V6_BACK 2>/dev/null
	echo "$r" | while read -r p d; do [ -z "$d" ] || ip -6 route replace "$p" dev "$d" table $V6_BACK; done
}

v6_rules() { # $1: the tunnel, or empty
	local p
	if [ -z "$1" ]; then
		ip -6 rule show pref 998 2>/dev/null | grep -q . || return 0
		for p in 993 994 995 996 997 998; do while ip -6 rule del pref $p 2>/dev/null; do :; done; done
		ip -6 route flush table $V6_TABLE 2>/dev/null
		ip -6 route flush table $V6_BACK 2>/dev/null
		return 0
	fi
	ip -6 route replace default dev "$1" table $V6_TABLE 2>/dev/null || return 1
	v6_back
	ip -6 rule show pref 993 | grep -q "oif $1 " && ip -6 rule show pref 993 | grep -q "iif $1 " && ip -6 rule show pref 998 | grep -q . && return 0
	for p in 993 994 995 996 997 998; do while ip -6 rule del pref $p 2>/dev/null; do :; done; done
	# (998 matches nothing: where 994 jumps to)
	ip -6 rule add pref 998 lookup main suppress_prefixlength 128 &&
	ip -6 rule add pref 993 oif "$1" lookup $V6_TABLE &&
	ip -6 rule add pref 993 iif "$1" lookup $V6_BACK &&
	ip -6 rule add pref 994 iif lo goto 998 &&
	ip -6 rule add pref 995 lookup 52 suppress_prefixlength 0 &&
	ip -6 rule add pref 996 lookup main suppress_prefixlength 0
}

v6_answers() {
	local a
	# (Cloudflare's answer names the address it sees, for the dashboard)
	if a=$(curl -6 -s -m 4 --interface "$1" "https://[2606:4700:4700::1111]/cdn-cgi/trace" 2>/dev/null); then
		a=$(echo "$a" | sed -n 's/^ip=\([0-9a-fA-F:]*:[0-9a-fA-F:]*\)$/\1/p')
		[ -z "$a" ] || [ "$1 $a" = "$(cat "$V6ADDR" 2>/dev/null)" ] || echo "$1 $a" > "$V6ADDR"
		return 0
	fi
	curl -6 -s -m 4 -o /dev/null --interface "$1" "https://[2001:4860:4860::8888]/" 2>/dev/null
}

v6_tunnel() { # $1: the running VPN; prints the tunnel when it carries IPv6
	local n=${1#* } t f
	case "$1" in wireguard\ *) t=wg ;; amneziawg\ *) t=awg ;; *) t="" ;; esac
	if [ -z "$t" ] || ! ip -6 -o addr show dev "$n" scope global 2>/dev/null | grep -q inet6 ||
		! $t show "$n" allowed-ips 2>/dev/null | grep -qE '[[:space:]]::/0([[:space:]]|$)' || ! v6_rules "$n"; then
		rm -f "$V6TUN" "$V6FAIL"
		v6_rules ""
		return 0
	fi
	[ "$(cat "$V6TUN" 2>/dev/null)" = "$n" ] || rm -f "$V6TUN"
	# (failed questions are counted per tunnel: "<tunnel> <times>")
	f=$(sed -n "s/^$n //p" "$V6FAIL" 2>/dev/null); f=${f:-0}
	# one that never carried it: asked 3 times, then every 10 minutes (the
	# question holds the lock the web pages wait for)
	if [ "$PROBE" = 1 ] && { [ -f "$V6TUN" ] || [ "$f" -lt 3 ] ||
		[ -z "$(find "$V6FAIL" -mmin -10 2>/dev/null)" ]; }; then
		if v6_answers "$n"; then
			rm -f "$V6FAIL"
			[ -f "$V6TUN" ] || { echo "$n" > "$V6TUN"; log "VPN: $1 carries IPv6 too"; }
		else
			f=$((f + 1))
			echo "$n $f" > "$V6FAIL"
			[ "$f" -lt 3 ] || [ ! -f "$V6TUN" ] || { rm -f "$V6TUN" "$V6FAIL"; log "VPN: no IPv6 through $1 any more, blocked"; }
		fi
	fi
	if [ -f "$V6TUN" ]; then
		ip -6 rule show pref 997 | grep -q . || ip -6 rule add pref 997 fwmark 0x0/0x1000 lookup $V6_TABLE
		echo "$n"
	else
		while ip -6 rule del pref 997 2>/dev/null; do :; done
	fi
}

v6_block() {
	local run=$1 n devs="" net d z dns="" key="" tun
	n=${run#* }
	case "$run" in
	wireguard\ *|amneziawg\ *|openvpn\ *)
		if :; then
			z=$(uci -q show firewall | sed -n "s/^firewall\.\(@zone\[[0-9]*\]\)\.name='wan'$/\1/p" | head -n1)
			for net in ${z:+$(uci -q get "firewall.$z.network")}; do
				d=$(ubus -S call "network.interface.$net" status 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)
				# a connection that is down has no device: the one configured, so
				# it is blocked from its first packet when it returns
				[ -n "$d" ] || d=$(uci -q get "network.$net.device" | grep -v '^@')
				[ -n "$d" ] && case " $devs " in *" $d "*) ;; *) devs="$devs $d" ;; esac
			done
			# and those seen since the VPN took over (the repeater's has no name there)
			for d in ${devs:+$(head -n1 "$V6DEV" 2>/dev/null)}; do
				case " $devs " in *" $d "*) ;; *) devs="$devs $d" ;; esac
			done
		fi
		;;
	esac
	devs=${devs# }
	# the block and the DNS rules first: the question below can take seconds
	# ($2 = first: only that, before anything else follows the VPN)
	if [ -n "$devs" ] && [ "$(head -n1 "$V6DEV" 2>/dev/null)" != "$devs" ]; then
		tun=$(cat "$V6TUN" 2>/dev/null); [ "$tun" = "$n" ] || tun=""
		v6_load "$devs" "$(v6_dns "$devs" "$n")" "$tun" || v6_load "$devs" "" "$tun"
	fi
	[ "$2" != first ] || return 0
	tun=$(v6_tunnel "$run")
	[ -z "$devs" ] || { dns=$(v6_dns "$devs" "$n"); key="$devs${tun:+
tunnel $tun}${dns:+
$dns}"; }
	[ "$key" = "$(cat "$V6DEV" 2>/dev/null)" ] && return 0
	d=$(head -n1 "$V6DEV" 2>/dev/null)
	if [ -n "$devs" ]; then
		# replaced in one step, so nothing gets out in between; the block alone
		# when nft refuses the DNS rules
		v6_load "$devs" "$dns" "$tun" || { [ -n "$dns" ] && log "VPN: DNS to IPv6 servers could not be taken over" && v6_load "$devs" "" "$tun"; } ||
			{ log "VPN: the IPv6 block could not be set"; rm -f "$V6DEV"; return 1; }
		echo "$key" > "$V6DEV"
		[ "$d" = "$devs" ] || log "VPN: $run carries all traffic, the devices' IPv6 never leaves by the Internet connection while it runs"
	else
		nft delete table inet np_vpn6 2>/dev/null
		rm -f "$V6DEV"
		log "VPN: IPv6 to the Internet allowed again"
	fi
}
