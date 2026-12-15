// rpcd ucode plugin: object "cortex.speedtest".
//
//   start        { server? }  -> { ok, job } | { ok: false, error: "running", job }
//   status                    -> { job, state: running|done|failed|cancelled|idle,
//                                  phase: start|select|latency|download|upload,
//                                  progress 0..1, mbps (live), down, up, latency,
//                                  jitter, server, iface, gateway, live: {down, up}, ... }
//   cancel                    -> { ok }
//   history      { limit? }   -> { results: [ newest first ] }
//   history_delete { id }     -> { ok } | { ok: false, error }
//   history_clear             -> { ok } | { ok: false, error }
//   get_schedule              -> { enabled, interval, hours, time, weekday, cron }
//   set_schedule { enabled, interval: daily|weekly|hours, hours?, time?, weekday? }
//                             -> { ok, staged } | { ok: false, error, fields }
//
// status only reads the file the test process rewrites every 250 ms, so it
// is cheap to poll. set_schedule stages uci "cortex-speedtest" in the
// caller's session (LuCI's Save & Apply applies it); the init script then
// rewrites the crontab line.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, writefile, access, popen } from 'fs';
import { connect } from 'ubus';
import { cursor } from 'uci';
import * as st from 'cortex.speedtest';

const ubus = connect();
const CONF = 'cortex-speedtest';
const RUN = '/tmp/cortex-speedtest';
const HISTORY = '/etc/cortex/speedtest.jsonl';
const KNOWN = '/etc/cortex/isp-known.json';

function alive(pid) {
	const cmd = pid > 0 ? readfile(`/proc/${pid}/cmdline`) : null;

	return cmd != null && index(cmd, 'cortex-speedtest') >= 0;
}

function status() {
	let s;

	try { s = json(readfile(`${RUN}/status.json`) ?? ''); } catch (e) { s = null; }

	if (type(s) != 'object')
		return { state: 'idle' };

	if (s.state == 'running') {
		const pid = +(readfile(`${RUN}/pid`) ?? 0);

		/* stuck: killed and unlocked here, so a new test can start (no reboot) */
		if (alive(pid) && st.stuck(s))
			return st.reap(RUN, s, pid);

		/* started less than 15 s ago without a pid yet: still coming up */
		if (!alive(pid) && !(pid == 0 && time() - (s.updated ?? 0) < 15)) {
			s.state = 'failed';
			s.error = 'the test process stopped unexpectedly';
		}
	}

	return s;
}

function schedule(c) {
	const s = c.get_all(CONF, 'schedule') ?? {};
	const v = st.check_schedule(s);

	return v.error ? st.check_schedule({}) : v;
}

const methods = {
	start: {
		args: { server: '', iface: '' },
		call: function(req) {
			const sv = req.args?.server, ifc = req.args?.iface;

			if (sv != null && sv != '' && !match('' + sv, /^[0-9]+$/))
				return { ok: false, error: 'server must be a speedtest.net server id' };
			/* one Internet connection (network interface), e.g. the repeater
			   while the Ethernet WAN carries the traffic */
			if (ifc != null && ifc != '' && !match('' + ifc, /^[A-Za-z0-9_.-]{1,32}$/))
				return { ok: false, error: 'iface must be a network interface name' };

			const p = popen(`/usr/sbin/cortex-speedtest start --trigger manual${sv ? ` --server ${sv}` : ''}${ifc ? ` --iface ${ifc}` : ''}`);
			const out = p ? p.read('all') : '';

			p?.close();

			let r;

			try { r = json(out); } catch (e) { r = null; }

			return type(r) == 'object' ? r : { ok: false, error: 'could not start the test' };
		}
	},

	status: {
		call: function() {
			return status();
		}
	},

	cancel: {
		call: function() {
			const s = status();

			if (s.state != 'running')
				return { ok: false, error: 'no test is running' };

			writefile(`${RUN}/cancel`, '');

			return { ok: true, job: s.job };
		}
	},

	history: {
		args: { limit: 0 },
		call: function(req) {
			const lim = +(req.args?.limit ?? 0);

			if (!(lim >= 0 && lim <= 100))
				return { ok: false, error: 'limit must be 0 to 100' };

			let known = null;

			try { known = json(readfile(KNOWN) ?? 'null'); } catch (e) { known = null; }

			return { results: map(reverse(st.history_read(HISTORY, lim || 100)), (r) => st.history_tag(r, known)) };
		}
	},

	/* one test, by its id */
	history_delete: {
		args: { id: '' },
		call: function(req) {
			const id = '' + (req.args?.id ?? '');

			if (!match(id, /^[A-Za-z0-9._-]{1,64}$/))
				return { ok: false, error: 'id must be the id of a speed test' };

			return st.history_delete(HISTORY, id) ? { ok: true } : { ok: false, error: 'no such speed test' };
		}
	},

	history_clear: {
		call: function() {
			return st.history_clear(HISTORY) ? { ok: true } : { ok: false, error: 'the history could not be written' };
		}
	},

	get_schedule: {
		call: function() {
			const c = cursor();
			const s = schedule(c);
			const e = st.cron_entry({ ...s, enabled: true }, st.router_seed());

			return { ...s, minute: e?.minute, hour: e?.hour, cron: s.enabled ? e?.line : null };
		}
	},

	set_schedule: {
		args: { enabled: false, interval: '', hours: 0, time: '', weekday: 0 },
		call: function(req) {
			const a = req.args ?? {};
			const v = st.check_schedule({
				enabled: a.enabled === true || a.enabled == 1 || a.enabled == '1',
				interval: a.interval, hours: a.hours, time: a.time, weekday: a.weekday
			});

			if (v.error)
				return { ok: false, error: v.message, fields: { [v.error]: v.message } };

			const values = {
				enabled: v.enabled ? '1' : '0', interval: v.interval, hours: '' + v.hours,
				time: v.time, weekday: '' + v.weekday
			};
			const sid = a.ubus_rpc_session;
			const c = cursor();
			const exists = c.get(CONF, 'schedule') != null;
			const calls = exists ? [] : [ [ 'add', { config: CONF, type: 'schedule', name: 'schedule' } ] ];

			push(calls, [ 'set', { config: CONF, section: 'schedule', values: values } ]);

			let i = 0;

			function step(rc) {
				if (rc != null && rc != 0)
					return req.reply({ ok: false, error: `uci ${calls[i - 1][0]} failed (${rc})` });

				if (i >= length(calls))
					return req.reply({ ok: true, staged: true, session: sid != null });

				const c2 = calls[i++];

				return ubus.defer('uci', c2[0], sid ? { ...c2[1], ubus_rpc_session: sid } : c2[1], (rc2) => step(rc2));
			}

			return step(null);
		}
	}
};

return { 'cortex.speedtest': methods };
