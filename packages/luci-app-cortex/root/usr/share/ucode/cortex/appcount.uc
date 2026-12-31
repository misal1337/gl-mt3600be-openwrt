// The app counter's logic, without sockets (cortex-apps has those; tested by
// ci/apps-test.js): which app a name belongs to, the addresses in a DNS
// answer, and the traffic per app in hourly sums of the last 24 hours.
//
// Only names in the catalogue are kept, and only as "this address is that
// app". No other name is stored, nothing is written to flash.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

const HOURS = 24;
const MAX_ADDR = 6000;      // addresses remembered
const KEEP = 86400;         // how long after they were last looked up or used

// catalogue: { apps: { id: { name, domains: [] } }, nets: [ [ prefix, id ] ], ports: { "6/3389": id } }
export function create(cat) {
	const suffix = {}, ids = keys(cat.apps);

	for (let i = 0; i < length(ids); i++) {
		const d = cat.apps[ids[i]].domains ?? [];

		for (let j = 0; j < length(d); j++)
			suffix[d[j]] = ids[i];
	}

	return { cat: cat, suffix: suffix, addr: {}, n: 0, hours: {}, since: null, updated: null };
};

// "r3---sn-abc.googlevideo.com" -> "youtube": the longest suffix wins
export function app_of(st, name) {
	let n = rtrim(lc(name), '.');

	while (length(n)) {
		if (st.suffix[n] != null)
			return st.suffix[n];

		const dot = index(n, '.');

		if (dot < 0)
			break;

		n = substr(n, dot + 1);
	}

	return null;
};

function be(p, o) {
	return ord(p, o) * 256 + ord(p, o + 1);
}

// The end of a name in a DNS message (a pointer ends it), null: cut short
function skip_name(p, o) {
	for (let i = 0; i < 128; i++) {
		const l = ord(p, o);

		if (l == null)
			return null;

		if (l == 0)
			return o + 1;

		if (l >= 192)
			return o + 2;

		if (l > 63)
			return null;

		o += 1 + l;
	}

	return null;
}

// { name, ips } of a DNS answer with addresses, else null. The name is the
// one asked for, not the CDN's it leads to.
export function answer(p) {
	if (length(p) < 17 || !(ord(p, 2) & 128) || (ord(p, 3) & 15) || be(p, 4) != 1)
		return null;

	const labels = [];
	let o = 12;

	while (true) {
		const l = ord(p, o);

		if (l == null || l > 63 || length(labels) > 40)
			return null;

		o++;

		if (l == 0)
			break;

		push(labels, substr(p, o, l));
		o += l;
	}

	o += 4;

	const ips = [], an = be(p, 6);

	for (let i = 0; i < an && i < 64; i++) {
		o = skip_name(p, o);

		if (o == null || o + 10 > length(p))
			break;

		const t = be(p, o), len = be(p, o + 8);

		o += 10;

		if (o + len > length(p))
			break;

		if ((t == 1 && len == 4) || (t == 28 && len == 16)) {
			const b = [];

			for (let j = 0; j < len; j++)
				push(b, ord(p, o + j));

			push(ips, arrtoip(b));
		}

		o += len;
	}

	return length(ips) ? { name: join('.', labels), ips: ips } : null;
};

// addresses not looked up or used for a day; when it is still full, all older than an hour
function prune(st, now) {
	const max_age = [ KEEP, 3600, 0 ];

	for (let r = 0; r < 3 && st.n >= MAX_ADDR; r++) {
		const a = keys(st.addr);

		for (let i = 0; i < length(a); i++) {
			if (now - st.addr[a[i]][1] >= max_age[r]) {
				delete st.addr[a[i]];
				st.n--;
			}
		}
	}
}

function remember(st, key, id, now) {
	if (st.addr[key] == null) {
		if (st.n >= MAX_ADDR)
			prune(st, now);

		st.n++;
	}

	st.addr[key] = [ id, now ];
}

// A device asked for a name. An address many sites share (a CDN) is the
// device's own last lookup first, then anybody's; a name outside the
// catalogue only takes back an address that was an app's.
export function learn(st, client, name, ips, now) {
	const id = app_of(st, name);

	for (let i = 0; i < length(ips); i++) {
		const own = client + '|' + ips[i];

		if (id != null) {
			remember(st, own, id, now);
			remember(st, ips[i], id, now);
		}
		else if (st.addr[ips[i]] != null || st.addr[own] != null) {
			remember(st, own, '', now);
		}
	}

	return id;
};

export function classify(st, client, remote, proto, port, now) {
	const own = client + '|' + remote;
	const e = st.addr[own] ?? st.addr[remote];

	if (e != null) {
		e[1] = now;

		if (e[0] != '')
			return e[0];
	}

	const p = st.cat.ports?.[proto + '/' + port];

	if (p != null)
		return p;

	const nets = st.cat.nets ?? [];

	for (let i = 0; i < length(nets); i++)
		if (index(remote, nets[i][0]) == 0)
			return nets[i][1];

	// not an app we know: its protocol and port, named by the page
	return '#' + proto + '/' + port;
};

// One datagram of the traffic monitor, a line per connection: "o" or "i" (who
// opened it), local, remote, protocol, port, the opener's port, bytes in and
// out since it last read it. own: the router's addresses, not counted; each:
// called with the fields and the app
export function count(st, data, now, own, each) {
	const lines = split(data, '\n');
	const h = now - now % 3600;
	let seen = 0;

	if (st.hours[h] == null) {
		const old = keys(st.hours);

		for (let i = 0; i < length(old); i++)
			if (+old[i] <= h - HOURS * 3600)
				delete st.hours[old[i]];

		st.hours[h] = {};
	}

	const sums = st.hours[h];

	for (let i = 0; i < length(lines); i++) {
		const w = split(lines[i], ' ');

		if (length(w) != 8 || own?.[w[1]] || own?.[w[2]])
			continue;

		const id = classify(st, w[1], w[2], w[3], w[4], now);
		const s = sums[id] ?? (sums[id] = [ 0, 0 ]);

		s[0] += +w[6];
		s[1] += +w[7];
		seen++;

		if (each)
			each(w, id);
	}

	if (seen) {
		st.since = st.since ?? now;
		st.updated = now;
	}

	return seen;
};

export function status(st, now) {
	const h = keys(st.hours), by = {}, out = [];
	const from = now - now % 3600 - (HOURS - 1) * 3600;

	for (let i = 0; i < length(h); i++) {
		if (+h[i] < from)
			continue;

		const a = keys(st.hours[h[i]]);

		for (let j = 0; j < length(a); j++) {
			const s = st.hours[h[i]][a[j]], t = by[a[j]] ?? (by[a[j]] = [ 0, 0 ]);

			t[0] += s[0];
			t[1] += s[1];
		}
	}

	const ids = keys(by);

	for (let i = 0; i < length(ids); i++)
		push(out, { id: ids[i], name: st.cat.apps[ids[i]]?.name, rx: by[ids[i]][0], tx: by[ids[i]][1] });

	return { since: st.since == null ? null : max(st.since, from), updated: st.updated, apps: out };
};
