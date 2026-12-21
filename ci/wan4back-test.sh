#!/bin/sh
# Answers by the WAN a visitor came in by while a VPN carries all traffic
# (neophoenix-vpnguard wan4_back): the rules and marks for the router itself and
# for port forwards. Runs on a router: made-up WANs, the real ip and nft.
G=${G:-/usr/sbin/neophoenix-vpnguard}; T=/tmp/np-w4b; F=0; rm -rf $T; mkdir -p $T
[ -z "$(ip rule show pref 988)" ] || { echo "SKIP a VPN carries traffic here"; exit 0; }
sed -n '/^wan4_back() {/,/^}/p' $G > $T/g.sh; . $T/g.sh; WAN4=$T/wan4
log() { echo "$*" >> $T/log; }
uci() { case "$*" in *"show firewall") echo "firewall.@zone[1].name='wan'" ;; *) echo "wana wanb" ;; esac; }
ubus() { n=2; case "$3" in *wanb) n=3 ;; esac; echo "{\"l3_device\":\"lo\",\"ipv4-address\":[{\"address\":\"203.0.113.$n\"}],\"route\":[{\"target\":\"0.0.0.0\",\"mask\":0,\"nexthop\":\"203.0.113.9\"}]}"; }
ok() { if [ "$2" = "$3" ]; then echo "PASS way back: $1"; else echo "FAIL way back: $1: '$2', not '$3'"; F=1; fi; }
marks() { nft list table ip np_wan4back 2>/dev/null | grep -c "ct status dnat ct original ip daddr 203.0.113.[23] meta mark set"; }
wan4_back "wireguard t"
ok "a mark for each WAN's port forwards" "$(marks)" 2
ok "its own table for each mark" "$(ip rule show pref 988 | grep -oE 'fwmark 0x[0-9a-f/x]+ lookup [0-9]+' | tr '\n' ' ')" "fwmark 0x2000/0xe000 lookup 230 fwmark 0x4000/0xe000 lookup 231 "
ok "nothing said" "$(cat $T/log 2>/dev/null)" ""
wan4_back "wireguard t"; ok "asked again: not twice" "$(ip rule show pref 988 | wc -l)" 4
nft delete table ip np_wan4back; wan4_back "wireguard t"; ok "table gone: made again" "$(marks)" 2
wan4_back ""; ok "VPN off: all gone" "$(ip rule | grep -cE '^98[678]:')$(nft list tables | grep -c np_wan4back)" 00
rm -rf $T; exit $F
