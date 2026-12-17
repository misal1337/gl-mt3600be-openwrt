# Private Internet Access, on the test router (smoke.sh): a stand-in for PIA in
# a network namespace behind a second WAN. Its web servers (the sign-in and
# addKey) have certificates of a CA made here, its tunnel end is real WireGuard:
# a key that is not registered does not connect, as at PIA.
which wg >/dev/null 2>&1 && which openssl >/dev/null 2>&1 && which curl >/dev/null 2>&1 || { echo SKIP; exit 0; }
/etc/init.d/cron stop 2>/dev/null  # (its every-minute check would ask the real PIA)
ip netns add pia || { echo SKIP; exit 0; }
D=/tmp/piat; rm -rf $D; mkdir -p $D/w $D/keys; CA=/usr/share/cortex/pia-ca.crt; SYS=/etc/ssl/certs/ca-certificates.crt
for f in network firewall; do cp /etc/config/$f $D/$f; done; cp /etc/hosts $D/hosts; cp $CA $D/ca.real; cp $SYS $D/sys.real 2>/dev/null
A=/etc/neophoenix/pia.auth; R=/var/run/neophoenix; mkdir -p $R /etc/neophoenix; [ -f $A ] && cp -p $A $D/auth.real; rm -f $A $R/pia.token $R/pia-state.json
CALL() { ubus -t 40 call cortex.vpnpro "$@"; }
J() { jsonfilter -e "$1" 2>/dev/null; }

( cd $D
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout ca.key -out ca.crt -subj /CN=stand-in -addext basicConstraints=critical,CA:TRUE
for n in www.privateinternetaccess.com Server-1a; do
	openssl req -newkey rsa:2048 -nodes -keyout $n.key -out $n.csr -subj /CN=$n
	printf 'subjectAltName=DNS:%s,IP:10.99.0.2\n' $n > $n.ext
	openssl x509 -req -in $n.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -extfile $n.ext -out $n.crt
done ) >/dev/null 2>&1
cp $D/ca.crt $CA; cat $D/ca.crt >> $SYS

# the second WAN, with PIA at its other end
ip link add piaw type veth peer name piae; ip link set piae netns pia
ip netns exec pia sh -c 'ip link set lo up; ip link set piae up; ip addr add 10.99.0.2/24 dev piae; ip link add wgs type wireguard; ip addr add 10.5.5.1/24 dev wgs; ip link set wgs up'
wg genkey > $D/srv.key; ip netns exec pia wg set wgs listen-port 1337 private-key $D/srv.key; wg pubkey < $D/srv.key > $D/srv.pub
uci set network.piaw=interface; uci set network.piaw.proto=static; uci set network.piaw.device=piaw; uci set network.piaw.ipaddr=10.99.0.1/24; uci set network.piaw.gateway=10.99.0.2; uci set network.piaw.metric=77
z=$(uci show firewall | sed -n "s/^firewall\.\(@zone\[[0-9]*\]\)\.name='wan'$/\1/p" | head -n1); uci add_list firewall.$z.network=piaw; uci commit network; uci commit firewall
echo '10.99.0.2 www.privateinternetaccess.com' >> /etc/hosts; /etc/init.d/dnsmasq restart >/dev/null 2>&1
cat > $D/w/h <<'EOF'
#!/bin/sh
D=/tmp/piat; B=$(head -c ${CONTENT_LENGTH:-0}); out() { printf 'Status: %s\r\nContent-Type: application/json\r\n\r\n%s\n' "$1" "$2"; }
case "$REDIRECT_URL$REQUEST_URI" in
*client/v2/token*) echo "$B" >> $D/bodies; echo x >> $D/signins
	case "$B" in *'p123'*'se"c\ret &1'*) out '200 OK' '{"token":"abcdef0123456789abcdef+/=0123456789"}' ;; *) out '401 Unauthorized' 'HTTP Token: Access denied.' ;; esac ;;
*addKey*) q=$(echo "${REQUEST_URI#*\?}" | sed 's/%2[fF]/\//g;s/%2[bB]/+/g;s/%3[dD]/=/g'); k=${q##*pubkey=}; t=${q%%&pubkey=*}
	if [ "$t" = 'pt=abcdef0123456789abcdef+/=0123456789' ] && [ ! -f $D/badtoken ]; then
		echo x >> $D/keys/n; ip=10.5.5.$(($(wc -l < $D/keys/n) + 10)); wg set wgs peer "$k" allowed-ips $ip/32
		out '200 OK' "{\"status\":\"OK\",\"server_key\":\"$(cat $D/srv.pub)\",\"server_port\":1337,\"server_ip\":\"10.99.0.2\",\"server_vip\":\"10.5.5.1\",\"peer_ip\":\"$ip\",\"peer_pubkey\":\"$k\",\"dns_servers\":[\"10.5.5.1\"]}"
	else rm -f $D/badtoken; out '401 Unauthorized' '{"status":"ERROR","message":"Login failed!"}'; fi ;;
*) out '404 Not Found' "{\"u\":\"$REDIRECT_URL $REQUEST_URI\"}" ;;
esac
EOF
chmod +x $D/w/h
ip netns exec pia uhttpd -f -h $D -x /w -E /w/h -C $D/www.privateinternetaccess.com.crt -K $D/www.privateinternetaccess.com.key -s 10.99.0.2:443 & P1=$!
ip netns exec pia uhttpd -f -h $D -x /w -E /w/h -C $D/Server-1a.crt -K $D/Server-1a.key -s 10.99.0.2:1337 & P2=$!
echo '[{"id":"testland","name":"Testland","code":"NL","geo":false,"wg":[{"ip":"10.99.0.2","cn":"Server-1a"}]}]' > $R/pia-regions.json
/sbin/reload_config; sleep 6
# (neophoenix-wanfollow keeps VPN servers on the Primary WAN: the stand-in is behind the other)
ip route add default dev piaw table 890 2>/dev/null; ip rule add pref 890 to 10.99.0.2 lookup 890

cat > $D/undo <<EOF
kill $P1 $P2 2>/dev/null; cp $D/ca.real $CA; [ -f $D/sys.real ] && cp $D/sys.real $SYS; cp $D/hosts /etc/hosts; cp $D/network $D/firewall /etc/config/; rm -f $A $R/pia*; [ -f $D/auth.real ] && cp -p $D/auth.real $A
/etc/init.d/cron start 2>/dev/null; ip rule del pref 890; ip route flush table 890; ip netns del pia; ip link del piaw 2>/dev/null; /etc/init.d/dnsmasq restart >/dev/null 2>&1; /sbin/reload_config; sleep 3; /usr/sbin/neophoenix-vpnguard >/dev/null 2>&1; rm -rf $D
EOF
# (by hand: only the stand-in, for the page)
[ -n "$PIA_STAY" ] && exit 0

CALL pia_regions | grep -q '"testland"' && echo PIA_REGIONS
[ -n "$(CALL pia_connect '{"region":"testland"}' | grep 'Sign in to')" ] && echo PIA_ASKS
r=$(CALL pia_signin '{"username":"p123","password":"wrong","keep":true}'); echo "$r" | grep -q 'refused the username' && [ ! -e $A ] && echo PIA_REFUSED || echo "$r"
r=$(CALL pia_signin '{"username":"p123","password":"se\"c\\ret &1","keep":true}'); echo "$r" | grep -q '"ok": true' && echo PIA_SIGNIN || echo "$r"
[ "$(ls -l $A $R/pia.token | cut -c1-10 | sort -u)" = -rw------- ] && CALL pia_status | grep -q '"user": "p123"' && ! CALL pia_status | grep -q ret && echo PIA_PRIVATE
c=$(CALL pia_connect '{"region":"testland"}'); [ "$(echo "$c" | J @.host)" = Server-1a ] && echo PIA_KEY || echo "$c"

# the tunnel as the page makes it, Route All and Kill Switch on
uci set network.pia0=interface; uci set network.pia0.proto=wireguard; uci set network.pia0.private_key="$(echo "$c" | J @.key)"; uci add_list network.pia0.addresses="$(echo "$c" | J @.address)/32"; uci add_list network.pia0.cortex_dns="$(echo "$c" | J '@.dns[0]')"
uci set network.pia0.cortex_provider=pia; uci set network.pia0.cortex_label=Testland; uci set network.pia0.cortex_pia_region=testland; uci set network.pia0.cortex_killswitch=1
p=$(uci add network wireguard_pia0); uci set network.$p.public_key="$(echo "$c" | J @.server_key)"; uci set network.$p.endpoint_host="$(echo "$c" | J @.ip)"; uci set network.$p.endpoint_port="$(echo "$c" | J @.port)"; uci add_list network.$p.allowed_ips=0.0.0.0/0; uci set network.$p.persistent_keepalive=25; uci set network.$p.route_allowed_ips=1
f=$(uci add firewall zone); uci set firewall.$f.name=pia0; uci set firewall.$f.input=REJECT; uci set firewall.$f.output=ACCEPT; uci set firewall.$f.forward=REJECT; uci set firewall.$f.masq=1; uci add_list firewall.$f.network=pia0; f=$(uci add firewall forwarding); uci set firewall.$f.src=lan; uci set firewall.$f.dest=pia0
uci commit network; uci commit firewall; /sbin/reload_config
pings() { for i in 1 2 3 4 5 6 7 8 9 10; do ping -c 1 -W 1 -I pia0 10.5.5.1 >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
sleep 3; pings && echo PIA_UP
/usr/sbin/neophoenix-vpnguard >/dev/null 2>&1; /usr/sbin/neophoenix-vpnguard status 2>/dev/null | grep -q '"pia0"' && echo PIA_GUARD
nft list table inet neophoenix_ks 2>/dev/null | grep -q pia0 && echo PIA_KS

# PIA forgot the key, and the token with it: a new sign-in and a new key
old=$(uci get network.pia0.private_key); PIA_TOKEN_URL=https://10.99.0.2/api/client/v2/token /usr/sbin/neophoenix-pia check; [ "$(uci get network.pia0.private_key)" = "$old" ] && echo PIA_LEFT
ip netns exec pia wg show wgs peers | while read -r k; do ip netns exec pia wg set wgs peer "$k" remove; done; touch $D/badtoken; n=$(wc -l < $D/signins)
ifdown pia0; ifup pia0; sleep 66; PIA_TOKEN_URL=https://10.99.0.2/api/client/v2/token /usr/sbin/neophoenix-pia check; sleep 3
[ "$(uci get network.pia0.private_key)" != "$old" ] && [ "$(wc -l < $D/signins)" -gt "$n" ] && pings && echo PIA_HEALED || { logread | grep -i 'Private Internet' | tail -n 3; cat $R/pia-state.json; echo; }
! logread | grep -qF 'se"c' && ! ls $R | grep -qE 'pia\.(key|[0-9])' && echo PIA_CLEAN
CALL pia_signout >/dev/null; [ ! -e $A ] && [ ! -e $R/pia.token ] && CALL pia_status | grep -q '"signed_in": false' && echo PIA_OUT

sh $D/undo
