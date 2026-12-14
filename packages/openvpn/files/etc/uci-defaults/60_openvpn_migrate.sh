#!/bin/sh
# OpenVPN 2.7 runs as a netifd protocol: the sections of the old
# /etc/config/openvpn become interfaces in /etc/config/network.
#
# NeoPhoenix: as upstream, but
#   - the stock samples (custom_config, sample_server, sample_client, all
#     shipped off) are left out, and
#   - "option enabled '0'" becomes "option disabled '1'": netifd knows only
#     disabled, and an off section started anyway, every few seconds (an
#     incomplete sample restarted until the log held nothing else).
# Routers that already took upstream's migration (1.11) lose those samples
# and get their off sections turned off; a section with any other name and
# enabled '1', or a tunnel made on the VPN page (disabled), is not touched.

OPENVPN_PKG="/etc/config/openvpn"
NETWORK_PKG="/etc/config/network"

for s in $(uci -q show network | sed -n "s/^network\.\([^.]*\)\.proto='openvpn'$/\1/p"); do
	[ "$(uci -q get "network.$s.enabled")" = 0 ] || continue
	case "$s" in
	custom_config|sample_server|sample_client) uci -q delete "network.$s" ;;
	*) uci -q delete "network.$s.enabled"; uci -q set "network.$s.disabled=1" ;;
	esac
	changed=1
done
[ -n "$changed" ] && uci -q commit network

[ -f "$OPENVPN_PKG" ] || exit 0

awk '
function section_exists(name) {
	cmd = "uci -q get network." name " >/dev/null 2>&1"
	return (system(cmd) == 0)
}

BEGIN {
	in_section=0
	secname = ""
}

/^config[ \t]+openvpn[ \t]+/ {
	# get section name
	secname = $3
	gsub(/'\''/, "", secname)

	if (secname == "custom_config" || secname == "sample_server" || secname == "sample_client" ||
	    section_exists(secname)) {
		in_section=0
		next
	}

	in_section=1

	sub(/^config[ \t]+openvpn/, "config interface")
	print
	print "\toption proto '\''openvpn'\''"
	next
}

# Start of another section
/^config[ \t]+/ {
	in_section=0
}

# Inside openvpn section, rename proto
in_section && /^[ \t]*option[ \t]+proto[ \t]/ {
	sub(/option[ \t]+proto/, "option ovpnproto")
	print
	next
}

# Inside openvpn section: enabled 0 is disabled 1 (netifd knows only disabled)
in_section && /^[ \t]*option[ \t]+enabled[ \t]+'\''?0'\''?[ \t]*$/ {
	print "\toption disabled '\''1'\''"
	next
}

# Inside openvpn section; copy as-is
in_section {
	print
}
' "$OPENVPN_PKG" >> "$NETWORK_PKG"

exit 0
