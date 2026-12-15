#!/usr/bin/ucode -S
// cortex-speedtest: run and schedule internet speed tests.
//
//   cortex-speedtest start [--trigger manual|schedule] [--server ID]
//       start a test in the background (nice 10); prints {ok, job} or
//       {ok: false, error: "running", job}
//   cortex-speedtest run --job ID [--trigger T] [--server ID] [--host H:P]
//       [--streams N] [--duration S] [--engine auto|kernel|userspace]
//       [--state DIR] [--history FILE] [--kdev PATH (tests; no modprobe)]
//       the test itself (what "start" spawns)
//   cortex-speedtest cron      write the crontab entry from uci (init script)
//   cortex-speedtest status    print the status file
//
// Progress goes to /tmp/cortex-speedtest/status.json (rewritten every 250
// ms while a test runs; rpcd's cortex.speedtest status only reads it).
// Results are appended to /etc/cortex/speedtest.jsonl (last 100, one write
// per test). Only one test runs at a time.
//
// Engines: "kernel" hands the connected sockets to kmod-cortex-speedtest,
// which moves the data without copies to userspace (loaded on demand);
// "userspace" is the ucode loop in cortex.speedtest. "auto" (uci
// cortex-speedtest.engine.mode, the default) uses the kernel engine when
// the module is there and falls back otherwise. Each result records the
// engine that ran.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as st from 'cortex.speedtest';

const CONF = 'cortex-speedtest';
const SERVERS_URL = 'https://www.speedtest.net/api/js/servers?engine=js&limit=10&https_functional=true';
const UA = 'cortex-speedtest/1.0';

let RUN = '/tmp/cortex-speedtest';
let KDEV = null;	/* --kdev: the module's device elsewhere, for tests */
let HISTORY = '/etc/cortex/speedtest.jsonl';

function opts(args) {
	const o = { _: [] };

	for (let i = 0; i < length(args); i++) {
		if (substr(args[i], 0, 2) == '--')
			o[substr(args[i], 2)] = args[++i];
		else
			push(o._, args[i]);
	}

	return o;
}

function config() {
	const out = { schedule: {}, engine: {} };
	let uci;

	try { uci = require('uci'); } catch (e) { return out; }

	const c = uci.cursor();

	out.schedule = c.get_all(CONF, 'schedule') ?? {};
	out.engine = c.get_all(CONF, 'engine') ?? {};

	return out;
}

function alive(pid) {
	if (!(pid > 0)) return false;

	const cmd = fs.readfile(`/proc/${pid}/cmdline`);

	return cmd != null && index(cmd, 'cortex-speedtest') >= 0;
}

function read_status() {
	let s;

	try { s = json(fs.readfile(`${RUN}/status.json`) ?? ''); } catch (e) { s = null; }

	return type(s) == 'object' ? s : null;
}

/* the worker: its pid, and the phase last logged (logread shows where a
   test stalled) */
let MYPID = 0, LOGGED = null;

function write_status(s) {
	/* reaped as stuck (st.reap) while it could not be killed: another test
	   may own the files now; leave without touching them */
	if (MYPID && +(fs.readfile(`${RUN}/pid`) ?? 0) != MYPID)
		exit(1);
	if (MYPID && s.phase != LOGGED) {
		LOGGED = s.phase;
		system(`logger -t cortex-speedtest 'test ${s.job} ${s.phase}${s.iface ? ` via ${s.iface}` : ''}' 2>/dev/null`);
	}
	s.updated = time();
	fs.writefile(`${RUN}/status.json.tmp`, sprintf('%J', s));
	fs.rename(`${RUN}/status.json.tmp`, `${RUN}/status.json`);
}

/* the Internet provider of a connection now (the dashboard's ISP lookup,
   cortex.isp, when it is there and knows it) */
function isp_of(conn, dev) {
	let w = null, d = null;

	for (let q in [ 'cortex.isp status', 'network.interface dump' ]) {
		const p = fs.popen(`ubus -t 5 call ${q} 2>/dev/null`);
		let j;

		try { j = json(p?.read('all') ?? 'null'); } catch (e) { j = null; }
		p?.close();
		if (w == null) w = j?.wans ?? {}; else d = j?.interface;
	}

	/* no connection named: the one whose device carried the test */
	if (!conn && dev)
		for (let i in d ?? [])
			if ((i.l3_device ?? i.device) == dev && length(i['ipv4-address'] ?? [])) { conn = i.interface; break; }
	if (!conn && dev == 'tailscale0') conn = 'tailscale';

	const e = conn ? w[conn] : null;

	return { conn, isp: +(e?.asn ?? 0) > 0 ? { asn: e.asn, name: e.name } : null };
}

/* the kernel engine's driver, loading the module on demand; null without it */
function kernel_driver() {
	if (KDEV)
		return st.kernel_open(KDEV);

	if (!fs.access(st.KDEV)) {
		system('modprobe cortex_speedtest >/dev/null 2>&1');

		/* no devtmpfs: make the node from sysfs if hotplug has not yet */
		const dev = trim(fs.readfile('/sys/class/misc/cortex-speedtest/dev') ?? '');
		const m = match(dev, /^([0-9]+):([0-9]+)$/);

		for (let i = 0; m && !fs.access(st.KDEV) && i < 10; i++)
			sleep(50);
		if (m && !fs.access(st.KDEV))
			system(`mknod -m 600 ${st.KDEV} c ${m[1]} ${m[2]}`);
	}

	return fs.access(st.KDEV) ? st.kernel_open() : null;
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

/* ------------------------------------------------------------------ */

/* the device of an Internet connection that is up with a default route */
function iface_dev(ifc) {
	const p = fs.popen(`ubus call network.interface.${ifc} status 2>/dev/null`);
	let s = null;

	try { s = json(p?.read('all') ?? 'null'); } catch (e) { s = null; }
	p?.close();

	if (!s?.up || !length(filter(s.route ?? [], (r) => r.target == '0.0.0.0' || r.target == '::')))
		return null;

	return s.l3_device ?? s.device ?? null;
}

function cmd_start(o) {
	const lock = `${RUN}/lock`;

	fs.mkdir(RUN);

	if (!fs.mkdir(lock)) {
		const pid = +(fs.readfile(`${RUN}/pid`) ?? 0);
		const age = time() - (fs.stat(lock)?.mtime ?? 0);

		/* a worker that is still starting has no pid file yet */
		const cur = read_status();

		if (alive(pid) && st.stuck(cur))
			st.reap(RUN, cur, pid);
		else if (alive(pid) || (age < 15 && !pid))
			return { ok: false, error: 'running', job: cur?.job };

		fs.unlink(`${RUN}/pid`);
		fs.rmdir(lock);

		if (!fs.mkdir(lock))
			return { ok: false, error: 'running', job: read_status()?.job };
	}

	const rnd = fs.readfile('/dev/urandom', 3);
	const job = sprintf('%d-%s', time(), rnd ? hexenc(rnd) : '0');
	const trigger = o.trigger == 'schedule' ? 'schedule' : 'manual';

	fs.unlink(`${RUN}/cancel`);
	fs.unlink(`${RUN}/pid`);
	write_status({ job: job, state: 'running', phase: 'start', progress: 0, trigger: trigger, started: time() });

	let args = `run --job ${shq(job)} --trigger ${trigger}`;

	if (o.server && match(o.server, /^[0-9]+$/))
		args += ` --server ${o.server}`;

	/* one connection: the worker runs inside "mwan3 use <iface>", whose
	   wrapper binds every socket to that interface's device (it works for a
	   connection Multi-WAN does not manage too); its default route there
	   carries the test even when another connection is the primary */
	let pre = '';
	if (o.iface && match(o.iface, /^[A-Za-z0-9_.-]{1,32}$/)) {
		const dev = iface_dev(o.iface);
		const err = !dev ? `${o.iface} is not connected` : !fs.access('/usr/sbin/mwan3') ? 'testing one connection needs mwan3' : null;

		if (err) {
			write_status({ job: job, state: 'failed', phase: 'start', error: err, trigger: trigger, started: time(), finished: time() });
			fs.rmdir(lock);
			return { ok: false, error: err };
		}
		args += ` --iface ${o.iface} --dev ${shq(dev)}`;
		pre = `/usr/sbin/mwan3 use ${o.iface} `;
	}

	system(`nice -n 10 setsid ${pre}/usr/sbin/cortex-speedtest ${args} </dev/null >/dev/null 2>&1 &`);

	return { ok: true, job: job };
}

/* egress for a destination address: { iface, gateway, src } (dev: the
   device a one-connection test is bound to) */
function route(addr, dev) {
	const p = fs.popen(`ip ${index(addr, ':') >= 0 ? '-6' : '-4'} route get ${shq(addr)}${dev ? ` oif ${shq(dev)}` : ''} 2>/dev/null`);
	const l = p ? p.read('all') : '';

	p?.close();

	return {
		iface: match(l, /dev ([^ \n]+)/)?.[1],
		gateway: match(l, /via ([^ \n]+)/)?.[1],
		src: match(l, /src ([^ \n]+)/)?.[1]
	};
}

function fetch_servers() {
	const p = fs.popen(`curl -sS --max-time 10 -A ${shq(UA)} ${shq(SERVERS_URL)} 2>/dev/null`);
	const text = p ? p.read('all') : '';

	p?.close();

	return st.parse_servers(text);
}

function cmd_run(o) {
	const cfg = config();
	const streams = +(o.streams ?? cfg.engine.streams ?? 4);
	const dur = +(o.duration ?? cfg.engine.duration ?? 10) * 1000;
	let mode = o.engine ?? cfg.engine.mode ?? 'auto';

	if (!(mode in [ 'auto', 'kernel', 'userspace' ])) mode = 'auto';

	/* no connection named, and the router's IPv4 goes through a tunnel (a
	   VPN that carries all traffic: WireGuard, AmneziaWG, a Tailscale exit
	   node): the test measures the VPN, so IPv4 only. The router's own IPv6
	   leaves outside it, and a server with both addresses was reached over
	   IPv6, straight through the ISP (831 Mbit/s "through the VPN") */
	if (!o.iface) {
		const d = route('1.1.1.1').iface;
		const kind = d ? fs.readfile(`/sys/class/net/${d}/uevent`) ?? '' : '';

		if (d && (match(kind, /DEVTYPE=(wireguard|amneziawg)/) || match(d, /^tailscale/) || fs.access(`/sys/class/net/${d}/tun_flags`)))
			st.family('inet');
	}

	const S = {
		job: o.job, state: 'running', phase: 'select', progress: 0, trigger: o.trigger ?? 'manual',
		started: time(), mbps: null, down: null, up: null, latency: null, jitter: null,
		server: null, iface: null, gateway: null, src: null, live: { down: [], up: [] }, error: null,
		engine: null, engines: {}, nic: null
	};
	let sock = null;

	fs.mkdir(RUN);
	MYPID = +split(fs.readfile('/proc/self/stat') ?? '0', ' ')[0];
	fs.writefile(`${RUN}/pid`, `${MYPID}`);
	write_status(S);

	const cancelled = () => fs.access(`${RUN}/cancel`);

	function finish(state, err) {
		S.state = state;
		S.error = err;
		S.mbps = null;
		S.progress = state == 'done' ? 1 : S.progress;
		S.finished = time();

		if (state == 'done' || (state == 'failed' && S.phase != 'select') || (state == 'failed' && S.trigger == 'schedule')) {
			st.history_append(HISTORY, {
				id: S.job, time: S.started, trigger: S.trigger,
				down: S.down, up: S.up, latency: S.latency, jitter: S.jitter,
				server: S.server, iface: S.iface, conn: S.conn, type: S.type, isp: S.isp, gateway: S.gateway, src: S.src,
				streams: S.streams, bytes: S.bytes, engine: S.engine, engines: S.engines, nic: S.nic, error: err
			}, 100);
		}

		write_status(S);
		if (err) system(`logger -t cortex-speedtest 'test ${S.job} ${state}: ${replace(err, "'", "")}' 2>/dev/null`);
		MYPID = 0;
		fs.unlink(`${RUN}/pid`);
		fs.unlink(`${RUN}/cancel`);
		fs.rmdir(`${RUN}/lock`);

		return state == 'done' ? 0 : 1;
	}

	/* 1. server: lowest ping of the first five candidates */
	let list = o.host ? [ { id: 'local', host: o.host, name: o.host, sponsor: null } ] : fetch_servers();

	if (o.server && !o.host)
		list = filter(list, (s) => s.id == o.server) || list;

	if (!length(list))
		return finish('failed', 'could not get the speedtest.net server list');

	let best = null;

	for (let s in slice(list, 0, 5)) {
		if (cancelled()) return finish('cancelled');

		const c = st.open(s.host, 2000);

		if (!c) continue;

		let rtt = null;

		for (let i = 0; i < 3; i++) {
			const r = st.ping(c, 1500);

			if (r != null && (rtt == null || r < rtt)) rtt = r;
		}

		if (rtt != null && (best == null || rtt < best.rtt)) {
			best?.sock.close();
			best = { s: s, rtt: rtt, sock: c };
		}
		else
			c.close();
	}

	if (!best)
		return finish('failed', 'no speedtest.net server answered');

	sock = best.sock;
	S.server = { id: best.s.id, name: best.s.name, sponsor: best.s.sponsor, country: best.s.country, cc: best.s.cc, distance: best.s.distance };

	const peer = sock.peername();
	const r = peer?.address ? route(peer.address, o.dev) : {};

	/* which Internet connection (network interface) was tested */
	S.conn = o.iface ?? null;

	S.iface = r.iface;
	S.gateway = r.gateway;
	S.src = r.src;

	const who = isp_of(S.conn, S.iface);

	S.conn = who.conn;
	S.isp = who.isp;
	S.type = st.conn_type(S.conn, S.iface, S.iface ? fs.readfile(`/sys/class/net/${S.iface}/uevent`) : null);

	/* 2. latency: ten pings on an idle line */
	S.phase = 'latency';
	S.progress = 0.05;
	write_status(S);

	const rtts = [];

	for (let i = 0; i < 10; i++) {
		if (cancelled()) { sock.close(); return finish('cancelled'); }

		const t = st.ping(sock, 2000);

		if (t != null) push(rtts, t);
	}

	sock.close();

	if (!length(rtts))
		return finish('failed', 'the server stopped answering pings');

	const ls = st.latency_stats(rtts);

	S.latency = ls.latency;
	S.jitter = ls.jitter;
	S.progress = 0.1;
	S.bytes = {};
	write_status(S);

	/* 3. download, 4. upload */
	for (let kind in [ 'down', 'up' ]) {
		S.phase = kind == 'down' ? 'download' : 'upload';
		S.mbps = null;
		write_status(S);

		const conns = [];

		for (let i = 0; i < streams; i++) {
			const c = st.open(best.s.host, 3000);

			if (c) push(conns, c);
		}

		if (!length(conns))
			return finish('failed', `could not open ${S.phase} connections`);

		const base = kind == 'down' ? 0.1 : 0.55;
		const tick = (samples) => {
			const t = samples[length(samples) - 1][0];

			S.mbps = st.live_rate(samples, 1000);
			push(S.live[kind], S.mbps);
			S.progress = st.round1((base + 0.45 * min(1, t / dur)) * 100) / 100;
			write_status(S);

			return !cancelled();
		};
		let res = null;

		if (mode != 'userspace') {
			const drv = kernel_driver();

			if (drv) {
				res = st.transfer_kernel(kind, conns, dur, tick, drv);

				/* refused before it started: the sockets are untouched */
				if (res.fallback) {
					S.engine_note = res.error;
					res = null;
				}
			}

			if (!res && mode == 'kernel') {
				for (let c in conns) c.close();
				return finish('failed', S.engine_note ?? 'the kernel engine (kmod-cortex-speedtest) is not available');
			}
		}

		res ??= st.transfer(kind, conns, dur, tick);

		for (let c in conns) c.close();

		S.engines[kind] = res.engine;
		S.engine = S.engines.down && S.engines.up && S.engines.down != S.engines.up ? 'mixed' : res.engine;

		if (res.nic) {
			S.nic ??= { dev: res.nic.dev };
			S.nic[kind] = res.ms > 0 ? st.round1(res.nic.bytes * 8 / res.ms / 1000) : null;
		}

		if (res.cancelled)
			return finish('cancelled');
		if (res.error)
			return finish('failed', `${S.phase}: ${res.error}`);

		S[kind] = st.throughput(res.samples);
		S.bytes[kind] = res.bytes;
		S.streams = length(conns);
	}

	return finish('done');
}

function cmd_cron() {
	const e = st.cron_entry(config().schedule, st.router_seed());
	const w = st.crontab_update(e?.line);

	if (!w.ok)
		system(`logger -t cortex-speedtest 'could not ${e ? 'add' : 'remove'} the crontab entry for scheduled tests' 2>/dev/null`);
	/* busybox crond only runs when there is a crontab to read */
	else if (w.changed && e)
		system('/etc/init.d/cron enabled || /etc/init.d/cron enable; /etc/init.d/cron running || /etc/init.d/cron start');

	print(sprintf('%J\n', { ok: w.ok, line: e?.line, minute: e?.minute, hour: e?.hour, weekday: e?.weekday }));

	return w.ok ? 0 : 1;
}

const o = opts(slice(ARGV, 0));
const cmd = o._[0];

if (o.state) RUN = o.state;
if (o.history) HISTORY = o.history;
if (o.kdev) KDEV = o.kdev;

if (cmd == 'start') {
	const r = cmd_start(o);

	print(sprintf('%J\n', r));
	exit(r.ok ? 0 : 1);
}
else if (cmd == 'run') {
	if (!o.job) o.job = sprintf('%d', time());
	exit(cmd_run(o));
}
else if (cmd == 'cron')
	exit(cmd_cron());
else if (cmd == 'status') {
	print(sprintf('%J\n', read_status()));
	exit(0);
}
else {
	warn('usage: cortex-speedtest start|run|cron|status [options]\n');
	exit(2);
}
