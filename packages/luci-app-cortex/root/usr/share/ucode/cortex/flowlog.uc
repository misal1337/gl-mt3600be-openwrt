// The connections of the devices, for Insights > Flows (cortex-apps feeds it;
// tested by ci/apps-test.js). Only while it is turned on, only in memory: the
// newest CHUNKS * CHUNK finished ones (with 1 GB of memory twice as many) and those still open.
//
// A line: "last first dir local remote proto port from in out app name via why", dir
// "o" (a device opened it) or "i" (somebody on the Internet did), app as in
// cortex.appcount, name "-" when the device did not ask the router for one;
// via: the interface it left or came by, why: the number of the reason it was
// blocked for (cortex.why), "-" when not known.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

export const CHUNK = 500;
export const CHUNKS = 100;

// an answer over ubus has at most 1 MB: so much of it for the open ones
const BYTES = 350000;
const BYTES_BLOCKED = 250000;
const MAX_NAME = 100;

const IDLE = 180;           // no traffic for so long: finished
const MAX_OPEN = 8000;
const MAX_NAMES = 4000;     // per generation, two are kept
const MAX_VIAS = 4000;      // the same

// max: how many full chunks are kept (fewer than CHUNKS: the list of the blocked ones)
export function create(max) {
	return { max: max ?? CHUNKS, bytes: (max ?? CHUNKS) < CHUNKS ? BYTES_BLOCKED : BYTES, open: {}, n: 0, cur: [], from: null, chunks: [], seq: 0, names: {}, nn: 0, old: {}, vias: {}, nv: 0, vold: {} };
};

// what a device asked for: its own lookup first, then anybody's
export function learn(fl, client, name, ips) {
	if (length(name) > 253 || !match(name, /^[A-Za-z0-9_.-]+$/))
		return;

	if (length(name) > MAX_NAME)
		name = substr(name, length(name) - MAX_NAME);

	if (fl.nn >= MAX_NAMES) {
		fl.old = fl.names;
		fl.names = {};
		fl.nn = 0;
	}

	for (let i = 0; i < length(ips); i++) {
		const k = [ client + '|' + ips[i], ips[i] ];

		for (let j = 0; j < 2; j++) {
			if (fl.names[k[j]] == null)
				fl.nn++;

			fl.names[k[j]] = lc(name);
		}
	}
};

function name_of(fl, client, ip) {
	const own = client + '|' + ip;

	return fl.names[own] ?? fl.old[own] ?? fl.names[ip] ?? fl.old[ip] ?? '-';
}

// the interface of a new connection: "o local remote proto port", or "i
// remote" (what was opened from outside goes back the way it came)
export function via(fl, key, dev) {
	if (fl.nv >= MAX_VIAS) {
		fl.vold = fl.vias;
		fl.vias = {};
		fl.nv = 0;
	}

	if (fl.vias[key] == null)
		fl.nv++;

	fl.vias[key] = dev;
};

function via_of(fl, w) {
	const k = w[0] == 'o' ? w[0] + ' ' + w[1] + ' ' + w[2] + ' ' + w[3] + ' ' + w[4] : 'i ' + w[2];

	return fl.vias[k] ?? fl.vold[k] ?? '-';
}

function line(fl, key, f) {
	// (the kernel's note is read after the first bytes were counted)
	if (f[6] == '-')
		f[6] = via_of(fl, split(key, ' '));

	return f[1] + ' ' + f[0] + ' ' + key + ' ' + f[2] + ' ' + f[3] + ' ' + f[4] + ' ' + f[5] + ' ' + f[6] + ' ' + f[7];
}

function finish(fl, key) {
	const f = fl.open[key];

	push(fl.cur, line(fl, key, f));
	fl.from = fl.from == null ? f[1] : min(fl.from, f[1]);
	delete fl.open[key];
	fl.n--;

	if (length(fl.cur) >= CHUNK) {
		push(fl.chunks, { seq: fl.seq++, from: fl.from, n: length(fl.cur), text: join('\n', fl.cur) });
		fl.cur = [];
		fl.from = null;

		if (length(fl.chunks) > fl.max)
			shift(fl.chunks);
	}
}

// reasons that became known later: fn(dir, local, remote, proto, port)
export function explain(fl, fn) {
	const k = keys(fl.open);

	for (let i = 0; i < length(k); i++)
		if (fl.open[k[i]][7] == '-') {
			const w = split(k[i], ' ');

			fl.open[k[i]][7] = fn(w[0], w[1], w[2], w[3], w[4]) ?? '-';
		}
};

// those without traffic for `idle` seconds are finished
export function sweep(fl, now, idle) {
	const k = keys(fl.open), limit = idle ?? IDLE;

	for (let i = 0; i < length(k); i++)
		if (now - fl.open[k[i]][1] >= limit)
			finish(fl, k[i]);
};

// w: the fields of the traffic monitor's line (cortex.appcount)
// why: the number of a reason, for a blocked one. Returns the bytes received so far
export function add(fl, w, app, now, why) {
	const key = w[0] + ' ' + w[1] + ' ' + w[2] + ' ' + w[3] + ' ' + w[4] + ' ' + w[5];
	let f = fl.open[key];

	if (f == null) {
		for (let idle = 60; fl.n >= MAX_OPEN && idle >= 0; idle -= 30)
			sweep(fl, now, idle);

		f = fl.open[key] = [ now, now, 0, 0, app, name_of(fl, w[1], w[2]), '-', '-' ];
		fl.n++;
	}

	f[1] = now;
	f[2] += +w[6];
	f[3] += +w[7];

	if (why != null)
		f[7] = why;

	return f[2];
};

// what a page needs to know: the finished ones by chunk (an unchanged chunk
// is fetched once), the newest and the open ones as text
export function overview(fl) {
	const c = [], back = [], o = [], k = keys(fl.open);
	let size = 0;

	for (let i = 0; i < length(fl.chunks); i++)
		push(c, [ fl.chunks[i].seq, fl.chunks[i].from, fl.chunks[i].n ]);

	// the newest
	for (let i = length(k) - 1; i >= 0 && size < fl.bytes; i--) {
		const l = line(fl, k[i], fl.open[k[i]]);

		push(back, l);
		size += length(l) + 2;
	}

	for (let i = length(back) - 1; i >= 0; i--)
		push(o, back[i]);

	return { max: CHUNK * fl.max, chunks: c, cur: join('\n', fl.cur), open: join('\n', o) };
};

export function chunk(fl, seq) {
	for (let i = 0; i < length(fl.chunks); i++)
		if (fl.chunks[i].seq == seq)
			return { text: fl.chunks[i].text };

	return { text: null };
};
