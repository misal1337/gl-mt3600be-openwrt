#!/bin/sh
# An OpenVPN tunnel that is up but does not answer is restarted
# (neophoenix-vpnguard health, ovpn_again), and its server's name is asked
# outside the tunnel (vpnguard-dns.sh). Made-up files and commands, nothing
# real is touched; runs on a router or any other shell.
T=/tmp/np-ovpnt; rm -rf $T; mkdir -p $T/run $T/sys/ovpn0/statistics; F=0
G=${G:-/usr/sbin/neophoenix-vpnguard}; D=${D:-/usr/lib/neophoenix/vpnguard-dns.sh}
sed -n '/^ovpn_again() {/,/^}/p; /^health() {/,/^}/p' $G | sed "s#/sys/class/net#$T/sys#g; s#/proc/uptime#$T/uptime#g" > $T/g.sh
RUN=$T/run; FAILS=$RUN/fails; FALLBACK=$RUN/fallback; V6FAIL=$RUN/v6; OVRX=$RUN/rx; OVAGAIN=$RUN/again; PROBE=1
. $T/g.sh
KS=1; NOW=100000
log() { echo "$*" >> $T/log; }
uci() { echo $KS; }
ifup() { echo "$1" >> $T/ifup; }
date() { echo $NOW; }
ok() { if [ "$2" = "$3" ]; then echo "PASS ovpn: $1"; else echo "FAIL ovpn: $1: '$2', not '$3'"; F=1; fi; }
n() { cat $T/ifup 2>/dev/null | grep -c .; }
rx() { echo $1 > $T/sys/ovpn0/statistics/rx_bytes; }
at() { echo "$1.50 1.00" > $T/uptime; }	# seconds since boot
new() { rm -f $RUN/* $T/ifup; at 1000; rx 500; echo "up=$((NOW - 900))" > $RUN/ovpn-ovpn0; }
chk() { PROBED="ovpn0 $1"; health ovpn0 ${2:-openvpn} > $T/out; }
new; chk down; chk down; ok "two unanswered checks: not yet" "$(n)" 0
chk down; ok "the third: restarted" "$(n)" 1
at 1100; chk down; ok "not again within 10 minutes" "$(n)" 1
at 1700; chk down; ok "again after them" "$(n)" 2
new; chk down; chk ok; chk down; chk down; ok "an answer in between counts anew" "$(n)" 0
new; for i in 1 2 3 4 5; do rx $i; chk down; done; ok "something still arrives (only pings dropped): left alone" "$(n)" 0
new; echo "up=$((NOW - 40000))" > $RUN/ovpn-ovpn0; chk ok; ok "clock jumped, tunnel answers: left alone" "$(n)" 0
chk down; ok "clock jumped, no answer: restarted at once" "$(n)" 1
new; for i in 1 2 3 4; do chk down wireguard; done; ok "WireGuard: never" "$(n)" 0
new; KS=0; chk down; chk down; chk down; ok "no Kill Switch: the WAN stands in, and restarted" "$(cat $T/out) $(n)" "down 1"
# the names of its servers
printf 'client\nremote vpn.example.net 1194 udp\nremote 192.0.2.1 1194\nremote-cert-tls server\n' > $T/o.ovpn
uci() { case "$*" in *config*) echo $T/o.ovpn ;; *) echo "network.ovpn0.proto='openvpn'" ;; esac; }
names=; sed -n '/^\t*names="\$names \$(for a/,/^\t*done | grep/p' $D > $T/d.sh; . $T/d.sh
ok "its server's name is known, no address or option" "$(echo $names)" "vpn.example.net"
rm -rf $T; exit $F
