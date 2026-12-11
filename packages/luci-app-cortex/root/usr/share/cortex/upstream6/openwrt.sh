# Run on the upstream OpenWrt router (sh -s -- <action> <set> <mac> <addresses...>)
# by /usr/libexec/cortex-upstream6 on a NeoPhoenix router. Prints one
# "key=value" result per line. np-v6allow comes first on stdin's file
# (/tmp/np-v6allow, copied before this runs).
ACT=$1 SET=$2 MAC=$3; shift 3
ADDRS="$*"
CONF=/etc/np-v6allow.conf
BIN=/usr/sbin/np-v6allow

grep -q "^DISTRIB_ID='\?OpenWrt" /etc/openwrt_release 2>/dev/null || { echo "kind=other"; exit 0; }
command -v fw4 >/dev/null 2>&1 || { echo "kind=openwrt-fw3"; exit 0; }
echo "kind=openwrt"
echo "model=$(cat /tmp/sysinfo/model 2>/dev/null | tr -d '=')"

case "$ACT" in
status)
	if uci -q get "firewall.${SET}_fwd" >/dev/null; then
		echo "installed=1"
		# saved is not loaded: the rule in the running firewall, and the
		# cron job that keeps the set filled
		if ! nft list ruleset 2>/dev/null | grep -q "@$SET"; then
			echo "active=0"; echo "issue=the rule is saved but not loaded in the firewall (reload the firewall on that router)"
		elif ! grep -q "$BIN" /etc/crontabs/root 2>/dev/null; then
			echo "active=0"; echo "issue=the job that keeps the allowed addresses up to date is missing"
		else
			echo "active=1"
		fi
		echo "allowed=$(nft -j list set inet fw4 "$SET" 2>/dev/null | tr ',{}[]"' '\n\n\n\n\n\n' | grep -E '^[0-9a-f]+:[0-9a-f:]+$' | tr '\n' ' ')"
	else
		echo "installed=0"
	fi
	;;
install)
	[ -s /tmp/np-v6allow ] || { echo "error=the helper script did not arrive"; exit 0; }
	mv /tmp/np-v6allow "$BIN" && chmod 755 "$BIN"
	# this router's DHCPv6 lease of the NeoPhoenix router: its IAID
	IAID=$(cat /tmp/hosts/odhcpd* 2>/dev/null | awk -v a="$ADDRS" 'BEGIN { n = split(a, x, " "); for (i = 1; i <= n; i++) w[x[i]] = 1 }
		$1 == "#" { for (k = 9; k <= NF; k++) { split($k, y, "/"); if (y[1] in w) { print $4; exit } } }')
	# the Internet zone: the first zone (fw4 matches zones in order) with a
	# network on the IPv6 default route's device; else the masqueraded one
	DEV6=$(ip -6 route show default | awk '{ for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit } }')
	NETS=
	for n in $(ubus list 'network.interface.*' 2>/dev/null | cut -d. -f3); do
		[ -n "$DEV6" ] && [ "$(ifstatus "$n" 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)" = "$DEV6" ] && NETS="$NETS $n"
	done
	WZ=
	for z in $(uci show firewall | sed -n "s/^firewall\.\([^.]*\)=zone$/\1/p"); do
		for n in $(uci -q get firewall.$z.network); do
			case " $NETS " in *" $n "*) WZ=$(uci -q get firewall.$z.name); break 2 ;; esac
		done
	done
	[ -n "$WZ" ] || for z in $(uci show firewall | sed -n "s/^firewall\.\([^.]*\)=zone$/\1/p"); do
		[ "$(uci -q get firewall.$z.masq)" = 1 ] && { WZ=$(uci -q get firewall.$z.name); break; }
	done
	[ -n "$WZ" ] || { echo "error=no Internet (masquerading) firewall zone found"; exit 0; }
	LZ=$(uci show firewall | sed -n "s/^firewall\.\([^.]*\)\.name='lan'$/\1/p" | head -n1)
	[ -n "$LZ" ] || { echo "error=no lan firewall zone found"; exit 0; }
	touch "$CONF"
	sed -i "/^$SET /d" "$CONF"
	echo "$SET $MAC ${IAID:--}" >> "$CONF"
	uci -q batch <<EOB
set firewall.${SET}_set=ipset
set firewall.${SET}_set.name='$SET'
set firewall.${SET}_set.family='ipv6'
delete firewall.${SET}_set.match
add_list firewall.${SET}_set.match='dest_ip'
set firewall.${SET}_fwd=rule
set firewall.${SET}_fwd.name='Allow-NeoPhoenix-IPv6-$(echo "$MAC" | tr -d :)'
set firewall.${SET}_fwd.src='$WZ'
set firewall.${SET}_fwd.dest='lan'
set firewall.${SET}_fwd.family='ipv6'
set firewall.${SET}_fwd.proto='all'
set firewall.${SET}_fwd.ipset='$SET'
set firewall.${SET}_fwd.target='ACCEPT'
set firewall.np_v6allow=include
set firewall.np_v6allow.type='script'
set firewall.np_v6allow.path='$BIN'
set firewall.np_v6allow.fw4_compatible='1'
commit firewall
EOB
	grep -q "$BIN" /etc/crontabs/root 2>/dev/null || { echo "* * * * * $BIN" >> /etc/crontabs/root; /etc/init.d/cron restart >/dev/null 2>&1; }
	for f in "$BIN" "$CONF"; do grep -qx "$f" /etc/sysupgrade.conf 2>/dev/null || echo "$f" >> /etc/sysupgrade.conf; done
	/etc/init.d/firewall reload >/dev/null 2>&1
	"$BIN"
	echo "installed=1"
	echo "iaid=${IAID:--}"
	echo "zone=$WZ"
	echo "allowed=$(nft -j list set inet fw4 "$SET" 2>/dev/null | tr ',{}[]"' '\n\n\n\n\n\n' | grep -E '^[0-9a-f]+:[0-9a-f:]+$' | tr '\n' ' ')"
	;;
remove)
	uci -q delete "firewall.${SET}_set"
	uci -q delete "firewall.${SET}_fwd"
	[ -f "$CONF" ] && sed -i "/^$SET /d" "$CONF"
	if [ ! -s "$CONF" ]; then
		# the last one: the helper goes too
		uci -q delete firewall.np_v6allow
		rm -f "$CONF" "$BIN"
		sed -i "\#$BIN#d" /etc/crontabs/root 2>/dev/null; /etc/init.d/cron restart >/dev/null 2>&1
		sed -i "\#^$BIN\$#d; \#^$CONF\$#d" /etc/sysupgrade.conf 2>/dev/null
	fi
	uci -q commit firewall
	/etc/init.d/firewall reload >/dev/null 2>&1
	echo "installed=0"
	;;
esac
