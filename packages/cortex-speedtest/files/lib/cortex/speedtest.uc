// cortex.speedtest: internet speed test engine for the Cortex UI.
//
// Speaks the speedtest.net (Ookla) TCP protocol to one server, with several
// parallel streams, from ucode: no extra binaries. Only the server list is
// fetched over HTTPS (curl, by the caller); the test itself is plain TCP, so
// the router spends its CPU on moving data, not on TLS.
//
//   HI                 -> HELLO <version> ...
//   PING <ms>          -> PONG <ms>
//   DOWNLOAD <n>       -> n bytes ("DOWNLOAD ..." filler, ends in "\n")
//   UPLOAD <n> 0\n...  -> n bytes in total sent by us -> OK <n> <ms>
//
// The pure helpers (statistics, cron line, history file, server list) need
// only the fs module and are unit-tested on the build host.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as socket from 'socket';

export const REQ_BYTES = 25000000;	/* one DOWNLOAD / UPLOAD request */
export const CHUNK = 32768;		/* upload send size */
export const PHASE_MAX_MS = 60000;	/* hard cap per phase */
export const SAMPLE_MS = 250;

/* a running test that has not rewritten its status for STALL_S seconds
   (it does every 250 ms while transferring; each phase is capped at
   PHASE_MAX_MS) or has run for RUN_MAX_S in all is stuck: it is killed and
   its lock released, so the next test (any connection) can start without
   a reboot */
export const STALL_S = 60, RUN_MAX_S = 300;

export function stuck(s, t) {
	t ??= time();

	return s?.state == 'running' && (t - (s.updated ?? s.started ?? t) > STALL_S || t - (s.started ?? t) > RUN_MAX_S);
};

/* kill a stuck worker (pid) and record why; returns the failed status */
export function reap(run, s, pid) {
	const why = sprintf('stopped: no progress for %d s (%s)', time() - (s.updated ?? s.started ?? time()), s.phase ?? 'start');

	if (pid > 0)
		system(sprintf('kill -9 %d 2>/dev/null', pid));
	system(sprintf("logger -t cortex-speedtest %s 2>/dev/null", "'" + replace('test ' + (s.job ?? '?') + ' ' + why, "'", "") + "'"));

	s.state = 'failed';
	s.error = why;
	s.mbps = null;
	s.finished = time();
	s.updated = time();
	fs.writefile(`${run}/status.json.tmp`, sprintf('%J', s));
	fs.rename(`${run}/status.json.tmp`, `${run}/status.json`);
	fs.unlink(`${run}/pid`);
	fs.unlink(`${run}/cancel`);
	fs.rmdir(`${run}/lock`);

	return s;
};

/* monotonic milliseconds (float) */
export function now() {
	const c = clock(true);

	return c[0] * 1000 + c[1] / 1000000;
};

/* ---------------------------------------------------------------------
 * statistics
 * ------------------------------------------------------------------ */

export function round1(v) {
	return v == null ? null : int(v * 10 + (v < 0 ? -0.5 : 0.5)) / 10.0;
};

function median(a) {
	const s = sort([ ...a ], (x, y) => x - y);
	const n = length(s);

	if (!n) return null;

	return n % 2 ? s[n / 2 | 0] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/* ping round trips (ms) -> { latency: median, jitter: mean |delta|, min } */
export function latency_stats(rtts) {
	const n = length(rtts);

	if (!n) return { latency: null, jitter: null, min: null };

	let j = 0;

	for (let i = 1; i < n; i++)
		j += rtts[i] > rtts[i - 1] ? rtts[i] - rtts[i - 1] : rtts[i - 1] - rtts[i];

	return {
		latency: round1(median(rtts)),
		jitter: n > 1 ? round1(j / (n - 1.0)) : 0,
		min: round1(min(...rtts))
	};
};

/* bytes at time t on a cumulative [[ms, bytes], ...] curve (linear) */
function at(samples, t) {
	let prev = samples[0];

	for (let s in samples) {
		if (s[0] >= t) {
			if (s[0] == prev[0]) return s[1];
			return prev[1] + (s[1] - prev[1]) * (t - prev[0]) / (s[0] - prev[0]);
		}

		prev = s;
	}

	return prev[1];
}

/* a connection far away or slow to get going is still speeding up at the end
   of the phase: it goes on, EXTRA_MS at most */
export const STEADY_MS = 4000, EXTRA_MS = 5000;

export function ramping(samples) {
	const end = samples[length(samples) - 1][0];

	if (end < 2 * STEADY_MS) return false;

	const mid = at(samples, end - STEADY_MS / 2);
	const last = samples[length(samples) - 1][1] - mid, before = mid - at(samples, end - STEADY_MS);

	return last > before * 1.1;
};

/*
 * Throughput of a phase in Mbit/s from cumulative samples, leaving out the
 * TCP ramp-up: the first `ramp` share of the phase (default 20%, at least
 * one sample interval), and more of it while that makes the rest faster (how
 * long it takes depends on the line and the server), down to STEADY_MS.
 */
export function throughput(samples, ramp) {
	const n = length(samples);

	if (n < 2) return null;

	const end = samples[n - 1][0];
	const t0 = max(SAMPLE_MS, end * (ramp ?? 0.2));

	if (end - t0 < SAMPLE_MS)
		return end > 0 ? round1(samples[n - 1][1] * 8 / end / 1000) : null;

	let best = 0;

	for (let t = t0; t == t0 || t <= end - STEADY_MS; t += SAMPLE_MS)
		best = max(best, (samples[n - 1][1] - at(samples, t)) / (end - t));

	return round1(best * 8 / 1000);
};

/* current rate (Mbit/s) over the last `win` ms of the curve */
export function live_rate(samples, win) {
	const n = length(samples);

	if (n < 2) return null;

	const end = samples[n - 1][0];
	const t0 = max(0, end - (win ?? 1000));

	if (end <= t0) return null;

	return round1((samples[n - 1][1] - at(samples, t0)) * 8 / (end - t0) / 1000);
};

/* ---------------------------------------------------------------------
 * schedule -> crontab line
 * ------------------------------------------------------------------ */

export const TAG = '# cortex-speedtest';
export const HOURS = [ 1, 2, 3, 4, 6, 8, 12 ];
/* the shipped default of uci cortex-speedtest.schedule.time (keep the .config in step) */
export const DEFAULT_TIME = '03:00';

/* the per-router seed: the first MAC that is set and not all zeros, or null */
export function router_seed(netdir) {
	for (let d in [ 'eth0', 'br-lan', 'lan1' ]) {
		const m = trim(fs.readfile(`${netdir ?? '/sys/class/net'}/${d}/address`) ?? '');

		if (m != '' && m != '00:00:00:00:00:00') return m;
	}

	return null;
};

/* stable 0..n-1 from a per-router seed (MAC), so routers spread out */
export function spread(seed, n) {
	let h = 5381;

	for (let i = 0; i < length(seed ?? ''); i++)
		h = ((h * 33) ^ ord(seed, i)) & 0x7fffffff;

	return h % n;
};

export function parse_time(t) {
	const m = match(t ?? '', /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);

	return m ? [ +m[1], +m[2] ] : null;
};

/* validated schedule: { enabled, interval, hours, time, weekday } or error string */
export function check_schedule(s) {
	const out = {
		enabled: s?.enabled === true || s?.enabled == '1',
		interval: s?.interval ?? 'daily',
		hours: +(s?.hours ?? 6),
		time: s?.time ?? DEFAULT_TIME,
		weekday: +(s?.weekday ?? 0)
	};

	if (!(out.interval in [ 'daily', 'weekly', 'hours' ]))
		return { error: 'interval', message: 'interval must be daily, weekly or hours' };
	if (out.interval == 'hours' && !(out.hours in HOURS))
		return { error: 'hours', message: `hours must be one of ${join(', ', HOURS)}` };
	if (out.interval != 'hours' && !parse_time(out.time))
		return { error: 'time', message: 'time must be HH:MM' };
	if (out.interval == 'weekly' && !(out.weekday >= 0 && out.weekday <= 6))
		return { error: 'weekday', message: 'weekday must be 0 (Sunday) to 6' };

	return out;
};

/*
 * The crontab entry for a schedule, or null when it is off. Daily and
 * weekly runs start up to 14 minutes after the chosen time, every-N-hours
 * runs at a fixed minute of the hour; both come from the router's seed.
 * Returns { line, minute, hour, weekday }.
 */
export function cron_entry(s, seed, cmd) {
	s = check_schedule(s);

	if (s.error || !s.enabled) return null;

	cmd ??= '/usr/sbin/cortex-speedtest start --trigger schedule >/dev/null 2>&1';

	if (s.interval == 'hours') {
		const m = spread(seed, 60);

		return { line: `${m} ${s.hours == 1 ? '*' : `*/${s.hours}`} * * * ${cmd} ${TAG}`, minute: m, hour: null, weekday: null };
	}

	const hm = parse_time(s.time);
	let h = hm[0], m = hm[1];
	let d = s.weekday;

	m += spread(seed, 15);

	if (m >= 60) {
		m -= 60;
		h++;

		if (h == 24) {
			h = 0;
			d = (d + 1) % 7;
		}
	}

	return {
		line: `${m} ${h} * * ${s.interval == 'weekly' ? d : '*'} ${cmd} ${TAG}`,
		minute: m, hour: h, weekday: s.interval == 'weekly' ? d : null
	};
};

/* crontab text with our line replaced (or removed when line is null) */
export function crontab_merge(text, line) {
	const keep = filter(split(text ?? '', '\n'), (l) => l != '' && index(l, TAG) < 0);

	if (line) push(keep, line);

	return length(keep) ? join('\n', keep) + '\n' : '';
};

/*
 * Put our line into root's crontab (or take it out when line is null).
 * cortex-update rewrites the same file: both take the same lock directory,
 * read the file again inside it and hand the result to `crontab -` on
 * stdin (no staging file). A holder that died leaves a lock older
 * than 30 s, which is removed and taken over; after 5 s without the lock
 * (50 tries 100 ms apart, also when a stale lock cannot be removed) the
 * write goes ahead anyway. SIGPIPE is ignored while writing, so a crontab
 * that exits without reading makes the write fail (ok false) instead of
 * killing this process with the lock still held. path, install and
 * lockdir are for tests. Returns { changed, ok }.
 */
export function crontab_update(line, path, install, lockdir) {
	path ??= '/etc/crontabs/root';
	install ??= 'crontab -';
	lockdir ??= '/var/lock/cortex-crontab.lock';

	let locked = false;

	for (let i = 0; i < 50 && !(locked = fs.mkdir(lockdir, 0700)); i++) {
		/* a stale lock that was removed is retried at once */
		if (time() - (fs.stat(lockdir)?.mtime ?? time()) > 30 && fs.rmdir(lockdir))
			continue;

		sleep(100);
	}

	const old = fs.readfile(path) ?? '';
	const text = crontab_merge(old, line);
	let ok = true;

	if (text != old) {
		fs.mkdir(replace(path, /\/[^\/]*$/, ''));

		const p = fs.popen(install, 'w');

		/* after popen, so the crontab command keeps the default action */
		const pipe = signal('PIPE');

		signal('PIPE', 'ignore');
		ok = p != null && p.write(text) != null;
		ok = (p?.close() == 0) && ok;
		signal('PIPE', pipe ?? 'default');
	}

	if (locked) fs.rmdir(lockdir);

	return { changed: text != old, ok: ok };
};

/* ---------------------------------------------------------------------
 * history: JSON lines, newest last, at most `max` entries
 * ------------------------------------------------------------------ */

export function history_read(path, limit) {
	const out = [];
	const text = fs.readfile(path);

	for (let l in split(text ?? '', '\n')) {
		if (l == '') continue;

		let r;

		try { r = json(l); } catch (e) { r = null; }
		if (type(r) == 'object') push(out, r);
	}

	return limit ? slice(out, -limit) : out;
};

function history_write(path, keep) {
	const dir = replace(path, /\/[^\/]*$/, '');

	if (dir != path) fs.mkdir(dir);

	const tmp = `${path}.tmp`;

	if (fs.writefile(tmp, join('', map(keep, (r) => sprintf('%J\n', r)))) == null)
		return false;

	return fs.rename(tmp, path);
}

export function history_append(path, rec, cap) {
	const all = history_read(path);

	push(all, rec);

	return history_write(path, slice(all, -(cap ?? 100)));
};

/* without the test of this id; false when there is none */
export function history_delete(path, id) {
	const all = history_read(path), keep = filter(all, (r) => r.id != id);

	return length(keep) < length(all) && !!history_write(path, keep);
};

export function history_clear(path) {
	return !fs.access(path) || !!history_write(path, []);
};

/* what kind of connection a test ran on: vpn, repeater, tethering or wan
   (null: neither the device nor the connection is known) */
export function conn_type(conn, dev, devtype) {
	const n = replace(conn ?? '', /_?6$/, ''), d = dev ?? '';

	if (n == '' && d == '') return null;
	if (match(devtype ?? '', /DEVTYPE=(wireguard|amneziawg)/) || match(d, /^(tailscale|awg|wg|tun|tap|ovpn)/)) return 'vpn';
	if (match(n, /^trm_/) || match(devtype ?? '', /DEVTYPE=wlan/) || match(d, /^(phy[0-9]|wlan|apcli)/)) return 'repeater';
	if (n == 'usb' || match(d, /^(usb|rndis)[0-9]/)) return 'tethering';

	return 'wan';
};

/* Tests of before 1.15 did not note their provider: it is the one
   remembered (cortex-isp's isp-known.json, { conn: { asn, name, id:
   "conn/device/gateway" } }) for the same device and gateway. No match
   stays unknown. */
export function history_tag(rec, known) {
	if (!rec.type) rec.type = conn_type(rec.conn, rec.iface, null);
	if (rec.isp || !rec.iface) return rec;

	for (let k in known ?? {}) {
		const e = known[k], id = split(e?.id ?? '', '/');

		if (!(+(e?.asn ?? 0) > 0) || (rec.conn && rec.conn != k) || id[1] != rec.iface) continue;
		if ((id[2] in [ '', '0.0.0.0', null ] ? '' : id[2]) != (rec.gateway ?? '')) continue;
		rec.isp = { asn: e.asn, name: e.name };
		rec.conn ??= k;
		break;
	}

	return rec;
};

/* ---------------------------------------------------------------------
 * server list (speedtest.net "servers" JSON)
 * ------------------------------------------------------------------ */

export function parse_servers(text) {
	let l;

	try { l = json(text ?? ''); } catch (e) { return []; }

	if (type(l) != 'array') return [];

	const out = [];

	for (let s in l) {
		if (type(s) != 'object' || !match(s.host ?? '', /^[A-Za-z0-9.-]+:[0-9]+$/))
			continue;

		push(out, {
			id: '' + s.id, host: s.host, name: s.name, sponsor: s.sponsor,
			country: s.country, cc: s.cc, distance: s.distance != null ? +s.distance : null
		});
	}

	return out;
};

/* ---------------------------------------------------------------------
 * protocol
 * ------------------------------------------------------------------ */

const NB = socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL;

/* read one "\n"-terminated line (without it) within tmo ms */
export function readline(s, tmo) {
	const end = now() + tmo;
	let buf = '';

	while (now() < end) {
		const ev = socket.poll(max(1, int(end - now())), s);

		if (!ev || !ev[0] || !ev[0][1]) continue;

		const d = s.recv(4096, NB);

		if (d == null) continue;
		if (d == '') return null;

		buf += d;

		const i = index(buf, '\n');

		if (i >= 0) return trim(substr(buf, 0, i));
	}

	return null;
};

function split_host(hp) {
	const i = rindex(hp, ':');

	return [ substr(hp, 0, i), +substr(hp, i + 1) ];
}

/* the address family servers are reached by: null (any), or
   AF_INET after family('inet') (a VPN carries the router's IPv4 only, see
   cortex-speedtest) */
let FAMILY = null;

export function family(f) {
	FAMILY = f == 'inet' ? socket.AF_INET : f == 'inet6' ? socket.AF_INET6 : null;
};

/* connect and greet; returns the socket or null */
export function open(hostport, tmo) {
	const hp = split_host(hostport), h = hp[0], p = hp[1];
	const hints = { socktype: socket.SOCK_STREAM };

	if (FAMILY != null) hints.family = FAMILY;

	const s = socket.connect(h, p, hints, tmo ?? 3000);

	if (!s) return null;

	s.setopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, true);
	s.send('HI\n', socket.MSG_NOSIGNAL);

	const hello = readline(s, tmo ?? 3000);

	if (!hello || substr(hello, 0, 6) != 'HELLO ') {
		s.close();
		return null;
	}

	return s;
};

export function ping(s, tmo) {
	const t = now();

	if (s.send(`PING ${int(t)}\n`, socket.MSG_NOSIGNAL) == null) return null;

	const r = readline(s, tmo ?? 2000);

	return r && substr(r, 0, 5) == 'PONG ' ? now() - t : null;
};

/*
 * One timed transfer phase over `conns` (open sockets): kind 'down' or
 * 'up', for dur ms (capped at PHASE_MAX_MS). tick(samples) is called every
 * SAMPLE_MS with the cumulative [[ms, bytes]] curve; returning false stops
 * the phase (cancel). Returns { samples, bytes, ms, streams, error }.
 */
export function transfer(kind, conns, dur, tick, payload) {
	const st = map(conns, (s) => ({ s: s, rem: 0, cur: null, left: 0, dead: false }));
	const t0 = now();
	let stop = t0 + min(dur, PHASE_MAX_MS);
	const last = stop + EXTRA_MS;
	const samples = [ [ 0, 0 ] ];
	let total = 0, next = t0 + SAMPLE_MS, cancelled = false;

	payload ??= CHUNK;

	if (type(payload) == 'int') {
		const r = fs.readfile('/dev/urandom', payload);

		if (r && length(r) == payload)
			payload = r;
		else {
			let x = 'x';

			while (length(x) < payload) x += x;
			payload = substr(x, 0, payload);
		}
	}

	/* On the EN7528 (MIPS 1004Kc) a 100 Mbit/s download costs about one
	 * core in this process, ~60% of it kernel time (TCP receive and copy)
	 * and ~40% ucode; upload about a third of a core. */
	/* keep two requests in flight per stream so the line never idles */
	if (kind == 'down')
		for (let c in st)
			if (c.s.send(`DOWNLOAD ${REQ_BYTES}\nDOWNLOAD ${REQ_BYTES}\n`, socket.MSG_NOSIGNAL) != null)
				c.rem = 2 * REQ_BYTES;
			else
				c.dead = true;

	while (true) {
		const t = now();

		if (t >= next) {
			push(samples, [ t - t0, total ]);
			next += SAMPLE_MS;

			if (tick && tick(samples) === false) {
				cancelled = true;
				break;
			}
		}

		if (t >= stop) {
			if (t >= last || !ramping(samples)) break;
			stop = min(last, t + 1000);
		}

		const live = filter(st, (c) => !c.dead);

		if (!length(live)) break;

		const ev = socket.poll(max(1, int(min(next, stop) - t)),
			...map(live, (c) => [ c.s, kind == 'down' ? socket.POLLIN : (socket.POLLIN | socket.POLLOUT), c ]));

		for (let e in ev ?? []) {
			const c = e[2], f = e[1];

			if (!f) continue;

			if (f & (socket.POLLERR | socket.POLLHUP) && !(f & socket.POLLIN)) {
				c.dead = true;
				continue;
			}

			if (f & socket.POLLIN) {
				for (let k = 0; k < 16; k++) {
					const d = c.s.recv(65536, NB);

					if (d == null) break;
					if (d == '') { c.dead = true; break; }

					if (kind == 'down') {
						const n = length(d);

						total += n;
						c.rem -= n;

						if (c.rem < REQ_BYTES) {
							c.s.send(`DOWNLOAD ${REQ_BYTES}\n`, socket.MSG_NOSIGNAL);
							c.rem += REQ_BYTES;
						}
					}
					/* upload: "OK <n> <ms>" replies, nothing to keep */
				}
			}

			if (kind == 'up' && (f & socket.POLLOUT)) {
				for (let k = 0; k < 16; k++) {
					if (c.cur == null) {
						if (c.left > 0) {
							const m = min(c.left, length(payload));

							c.cur = m == c.left ? substr(payload, 0, m - 1) + '\n' : (m == length(payload) ? payload : substr(payload, 0, m));
							c.left -= m;
						}
						else {
							c.cur = `UPLOAD ${REQ_BYTES} 0\n`;
							c.left = REQ_BYTES - length(c.cur);
						}
					}

					const n = c.s.send(c.cur, NB);

					if (n == null || n == 0) break;

					total += n;

					if (n < length(c.cur)) {
						c.cur = substr(c.cur, n);
						break;
					}

					c.cur = null;
				}
			}
		}
	}

	const end = now();

	if (!cancelled && samples[length(samples) - 1][0] < end - t0 - 1)
		push(samples, [ end - t0, total ]);

	return {
		samples: samples, bytes: total, ms: end - t0, cancelled: cancelled,
		streams: length(filter(st, (c) => !c.dead)),
		error: total == 0 && !cancelled ? 'no data moved' : null,
		engine: 'userspace'
	};
};

/* ---------------------------------------------------------------------
 * kernel engine (kmod-cortex-speedtest)
 *
 * The module moves the bulk data itself: it gets the connected sockets
 * and the request lines, discards the download in the kernel and sends
 * the upload from kernel pages. Here we only poll its byte counters.
 * ------------------------------------------------------------------ */

export const KDEV = '/dev/cortex-speedtest';
export const KIOC = 0xCE;		/* ioctl type, see src/cortex_speedtest.c */
const K_STREAM = 1, K_START = 2, K_STOP = 3, K_STATS = 4, K_STATS_LEN = 1024;

/*
 * A driver for the module's device, or null (absent, not root, busy).
 * { add(sock, kind, size, depth, request), start(ms), stats(), stop(),
 *   close(), error() }; add/start/stop return null on failure.
 */
export function kernel_open(path) {
	const f = fs.open(path ?? KDEV, 'r');

	if (!f) return null;

	let last = null;

	function io(dir, nr, val) {
		const r = f.ioctl(dir, KIOC, nr, val);

		if (r == null) last = fs.error();

		return r;
	}

	return {
		add: (s, kind, size, depth, req) =>
			io(fs.IOC_DIR_WRITE, K_STREAM, `${s.fileno()} ${kind} ${size} ${depth} ${req}`),
		start: (ms) => io(fs.IOC_DIR_WRITE, K_START, `${int(ms)}`),
		stop: () => io(fs.IOC_DIR_NONE, K_STOP),
		stats: function() {
			const r = io(fs.IOC_DIR_READ, K_STATS, K_STATS_LEN);
			let j = null;

			try { j = r != null ? json(trim(r)) : null; } catch (e) { last = `bad stats: ${e}`; }

			return type(j) == 'object' ? j : null;
		},
		close: () => f.close(),
		error: () => last
	};
};

/* the request a stream of `kind` sends: [ size, depth, line ] */
export function kernel_request(kind) {
	return kind == 'down' ? [ REQ_BYTES, 2, `DOWNLOAD ${REQ_BYTES}` ] : [ REQ_BYTES, 1, `UPLOAD ${REQ_BYTES} 0` ];
};

/*
 * transfer() on the kernel engine, same contract and result (engine:
 * 'kernel', plus nic: { dev, bytes } from the egress device's counters).
 * If the module refuses the sockets before the phase starts, the result
 * is { fallback: true, error } and the sockets are untouched, so the
 * caller can run transfer() on them instead.
 */
export function transfer_kernel(kind, conns, dur, tick, drv) {
	const kr = kernel_request(kind), size = kr[0], depth = kr[1], req = kr[2];

	dur = min(dur, PHASE_MAX_MS);

	/* closing the session before start only drops the module's references */
	function refuse() {
		const e = drv.error();

		drv.close();

		return { fallback: true, error: `kernel engine: ${e}` };
	}

	for (let c in conns)
		if (drv.add(c, kind, size, depth, req) == null)
			return refuse();

	/* the module also stops by itself a little after the phase */
	if (drv.start(dur + EXTRA_MS + 2000) == null)
		return refuse();

	const t0 = now();
	const samples = [ [ 0, 0 ] ];
	let next = t0 + SAMPLE_MS, cancelled = false, s = null, err = null;

	while (true) {
		const wait = next - now();

		if (wait > 0) sleep(max(1, int(wait)));
		next += SAMPLE_MS;

		s = drv.stats();

		if (!s) {
			err = drv.error() ?? 'no stats';
			break;
		}

		push(samples, [ s.ns / 1000000.0, s.bytes ]);

		if (tick && tick(samples) === false) {
			cancelled = true;
			break;
		}

		if (s.active == 0) break;
		if (s.ns / 1000000.0 >= dur && (s.ns / 1000000.0 >= dur + EXTRA_MS || !ramping(samples))) break;
	}

	drv.stop();

	const f = drv.stats() ?? s;

	drv.close();

	if (!cancelled && f && f.ns / 1000000.0 > samples[length(samples) - 1][0] + 1)
		push(samples, [ f.ns / 1000000.0, f.bytes ]);

	const total = f?.bytes ?? 0;

	return {
		samples: samples, bytes: total, ms: (f?.ns ?? (now() - t0) * 1000000) / 1000000.0, cancelled: cancelled,
		streams: f ? f.streams - f.errors : 0,
		error: err ? `kernel engine: ${err}` : (total == 0 && !cancelled ? (f?.err ? `no data moved (error ${f.err})` : 'no data moved') : null),
		engine: 'kernel',
		nic: f?.dev ? { dev: f.dev, bytes: kind == 'down' ? f.dev_rx : f.dev_tx } : null
	};
};
