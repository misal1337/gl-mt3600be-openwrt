# Repeater priorities (Settings > Repeater, Priority 1 to 3): sourced by
# travelmate's f_main, which 65-cortex-repeater-priority changes to go by it.
# travelmate tries its networks radio by radio; with priorities it is 1, 2, 3
# whatever their band, and a network without a number is left alone. One just
# switched on in the page (NP_PICK) goes first, until the repeater is
# connected again. Without any priority nothing changes.
NP_PICK=${NP_PICK:-/var/run/neophoenix-repeater-pick}

# sets np_prio (priorities are in use), np_list (the networks in order) and
# np_radios (the radio of each, or travelmate's own list)
np_queue() {
	local sta sec pick first one two three

	np_prio="" np_list="" np_radios="${trm_radiolist}" np_tries="${trm_maxretry}"
	uci -q show travelmate | grep -q "\.cortex_prio='[123]'" || return 0

	np_prio=1 np_radios=""
	# a network that refuses is not tried for minutes while the next one waits
	{ [ "${np_tries}" = 0 ] || [ "${np_tries}" -gt 3 ]; } && np_tries=3
	[ -r "${NP_PICK}" ] && read -r pick < "${NP_PICK}"

	for sta in ${trm_stalist}; do
		sec="${sta%%-*}"
		f_getcfg "$(uci_get wireless "${sec}" device)" "$(uci_get wireless "${sec}" ssid)" "$(uci_get wireless "${sec}" bssid)"
		if [ "${sec}" = "${pick}" ]; then first="${sta}"; continue; fi
		case "$(f_getval cortex_prio)" in
		1) one="${sta}" ;;
		2) two="${sta}" ;;
		3) three="${sta}" ;;
		esac
	done

	for sta in ${first} ${one} ${two} ${three}; do
		np_list="${np_list}${np_list:+ }${sta}"
		np_radios="${np_radios}${np_radios:+ }${sta##*-}"
	done
}

# one network for each turn of the radio loop
np_next() {
	[ -n "${np_prio}" ] || return 0
	trm_stalist="${np_list%% *}"
	np_list="${np_list#"${trm_stalist}"}"
	np_list="${np_list# }"
}
