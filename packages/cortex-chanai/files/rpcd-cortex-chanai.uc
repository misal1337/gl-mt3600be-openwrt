// rpcd ucode plugin: object "cortex.chanai" (Channel AI). See README.md
// in the package for the full API.
//
//   status       { radio? }                  -> status (the daemon's status.json)
//   history      { range?: 24h|7d, radio?, limit? } -> { events: [ newest first ] }
//   get_settings                             -> settings
//   set_settings { enabled?, nightly?, nightly_apply?, window_start?, window_end?,
//                  remember_channel?, radios?: { name: bool }, min_gain?: "0.2",
//                  stay_bonus?: "0.15", busy_bytes?: int, call_bytes?: int,
//                  max_stations?: int, min_sta_ratio?: "0.7" }          -> { ok, staged } | { ok: false, error, fields }
//   optimize     { radio, force? }           -> { ok, queued, id } | { ok: false, error }
//   apply        { radio, plan_id, force? }  -> { ok, queued, id } | { ok: false, error }
//   dismiss      { radio, plan_id }          -> { ok, queued, id } | { ok: false, error }
//   set_plan     { radio, channels: [int] }  -> { ok, staged, channels } | { ok: false, error }
//   environment  { radio }                   -> { radio, t, neighbours }
//
// set_settings and set_plan stage uci in the caller's session (LuCI's
// Save & Apply applies them). optimize, apply and dismiss queue a request
// for the daemon and wake it; the outcome shows in status (radio.state,
// radio.last_request, radio.plan) within a second or two.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, writefile, mkdir, rename } from 'fs';
import { connect } from 'ubus';
import { cursor } from 'uci';
import * as ai from 'cortex.chanai';

const ubus = connect();
const CONF = 'cortex-chanai';
/* host tests point the plugin at fixture paths (ucode -D) */
const RUN = global.CHANAI_RUN ?? '/var/run/cortex-chanai';
const PERSIST = global.CHANAI_PERSIST ?? '/etc/cortex/chanai-history.jsonl';

const STALE = 300;	/* status older than this: the daemon is not running */

function read_json(path) {
	let v;

	try { v = json(readfile(path) ?? ''); } catch (e) { v = null; }

	return v;
}

function history_read(path) {
	const out = [];

	for (let l in split(readfile(path) ?? '', '\n')) {
		if (l == '') continue;

		let r;

		try { r = json(l); } catch (e) { r = null; }
		if (type(r) == 'object') push(out, r);
	}

	return out;
}

function yes(v) {
	return v === true || v == 1 || v == '1' || v == 'true';
}

function settings(c) {
	const s = ai.check_settings(c.get_all(CONF, 'settings') ?? {});

	return s.error ? ai.check_settings({}) : s;
}

function status_now() {
	const s = read_json(`${RUN}/status.json`);

	if (type(s) != 'object')
		return null;

	s.running = time() - (s.updated ?? 0) < STALE;

	return s;
}

function radio_of(st, name) {
	for (let r in st?.radios ?? [])
		if (r.name == name) return r;

	return null;
}

function valid_radio(name) {
	return type(name) == 'string' && match(name, /^[A-Za-z0-9_]+$/) && cursor().get('wireless', name) == 'wifi-device';
}

/*
 * A phone call the daemon saw in the last two minutes. rpcd forks nothing
 * (a slow asterisk would stall every call rpcd serves): the daemon checks
 * the line itself right before any scan or switch, and a refusal reaches
 * the UI as radio.last_request.error = "call_active".
 */
function call_seen(st) {
	const c = st?.call;

	return !!(c?.active && (st.updated ?? 0) - (c.t ?? 0) < 120);
}

function queue(cmd, a) {
	const id = sprintf('%d-%06d', time(), int(clock(true)[1] / 1000) % 1000000);
	const r = { id: id, cmd: cmd, radio: a.radio, plan_id: a.plan_id, force: yes(a.force), t: time() };

	mkdir(RUN);
	mkdir(`${RUN}/req`);

	const p = `${RUN}/req/${id}.json`;

	if (!writefile(`${p}.tmp`, sprintf('%J', r)) || !rename(`${p}.tmp`, p))
		return { ok: false, error: 'queue_failed' };

	ubus.event('cortex.chanai.wake', { id: id });

	return { ok: true, queued: true, id: id };
}

/* common checks before a request goes to the daemon */
function precheck(a, need_plan) {
	if (!valid_radio(a.radio))
		return { ok: false, error: 'no_radio' };

	const c = cursor();

	if (!settings(c).enabled)
		return { ok: false, error: 'disabled' };

	const st = status_now();

	if (!st?.running)
		return { ok: false, error: 'not_running' };

	const r = radio_of(st, a.radio);

	if (!r?.up)
		return { ok: false, error: 'radio_down' };
	if (!r.enabled_ai)
		return { ok: false, error: 'radio_excluded' };
	if (need_plan && (!r.plan || r.plan.id != a.plan_id))
		return { ok: false, error: 'no_plan' };
	if (need_plan && r.plan.expires < time())
		return { ok: false, error: 'plan_expired' };

	return null;
}

/* seconds east of UTC, so the UI can show times in router time */
function tz_offset() {
	const t = time();

	return timegm(localtime(t)) - t;
}

/* stage uci calls in the caller's session, one after another */
function stage(req, calls, reply) {
	const sid = req.args?.ubus_rpc_session;
	let i = 0;

	function step(rc) {
		if (rc != null && rc != 0)
			return req.reply({ ok: false, error: `uci ${calls[i - 1][0]} failed (${rc})` });

		if (i >= length(calls))
			return req.reply({ ok: true, staged: true, session: sid != null, ...(reply ?? {}) });

		const c2 = calls[i++];

		return ubus.defer('uci', c2[0], sid ? { ...c2[1], ubus_rpc_session: sid } : c2[1], (rc2) => step(rc2));
	}

	return step(null);
}

function wireless_radios() {
	const c = cursor();
	const out = [];

	c.foreach('wireless', 'wifi-device', (s) => push(out, { name: s['.name'], band: s.band, disabled: s.disabled == '1' }));

	return out;
}

const NUMS = [ 'min_gain', 'stay_bonus', 'busy_bytes', 'call_bytes', 'max_stations', 'min_sta_ratio' ];
const BOOLS = [ 'enabled', 'nightly', 'nightly_apply', 'remember_channel', 'dfs' ];
/* written only when given or already set, like the thresholds */
const OPT_BOOLS = [ 'overlap_2g' ];
const BUSY = [ 'scanning', 'confirming', 'applying', 'checking', 'rollback' ];

const methods = {
	status: {
		args: { radio: '' },
		call: function(req) {
			const c = cursor();
			const st = status_now() ?? { running: false, radios: [] };
			const s = settings(c);

			st.enabled = s.enabled;
			st.tz_offset ??= tz_offset();
			st.overlap_2g ??= s.overlap_2g;
			st.busy_bytes ??= s.busy_bytes;
			st.max_stations ??= s.max_stations;

			if (!st.running) {
				st.nightly = s.nightly;
				st.window = st.window ?? { start: s.window_start, end: s.window_end, slot: null };
			}

			/* a stopped daemon's last state is not shown as if it were
			 * live: no plan, no job, a neutral state; the phy readout
			 * (channels, DFS, 160 MHz) stays */
			if (!st.running || !st.enabled)
				for (let r in st.radios ?? []) {
					r.state = !r.up ? 'disabled' : (!st.enabled ? 'off' : 'stopped');
					r.reason = null;
					r.plan = null;
					r.job = null;
				}

			if (req.args?.radio)
				st.radios = filter(st.radios ?? [], (r) => r.name == req.args.radio);

			return st;
		}
	},

	history: {
		args: { range: '', radio: '', limit: 0 },
		call: function(req) {
			const a = req.args ?? {};
			const range = a.range || '24h';

			if (!(range in [ '24h', '7d' ]))
				return { ok: false, error: 'range must be 24h or 7d' };

			const lim = +(a.limit ?? 0);

			if (!(lim >= 0 && lim <= 500))
				return { ok: false, error: 'limit must be 0 to 500' };

			let h = read_json(`${RUN}/history.json`);

			if (type(h) != 'array')
				h = history_read(PERSIST);

			const cut = time() - (range == '7d' ? 7 * 86400 : 86400);
			let ev = filter(h, (e) => type(e) == 'object' && e.t >= cut && (!a.radio || e.radio == a.radio));

			ev = reverse(ev);

			return { range: range, events: lim ? slice(ev, 0, lim) : ev };
		}
	},

	get_settings: {
		call: function() {
			const c = cursor();
			const s = settings(c);
			const st = status_now();
			const radios = {};

			for (let w in wireless_radios()) {
				const r = radio_of(st, w.name);

				radios[w.name] = {
					enabled: c.get(CONF, w.name, 'enabled') != '0',
					band: r?.band ?? w.band, up: !!r?.up,
					dfs: r?.dfs, width160: r?.width160
				};
			}

			const w = ai.window_slot(s, null);

			return {
				...s, radios: radios,
				dfs_locked: false,
				defer_on_call: true, defer_on_busy: true,
				slot: st?.window?.slot ?? null,
				window_minutes: w.len
			};
		}
	},

	set_settings: {
		args: {
			enabled: false, nightly: false, nightly_apply: false, window_start: '', window_end: '',
			remember_channel: false, dfs: false, overlap_2g: false, radios: {},
			min_gain: '', stay_bonus: '', busy_bytes: 0, call_bytes: 0, max_stations: 0, min_sta_ratio: ''
		},
		call: function(req) {
			const a = req.args ?? {};
			const c = cursor();
			const cur = c.get_all(CONF, 'settings') ?? {};
			const next = {};

			for (let k in [ ...BOOLS, ...OPT_BOOLS ])
				next[k] = a[k] != null ? (yes(a[k]) ? '1' : '0') : cur[k];
			for (let k in [ 'window_start', 'window_end' ])
				next[k] = (a[k] != null && a[k] !== '') ? a[k] : cur[k];
			for (let k in NUMS)
				next[k] = (a[k] != null && a[k] !== '') ? '' + a[k] : cur[k];

			const v = ai.check_settings(next);

			if (v.error)
				return { ok: false, error: v.message, fields: { [v.error]: v.message } };

			const values = {};

			for (let k in BOOLS) values[k] = v[k] ? '1' : '0';
			for (let k in OPT_BOOLS)
				if (a[k] != null || cur[k] != null) values[k] = v[k] ? '1' : '0';
			values.window_start = v.window_start;
			values.window_end = v.window_end;

			for (let k in NUMS)
				if ((a[k] != null && a[k] !== '') || cur[k] != null) values[k] = '' + v[k];

			const calls = [];

			if (c.get(CONF, 'settings') == null)
				push(calls, [ 'add', { config: CONF, type: 'settings', name: 'settings' } ]);

			push(calls, [ 'set', { config: CONF, section: 'settings', values: values } ]);

			if (a.radios != null) {
				if (type(a.radios) != 'object')
					return { ok: false, error: 'radios must be { name: bool }', fields: { radios: 'bad' } };

				for (let name, on in a.radios) {
					if (!valid_radio(name))
						return { ok: false, error: `no radio ${name}`, fields: { radios: name } };

					if (c.get(CONF, name) == null)
						push(calls, [ 'add', { config: CONF, type: 'radio', name: name } ]);

					push(calls, [ 'set', { config: CONF, section: name, values: { enabled: yes(on) ? '1' : '0' } } ]);
				}
			}

			return stage(req, calls);
		}
	},

	optimize: {
		args: { radio: '', force: false },
		call: function(req) {
			const a = req.args ?? {};
			const bad = precheck(a, false);

			if (bad) return bad;

			const st = status_now();
			const r = radio_of(st, a.radio);

			if (r.job || r.state in BUSY)
				return { ok: false, error: 'busy' };
			if (r.scan?.supported === false)
				return { ok: false, error: 'scan_unsupported' };
			if (call_seen(st))
				return { ok: false, error: 'call_active' };

			return queue('optimize', a);
		}
	},

	apply: {
		args: { radio: '', plan_id: '', force: false },
		call: function(req) {
			const a = req.args ?? {};
			const bad = precheck(a, true);

			if (bad) return bad;
			if (call_seen(status_now()))
				return { ok: false, error: 'call_active' };

			return queue('apply', a);
		}
	},

	dismiss: {
		args: { radio: '', plan_id: '' },
		call: function(req) {
			const a = req.args ?? {};
			const bad = precheck(a, true);

			return bad ?? queue('dismiss', a);
		}
	},

	set_plan: {
		args: { radio: '', channels: [] },
		call: function(req) {
			const a = req.args ?? {};

			if (!valid_radio(a.radio))
				return { ok: false, error: 'no_radio' };
			if (type(a.channels) != 'array')
				return { ok: false, error: 'channels must be a list of channel numbers' };

			const known = {};

			for (let ch in radio_of(status_now(), a.radio)?.channels ?? [])
				known[ch.channel] = true;

			const chans = [];

			for (let ch in a.channels) {
				if (!match('' + ch, /^[0-9]+$/) || +ch < 1 || +ch > 233)
					return { ok: false, error: `bad channel ${ch}` };
				if (length(known) && !known[+ch])
					return { ok: false, error: `channel ${ch} is not available on this radio` };

				push(chans, +ch);
			}

			const list = ai.parse_chanlist(map(chans, (x) => '' + x));
			const c = cursor();
			const calls = [];

			/* wifi-scripts read "channels" and "channel_list" as aliases that
			 * win over "chanlist": keep just the one option */
			for (let o in [ 'channels', 'channel_list', 'chanlist' ])
				if (c.get('wireless', a.radio, o) != null)
					push(calls, [ 'delete', { config: 'wireless', section: a.radio, option: o } ]);

			if (length(list))
				push(calls, [ 'set', { config: 'wireless', section: a.radio, values: { chanlist: map(list, (x) => '' + x) } } ]);

			if (!length(calls))
				return { ok: true, staged: false, channels: list };

			return stage(req, calls, { channels: list });
		}
	},

	environment: {
		args: { radio: '' },
		call: function(req) {
			const r = radio_of(status_now(), req.args?.radio);

			if (!r)
				return { ok: false, error: 'no_radio' };

			return { radio: r.name, t: r.last_run?.t, neighbours: r.last_run?.neighbours ?? [] };
		}
	}
};

return { 'cortex.chanai': methods };
