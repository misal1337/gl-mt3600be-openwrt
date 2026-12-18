# neophoenix-vpnguard, part: Tailscale (its exit node as the running VPN).
# Loaded by /usr/sbin/neophoenix-vpnguard: its variables and helpers.

# the exit node off; which one it was is kept for the switch on the VPN page
ts_exit_off() {
	local id T=/tmp/neophoenix-tsexit
	id=$(tailscale debug prefs 2>/dev/null | jsonfilter -e '@.ExitNodeID' 2>/dev/null)
	if [ -n "$id" ] && uci -q get cortex-tailscale.main >/dev/null; then
		uci -t "$T" set "cortex-tailscale.main.exit_node=$id"
		uci -t "$T" commit cortex-tailscale
		rm -rf "$T"
	fi
	tailscale set --exit-node= >/dev/null 2>&1
}

# tailscaled keeps its exit node itself: cleared as soon as it answers, once
# per boot (it may start long after it: turned on later, or installed again
# after an update). Only the change itself holds the lock: the VPN page
# waits for that one.
ts_boot() {
	local i=0
	while [ ! -f "$TSBOOT" ] && [ $i -lt 600 ]; do
		[ -n "$(tailscale debug prefs 2>/dev/null)" ] && (
			flock -x 9
			ts_boot_off
		) 9>/tmp/neophoenix-vpnguard.lock
		i=$((i + 1))
		sleep 1
	done
}

ts_boot_off() {
	local p
	[ -f "$TSBOOT" ] && return 0
	p=$(tailscale debug prefs 2>/dev/null)
	[ -n "$p" ] || return 0
	if [ "$(uci -q get neophoenix.vpn.keep)" != "tailscale exit-node" ] &&
		[ -n "$(echo "$p" | jsonfilter -e '@.ExitNodeID' -e '@.ExitNodeIP' 2>/dev/null | grep -v '^$' | head -n1)" ]; then
		ts_exit_off || return 0
		grep -qx "tailscale exit-node" "$BOOTOFF" 2>/dev/null || echo "tailscale exit-node" >> "$BOOTOFF"
		log "VPN: the Tailscale exit node turned off by the restart"
	fi
	: > "$TSBOOT"
	check
}

# An exit node set without LAN access (elsewhere, or by 1.19) takes the
# router's own networks into the tunnel: no device behind it reaches the
# router or the Internet, only Tailscale does.
ts_lan() {
	[ "$(tailscale debug prefs 2>/dev/null | jsonfilter -e '@.ExitNodeAllowLANAccess' 2>/dev/null)" = false ] || return 0
	tailscale set --exit-node-allow-lan-access=true >/dev/null 2>&1 &&
		log "Tailscale: LAN access turned on for the exit node (the devices were cut off)"
}

ts_wan() {
	local p dev gw
	if [ "$(uci -q get neophoenix.tailscale.via_wan)" = 1 ]; then
		p=$(cat "$RUN/primary" 2>/dev/null)
		[ -n "$p" ] || p=wan
		dev=$(ubus -S call "network.interface.$p" status 2>/dev/null | jsonfilter -e '@.l3_device' 2>/dev/null)
		gw=$(np_gw4 "$p")
		if [ -n "$dev" ]; then
			ip route replace default ${gw:+via "$gw"} dev "$dev" table $TSW_TABLE 2>/dev/null
			ip rule show pref 989 | grep -q . || {
				ip rule add pref 989 fwmark 0x80000/0xff0000 lookup $TSW_TABLE
				log "Tailscale always via $p ($dev), never a VPN"
			}
			return 0
		fi
	fi
	ip rule show pref 989 | grep -q . || return 0
	while ip rule del pref 989 2>/dev/null; do :; done
	ip route flush table $TSW_TABLE 2>/dev/null
	log "Tailscale follows the normal routes"
}

# A full network restart takes netifd's "tailscale" interface down, and with
# it every route on tailscale0 (table 52); tailscaled does not put them back.
# Tailscale and the router's own DNS (100.100.100.100) are then lost until
# it restarts: done here, at most once every 10 minutes.
ts_routes() {
	local T=/tmp/neophoenix-tsroutes now
	pidof tailscaled >/dev/null || return 0
	ip -4 addr show dev tailscale0 2>/dev/null | grep -q 'inet ' || return 0
	[ -z "$(ip route show table 52 2>/dev/null | head -n1)" ] || return 0
	[ "$(tailscale status --json 2>/dev/null | jsonfilter -e '@.BackendState' 2>/dev/null)" = Running ] || return 0
	now=$(date +%s)
	[ -f "$T" ] && [ $((now - $(cat "$T" 2>/dev/null || echo 0))) -lt 600 ] && return 0
	echo "$now" > "$T"
	log "Tailscale: its routes were gone (after a network restart), Tailscale restarted"
	/etc/init.d/tailscale restart >/dev/null 2>&1 &
}
