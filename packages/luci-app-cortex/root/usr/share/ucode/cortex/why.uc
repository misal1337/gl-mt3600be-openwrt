// Why a connection was blocked, for Insights > Flows (cortex-apps feeds it;
// tested by ci/apps-test.js): reads what `nft monitor trace` wrote about the
// connections blocked.nft picked. A packet's way ends at the rule or policy
// that dropped it. One whose way ends after the last chain before routing had
// no route (from the LAN: one from outside came before the router had its
// address); about any other nothing is said.
//
// A reason is "table|chain|comment|rule": the comment of the rule (fw4 puts
// the name there), else the rule itself. "route": no route.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

const MAX = 1000;           // per generation, two are kept
const MAX_TEXTS = 200;

export function create() {
	return { by: {}, n: 0, old: {}, texts: [], num: {} };
};

// the reasons of a saved list, in their order
export function known(w, texts) {
	for (let i = 0; i < length(texts) && i < MAX_TEXTS; i++) {
		w.num[texts[i]] = i;
		push(w.texts, texts[i]);
	}
};

function text_of(table, chain, rule) {
	const m = match(rule, / comment "([^"]*)"/);
	const body = m ? '' : substr(replace(replace(rule, / counter packets [0-9]+ bytes [0-9]+/, ''), /[|\n]/g, ' '), 0, 120);

	return table + '|' + chain + '|' + (m ? replace(m[1], /[|\n]/g, ' ') : '') + '|' + body;
}

// the reasons are few: a flow carries the number of its text
function number(w, t) {
	if (w.num[t] == null) {
		if (length(w.texts) >= MAX_TEXTS)
			return null;

		w.num[t] = length(w.texts);
		push(w.texts, t);
	}

	return w.num[t];
}

function put(w, key, n) {
	if (w.n >= MAX) {
		w.old = w.by;
		w.by = {};
		w.n = 0;
	}

	if (w.by[key] == null)
		w.n++;

	w.by[key] = n;
}

// one packet's way: p = { key, any, from, last, jump, drop, own }; cut: the
// last one read, maybe not to its end
function done(w, p, cut) {
	if (!p.key || (!p.drop && (cut || p.last != 'fw4 prerouting policy' || substr(p.key, 0, 2) != 'o ')))
		return;

	const n = number(w, p.drop ?? 'route');

	if (n == null)
		return;

	put(w, p.key, n);

	// the same rule for anybody: it does not look at addresses
	if (p.drop && !p.own)
		put(w, p.any, n);

	// an IPv6 address of a device without a way out has none to anybody
	if (!p.drop && p.from)
		put(w, p.from, n);
}

const PROTO = { tcp: '6', udp: '17', icmp: '1', igmp: '2', gre: '47', esp: '50', ah: '51', 'ipv6-icmp': '58', icmpv6: '58', sctp: '132' };

// text: lines of nft monitor trace. Returns how many packets were read
export function read(w, text) {
	const lines = split(text, '\n'), all = {}, order = [];

	for (let i = 0; i < length(lines); i++) {
		const l = lines[i];
		const m = match(l, /^trace id ([0-9a-f]+) ([a-z0-9]+) ([^ ]+) ([^ ]+) (packet:|rule|unknown rule|policy|verdict) ?(.*)$/);

		if (!m)
			continue;

		let p = all[m[1]];

		if (!p) {
			p = all[m[1]] = {};
			push(order, m[1]);
		}

		p.last = m[3] + ' ' + m[4] + ' ' + m[5];

		if (m[5] == 'packet:') {
			// (the first one: before any address was changed)
			if (p.key)
				continue;

			const a = match(m[6], / ip6? saddr ([0-9a-f.:]+) ip6? daddr ([0-9a-f.:]+) /);
			const s = match(m[6], / (tcp|udp) dport ([0-9]+)/);
			const q = match(m[6], / (ip protocol|ip6 nexthdr) ([a-z0-9-]+)/);
			const lan = match(m[6], /^iif(name)? "br-/);

			if (!a || !(s || q))
				continue;

			const proto = s ? PROTO[s[1]] : PROTO[q[2]] ?? q[2];
			const port = s ? s[2] : '0';

			p.key = lan ? 'o ' + a[1] + ' ' + a[2] + ' ' + proto + ' ' + port : 'i ' + a[2] + ' ' + a[1] + ' ' + proto + ' ' + port;
			p.from = lan && match(a[1], /^[23]/) && match(a[2], /^[23][0-9a-f]*:/) ? 'o ' + a[1] : null;
			p.any = (lan ? 'o ' + a[1] : 'i ' + a[2]) + ' ' + proto + ' ' + port;
		}
		else if (m[5] == 'rule') {
			const v = match(m[6], /^(.*) \(verdict ([a-z]+) ?([^ ]*)\)$/);

			if (!v)
				continue;

			// what a rule before it looked at counts too: a jump for one address
			if (v[2] == 'jump' || v[2] == 'goto')
				p.jump = [ m[3], m[4], v[1], v[3] ];
			else if (v[2] == 'drop') {
				// (fw4 rejects in a chain of its own: the rule that sent it there says why)
				const r = m[4] == 'handle_reject' && p.jump?.[3] == 'handle_reject' ? p.jump : [ m[3], m[4], v[1] ];

				p.drop = text_of(r[0], r[1], r[2]);
				p.own = match(r[2], /(saddr|daddr|@)/) != null;
			}
		}
		else if (m[5] == 'unknown rule') {
			// made after nft monitor started, which then knows only its number. A
			// table of its own says enough (Kill Switch, Parental Controls); about
			// one in fw4 the next trace has to tell
			if (m[3] == 'fw4')
				w.again = true;
			else if (match(m[6], /\(verdict drop\)/)) {
				p.drop = text_of(m[3], m[4], '');
				p.own = true;
			}
		}
		else if (match(m[6], /^drop/))
			p.drop = text_of(m[3], m[4], '');
	}

	for (let i = 0; i < length(order); i++)
		done(w, all[order[i]], i == length(order) - 1);

	return length(order);
};

// the number of the reason for a blocked connection, or null
export function why(w, dir, local, remote, proto, port) {
	const k = dir + ' ' + local + ' ' + remote + ' ' + proto + ' ' + port;
	const a = dir + ' ' + local + ' ' + proto + ' ' + port;

	const f = dir == 'o' && match(remote, /^[23][0-9a-f]*:/) ? 'o ' + local : '';

	return w.by[k] ?? w.old[k] ?? w.by[a] ?? w.old[a] ?? w.by[f] ?? w.old[f];
};
