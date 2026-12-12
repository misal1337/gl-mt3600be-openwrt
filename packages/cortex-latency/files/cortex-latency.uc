#!/usr/bin/ucode -S
// cortex-latency: internet latency monitor for the Cortex UI.
//
//   cortex-latency daemon              probe the targets every interval (procd)
//   cortex-latency once                one cycle, print it as JSON (no files)
//   cortex-latency icons [--force ID|all] [--wait 1]
//                                      fetch missing, changed or stale favicons
//   cortex-latency probe HOST [--method auto|icmp|tcp] [--port N] [--count N]
//
// Files: /tmp/cortex-latency/status.json (rewritten every cycle),
// /tmp/cortex-latency/hist/<id> (one line per cycle, the last day; RAM
// only, so flash is never written by the probes), and the favicons in
// /etc/cortex/latency-icons/ (written only when one is fetched; kept over
// sysupgrade).
//
// Test options: --config FILE (JSON { settings, targets } instead of uci),
// --run DIR, --icons DIR, --cacert FILE, --resolve H:P:IP[,...], --http-ok, --no-http, --base URL,
// --port N (TCP probes), --cycles N, --sleep-ms N, --no-icons 1.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as lat from 'cortex.latency';

const CONF = 'cortex-latency';

const opt = { run: '/tmp/cortex-latency', icons: '/etc/cortex/latency-icons' };
const args = [];

for (let i = 0; i < length(ARGV); i++) {
	const a = ARGV[i];

	if (substr(a, 0, 2) == '--') {
		const k = replace(substr(a, 2), '-', '_');

		if (k in [ 'http_ok', 'no_http' ])
			opt[k] = true;
		else
			opt[k] = ARGV[++i];
	}
	else
		push(args, a);
}

function out(v) {
	print(sprintf('%J\n', v));
}

function log(msg) {
	if (opt.verbose || !opt.quiet)
		warn(`cortex-latency: ${msg}\n`);
}

/* ---------------------------------------------------------------------
 * configuration
 * ------------------------------------------------------------------ */

function settings_of(s) {
	return {
		enabled: s?.enabled != '0' && s?.enabled !== false,
		interval: lat.check_interval(s?.interval ?? 60) ?? 60,
		count: max(1, min(5, +(s?.count ?? 3) || 3)),
		icon_max_age: max(0, min(365, +(s?.icon_max_age ?? 7))),
		v6: s?.ipv6 != '0'
	};
}

/*
 * { settings, targets: [{ id, name, host, enabled, method }] } from uci (or
 * --config JSON). Invalid sections are skipped, at most MAX_TARGETS.
 */
function load_config() {
	let raw;

	if (opt.config) {
		try { raw = json(fs.readfile(opt.config) ?? ''); } catch (e) { raw = null; }

		raw ??= {};
	}
	else {
		const uci = require('uci');
		const c = uci.cursor();

		raw = { settings: c.get_all(CONF, 'settings'), targets: [] };
		c.foreach(CONF, 'target', (s) => {
			push(raw.targets, { id: s['.name'], name: s.name, host: s.host, enabled: s.enabled != '0', method: s.method ?? 'auto' });
		});
	}

	const targets = [];
	const ids = {};

	for (let t in (raw.targets ?? [])) {
		const host = lat.valid_host(t.host);
		const id = lat.valid_id(t.id);

		if (!host || !id || ids[id] || length(targets) >= lat.MAX_TARGETS)
			continue;

		ids[id] = true;
		push(targets, {
			id, host, name: lat.valid_name(t.name) ?? host, enabled: t.enabled !== false && t.enabled != '0',
			method: t.method in lat.METHODS ? t.method : 'auto'
		});
	}

	return { settings: settings_of(raw.settings), targets };
}

function nulls(n) {
	const a = [];

	for (let i = 0; i < n; i++) push(a, null);

	return a;
}

/* ---------------------------------------------------------------------
 * one measurement
 * ------------------------------------------------------------------ */

/*
 * st: per-target state across cycles { dns: {address, family, t}, skip,
 * echo, miss }.  "auto" uses ICMP.  When no echo comes back but the TCP
 * handshake works, the target drops ICMP for 30 cycles before trying it
 * again - at once for a host that has not answered ICMP yet, after three
 * silent cycles in a row for one that has (a single silent cycle on a busy
 * line is loss, not a host that filters ICMP).
 */
function measure(t, st, set) {
	const n = set.count;
	let a = lat.resolve(t.host, set.v6);

	if (a)
		st.dns = { ...a, t: time() };
	else if (st.dns && time() - st.dns.t < 3600)
		a = st.dns;	/* resolver hiccup: keep the last address for an hour */

	if (!a) {
		const r = lat.cycle(nulls(n), null);

		return { rec: r, address: null, family: null, error: 'name not resolved' };
	}

	const want = t.method ?? 'auto';
	let p = null, m = null;

	if (want == 'icmp' || (want == 'auto' && !(st.skip > 0))) {
		p = lat.probe_icmp(a.address, a.family == 6, n, 1000, 100);
		m = 'icmp';

		if (p.rtts && length(filter(p.rtts, (v) => v != null))) {
			st.echo = true;
			st.miss = 0;
		}
		else if (want == 'auto' && (!st.echo || ++st.miss >= 3)) {
			const q = lat.probe_tcp(a.address, opt.port ? +opt.port : lat.TCP_PORT, n, 1500, 100);

			if (length(filter(q.rtts, (v) => v != null))) {
				p = q;
				m = 'tcp';
				st.skip = 30;
				st.echo = false;
				st.miss = 0;
			}
		}
	}
	else {
		if (st.skip > 0) st.skip--;

		p = lat.probe_tcp(a.address, opt.port ? +opt.port : lat.TCP_PORT, n, 1500, 100);
		m = 'tcp';
	}

	const rtts = p.rtts ?? nulls(n);
	const r = lat.cycle(slice(rtts, 0, n), m);

	if (r.avg == null)
		r.m = null;

	return { rec: r, address: a.address, family: a.family, method: m, error: r.avg == null ? (p.error ?? 'no answer') : null };
}

/* ---------------------------------------------------------------------
 * status file
 * ------------------------------------------------------------------ */

function write_json(path, v) {
	const tmp = `${path}.tmp`;

	return fs.writefile(tmp, sprintf('%J', v)) && fs.rename(tmp, path);
}

function status_of(cfg, state, running) {
	const ts = {};
	const since = time() - 3600;

	for (let t in cfg.targets) {
		const st = state[t.id];

		if (!st) continue;

		const recs = filter(st.recs, (r) => r.t >= since);

		ts[t.id] = {
			host: st.host, address: st.address, family: st.family, method: st.method, error: st.error,
			last: st.last, stats: lat.stats(recs),
			spark: map(lat.series(recs, 0), (p) => [ p[0], p[1], p[4] ])
		};
	}

	return { updated: time(), pid: running ? +(fs.readlink('/proc/self') ?? 0) : null, interval: cfg.settings.interval, targets: ts };
}

/* ---------------------------------------------------------------------
 * favicons
 * ------------------------------------------------------------------ */

function lock(dir, wait_ms) {
	const end = lat.now() + (wait_ms ?? 0);

	while (true) {
		if (fs.mkdir(dir))
			return true;

		/* a lock left by a killed run */
		const st = fs.stat(dir);

		if (st && time() - st.mtime > 300) {
			fs.rmdir(dir);
			continue;
		}

		if (lat.now() >= end)
			return false;

		sleep(500);
	}
}

function icon_meta(id) {
	try { return json(fs.readfile(`${opt.icons}/${id}.json`) ?? 'null'); } catch (e) { return null; }
}

/* which targets need a fetch: new host, never fetched, stale, or forced */
function icon_due(t, max_age, force) {
	const m = icon_meta(t.id);
	const age = m ? time() - (m.time ?? 0) : null;

	if (force == t.id || force == 'all' || !m || m.host != t.host)
		return true;

	/* failures are retried after a day, successes after icon_max_age days (0: never) */
	if (!m.ok)
		return age > 86400;

	return max_age > 0 && age > max_age * 86400;
}

function icons_cmd() {
	const cfg = load_config();
	const force = opt.force;
	const pend = `${opt.run}/pending`;
	const work = `${opt.run}/fetch`;

	fs.mkdir(opt.run);
	fs.mkdir(pend);

	if (!lock(`${opt.run}/icons.lock`, force || opt.wait ? 60000 : 0)) {
		log('icons: another fetch is running');
		return 0;
	}

	let n = 0;

	fs.mkdir(replace(opt.icons, /\/[^\/]*$/, ''));
	fs.mkdir(opt.icons);
	fs.mkdir(work);

	/* drop icons of targets that are gone (the directory stays bounded) */
	const ids = {};

	for (let t in cfg.targets) ids[t.id] = true;

	for (let f in (fs.lsdir(opt.icons) ?? [])) {
		const m = match(f, /^([a-z][a-z0-9_]*)\.(img|json)$/);

		if (!m || !ids[m[1]])
			fs.unlink(`${opt.icons}/${f}`);
	}

	for (let t in cfg.targets) {
		if (!icon_due(t, cfg.settings.icon_max_age, force)) {
			fs.unlink(`${pend}/${t.id}`);
			continue;
		}

		fs.writefile(`${pend}/${t.id}`, t.host);

		const r = lat.fetch_icon(t.host, work, { cacert: opt.cacert, http_ok: opt.http_ok, no_http: opt.no_http, base: opt.base, resolve: opt.resolve });
		const meta = { host: t.host, ok: r.ok, time: time(), tried: map(r.tried ?? [], (x) => x.error ? `${x.url}: ${x.error}` : x.url) };

		if (r.ok) {
			const path = `${opt.icons}/${t.id}.img`;

			meta.type = r.type;
			meta.size = length(r.data);
			meta.url = r.url;

			/* flash: write the image only when it changed */
			if (fs.readfile(path) != r.data) {
				fs.writefile(`${path}.tmp`, r.data);
				fs.rename(`${path}.tmp`, path);
			}
		}
		else {
			meta.error = r.error;
			/* keep an older good image of the same host on a failed refresh */
			const old = icon_meta(t.id);

			if (old?.ok && old.host == t.host) {
				meta.ok = true;
				meta.type = old.type;
				meta.size = old.size;
				meta.url = old.url;
				meta.stale = true;
			}
			else
				fs.unlink(`${opt.icons}/${t.id}.img`);
		}

		write_json(`${opt.icons}/${t.id}.json`, meta);
		fs.unlink(`${pend}/${t.id}`);
		log(`icon ${t.id} (${t.host}): ${r.ok ? `${r.type}, ${length(r.data)} bytes from ${r.url}` : `failed: ${r.error}`}`);
		n++;
	}

	fs.rmdir(work);
	fs.rmdir(`${opt.run}/icons.lock`);

	return n;
}

function spawn_icons() {
	system(`nice -n 10 /usr/sbin/cortex-latency icons --quiet 1 >/dev/null 2>&1 &`);
}

/* ---------------------------------------------------------------------
 * daemon
 * ------------------------------------------------------------------ */

function daemon() {
	const hdir = `${opt.run}/hist`;
	const state = {};
	let icon_check = 0, cycles = 0;

	fs.mkdir(opt.run);
	fs.mkdir(hdir);

	while (true) {
		const t0 = lat.now();
		const cfg = load_config();
		const live = {};

		for (let t in cfg.targets) {
			if (!t.enabled) continue;

			live[t.id] = true;

			let st = state[t.id];
			const hf = `${hdir}/${t.id}`;

			/* new target or new host: start over; else pick up the file (restart) */
			if (!st || st.host != t.host) {
				const old = lat.hist_read(hf, t.host, time() - 86400);

				st = state[t.id] = { host: t.host, recs: slice(old, -lat.SPARK * 2), lines: length(old), skip: 0, echo: false, miss: 0 };
				lat.hist_write(hf, t.host, old);
			}

			const r = measure(t, st, cfg.settings);

			st.last = r.rec;
			st.address = r.address;
			st.family = r.family;
			st.method = r.method;
			st.error = r.error;
			push(st.recs, r.rec);

			if (length(st.recs) > lat.SPARK * 2)
				st.recs = slice(st.recs, -lat.SPARK * 2);

			lat.hist_append(hf, r.rec);

			/* keep a day: trim the file every couple of hours */
			if (++st.lines > lat.HIST_KEEP + 120) {
				const keep = lat.hist_read(hf, t.host, time() - 86400);

				lat.hist_write(hf, t.host, keep);
				st.lines = length(keep);
			}
		}

		/* targets removed or disabled */
		for (let id in keys(state))
			if (!live[id]) {
				delete state[id];
			}

		for (let f in (fs.lsdir(hdir) ?? []))
			if (!live[f]) fs.unlink(`${hdir}/${f}`);

		write_json(`${opt.run}/status.json`, status_of(cfg, state, true));

		/* favicons: new hosts at start, then a daily check for stale ones */
		if (!opt.no_icons && time() - icon_check > 86400) {
			icon_check = time();
			spawn_icons();
		}

		if (opt.cycles && ++cycles >= +opt.cycles)
			break;

		const wait = (opt.sleep_ms ? +opt.sleep_ms : cfg.settings.interval * 1000) - (lat.now() - t0);

		if (wait > 0)
			sleep(int(wait));
	}

	return 0;
}

/* ---------------------------------------------------------------------
 * main
 * ------------------------------------------------------------------ */

const cmd = args[0];

if (cmd == 'daemon') {
	exit(daemon());
}
else if (cmd == 'icons') {
	icons_cmd();
	exit(0);
}
else if (cmd == 'once') {
	const cfg = load_config();
	const res = [];

	for (let t in cfg.targets) {
		if (!t.enabled) continue;

		const r = measure(t, { skip: 0 }, cfg.settings);

		push(res, { id: t.id, name: t.name, host: t.host, address: r.address, method: r.method, error: r.error, ...r.rec });
	}

	out(res);
	exit(0);
}
else if (cmd == 'probe') {
	const host = lat.valid_host(args[1]);

	if (!host) {
		warn('usage: cortex-latency probe HOST [--method auto|icmp|tcp] [--port N] [--count N]\n');
		exit(2);
	}

	const r = measure({ host, method: opt.method ?? 'auto' }, { skip: 0 }, settings_of({ count: opt.count ?? 3 }));

	out({ host, address: r.address, method: r.method, error: r.error, ...r.rec });
	exit(0);
}
else {
	warn('usage: cortex-latency daemon | once | icons [--force ID|all] | probe HOST\n');
	exit(2);
}
