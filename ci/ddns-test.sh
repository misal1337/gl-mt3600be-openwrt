#!/bin/sh
# DDNS while a VPN carries all traffic (vpnguard-dns.sh ddns_gate): entries that
# read the WAN's address go on, those that ask a website pause, and come back.
# Runs on a router: made-up uci, ddns service and log, nothing real is touched.
T=/tmp/np-ddnst; rm -rf $T; mkdir -p $T/run; F=0
L=${L:-/usr/lib/neophoenix/vpnguard-dns.sh}
sed -n '/^ddns_web() {/,/^}/p; /^ddns_gate() {/,/^}/p' $L | sed "s#/etc/init.d/ddns#$T/ddns#g" > $T/g.sh
cat > $T/ddns <<'X'
#!/bin/sh
T=/tmp/np-ddnst
case $1 in start) touch $T/run/$2 ;; stop) rm -f $T/run/$2 ;; esac
echo "$1 $2" >> $T/calls
X
chmod +x $T/ddns; DDNS_OFF=$T/off; . $T/g.sh
log() { echo "$*" >> $T/log; }
pgrep() { local s=${2#*\* }; [ -e "$T/run/${s%%(*}" ]; }
uci() { case "$3" in ddns) cat $T/conf ;; *) sed -n "s/^$3='\(.*\)'$/\1/p" $T/conf ;; esac; }
ok() { if [ "$2" = "$3" ]; then echo "PASS ddns: $1"; else echo "FAIL ddns: $1: '$2', not '$3'"; F=1; fi; }
up() { ls $T/run | tr '\n' ' '; }
printf "ddns.%s.enabled='%s'\nddns.%s.ip_source='%s'\n" own6 1 own6 script own4 1 own4 network site 1 site web old 0 old web > $T/conf
touch $T/run/own6 $T/run/own4 $T/run/site
ddns_gate ""; ok "no VPN: nothing touched" "$(up)$(cat $T/calls 2>/dev/null)" "own4 own6 site "
ddns_gate "amneziawg awg0"; ok "VPN: only the website's pauses" "$(up)" "own4 own6 "; ok "VPN: marked" "$(tr '\n' ' ' < $T/off)" "amneziawg awg0 site "
touch $T/run/site; ddns_gate "wireguard wg1"; ok "started by a WAN: stopped again, said once" "$(up)$(grep -c paused $T/log)" "own4 own6 1"
ddns_gate ""; ok "VPN off: back" "$(up)$(ls $T/off 2>/dev/null)" "own4 own6 site "
sed -i "s/site.enabled='1'/site.enabled='0'/" $T/conf; : > $T/calls; ddns_gate "openvpn o"; ok "own addresses only: no pause" "$(cat $T/calls)$(ls $T/off 2>/dev/null)" ""
printf 'amneziawg awg0\n' > $T/off; ddns_gate "amneziawg awg0"; ok "the mark of an earlier version goes" "$(ls $T/off 2>/dev/null)" ""
rm -rf $T; exit $F
