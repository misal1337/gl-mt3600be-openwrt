// Host-side tests for cortex.speedtest: statistics, schedule/cron line,
// history file, server list, and (with FAKE_PORT) a short run against the
// fake protocol server in fake_server.py.
'use strict';

import * as fs from 'fs';
import * as socket from 'socket';
import * as st from 'cortex.speedtest';

let pass = 0, fail = 0;

function ok(c, what) {
	if (c) pass++;
	else { fail++; warn(`FAIL ${what}\n`); }
}

/* JSON compare, with 100.0 == 100 */
function norm(v) {
	return replace(sprintf('%J', v), /([0-9])\.0([^0-9]|$)/g, '$1$2');
}

function eq(a, b, what) {
	ok(norm(a) == norm(b), `${what}: got ${sprintf('%J', a)}, want ${sprintf('%J', b)}`);
}

/*
 * A stand-in for kmod-cortex-speedtest with the driver interface of
 * st.kernel_open(): it moves the data in this process whenever it is
 * polled (the module does it in kernel threads), framed the same way: the
 * request line `depth` times then a new one whenever fewer than one
 * response is owed (down); request line + payload to `size` bytes ending
 * in "\n" (up). fail: 'add' refuses the first socket, 'start' refuses
 * to start, 'stats' stops answering after two polls.
 */
function fake_driver(log, fail) {
	const S = { started: false, stopped: false, closed: false, polls: 0 };
	const streams = [];
	const NB = socket.MSG_DONTWAIT | socket.MSG_NOSIGNAL;
	let t0 = 0, t1 = 0, last = null;

	function pump(ms) {
		const end = st.now() + ms;

		while (st.now() < end && !S.stopped) {
			for (let t in streams) {
				if (t.kind == 'down') {
					for (let k = 0; k < 16; k++) {
						const d = t.s.recv(65536, NB);

						if (d == null || d == '') break;
						t.bytes += length(d);
						t.owed -= length(d);

						while (t.owed <= t.size * (t.depth - 1)) {
							t.s.send(t.req, socket.MSG_NOSIGNAL);
							t.owed += t.size;
						}
					}
				}
				else {
					while (t.s.recv(65536, NB)) ;	/* replies */

					for (let k = 0; k < 16; k++) {
						if (t.cur == null) {
							if (!t.left) {
								t.cur = t.req;
								t.left = t.size - length(t.req);
							}
							else {
								const m = min(t.left, 32768);

								t.cur = m == t.left ? substr(t.pay, 0, m - 1) + '\n' : substr(t.pay, 0, m);
								t.left -= m;
							}
						}

						const n = t.s.send(t.cur, NB);

						if (!n) break;
						t.bytes += n;
						if (n < length(t.cur)) { t.cur = substr(t.cur, n); break; }
						t.cur = null;
					}
				}
			}
		}
	}

	return {
		state: S,
		add: function(s, kind, size, depth, req) {
			if (S.started || fail == 'add') { last = fail == 'add' ? 'Protocol not supported' : 'busy'; return null; }

			push(log, [ kind, size, depth, req ]);
			push(streams, { s: s, kind: kind, size: size, depth: depth, req: req + '\n', bytes: 0, owed: 0, left: 0, cur: null, pay: null });

			return length(streams) - 1;
		},
		start: function(ms) {
			/* the module fails START before it touches the sockets */
			if (fail == 'start') { last = 'Cannot allocate memory'; return null; }

			S.started = true;
			t0 = st.now();

			for (let t in streams) {
				let p = 'p';

				while (length(p) < 32768) p += p;
				t.pay = p;

				if (t.kind == 'down')
					for (let i = 0; i < t.depth; i++) {
						t.s.send(t.req, socket.MSG_NOSIGNAL);
						t.owed += t.size;
					}
			}

			return 0;
		},
		stats: function() {
			if (fail == 'stats' && ++S.polls > 2) { last = 'Input/output error'; return null; }

			pump(150);

			const b = map(streams, (t) => t.bytes);
			let tot = 0;

			for (let x in b) tot += x;

			return {
				state: S.stopped ? 'stopped' : 'running', ns: ((S.stopped ? t1 : st.now()) - t0) * 1000000,
				streams: length(streams), active: S.stopped ? 0 : length(streams), errors: 0, err: 0,
				per: b, bytes: tot, dev: 'fake0', dev_rx: tot, dev_tx: tot
			};
		},
		stop: function() { if (!S.stopped) { S.stopped = true; t1 = st.now(); } return 0; },
		close: function() { S.closed = true; },
		error: () => last
	};
}

/* statistics */
eq(st.latency_stats([ 10, 12, 11, 30, 10 ]), { latency: 11, jitter: 10.5, min: 10 }, 'latency median/jitter');
eq(st.latency_stats([]), { latency: null, jitter: null, min: null }, 'latency empty');
eq(st.latency_stats([ 7.26 ]), { latency: 7.3, jitter: 0, min: 7.3 }, 'latency single');

/* 100 Mbit/s = 12500 bytes/ms, with a slow first second */
const curve = [ [ 0, 0 ], [ 1000, 2500000 ], [ 2000, 15000000 ], [ 10000, 115000000 ] ];

eq(st.throughput(curve), 100, 'throughput skips the ramp');
eq(st.throughput([ [ 0, 0 ] ]), null, 'throughput needs two samples');

/* a curve from Mbit/s, one a second */
const rates = (l) => {
	const c = [ [ 0, 0 ] ];

	for (let i = 0; i < length(l); i++) push(c, [ (i + 1) * 1000, c[i][1] + l[i] * 125000 ]);

	return c;
};

eq(st.throughput(rates([ 10, 40, 80, 160, 300, 400, 400, 400, 400, 400 ])), 400, 'a slow ramp is left out');
eq(st.throughput(rates([ 400, 400, 400, 400, 100, 100, 100, 100, 100, 100 ])), 175, 'a line that slows down is not made faster');
eq(st.throughput(rates([ 50, 100 ])), 81.3, 'a short phase as before');
ok(st.ramping(rates([ 10, 20, 40, 60, 90, 120, 150, 200, 250, 300 ])), 'still speeding up');
ok(!st.ramping(rates([ 10, 200, 400, 400, 390, 400, 410, 400, 405, 400 ])), 'steady');
ok(!st.ramping(rates([ 10, 100 ])), 'too short to tell');
eq(st.live_rate(curve, 1000), 100, 'live rate over the last second');
eq(st.round1(12.345), 12.3, 'round1');

/* schedule */
eq(st.check_schedule({ interval: 'monthly' }).error, 'interval', 'bad interval');
eq(st.check_schedule({ interval: 'hours', hours: 5 }).error, 'hours', 'bad hours');
eq(st.check_schedule({ interval: 'daily', time: '25:00' }).error, 'time', 'bad time');
eq(st.check_schedule({ interval: 'weekly', time: '03:00', weekday: 9 }).error, 'weekday', 'bad weekday');
eq(st.cron_entry({ enabled: '0' }, 'x'), null, 'off: no cron line');

const sp = st.spread('aa:bb:cc:dd:ee:ff', 15);

ok(sp >= 0 && sp < 15 && st.spread('aa:bb:cc:dd:ee:ff', 15) == sp, 'spread is stable and in range');
ok(st.spread('aa:bb:cc:dd:ee:00', 60) != st.spread('aa:bb:cc:dd:ee:01', 60) || st.spread('11', 60) != st.spread('12', 60), 'spread differs by seed');

const d = st.cron_entry({ enabled: '1', interval: 'daily', time: '03:00' }, 'seed', 'X');

eq(d.line, `${d.minute} 3 * * * X ${st.TAG}`, 'daily line');
ok(d.minute >= 0 && d.minute < 15, 'daily offset < 15 min');

const w = st.cron_entry({ enabled: true, interval: 'weekly', time: '23:59', weekday: 6 }, 'seed', 'X');

ok(w.minute == (59 + st.spread('seed', 15)) % 60, 'weekly minute');
ok(st.spread('seed', 15) == 0 ? (w.hour == 23 && w.weekday == 6) : (w.hour == 0 && w.weekday == 0), 'weekly wraps to Sunday 00:xx');

const h = st.cron_entry({ enabled: '1', interval: 'hours', hours: '6' }, 'seed', 'X');

eq(h.line, `${st.spread('seed', 60)} */6 * * * X ${st.TAG}`, 'every 6 hours');
eq(st.cron_entry({ enabled: '1', interval: 'hours', hours: 1 }, 'seed', 'X').line, `${st.spread('seed', 60)} * * * * X ${st.TAG}`, 'every hour');

/* crontab merge */
eq(st.crontab_merge('0 1 * * * a\n5 2 * * * b # cortex-speedtest\n', 'L # cortex-speedtest'), '0 1 * * * a\nL # cortex-speedtest\n', 'merge replaces our line');
eq(st.crontab_merge('0 1 * * * a\n5 2 * * * b # cortex-speedtest\n', null), '0 1 * * * a\n', 'merge removes our line');
eq(st.crontab_merge('', null), '', 'merge empty');

/* router seed and the locked crontab writer (crontab - replaced by cat) */
const ct = fs.mkdtemp('/tmp/cst-cron-XXXXXX');
const cf = `${ct}/crontabs/root`, lk = `${ct}/lock`, inst_cmd = `cat > ${cf}`;

eq(st.router_seed(ct), null, 'seed: no interfaces');
fs.mkdir(`${ct}/eth0`); fs.writefile(`${ct}/eth0/address`, '00:00:00:00:00:00\n');
fs.mkdir(`${ct}/br-lan`); fs.writefile(`${ct}/br-lan/address`, 'aa:bb:cc:dd:ee:ff\n');
eq(st.router_seed(ct), 'aa:bb:cc:dd:ee:ff', 'seed: zero MAC skipped');
fs.mkdir(`${ct}/crontabs`);
fs.writefile(cf, '1 2 * * * a\nL # cortex-update\n');
eq(st.crontab_update('S # cortex-speedtest', cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: line added');
eq(fs.readfile(cf), '1 2 * * * a\nL # cortex-update\nS # cortex-speedtest\n', 'crontab: the updater line kept');
ok(!fs.access(lk), 'crontab: lock released');
eq(st.crontab_update('S # cortex-speedtest', cf, inst_cmd, lk).changed, false, 'crontab: unchanged');
fs.mkdir(lk);
system(`touch -d '-60 seconds' ${lk}`);
eq(st.crontab_update(null, cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: stale lock taken over, line removed');
eq(fs.readfile(cf), '1 2 * * * a\nL # cortex-update\n', 'crontab: only our line removed');
eq(st.crontab_update('S # cortex-speedtest', cf, 'exit 3', lk).ok, false, 'crontab: a failing crontab is reported');
/* a crontab that exits unread: more than a pipe buffer must fail the write, not kill us (SIGPIPE) */
const pipe0 = signal('PIPE');
let big = '';
for (let i = 0; i < 4000; i++) big += `${i % 60} 1 * * * /bin/true padding-padding-padding ${i}\n`;
fs.writefile(cf, big);
eq(st.crontab_update('S # cortex-speedtest', cf, 'exit 0', lk).ok, false, 'crontab: an unread write is reported');
ok(!fs.access(lk), 'crontab: lock released after an unread write');
eq(signal('PIPE'), pipe0, 'crontab: SIGPIPE action restored');
/* a stale lock that cannot be removed: waits about 5 s, then writes unlocked */
fs.mkdir(lk); fs.writefile(`${lk}/junk`, 'x');
system(`touch -d '-60 seconds' ${lk}`);
const t0 = time();
eq(st.crontab_update('S # cortex-speedtest', cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: a stuck lock does not block the write');
ok(time() - t0 >= 4, `crontab: a stuck lock is waited for (${time() - t0} s)`);
ok(fs.access(`${lk}/junk`), 'crontab: a lock that is not ours is left alone');
system(`rm -rf ${ct}`);
eq(st.check_schedule({}).time, st.DEFAULT_TIME, 'default time is DEFAULT_TIME');
eq(st.check_schedule({}), { enabled: false, interval: 'daily', hours: 6, time: '03:00', weekday: 0 }, 'schedule defaults (rpcd fallback)');

/* history */
const tmp = fs.mkdtemp('/tmp/cst-XXXXXX');
const hf = `${tmp}/sub/h.jsonl`;

for (let i = 0; i < 105; i++)
	st.history_append(hf, { id: i, down: i * 1.5 }, 100);

const all = st.history_read(hf);

eq(length(all), 100, 'history keeps 100');
eq(all[0].id, 5, 'history drops the oldest');
eq(st.history_read(hf, 3)[2].id, 104, 'history limit keeps the newest');
fs.writefile(hf, fs.readfile(hf) + 'garbage\n');
eq(length(st.history_read(hf)), 100, 'history skips bad lines');
eq(st.history_read(`${tmp}/none`), [], 'history missing file');
eq([ st.history_delete(hf, 50), st.history_delete(hf, 50), length(st.history_read(hf)) ], [ true, false, 99 ], 'history: one deleted, once');
eq([ st.history_clear(hf), st.history_read(hf), st.history_clear(`${tmp}/none`) ], [ true, [], true ], 'history cleared');

/* connection type and provider */
eq(map([ [ 'wan', 'eth0' ], [ 'trm_wwan', 'phy0.1-sta0' ], [ null, 'awgin' ], [ 'usb', 'usb0' ], [ null, 'tailscale0' ], [ null, null ] ],
	(x) => st.conn_type(x[0], x[1], null)), [ 'wan', 'repeater', 'vpn', 'tethering', 'vpn', null ], 'connection types');
eq(st.conn_type('home', 'home', 'DEVTYPE=amneziawg\n'), 'vpn', 'a VPN of any name by its device type');
const kn = { wan: { asn: 55836, name: 'Jio', id: 'wan/eth0/192.168.225.1' }, awgin: { asn: 199524, name: 'G-Core', id: 'awgin/awgin/0.0.0.0' } };
eq(st.history_tag({ conn: 'wan', iface: 'eth0', gateway: '192.168.225.1' }, kn).isp.asn, 55836, 'old test: provider by device and gateway');
eq(st.history_tag({ conn: 'wan', iface: 'eth0', gateway: '10.0.0.1' }, kn).isp, null, 'another gateway: unknown');
eq(st.history_tag({ conn: null, iface: 'awgin', gateway: null }, kn), { conn: 'awgin', iface: 'awgin', gateway: null, type: 'vpn', isp: { asn: 199524, name: 'G-Core' } }, 'old VPN test');
eq(st.history_tag({ conn: 'wan', iface: 'eth0', gateway: '192.168.225.1', type: 'wan', isp: { asn: 1, name: 'x' } }, kn).isp.asn, 1, 'a noted provider is kept');
eq(st.history_tag({ iface: null }, kn).isp, null, 'nothing noted: unknown');

/* servers */
eq(st.parse_servers('[{"id":"1","host":"a.example:8080","name":"A","sponsor":"S","distance":3},{"id":2,"host":"bad host"},7]'),
	[ { id: '1', host: 'a.example:8080', name: 'A', sponsor: 'S', country: null, cc: null, distance: 3 } ], 'server list');
eq(st.parse_servers('<html>'), [], 'server list garbage');

/* end to end against fake_server.py */
const port = getenv('FAKE_PORT');

if (port) {
	const s = st.open(`127.0.0.1:${port}`, 2000);

	ok(s != null, 'connect + HELLO');

	const r = st.ping(s, 1000);

	ok(r != null && r >= 0 && r < 100, `ping ${r}`);
	s.close();

	for (let kind in [ 'down', 'up' ]) {
		const conns = [ st.open(`127.0.0.1:${port}`), st.open(`127.0.0.1:${port}`) ];
		let ticks = 0;
		const res = st.transfer(kind, conns, 1500, () => { ticks++; return true; });

		for (let c in conns) c.close();
		ok(res.bytes > 1000000 && !res.error, `${kind}: ${res.bytes} bytes`);
		ok(ticks >= 4, `${kind}: progress ticks ${ticks}`);
		ok(st.throughput(res.samples) > 0, `${kind}: ${st.throughput(res.samples)} Mbit/s`);
	}

	/* cancel from the tick callback */
	const c2 = [ st.open(`127.0.0.1:${port}`) ];
	let n = 0;
	const rc = st.transfer('down', c2, 5000, () => ++n < 3);

	c2[0].close();
	ok(rc.cancelled && rc.ms < 2000, 'cancel stops the phase');
	eq(rc.engine, 'userspace', 'userspace engine is recorded');

	/* kernel engine against a fake driver that does what the module does */
	const log = [];

	for (let kind in [ 'down', 'up' ]) {
		const conns = [ st.open(`127.0.0.1:${port}`), st.open(`127.0.0.1:${port}`) ];
		const drv = fake_driver(log);
		let ticks = 0;
		const res = st.transfer_kernel(kind, conns, 1500, () => { ticks++; return true; }, drv);

		for (let c in conns) c.close();
		ok(!res.fallback && res.engine == 'kernel', `kernel ${kind}: engine ${res.engine}`);
		ok(res.bytes > 1000000 && !res.error, `kernel ${kind}: ${res.bytes} bytes ${res.error}`);
		ok(ticks >= 4, `kernel ${kind}: progress ticks ${ticks}`);
		ok(st.throughput(res.samples) > 0, `kernel ${kind}: ${st.throughput(res.samples)} Mbit/s`);
		ok(res.ms >= 1400 && res.ms < 3000, `kernel ${kind}: phase ${res.ms} ms`);
		ok(drv.state.stopped && drv.state.closed, `kernel ${kind}: stopped and closed`);
		eq(res.nic, { dev: 'fake0', bytes: res.bytes }, `kernel ${kind}: nic counters`);
		eq(res.streams, 2, `kernel ${kind}: streams`);
	}

	eq(log, [
		[ 'down', st.REQ_BYTES, 2, `DOWNLOAD ${st.REQ_BYTES}` ], [ 'down', st.REQ_BYTES, 2, `DOWNLOAD ${st.REQ_BYTES}` ],
		[ 'up', st.REQ_BYTES, 1, `UPLOAD ${st.REQ_BYTES} 0` ], [ 'up', st.REQ_BYTES, 1, `UPLOAD ${st.REQ_BYTES} 0` ]
	], 'kernel requests');

	/* cancel */
	const c3 = [ st.open(`127.0.0.1:${port}`) ];
	const d3 = fake_driver([]);
	let n3 = 0;
	const r3 = st.transfer_kernel('down', c3, 5000, () => ++n3 < 3, d3);

	c3[0].close();
	ok(r3.cancelled && r3.ms < 2000 && d3.state.stopped && d3.state.closed, 'kernel: cancel stops and closes');

	/* the module refuses a socket: fallback, sockets untouched, session closed */
	const c4 = [ st.open(`127.0.0.1:${port}`) ];
	const d4 = fake_driver([], 'add');
	const r4 = st.transfer_kernel('down', c4, 1000, null, d4);

	ok(r4.fallback && d4.state.closed && !d4.state.started, `kernel refused: ${r4.error}`);
	ok(st.ping(c4[0], 1000) != null, 'kernel refused: socket still usable');
	c4[0].close();

	/* START fails (e.g. no memory for a thread): same fallback, socket usable */
	const c8 = [ st.open(`127.0.0.1:${port}`) ];
	const d8 = fake_driver([], 'start');
	const r8 = st.transfer_kernel('up', c8, 1000, null, d8);

	ok(r8.fallback && d8.state.closed && !d8.state.started, `kernel start refused: ${r8.error}`);
	ok(st.ping(c8[0], 1000) != null, 'kernel start refused: socket still usable');
	c8[0].close();

	/* a device that is not the module (ioctl ENOTTY): fallback */
	const plain = `${tmp}/notadev`;

	fs.writefile(plain, '');

	const c5 = [ st.open(`127.0.0.1:${port}`) ];
	const d5 = st.kernel_open(plain);
	const r5 = st.transfer_kernel('down', c5, 1000, null, d5);

	ok(r5.fallback && match(r5.error, /kernel engine: /), `not a device: ${r5.error}`);
	c5[0].close();
	eq(st.kernel_open(`${tmp}/missing`), null, 'kernel_open without the device');

	/* stats lost mid-phase: error, not a hang */
	const c6 = [ st.open(`127.0.0.1:${port}`) ];
	const d6 = fake_driver([], 'stats');
	const r6 = st.transfer_kernel('down', c6, 3000, null, d6);

	c6[0].close();
	ok(r6.error && d6.state.closed, `kernel stats lost: ${r6.error}`);

	/* the server saw well-formed requests and uploads throughout */
	const s7 = st.open(`127.0.0.1:${port}`);

	s7.send('STATS\n');

	const sv = json(st.readline(s7, 2000) ?? '{}');

	s7.close();
	ok(sv.uploads > 0 && sv.downloads > 0, `server served ${sv.downloads} downloads, ${sv.uploads} uploads`);
	eq(sv.errors, 0, `server framing errors (${sv.last_error})`);
}

system(`rm -rf ${tmp}`);
print(`${pass} passed, ${fail} failed\n`);
exit(fail ? 1 : 0);
