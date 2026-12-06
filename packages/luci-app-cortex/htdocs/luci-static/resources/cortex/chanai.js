'use strict';
'require baseclass';
'require rpc';
'require ui';
'require cortex.ui as cui';

/*
 * Channel AI (package cortex-chanai, rpcd object cortex.chanai): the calls,
 * the words for its states, reasons, errors and history events, and the
 * radio limits (DFS, 160 MHz) as the phy reports them. Used by
 * Settings › WiFi (Channel Plan, radio editor) and the Channel AI tab.
 *
 * Nothing here is board-specific: DFS and 160 MHz come from the daemon's
 * phy readout (radar_detect_widths from the nl80211 interface
 * combinations, the regdb DFS region and flags) and iwinfo's htmodes.
 * The wiphy needs no interface, so the daemon reads it for a radio that
 * is off too. Only when nothing could be read (Channel AI missing, or the
 * phy not found) are the limits unknown, and DFS is then treated as not
 * usable.
 *
 * Times are shown in router time (status.tz_offset), like the nightly
 * window, whatever the browser's time zone.
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.chanai', method: 'status', params: [ 'radio' ], expect: { '': {} } });
const callHistory = rpc.declare({ object: 'cortex.chanai', method: 'history', params: [ 'range', 'radio', 'limit' ], expect: { '': {} } });
const callGetSettings = rpc.declare({ object: 'cortex.chanai', method: 'get_settings', expect: { '': {} } });
const callSetSettings = rpc.declare({ object: 'cortex.chanai', method: 'set_settings', expect: { '': {} }, params: {
	enabled: true, nightly: true, nightly_apply: true, window_start: true, window_end: true, remember_channel: true, overlap_2g: true, radios: true,
	min_gain: true, stay_bonus: true, busy_bytes: true, call_bytes: true, max_stations: true, min_sta_ratio: true
} });
const callOptimize = rpc.declare({ object: 'cortex.chanai', method: 'optimize', params: [ 'radio', 'force' ], expect: { '': {} } });
const callApply = rpc.declare({ object: 'cortex.chanai', method: 'apply', params: [ 'radio', 'plan_id', 'force' ], expect: { '': {} } });
const callDismiss = rpc.declare({ object: 'cortex.chanai', method: 'dismiss', params: [ 'radio', 'plan_id' ], expect: { '': {} } });

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };

/* Licence-exempt 5 GHz ends here (IN: G.S.R. 1048(E)); the daemon applies
   the same edge. No block may reach past it, so never 160 MHz at 163. */
const BAND_EDGE = { IN: 5875 };

const STATE = {
	disabled: _('Radio off'),
	off: _('Channel AI off'),
	stopped: _('Not running'),
	excluded: _('Not managed'),
	idle: _('Watching'),
	deferred: _('Waiting'),
	scanning: _('Scanning nearby channels…'),
	confirming: _('Double-checking the result…'),
	proposed: _('Better channel found'),
	applying: _('Switching channel…'),
	checking: _('Checking devices after the switch…'),
	rollback: _('Switching back…')
};

/* why a run or a move is waiting */
const REASON = {
	call_active: _('a phone call is in progress'),
	clients_busy: _('devices on this radio are busy'),
	possible_call: _('a device looks like it is on a WiFi call'),
	many_clients: _('many devices are connected'),
	daily_limit: _('it already moved this radio in the last 24 hours'),
	scan_unsupported: _('this radio cannot scan other channels while it broadcasts')
};

const ERROR = {
	no_radio: _('This radio was not found.'),
	disabled: _('Channel AI is off. Turn it on under Settings and apply the change.'),
	not_running: _('Channel AI is not running. It starts shortly after it is turned on and applied.'),
	radio_down: _('This radio is off.'),
	radio_excluded: _('This radio is left out of Channel AI.'),
	busy: _('Channel AI is already working on this radio. Try again when it has finished.'),
	call_active: _('A phone call is in progress. Try again after the call.'),
	clients_busy: _('Devices on this radio are busy right now (one moved more than %s in the last minute).'),
	possible_call: _('A device on this radio looks like it is on a WiFi call.'),
	no_plan: _('This proposal is no longer available.'),
	plan_expired: _('This proposal has expired. Run Optimize Now again.'),
	stale_plan: _('The radio has changed channel since this proposal. Run Optimize Now again.'),
	csa_failed: _('The radio refused the channel switch. Nothing changed.'),
	scan_failed: _('The scan failed. Nothing changed.'),
	scan_unsupported: _('This radio\'s driver cannot scan other channels while the radio broadcasts, so Channel AI cannot compare channels on it. Nothing changed.'),
	width_unsupported: _('This radio runs 80+80 MHz, which Channel AI does not handle.'),
	radio_not_ready: _('The radio is not ready yet. Try again in a minute.'),
	dfs_target: _('The target is a DFS channel, which this radio cannot use. Nothing changed.'),
	queue_failed: _('The request could not be passed to Channel AI. Try again.'),
	unavailable: _('Channel AI did not answer.')
};

/* busy clients can be overridden with force; a phone call never */
const FORCEABLE = { clients_busy: 1, possible_call: 1 };

const TRIGGER = { nightly: _('Nightly'), manual: _('Optimize Now'), radar: _('Radar'), rollback: _('Rollback'), external: _('Outside Channel AI') };

const RESULT = {
	scan: { no_change: _('No better channel'), proposed: _('Change proposed'), deferred: _('Waited'), skipped: _('Skipped'),
		failed: _('Scan failed'), dismissed: _('Kept current channel') },
	move: { ok: _('Moved'), rolled_back: _('Switched back'), failed: _('Move failed'), skipped: _('Move skipped'), deferred: _('Switch-back waiting') },
	radar: { detected: _('Radar detected'), ok: _('Moved for radar') },
	external: { ok: _('Channel changed') }
};

/* status.radios[].channels[].reason */
const CHAN_REASON = {
	width: _('No block at this width here'),
	dfs: _('DFS: needs radar detection'),
	no_ir: _('Transmitting is not allowed here'),
	plan: _('Left out in your channel plan'),
	country_edge: _('The block would run past the band edge'),
	band_default: _('On 2.4 GHz Channel AI uses only 1, 6 and 11, which do not overlap, unless you allow overlapping channels'),
	radar_ban: _('Radar was seen here in the last 30 minutes')
};

function obj(r) {
	return r && typeof r == 'object' && !Array.isArray(r) ? r : null;
}

/* rpc reply -> { ok, error, ... }; an absent object or a denied call gives {} */
function act(p) {
	return Promise.resolve(p).then((r) => obj(r) && Object.keys(r).length ? r : { ok: false, error: 'unavailable' })
		.catch((e) => ({ ok: false, error: 'unavailable', message: e?.message }));
}

function ago(t) {
	if (!t) return null;

	const s = Math.max(0, Date.now() / 1000 - t);
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

	if (s < 60) return _('just now');
	if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');
	if (s < 86400) return rtf.format(-Math.round(s / 3600), 'hour');

	return rtf.format(-Math.round(s / 86400), 'day');
}

/* the router's offset from UTC in seconds (status.tz_offset), or null:
   then the browser's own time zone is used */
let tzOff = null;

/* a Date whose UTC fields are router time, and the formatter options */
function routerDate(t) {
	return tzOff == null ? [ new Date(t * 1000), {} ] : [ new Date((t + tzOff) * 1000), { timeZone: 'UTC' } ];
}

/* "03:12" today, "Dec 2, 03:12" otherwise, in router time */
function when(t) {
	if (!t) return null;

	const [ d, o ] = routerDate(t);
	const [ n ] = routerDate(Date.now() / 1000);
	const day = (x) => tzOff == null ? x.toDateString() : x.toISOString().slice(0, 10);

	return new Intl.DateTimeFormat(undefined, Object.assign(day(n) == day(d) ? { hour: '2-digit', minute: '2-digit' } :
		{ month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, o)).format(d);
}

/* full date and time in router time, for tooltips */
function full(t) {
	if (!t) return '';

	const [ d, o ] = routerDate(t);

	return new Intl.DateTimeFormat(undefined, Object.assign({ dateStyle: 'medium', timeStyle: 'medium' }, o)).format(d);
}

/* "1 MB", "500 KB" */
function bytes(n) {
	n = +n || 0;

	return n >= 1000000 ? `${+(n / 1000000).toFixed(1)} MB` : `${Math.round(n / 1000)} KB`;
}

const pct = (v) => v == null ? '-' : `${Math.round(v * 100)}%`;
const dbm = (v) => v == null ? '-' : `${Math.round(v)} dBm`;
const score = (v) => v == null ? '-' : (+v).toFixed(2);
const sentence = (s) => s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : '';

/* "52-144": first and last of a sorted channel list */
function span(chans) {
	if (!chans.length) return '';

	return chans.length > 1 ? `${chans[0]}-${chans[chans.length - 1]}` : String(chans[0]);
}

return baseclass.extend({
	BAND: BAND,
	BAND_EDGE: BAND_EDGE,
	STATE: STATE,
	REASON: REASON,
	TRIGGER: TRIGGER,
	CHAN_REASON: CHAN_REASON,
	FORCEABLE: FORCEABLE,
	fmt: { ago, when, full, pct, dbm, score, sentence, bytes },

	/* status, or null when Channel AI is not installed or not allowed; it
	   also sets the router time zone used by fmt.when() */
	status(radio) {
		return Promise.resolve(callStatus(radio)).then((r) => {
			if (!obj(r) || !Array.isArray(r.radios)) return null;
			if (typeof r.tz_offset == 'number') tzOff = r.tz_offset;
			return r;
		}).catch(() => null);
	},

	history(range, radio, limit) {
		return Promise.resolve(callHistory(range || '24h', radio, limit)).then((r) => Array.isArray(r?.events) ? r.events : []).catch(() => []);
	},

	settings() {
		return Promise.resolve(callGetSettings()).then((r) => obj(r) && 'enabled' in r ? r : null).catch(() => null);
	},

	setSettings: (o) => act(callSetSettings(o)),
	optimize: (radio, force) => act(callOptimize(radio, !!force)),
	apply: (radio, id, force) => act(callApply(radio, id, !!force)),
	dismiss: (radio, id) => act(callDismiss(radio, id)),

	/* The Channel AI page is installed and this login may use it (menu
	   node admin/settings/wifi/chanai, ACL and fs depends satisfied). */
	available() {
		return ui.menu.load().then((tree) => !![ 'admin', 'settings', 'wifi', 'chanai' ]
			.reduce((n, k) => n?.children?.[k], tree)?.satisfied).catch(() => false);
	},

	/* WiFi | Channel AI, above both pages */
	tabs(active) {
		return cui.cap([ { id: 'wifi', label: _('WiFi Networks') }, { id: 'chanai', label: _('Channel AI') } ], active, (id) => {
			if (id != active)
				location.href = id == 'chanai' ? L.url('admin/settings/wifi/chanai') : L.url('admin/settings/wifi');
		}, 'u-stabs');
	},

	/* st: status or settings, for the thresholds the text quotes */
	error(code, fallback, st) {
		if (code == 'clients_busy')
			return ERROR.clients_busy.format(bytes(st?.busy_bytes ?? 1000000));

		return ERROR[code] || fallback || sentence(code) || ERROR.unavailable;
	},

	reason(code) {
		return REASON[code] || sentence(code);
	},

	result(e) {
		return RESULT[e.type]?.[e.result] || sentence(e.result);
	},

	radio(st, name) {
		return (st?.radios || []).filter((r) => r.name == name)[0] || null;
	},

	/*
	 * Is this channel a DFS channel? From the daemon's per-channel flag
	 * when it has one; otherwise the 5250-5730 MHz range, which needs radar
	 * detection under every regulatory domain this firmware ships.
	 */
	isDfs(r, ch, mhz) {
		const c = (r?.channels || []).filter((x) => x.channel == ch)[0];

		if (c) return !!c.dfs;

		return mhz >= 5250 && mhz <= 5730;
	},

	/* DFS channels may be used: only when the daemon says so */
	dfsOk: (r) => r?.dfs?.available === true,

	edge(r, country) {
		return BAND_EDGE[r?.country || country] || null;
	},

	/*
	 * The radio's DFS and 160 MHz limits as plain lines, computed from the
	 * phy: radar_widths and the regdb DFS region (status.dfs), the 160 MHz
	 * check (status.width160: a regdb 160 block, radar detection for 160,
	 * box tests recorded in the build) and the widths iwinfo lists.
	 * installed: Channel AI answered (false: nothing can read the radar
	 * widths, so DFS and 160 MHz stay off).
	 * -> null (not 5 GHz) | { dfs: { known, available, text }, w160: { known, available, listed, text } }
	 */
	caps(r, iw, band, installed) {
		if ((r?.band || band) != '5g')
			return null;

		const modes = iw?.htmodes || [];
		const listed = modes.some((m) => /^(VHT|HE|EHT)160$/.test(m));
		const dfsChans = (r?.channels || []).filter((c) => c.dfs).map((c) => c.channel);
		const label = dfsChans.length ? _('DFS channels (%s)').format(span(dfsChans)) : _('DFS channels');
		const country = r?.country || '?';
		const d = obj(r?.dfs);
		const w = obj(r?.width160);
		let dfs, w160;

		if (!d)
			dfs = { known: false, available: false, text: installed === false ?
				_('%s: not used. Without Channel AI this page cannot read the radio\'s radar detection.').format(label) :
				_('%s: not used. Channel AI could not read this radio\'s radar detection.').format(label) };
		else if (d.available)
			dfs = { known: true, available: true, text: _('%s: available. This radio detects radar at %s MHz.').format(label, (r.radar_widths || []).join(', ')) };
		else
			dfs = { known: true, available: false, text: {
				no_radar_detection: _('%s: not available. This radio has no radar detection, so using them is not allowed.').format(label),
				width_not_covered: _('%s: not available at %d MHz. This radio detects radar only at %s MHz.').format(label, r.width || 0, (r.radar_widths || []).join(', ')),
				dfs_region_unset: _('%s: not available. The regulatory database has no radar rules for country %s.').format(label, country),
				off: _('%s: not used. This radio could use them, but this firmware does not offer them yet.').format(label)
			}[d.reason] || _('%s: not available.').format(label) };

		if (!listed && modes.length)
			w160 = { known: true, available: false, listed: false, text: _('160 MHz: not supported by this radio.') };
		else if (!w)
			w160 = { known: false, available: false, listed: listed, text: installed === false ?
				_('160 MHz: not offered. Without Channel AI this page cannot check that the radio can use it.') :
				_('160 MHz: not offered. Channel AI could not read this radio\'s limits.') };
		else if (w.available)
			w160 = { known: true, available: listed, listed: listed, text: (w.blocks || []).length ?
				_('160 MHz: available on %s.').format(w.blocks.join(', ')) : _('160 MHz: available.') };
		else {
			/* every reason that holds: e.g. no radar detection AND no
			   passed 160 MHz test, so a DFS fix alone would not bring it */
			const why = {
				band: _('it is not supported on this band'),
				regdb: _('the regulatory database allows no 160 MHz block for country %s').format(country),
				no_radar_detection: _('every 160 MHz block here includes DFS channels, and this radio has no radar detection'),
				not_verified: listed ? _('the driver lists it, but this radio has not passed a 160 MHz test on this firmware') :
					_('this radio has not passed a 160 MHz test on this firmware')
			};
			const parts = (w.reasons || [ w.reason ]).map((k) => why[k]).filter(Boolean);

			w160 = { known: true, available: false, listed: listed, text: parts.length ?
				_('160 MHz: not offered: %s.').format(parts.join(_('; and '))) : _('160 MHz: not offered.') };
		}

		return { dfs, w160 };
	}
});
