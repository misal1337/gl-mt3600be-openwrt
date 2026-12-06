// rpcd ucode plugin: object "cortex.latency".
//
//   status                     -> { running, interval, updated, max, defaults,
//                                   targets: [{ id, name, host, enabled, method,
//                                     address, probe (icmp|tcp), error, current,
//                                     avg, min, max, jitter, loss, spark: [[t, ms, loss%]],
//                                     icon: { state: ok|pending|failed|none, mtime, type } }] }
//   history { target, range: 1h|24h } -> { target, range, step, points: [[t, avg, min, max, loss%]], stats }
//   icons   { targets? }       -> { icons: { id: { uri, type, mtime, url } } }
//   set_targets { targets: [{ id?, name, host, enabled?, method? }], interval? }
//                              -> { ok, targets } | { ok: false, error, index, field }
//   refresh_icon { target }    -> { ok, pending }
//
// status reads the file the daemon rewrites every cycle plus the config, so
// it is cheap to poll. Favicons are served as data: URIs of checked images
// (PNG, ICO, GIF, JPEG, WebP; never SVG), so nothing new is exposed on the
// web server and the browser never contacts the target sites.
// set_targets writes uci "cortex-latency" at once (no Save & Apply: nothing
// here can cut the router off), restarts the daemon and fetches the
// favicons of new or changed hosts in the background.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, stat, writefile, mkdir } from 'fs';
import { cursor } from 'uci';
import * as lat from 'cortex.latency';

const CONF = 'cortex-latency';
const RUN = '/tmp/cortex-latency';
const ICONS = '/etc/cortex/latency-icons';
const BIN = '/usr/sbin/cortex-latency';

function readjson(path) {
	try { return json(readfile(path) ?? 'null'); } catch (e) { return null; }
}

function alive(pid) {
	const cmd = pid > 0 ? readfile(`/proc/${pid}/cmdline`) : null;

	return cmd != null && index(cmd, 'cortex-latency') >= 0;
}

function config(c) {
	const s = c.get_all(CONF, 'settings') ?? {};
	const out = [];

	c.foreach(CONF, 'target', (t) => {
		push(out, {
			id: t['.name'], name: t.name ?? t.host, host: t.host, enabled: t.enabled != '0',
			method: t.method in lat.METHODS ? t.method : 'auto'
		});
	});

	return {
		enabled: s.enabled != '0',
		interval: lat.check_interval(s.interval ?? 60) ?? 60,
		targets: slice(out, 0, lat.MAX_TARGETS)
	};
}

function icon_state(id, host) {
	const m = readjson(`${ICONS}/${id}.json`);
	const pend = stat(`${RUN}/pending/${id}`);

	/* a pending marker older than two minutes belongs to a killed fetch */
	if (pend && time() - pend.mtime < 120)
		return { state: 'pending', mtime: m?.ok && m.host == host ? m.time : null, type: m?.type };

	if (!m || m.host != host)
		return { state: 'none' };

	if (!m.ok)
		return { state: 'failed', error: m.error, mtime: m.time };

	return { state: 'ok', mtime: m.time, type: m.type, stale: m.stale ?? false };
}

function background(cmd) {
	system(`(${cmd}) >/dev/null 2>&1 </dev/null &`);
}

function mark_pending(ids) {
	mkdir(RUN);
	mkdir(`${RUN}/pending`);

	for (let id in ids)
		writefile(`${RUN}/pending/${id}`, '');
}

const methods = {
	status: {
		call: function() {
			const c = cursor();
			const cfg = config(c);
			const st = readjson(`${RUN}/status.json`) ?? {};
			const ts = st.targets ?? {};

			return {
				running: alive(st.pid ?? 0),
				enabled: cfg.enabled,
				interval: cfg.interval,
				updated: st.updated,
				max: lat.MAX_TARGETS,
				defaults: lat.DEFAULTS,
				targets: map(cfg.targets, (t) => {
					/* the daemon's data only while it is for this host */
					const d = ts[t.id]?.host == t.host ? ts[t.id] : null;
					const s = d?.stats ?? {};

					return {
						id: t.id, name: t.name, host: t.host, enabled: t.enabled, method: t.method,
						address: d?.address, probe: d?.method, error: d?.error,
						current: d?.last?.avg, avg: s.avg, min: s.min, max: s.max, jitter: s.jitter, loss: s.loss,
						samples: s.samples ?? 0, last: d?.last?.t,
						spark: d?.spark ?? [],
						icon: icon_state(t.id, t.host)
					};
				})
			};
		}
	},

	history: {
		args: { target: '', range: '' },
		call: function(req) {
			const id = lat.valid_id(req.args?.target);
			const range = req.args?.range ?? '1h';

			if (!id)
				return { error: 'target must be a target id' };

			if (!(range in [ '1h', '24h' ]))
				return { error: 'range must be 1h or 24h' };

			const host = cursor().get(CONF, id, 'host');

			if (!host)
				return { error: 'no such target' };

			const span = range == '1h' ? 3600 : 86400;
			const recs = lat.hist_read(`${RUN}/hist/${id}`, host, time() - span);
			const step = range == '1h' ? 0 : 300;

			return { target: id, range, step: step || 60, points: lat.series(recs, step), stats: lat.stats(recs) };
		}
	},

	icons: {
		args: { targets: [] },
		call: function(req) {
			const want = req.args?.targets;
			const c = cursor();
			const out = {};

			for (let t in config(c).targets) {
				if (type(want) == 'array' && length(want) && !(t.id in want))
					continue;

				const m = readjson(`${ICONS}/${t.id}.json`);

				if (!m?.ok || m.host != t.host)
					continue;

				const uri = lat.data_uri(readfile(`${ICONS}/${t.id}.img`, lat.ICON_MAX + 1));

				if (uri)
					out[t.id] = { uri, type: m.type, mtime: m.time, url: m.url };
			}

			return { icons: out };
		}
	},

	set_targets: {
		args: { targets: [], interval: 0 },
		call: function(req) {
			const v = lat.check_targets(req.args?.targets);
			const iv = req.args?.interval;

			if (v.error)
				return { ok: false, error: v.message, index: v.index, field: v.field };

			if (iv != null && iv != 0 && lat.check_interval(iv) == null)
				return { ok: false, error: `interval must be one of ${join(', ', lat.INTERVALS)} seconds`, field: 'interval' };

			const c = cursor();
			const old = {};

			c.foreach(CONF, 'target', (s) => { old[s['.name']] = s.host; });

			if (c.get(CONF, 'settings') == null)
				c.set(CONF, 'settings', 'settings');

			if (iv)
				c.set(CONF, 'settings', 'interval', `${lat.check_interval(iv)}`);

			/* rewrite the target sections in the new order */
			for (let id in keys(old))
				c.delete(CONF, id);

			for (let t in v.targets) {
				c.set(CONF, t.id, 'target');
				c.set(CONF, t.id, 'name', t.name);
				c.set(CONF, t.id, 'host', t.host);
				c.set(CONF, t.id, 'enabled', t.enabled ? '1' : '0');
				c.set(CONF, t.id, 'method', t.method);
			}

			if (!c.commit(CONF))
				return { ok: false, error: 'could not save the configuration' };

			/* favicons for new or changed hosts, then the daemon starts over */
			const fresh = map(filter(v.targets, (t) => old[t.id] != t.host), (t) => t.id);

			if (length(fresh))
				mark_pending(fresh);

			background(`nice -n 10 ${BIN} icons --wait 1 --quiet 1`);
			/* not over ubus: rc is served by this rpcd, which is busy right here */
			background('/etc/init.d/cortex-latency restart');

			return { ok: true, targets: v.targets, fetching: fresh };
		}
	},

	refresh_icon: {
		args: { target: '' },
		call: function(req) {
			const id = lat.valid_id(req.args?.target);
			const c = cursor();

			if (!id || c.get(CONF, id) != 'target')
				return { ok: false, error: 'no such target' };

			mark_pending([ id ]);
			background(`nice -n 10 ${BIN} icons --force ${id} --quiet 1`);

			return { ok: true, pending: true };
		}
	}
};

return { 'cortex.latency': methods };
