# neophoenix-vpnguard, part: DNS and DDNS while a VPN carries all traffic.
# Loaded by /usr/sbin/neophoenix-vpnguard: its variables and helpers.

# DDNS off while a WireGuard/AmneziaWG VPN carries everything ($1 = "kind name" or empty)
# or a Tailscale exit node does and an entry asks a website for the address (it
# would publish the exit node's; made in LuCI only, our page reads the WAN's own)
ddns_web() {
	local s
	for s in $(uci -q show ddns | sed -n "s/^ddns\.\([^.]*\)\.ip_source='web'$/\1/p"); do
		[ "$(uci -q get "ddns.$s.enabled")" = 1 ] && return 0
	done
	return 1
}

ddns_gate() {
	local w=$1
	[ -x /etc/init.d/ddns ] || return 0
	case "$w" in tailscale\ *) ddns_web || w= ;; esac
	case "$w" in
	wireguard\ *|amneziawg\ *|openvpn\ *|tailscale\ *)
		[ -f "$DDNS_OFF" ] && ! pgrep -f dynamic_dns_updater >/dev/null && return 0
		/etc/init.d/ddns stop >/dev/null 2>&1
		# hotplug can start an updater again (WAN up): stop it each time
		for pid in $(pgrep -f dynamic_dns_updater); do kill "$pid" 2>/dev/null; done
		[ -f "$DDNS_OFF" ] || log "DDNS paused: $1 carries all traffic"
		echo "$1" > "$DDNS_OFF"
		;;
	*)
		[ -f "$DDNS_OFF" ] || return 0
		rm -f "$DDNS_OFF"
		/etc/init.d/ddns enabled && /etc/init.d/ddns start >/dev/null 2>&1 9>&-
		log "DDNS resumed: no VPN carries all traffic"
		;;
	esac
}

# DNS: dnsmasq asks only the encrypted DNS proxies (no-resolv, DNS over
# HTTPS to Cloudflare/Google), never the ISP. Their open HTTPS sessions
# stay on the path they were opened on: restarted, they reopen through
# the tunnel (or back on the WAN).
dns_move() {
	# (its "restart" is a reload that keeps the running proxies: stop + start)
	[ -x /etc/init.d/https-dns-proxy ] && /etc/init.d/https-dns-proxy enabled || return 0
	/etc/init.d/https-dns-proxy stop >/dev/null 2>&1
	/etc/init.d/https-dns-proxy start >/dev/null 2>&1
}

# DNS without Encrypted DNS: dnsmasq asks the servers the Internet
# connections hand out (the ISP's, often the modem itself, reached past the
# tunnel), so the ISP saw every name looked up behind the VPN. While a
# tunnel carries all traffic dnsmasq asks the VPN's own DNS servers, else
# 1.1.1.1, and only through the tunnel (server=...@device). With Encrypted
# DNS, or the user's own choice of servers only (no-resolv), nothing
# changes; own servers next to the connections' are kept.
# A Tailscale exit node: Tailscale's own DNS (100.100.100.100, which asks the
# tailnet's DNS servers or the exit node) while "Tailscale DNS" is on, else
# 1.1.1.1 through the exit node. The connections' servers (the modem's
# address) cannot be reached past it, so no names are asked there: dnsmasq
# binds with IP_UNICAST_IF, which mwan3's marks undo (the question went into
# the tunnel). Tailscale finds its own servers without DNS.
# Still asked outside: the names of VPN servers (a tunnel that died could
# never find its server again) and Tailscale's, which always uses the WAN
# (remote access must survive a dead VPN with the Kill Switch on).
vpn_dns() { # $1: the running VPN ("kind name") or empty
	local n=${1#* } c f dev srv="" want="" names h a up net d i
	# its config is gone for a moment while dnsmasq restarts: given up at once,
	# names went to the ISP until the next check, up to a minute
	for i in 1 2 3 4 5 6 7 8 9 10; do
		c=$(grep -l '^conf-dir=' /var/etc/dnsmasq.conf.* 2>/dev/null | head -n1)
		[ -n "$c" ] && break
		/etc/init.d/dnsmasq enabled 2>/dev/null || return 0
		sleep 1
	done
	[ -n "$c" ] || { log "VPN: DNS not checked: dnsmasq has no config"; return 0; }
	f=$(sed -n 's/^conf-dir=\([^,]*\).*/\1/p' "$c" | head -n1)/neophoenix-vpndns.conf
	case "$1" in
	wireguard\ *|amneziawg\ *|openvpn\ *|tailscale\ *)
		if ! grep -qx no-resolv "$c"; then
			d=$(ubus -S call "network.interface.$n" status 2>/dev/null)
			dev=$(echo "$d" | jsonfilter -e '@.l3_device' 2>/dev/null)
			if ! grep -q '^server=[^/]' "$c" && [ "${1% *}" = tailscale ]; then
				srv=$(for a in $([ "$(tailscale debug prefs 2>/dev/null | jsonfilter -e '@.CorpDNS' 2>/dev/null)" = true ] &&
					echo 100.100.100.100 || echo 1.1.1.1 1.0.0.1); do echo "server=$a@tailscale0"; done)
			elif ! grep -q '^server=[^/]' "$c"; then
				srv=$(echo "$d" | jsonfilter -e '@["dns-server"][*]' 2>/dev/null | grep -E '^[0-9.]+$')
				# Proton VPN, NordVPN: kept apart (a WireGuard server's cortex_dns is for its clients)
				[ -n "$srv" ] || [ -z "$(uci -q get "network.$n.cortex_provider")" ] ||
					srv=$(uci -q get "network.$n.cortex_dns" | tr ' ' '\n' | grep -E '^[0-9.]+$')
				srv=$(for a in ${srv:-1.1.1.1 1.0.0.1}; do echo "server=$a@${dev:-$n}"; done)
			fi
			names=$(uci -q show network | sed -n "s/^network\.[^.]*\.endpoint_host='\(.*\)'$/\1/p" | grep '[a-zA-Z]' | grep -v : | sort -u)
			[ -x /usr/sbin/tailscaled ] && names="$names tailscale.com tailscale.io"
			[ "${1% *}" = tailscale ] && names=""
			# the connections' servers with their devices (not a tunnel's)
			up=$(sed -n 's/^# Interface //p; s/^nameserver /= /p' /tmp/resolv.conf.d/resolv.conf.auto 2>/dev/null |
				while read -r a h; do
					if [ "$a" = = ]; then
						[ -n "$net" ] && case "$h" in fe80:*) ;; *) echo "$h@$net" ;; esac
					else
						net=""; case "$(uci -q get "network.$a.proto")" in wireguard|amneziawg|openvpn) continue ;; esac; net=$(ubus -S call "network.interface.$a" status 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)
					fi
				done)
			want="# neophoenix-vpnguard: $1 carries all traffic
no-resolv
$srv"
			for h in $names; do for a in $up; do want="$want
server=/$h/$a"; done; done
		fi ;;
	esac
	[ "$want" = "$(cat "$f" 2>/dev/null)" ] && return 0
	if [ -n "$want" ]; then
		[ -f "$f" ] || log "VPN: DNS through the tunnel too ($(echo ${srv:-the servers set by hand}))"
		echo "$want" > "$f"
	else
		rm -f "$f"
		log "VPN: DNS by the connections' own servers again"
	fi
	/usr/libexec/neophoenix-dnsrestart 9>&-
}
