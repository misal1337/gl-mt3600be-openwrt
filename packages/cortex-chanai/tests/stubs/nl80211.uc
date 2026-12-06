// Host-test stub of the ucode nl80211 module: answers from STUB.nl.
'use strict';

import * as stub from 'stub';

const NLC = {
	NLM_F_DUMP: 0x300,
	NL80211_CMD_GET_WIPHY: 1,
	NL80211_CMD_GET_INTERFACE: 5,
	NL80211_CMD_GET_STATION: 17,
	NL80211_CMD_GET_REG: 31,
	NL80211_CMD_TRIGGER_SCAN: 33,
	NL80211_CMD_NEW_SCAN_RESULTS: 34,
	NL80211_CMD_SCAN_ABORTED: 35,
	NL80211_CMD_GET_SCAN: 32,
	NL80211_CMD_GET_SURVEY: 50,
	NL80211_CMD_CH_SWITCH_NOTIFY: 88,
	NL80211_CMD_RADAR_DETECT: 94
};

export { NLC as "const" };

let scan_pending = null;
let last_error = null;

export function request(cmd, flags, args) {
	const nl = stub.data().nl ?? {};

	stub.log('nl80211', { cmd: cmd, args: args });

	switch (cmd) {
	case 1: return nl.wiphy;
	case 5: return nl.interface?.[args?.dev];
	case 17: return nl.station?.[args?.dev] ?? [];
	case 31: return nl.reg;
	case 50: return nl.survey?.[args?.dev] ?? [];
	case 32: return nl.scan?.[args?.dev] ?? [];
	case 33:
		/* STUB.nl.trigger_error: the kernel refuses the scan */
		if (nl.trigger_error) {
			last_error = nl.trigger_error;
			return null;
		}

		scan_pending = args?.dev;
		return null;
	}

	return null;
}

export function waitfor(cmds, timeout) {
	if (scan_pending == null)
		return null;

	const dev = scan_pending;

	scan_pending = null;

	return { cmd: 34, msg: { dev: dev } };
}

export function error() {
	const e = last_error;

	last_error = null;

	return e;
}

export function listener(cb, cmds) {
	cmds = type(cmds) == 'array' ? cmds : [ cmds ];
	stub.log('nl-listener', { cmds: cmds });
	stub.on({ cb: cb, cmds: cmds });

	return { close: () => true };
}
