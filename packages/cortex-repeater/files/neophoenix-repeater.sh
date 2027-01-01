# The order in which the repeater tries the saved networks: sourced by
# travelmate's f_main, which 65-cortex-repeater-priority changes to go by it.
#
# Priorities (Settings > Repeater, Priority 1 to 3): travelmate tries its
# networks radio by radio; with priorities it is 1, 2, 3 whatever their band,
# and a network without a number is left alone.
#
# A network saved for all its bands (trm_uplink1_6g, trm_uplink1_5g, trm_uplink1_2g)
# is tried on 6, then 5, then 2.4 GHz, each only where its signal is good
# enough to stay; when none is, on 5 and 6 GHz at any signal. Once connected
# nothing is compared any more: neophoenix-roam leaves a band only when it is
# as good as lost.
#
# One just switched on in the page (NP_PICK: trm_uplink1, or one band of it) goes first,
# until the repeater is connected again. Without priorities and without such a
# network nothing changes.
NP_PICK=${NP_PICK:-/var/run/neophoenix-repeater-pick}
# travelmate's quality, 2 * (dBm + 100): -75 and -78 dBm
NP_MIN6=50 NP_MIN5=44

# the turns of one network on all bands, without the one that goes first
# anyway: "section-radio@quality"
np_group() {
	local sta six five two

	for sta in ${np_all}; do
		[ "${sta%%-*}" != "$2" ] || continue
		case "${sta%%-*}" in
		"$1_6g") six="${sta}" ;;
		"$1_5g") five="${sta}" ;;
		"$1_2g") two="${sta}" ;;
		esac
	done
	echo ${six:+${six}@${NP_MIN6}} ${five:+${five}@${NP_MIN5}} ${two:+${two}@${trm_minquality}} \
		${five:+${five}@${trm_minquality}} ${six:+${six}@${trm_minquality}}
}

# sets np_prio (this order is in use), np_list (the turns in order) and
# np_radios (the radio of each, or travelmate's own list)
np_queue() {
	local sta sec pick group turns seen byprio first one two three rest

	np_prio="" np_list="" np_min="" np_radios="${trm_radiolist}" np_tries="${trm_maxretry}" np_all="${trm_stalist}"
	uci -q show travelmate | grep -q "\.cortex_prio='[123]'" && byprio=1
	case "${byprio} ${np_all}" in 1*|*_[256]g-*) ;; *) return 0 ;; esac

	np_prio=1 np_radios=""
	# a network that refuses is not tried for minutes while the next one waits
	{ [ "${np_tries}" = 0 ] || [ "${np_tries}" -gt 3 ]; } && np_tries=3
	[ -r "${NP_PICK}" ] && read -r pick < "${NP_PICK}"

	for sta in ${np_all}; do
		sec="${sta%%-*}"
		turns="${sta}@${trm_minquality}"
		# (one band of several too: picked by neophoenix-roam)
		[ "${sec}" = "${pick}" ] && first="${turns}"
		case "${sec}" in
		*_[256]g)
			group="${sec%_*}"
			case " ${seen} " in *" ${group} "*) continue ;; esac
			seen="${seen} ${group}"
			turns="$(np_group "${group}" "${pick}")"
			[ "${group}" = "${pick}" ] && first="${turns}"
			;;
		esac
		[ "${first}" = "${turns}" ] && continue
		f_getcfg "$(uci_get wireless "${sec}" device)" "$(uci_get wireless "${sec}" ssid)" "$(uci_get wireless "${sec}" bssid)"
		case "$(f_getval cortex_prio)" in
		1) one="${turns}" ;;
		2) two="${turns}" ;;
		3) three="${turns}" ;;
		*) [ -n "${byprio}" ] || rest="${rest} ${turns}" ;;
		esac
	done

	for sta in ${first} ${one} ${two} ${three} ${rest}; do
		np_list="${np_list}${np_list:+ }${sta}"
		sta="${sta%@*}"
		np_radios="${np_radios}${np_radios:+ }${sta##*-}"
	done
}

# one network for each turn of the radio loop
np_next() {
	[ -n "${np_prio}" ] || return 0
	trm_stalist="${np_list%% *}"
	np_list="${np_list#"${trm_stalist}"}"
	np_list="${np_list# }"
	np_min="${trm_stalist##*@}"
	trm_stalist="${trm_stalist%@*}"
}
