#!/bin/sh
# travelmate's own f_main, changed by uci-defaults-priority, with made-up
# networks: sh tests/priority.sh <travelmate-functions.sh from an image>
# (after 64-cortex-repeater-visible). No Wi-Fi, no settings are touched.
cd "$(dirname "$0")" || exit 1
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
# (an installed image has the change already: then that very file is tested)
cat "$1" > "$W/travelmate-functions.sh"
sh ../files/uci-defaults-priority "$W"
{ sed -n '/^f_main() {/,/^}/p' "$W/travelmate-functions.sh"; } | sed "s|/usr/lib/neophoenix-repeater.sh|$W/lib.sh|g; s|/var/run/neophoenix-repeater-pick|$W/pick|g" > "$W/main.sh"
cp ../files/neophoenix-repeater.sh "$W/lib.sh"; NP_PICK=$W/pick
grep -q np_next "$W/main.sh" || { echo "FAIL: f_main not changed"; exit 1; }

# (w_6g, w_5g, w_2g: one network saved for all its bands)
# saved: a (5 GHz), b (2.4 GHz), c (5 GHz), d (5 GHz, listed first)
rad() { case $1 in b|w_2g) echo radio0 ;; w_6g) echo radio2 ;; *) echo radio1 ;; esac; }
uci_get() { case "$1 $3" in "wireless device") rad "$2" ;; "wireless ssid") echo "$2" ;; esac; }
uci_set() { [ "$1 $3 $4" = "travelmate enabled 0" ] && off="$off $2"; :; }
uci_commit() { :; }; config_load() { :; }; json_get_var() { :; }; f_revive() { :; }; f_vpn() { :; }; f_genstatus() { :; }
f_log() { :; }; f_mac() { :; }; f_normbssid() { trm_normbssid=""; }; f_reviveload() { :; }; sleep() { :; }; wait_() { :; }
uci() { case "$*" in *"show travelmate"*) for x in $prios; do echo "travelmate.@uplink[0].cortex_prio='${x#*=}'"; done ;; esac; }
f_getcfg() { trm_uplinkcfg=$2; }
f_getval() { for x in $prios; do [ "${x%=*}" = "$trm_uplinkcfg" ] && echo "${x#*=}"; done; }
config_foreach() { trm_stalist=""; for x in ${saved:-d a b c}; do trm_stalist="$trm_stalist${trm_stalist:+ }$x-$(rad $x)"; done; }
f_scan() { for x in $air; do [ "$(rad "$x")" = "$1" ] && eval "ql=\${q_$x:-80}"; echo "$ql + - 00:00:00:00:00:01 \"$x\""; done; }
f_check() { [ "$1" = initial ] && trm_ifstatus=$up; [ "$1" = sta ] || return 0; tried="$tried $4"; case " $works " in *" $4 "*) trm_ifstatus=true ;; *) trm_ifstatus=false ;; esac; }
. "$W/main.sh"
trm_sortcmd=sort trm_ubuscmd=: trm_jsoncmd=: trm_proactive=0 trm_autoadd=0 trm_eviltwin=0 trm_minquality=20 trm_maxwait=30 trm_mailfile=$W/mail
bad=0
t() {	# name, wanted tries, wanted "given up"
	tried="" off="" trm_connection="" trm_maxretry=10 trm_radiolist="radio0 radio1 radio2" trm_wifireload=1
	f_main > /dev/null 2>&1 < /dev/null
	[ "${tried# }" = "$2" ] && [ "${off# }" = "$3" ] && echo "ok   $1" || { echo "FAIL $1: tried '${tried# }' (want '$2'), given up '${off# }'"; bad=1; }
}
up=false air="a b c d" works="a b c d" prios="a=1 b=2 c=3"
t "1 is joined first" a ""
air="b c d"; t "1 gone: 2, on the other band" b ""
air="c d"; t "1 and 2 gone: 3" c ""
air="d"; t "a network without a number is left alone" "" ""
air="a b c d" works="b c d"; t "1 refuses: three tries, then 2; 1 is not given up" "a a a b" ""
works="c"; t "1 and 2 refuse: 3" "a a a b b b c" ""
works="a b c d" prios="a=3 b=2 c=1"; t "another order" c ""
prios="b=2 c=3"; t "no 1: 2" b ""
prios="a=1 b=2 c=3"; echo d > "$NP_PICK"; t "switched on by hand: first, number or not" d ""
[ -e "$NP_PICK" ] && { echo "FAIL the pick stays after connecting"; bad=1; }
t "after that the priorities again" a ""
echo c > "$NP_PICK"; works="a b"; t "switched on, but refuses: then 1" "c c c a" ""; rm -f "$NP_PICK"
works="a b c d"; up=true air="a b c d"; t "connected: nothing is switched, also with 1 back" "" ""; up=false
prios=""; t "no priorities: as before, the first saved one" d ""
works="a"; t "no priorities: as before, ten tries and given up" "d d d d d d d d d d a" d

# a network on all bands, found again after a cut
saved="w_2g w_5g w_6g a" air="w_2g w_5g w_6g a" works="$air" prios=""
t "all bands strong: 6 GHz" w_6g ""
q_w_6g=48; t "6 GHz at -76 dBm: 5 GHz" w_5g ""
q_w_6g=20 q_w_5g=42; t "5 GHz at -79 dBm too: 2.4 GHz" w_2g ""
air="w_5g w_6g a" q_w_6g=40; t "no 2.4 GHz: 5 GHz, weak as it is" w_5g ""
air="w_6g a"; t "only 6 GHz, weak: still taken before another network" w_6g ""
air="w_2g w_5g w_6g a" q_w_6g="" q_w_5g=""; works="w_5g w_2g a"; t "6 GHz refuses: 5 GHz" "w_6g w_6g w_6g w_5g" ""
works="a"; air="a"; t "out of range: the next saved network" a ""
air="w_2g w_5g w_6g a" works="$air"; echo w_5g > "$NP_PICK"; t "5 GHz picked by neophoenix-roam, 6 GHz in range" w_5g ""
echo w_6g > "$NP_PICK"; works="w_5g w_2g a"; t "6 GHz picked by neophoenix-roam refuses: 5 GHz at once" "w_6g w_6g w_6g w_5g" ""; rm -f "$NP_PICK"; works="$air"
saved="a w_2g w_5g w_6g"; t "listed second: the first network" a ""
echo w > "$NP_PICK"; t "listed second, switched on by hand: its 6 GHz" w_6g ""
prios="a=2 w_6g=1 w_5g=1 w_2g=1"; t "priority 1 for the network on all bands" w_6g ""
air="a"; t "gone: priority 2" a ""
prios="a=1"; air="w_2g w_5g w_6g"; t "no number for it: left alone" "" ""
up=true prios=""; t "connected on a lower band: nothing is switched" "" ""
exit $bad
