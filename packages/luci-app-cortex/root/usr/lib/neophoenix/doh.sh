# DNS over HTTPS to a known server's own addresses, IPv4 and IPv6. Loaded by our
# init script of https-dns-proxy (ci/build.sh).
#
# https-dns-proxy asks its bootstrap servers where the resolver's name leads and
# hands every address of the answer to curl, which takes the next one when one
# does not answer. So its bootstrap server is a small dnsmasq of its own
# (np-dohaddr, 127.0.0.1, the proxy's port + 500) that knows only the addresses
# in /usr/share/neophoenix/doh-servers: the ones the page shows, both versions,
# and nothing is asked unencrypted. A server not in that list: as before, by
# its bootstrap_dns.

NP_DOHDIR=/var/etc/neophoenix-doh

# url family(ipv4|ipv6|else both) http3(1): sets np_addrs
np_doh_addrs() {
	local l a f w
	np_addrs=
	l=$(awk -v u="$1" '/^#/ { next } { k = $1; if (sub(/\*$/, "", k) ? index(u, k) == 1 : k == u) { print $2, $3; exit } }' /usr/share/neophoenix/doh-servers 2>/dev/null)
	[ -n "$l" ] || return 1
	a=${l%% *}; f=${l#* }
	w=$2
	# (over HTTP/3 on IPv4 rather than over HTTP/2 on IPv6)
	[ "$f" = h3v4 ] && [ "$3" = 1 ] && [ "$w" != ipv6 ] && w=ipv4
	for l in $(echo "$a" | tr , ' '); do
		case "$w/$l" in ipv4/*:*) continue ;; ipv6/*:*) ;; ipv6/*) continue ;; esac
		np_addrs="$np_addrs${np_addrs:+ }$l"
	done
	[ -n "$np_addrs" ]
}

# url family http3 port: the server's np-dohaddr as an instance of the service that
# is being started; np_run: what goes before the proxy's command line
np_doh() {
	local h=${1#https://} a
	np_run=
	mkdir -p "$NP_DOHDIR"
	rm -f "$NP_DOHDIR/$4"
	np_doh_addrs "$1" "$2" "$3" || return 0
	h=${h%%/*}; h=${h%%:*}
	ln -sf /usr/sbin/dnsmasq "$NP_DOHDIR/np-dohaddr"
	echo "$np_addrs" > "$NP_DOHDIR/$4"
	procd_open_instance "addr$4"
	procd_set_param command "$NP_DOHDIR/np-dohaddr" -k -C /dev/null --port="$(($4 + 500))" --listen-address=127.0.0.1 \
		--bind-interfaces --no-resolv --no-hosts --cache-size=0 --pid-file= -u nobody
	for a in $np_addrs; do procd_append_param command "--address=/$h/$a"; done
	procd_set_param respawn 3600 1 0
	procd_set_param stderr 1
	procd_close_instance
	np_run="/usr/libexec/neophoenix-doh $4"
}
