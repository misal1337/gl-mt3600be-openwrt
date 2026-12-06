// DNS / mDNS wire format (RFC 1035, RFC 6762/6763) and NetBIOS node status
// (RFC 1002), just enough for client identification: build PTR/ANY
// questions, parse answers into plain objects.
'use strict';

import { u8, u16, u32, ip4, mac, be16, clean } from 'cortex.clientid.wire';

export const T_A = 1, T_PTR = 12, T_HINFO = 13, T_TXT = 16, T_AAAA = 28, T_SRV = 33, T_ANY = 255;
const T_NBSTAT = 33;
const MAX_RR = 96;

// Read a (possibly compressed) name at off. Returns [ labels, next_off ].
export function read_name(pkt, off) {
	const len = length(pkt);
	const labels = [];
	let next = null, jumps = 0, total = 0;

	while (true) {
		const l = ord(pkt, off);

		if (l == null)
			return null;

		if (l == 0) {
			off++;
			break;
		}

		if ((l & 0xc0) == 0xc0) {
			const l2 = ord(pkt, off + 1);

			if (l2 == null || ++jumps > 24)
				return null;

			next ??= off + 2;
			off = ((l & 0x3f) << 8) | l2;
			continue;
		}

		if ((l & 0xc0) || off + 1 + l > len)
			return null;

		push(labels, substr(pkt, off + 1, l));
		total += l + 1;

		if (total > 255)
			return null;

		off += 1 + l;
	}

	return [ labels, next ?? off ];
};

// Lower-case dotted form, used as a lookup key.
export function key(labels) {
	return lc(join('.', labels));
};

function txt_strings(pkt, off, end) {
	const out = [];

	while (off < end && length(out) < 32) {
		const l = ord(pkt, off);

		if (l == null || off + 1 + l > end)
			break;

		if (l)
			push(out, substr(pkt, off + 1, l));

		off += 1 + l;
	}

	return out;
};

function rdata(pkt, type, off, rdlen) {
	switch (type) {
	case T_A:
		return (rdlen == 4) ? ip4(pkt, off) : null;

	case T_PTR: {
		const n = read_name(pkt, off);

		return n ? n[0] : null;
	}

	case T_SRV: {
		const n = (rdlen >= 7) ? read_name(pkt, off + 6) : null;

		return n ? { priority: u16(pkt, off), weight: u16(pkt, off + 2), port: u16(pkt, off + 4), target: n[0] } : null;
	}

	case T_TXT:
		return txt_strings(pkt, off, off + rdlen);

	case T_HINFO:
		return txt_strings(pkt, off, off + rdlen);
	}

	return null;
}

// Parse a DNS message. Answer, authority and additional records end up in
// one list (each with its section); unknown record types are skipped.
export function parse(pkt) {
	if (type(pkt) != 'string' || length(pkt) < 12)
		return null;

	const flags = u16(pkt, 2);
	const counts = [ u16(pkt, 4), u16(pkt, 6), u16(pkt, 8), u16(pkt, 10) ];
	const msg = {
		id: u16(pkt, 0),
		qr: !!(flags & 0x8000),
		opcode: (flags >> 11) & 15,
		rcode: flags & 15,
		questions: [],
		records: []
	};
	let off = 12;

	if (msg.opcode != 0 || counts[0] > 64)
		return null;

	for (let i = 0; i < counts[0]; i++) {
		const n = read_name(pkt, off);

		if (!n || length(pkt) < n[1] + 4)
			return null;

		const cls = u16(pkt, n[1] + 2);

		push(msg.questions, { labels: n[0], type: u16(pkt, n[1]), unicast: !!(cls & 0x8000) });
		off = n[1] + 4;
	}

	const sections = [ 'answer', 'authority', 'additional' ];

	for (let s = 0; s < 3; s++) {
		for (let i = 0; i < counts[s + 1]; i++) {
			const n = read_name(pkt, off);

			if (!n || length(pkt) < n[1] + 10)
				return msg;

			const t = u16(pkt, n[1]);
			const cls = u16(pkt, n[1] + 2);
			const rdlen = u16(pkt, n[1] + 8);
			const doff = n[1] + 10;

			if (doff + rdlen > length(pkt))
				return msg;

			off = doff + rdlen;

			if (t != T_A && t != T_PTR && t != T_SRV && t != T_TXT && t != T_HINFO)
				continue;

			const d = rdata(pkt, t, doff, rdlen);

			if (d == null)
				continue;

			push(msg.records, {
				section: sections[s],
				labels: n[0],
				type: t,
				flush: !!(cls & 0x8000),
				ttl: u32(pkt, n[1] + 4),
				data: d
			});

			if (length(msg.records) >= MAX_RR)
				return msg;
		}
	}

	return msg;
};

export function encode_name(name) {
	let out = '';

	for (let l in split(name, '.')) {
		if (!length(l))
			continue;

		if (length(l) > 63)
			return null;

		out += chr(length(l)) + l;
	}

	return out + chr(0);
};

export function encode_labels(labels) {
	let out = '';

	for (let l in labels) {
		if (!length(l) || length(l) > 63)
			return null;

		out += chr(length(l)) + l;
	}

	return out + chr(0);
};

// questions: [ [ name, type, unicast_response ], ... ]; a name is a dotted
// string or an array of labels (instance labels may contain dots).
export function query(id, questions, flags) {
	let out = be16(id) + be16(flags ?? 0) + be16(length(questions)) + be16(0) + be16(0) + be16(0);

	for (let q in questions)
		out += ((type(q[0]) == 'array') ? encode_labels(q[0]) : encode_name(q[0])) +
			be16(q[1]) + be16(q[2] ? 0x8001 : 0x0001);

	return out;
};

export function reverse_name(addr) {
	const p = match(addr ?? '', /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

	return p ? sprintf('%s.%s.%s.%s.in-addr.arpa', p[4], p[3], p[2], p[1]) : null;
};

export function reverse_addr(labels) {
	if (length(labels) != 6 || lc(labels[4]) != 'in-addr' || lc(labels[5]) != 'arpa')
		return null;

	for (let i = 0; i < 4; i++)
		if (!match(labels[i], /^\d{1,3}$/) || +labels[i] > 255)
			return null;

	return sprintf('%d.%d.%d.%d', +labels[3], +labels[2], +labels[1], +labels[0]);
};

// Recursive PTR lookup for addr, sent to a unicast DNS server.
export function ptr_query(id, addr) {
	return query(id, [ [ reverse_name(addr), T_PTR, false ] ], 0x0100);
};

// First PTR answer of a unicast DNS reply, as a dotted name.
export function ptr_answer(msg) {
	if (!msg?.qr || msg.rcode != 0)
		return null;

	for (let rr in msg.records)
		if (rr.section == 'answer' && rr.type == T_PTR)
			return clean(join('.', rr.data), 253);

	return null;
};

// NetBIOS node status request for the wildcard name "*".
export function nbstat_query(id) {
	return be16(id) + be16(0) + be16(1) + be16(0) + be16(0) + be16(0) +
		chr(32) + 'CK' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' + chr(0) +
		be16(T_NBSTAT) + be16(1);
};

// Node status response: { names: [ { name, suffix, group } ], mac }
export function parse_nbstat(pkt) {
	if (type(pkt) != 'string' || length(pkt) < 57)
		return null;

	const flags = u16(pkt, 2);

	if (!(flags & 0x8000) || (flags & 15) || u16(pkt, 6) < 1)
		return null;

	const n = read_name(pkt, 12);

	if (!n || u16(pkt, n[1]) != T_NBSTAT)
		return null;

	const rdlen = u16(pkt, n[1] + 8);
	let off = n[1] + 10;
	const end = off + rdlen;
	const count = u8(pkt, off);

	if (count == null || end > length(pkt) || off + 1 + count * 18 > end)
		return null;

	const out = { names: [], mac: null };

	off++;

	for (let i = 0; i < count; i++, off += 18) {
		const nm = clean(rtrim(substr(pkt, off, 15)), 15);
		const nf = u16(pkt, off + 16);

		if (nm)
			push(out.names, { name: nm, suffix: u8(pkt, off + 15), group: !!(nf & 0x8000) });
	}

	if (off + 6 <= end) {
		const m = mac(pkt, off);

		if (m != '00:00:00:00:00:00')
			out.mac = m;
	}

	return out;
};

// The workstation name (suffix 0x00, unique) and the workgroup.
export function nbstat_names(st) {
	let host = null, group = null;

	for (let e in st?.names ?? []) {
		if (e.suffix == 0 && !e.group && !host)
			host = e.name;
		else if (e.suffix == 0 && e.group && !group)
			group = e.name;
	}

	return { host, group };
};
