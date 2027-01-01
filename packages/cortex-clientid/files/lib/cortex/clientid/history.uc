// Per-client traffic history in RAM: ring buffers of byte counts per
// client, one hour at 1-minute and 24 hours at 5-minute resolution.
//
// sample() takes cumulative per-MAC counters (from nlbwmon, every 30 s)
// and books the difference to the previous sample into the slot of now. A client gets a ring
// buffer on its first traffic; at most max_clients (64) rings are kept and
// the least recently active one makes way. Written to the flash only at a
// reboot and before a firmware update (neophoenix-keep).
//
//   const h = create({ max_clients: 64 });
//   sample(h, now, [ [ 'AA:BB:..', rx_bytes, tx_bytes ], ... ]);
//   query(h, 'AA:BB:..', '1h' | '1d') -> { step, start, rx: [...], tx: [...], span }
//
// query() returns bytes per slot, oldest first; null where nothing was
// recorded (before the client's first traffic or the daemon's start). The
// slot k covers [start + k*step, start + (k+1)*step); "span" is how many
// seconds of the last slot have been sampled so far.
'use strict';

export const RANGES = {
	'1h': { step: 60, n: 60, key: 'f' },
	'1d': { step: 300, n: 288, key: 'c' }
};

const UNKNOWN = '00:00:00:00:00:00';

function zeros(n) {
	const a = [];

	for (let i = 0; i < n; i++)
		push(a, 0);

	return a;
}

export function create(opts) {
	return {
		max: opts?.max_clients ?? 64,
		max_totals: opts?.max_totals ?? 1024,
		totals: {},    // MAC -> [ rx, tx ] at the last sample
		rings: {},     // MAC -> ring
		gaps: [],      // [ from, to ]: not sampled (switched off, the clock was set)
		up: null,      // seconds since boot at the last sample
		first: null,   // time of the first sample
		last: null     // time of the last sample
	};
};

function ring(now) {
	const r = { active: now };

	for (let name, R in RANGES) {
		const k = R.key, m = int(now / R.step);

		r[k + 'rx'] = zeros(R.n);
		r[k + 'tx'] = zeros(R.n);
		r[k + 'since'] = m;
		r[k + 'last'] = m;
	}

	return r;
};

function evict(h) {
	let old = null;

	for (let mac, r in h.rings)
		if (old == null || r.active < h.rings[old].active)
			old = mac;

	if (old != null)
		delete h.rings[old];
}

/* book drx/dtx at time now: clear the slots skipped since the last write */
function book(r, now, drx, dtx) {
	for (let name, R in RANGES) {
		const k = R.key, m = int(now / R.step);
		const rx = r[k + 'rx'], tx = r[k + 'tx'];
		let last = r[k + 'last'];

		if (m - last >= R.n)
			last = m - R.n;

		for (let s = last + 1; s <= m; s++) {
			rx[s % R.n] = 0;
			tx[s % R.n] = 0;
		}

		rx[m % R.n] += drx;
		tx[m % R.n] += dtx;
		r[k + 'last'] = max(r[k + 'last'], m);
	}
}

// what to keep over a reboot
export function dump(h) {
	return h.last == null ? null : { v: 1, first: h.first, last: h.last, gaps: h.gaps, rings: h.rings };
};

// into a new history; false: not usable
export function load(h, d) {
	if (d?.v != 1 || type(d.first) != 'int' || type(d.last) != 'int' || type(d.rings) != 'object' || type(d.gaps) != 'array')
		return false;

	for (let mac, r in d.rings) {
		let ok = type(r) == 'object' && type(r.active) == 'int' && length(h.rings) < h.max;

		for (let name, R in RANGES)
			for (let k in [ 'rx', 'tx' ])
				ok = ok && type(r[R.key + k]) == 'array' && length(r[R.key + k]) == R.n &&
				     type(r[R.key + 'since']) == 'int' && type(r[R.key + 'last']) == 'int';

		if (ok)
			h.rings[mac] = r;
	}

	h.first = d.first;
	h.last = d.last;
	h.gaps = d.gaps;
	h.loaded = true;

	return true;
};

// up: seconds since boot (a clock that was set shows as a gap)
export function sample(h, now, rows, up) {
	const seen = {};
	const baseline = (h.last == null);
	const late = baseline ? 0 : now - h.last;

	if (h.loaded ? late > 0 : (up != null && h.up != null && late - (up - h.up) > 90))
		push(h.gaps, [ h.last, now ]);

	while (length(h.gaps) > 32 || (length(h.gaps) && h.gaps[0][1] < now - 90000))
		shift(h.gaps);

	h.loaded = false;
	h.up = up;

	h.first ??= now;

	for (let row in rows) {
		const mac = row?.[0], rx = +row[1], tx = +row[2];

		if (type(mac) != 'string' || mac == UNKNOWN || rx != rx || tx != tx)
			continue;

		seen[mac] = true;

		const p = h.totals[mac];

		if (p == null && length(h.totals) >= h.max_totals)
			continue;

		h.totals[mac] = [ rx, tx ];

		// a new MAC or the first sample only sets the baseline
		if (baseline || p == null)
			continue;

		const drx = rx - p[0], dtx = tx - p[1];

		// counters went back (new accounting period, nlbwmon restart)
		if (drx < 0 || dtx < 0)
			continue;

		let r = h.rings[mac];

		if (!r) {
			if (!drx && !dtx)
				continue;

			if (length(h.rings) >= h.max)
				evict(h);

			r = h.rings[mac] = ring(h.last);
		}

		book(r, now, drx, dtx);

		if (drx || dtx)
			r.active = now;
	}

	// gone from the counters: forget the baseline, keep the ring
	for (let mac in keys(h.totals))
		if (!seen[mac])
			delete h.totals[mac];

	h.last = now;
};

export function query(h, mac, range) {
	const R = RANGES[range];

	if (!R)
		return null;

	const k = R.key;
	const out = { step: R.step, start: null, rx: [], tx: [], span: 0 };

	if (h.last == null)
		return out;

	const end = int(h.last / R.step);
	const first = int(h.first / R.step);
	const r = h.rings[mac];

	out.start = (end - R.n + 1) * R.step;
	out.span = h.last - end * R.step;

	for (let m = end - R.n + 1; m <= end; m++) {
		let rx = null, tx = null;

		if (r && m >= r[k + 'since'] && m <= r[k + 'last']) {
			rx = r[k + 'rx'][m % R.n];
			tx = r[k + 'tx'][m % R.n];
		}
		else if (m > first) {
			// sampled, but no traffic booked for this client
			rx = tx = 0;
		}

		// nobody counted then
		for (let g in h.gaps)
			if (!rx && !tx && m * R.step >= g[0] && (m + 1) * R.step <= g[1])
				rx = tx = null;

		push(out.rx, rx);
		push(out.tx, tx);
	}

	return out;
};

/*
 * Live rates from the same counters: st keeps the last different reading
 * per MAC. rows are [ mac, rx_bytes, tx_bytes, conns ], now in seconds.
 * Returns MAC -> { conns, rx, tx, down, up } with down/up in bit/s from
 * the last two different readings (nlbwmon refreshes every 30 s, so the
 * rates are coarse); null until a MAC has two, 0 when nothing changed for
 * more than 65 s. The only copy of this rule: the UI reads the result.
 */
export function rates(st, now, rows, max_macs) {
	const out = {};

	for (let row in rows) {
		const mac = row?.[0], rx = +row[1], tx = +row[2];

		if (type(mac) != 'string' || rx != rx || tx != tx)
			continue;

		const p = st[mac];

		if (p == null && length(st) >= (max_macs ?? 1024))
			continue;

		const e = { conns: row[3] ?? null, rx: rx, tx: tx, down: null, up: null };

		if (!p || p.rx != rx || p.tx != tx) {
			if (p && now > p.t)
				p.rate = [ max(0, (rx - p.rx) * 8 / (now - p.t)), max(0, (tx - p.tx) * 8 / (now - p.t)) ];

			st[mac] = { t: now, rx: rx, tx: tx, rate: p?.rate };
		}

		const q = st[mac];

		if (q.rate && now - q.t < 65) {
			e.down = q.rate[0];
			e.up = q.rate[1];
		}
		else if (p) {
			e.down = 0;
			e.up = 0;
		}

		out[mac] = e;
	}

	for (let mac in keys(st))
		if (!out[mac])
			delete st[mac];

	return out;
};

/* clients with a ring, most recently active first */
export function active(h) {
	return sort(keys(h.rings), (a, b) => h.rings[b].active - h.rings[a].active);
};

/* rough memory use in bytes: one machine word per slot */
export function size(h) {
	let slots = 0;

	for (let name, R in RANGES)
		slots += 2 * R.n;

	return length(h.rings) * (slots * 8 + 256) + length(h.totals) * 96;
};
