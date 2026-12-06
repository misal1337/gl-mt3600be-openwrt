// Passive DHCPv4 parsing (RFC 2131/2132): what a client says about itself
// in DISCOVER/REQUEST/INFORM, and which address a server hands out.
'use strict';

import { u8, u16, ip4, mac, clean } from 'cortex.clientid.wire';
import { read_name } from 'cortex.clientid.dns';

export const MSG = [ null, 'discover', 'offer', 'request', 'decline', 'ack', 'nak', 'release', 'inform' ];

function hex(s) {
	let out = '';

	for (let i = 0; i < length(s); i++)
		out += sprintf('%02x', ord(s, i));

	return out;
}

// Option 77 is a list of length-prefixed user classes (RFC 3004); older
// clients put a plain string there instead.
function user_class(v) {
	const out = [];
	let off = 0;

	while (off < length(v)) {
		const l = ord(v, off);

		if (!l || off + 1 + l > length(v))
			return [ clean(v, 64) ];

		push(out, clean(substr(v, off + 1, l), 64));
		off += 1 + l;
	}

	return out;
}

// Option 81: flags, two obsolete rcodes, then the name, DNS-encoded when
// the E flag is set (RFC 4702).
function client_fqdn(v) {
	if (length(v) < 4)
		return null;

	const flags = ord(v, 0);
	let name = substr(v, 3);

	if (flags & 0x04) {
		const n = read_name(name, 0);

		name = n ? join('.', n[0]) : null;
	}

	return clean(name, 253);
}

// Parse a BOOTP/DHCP payload (the UDP data). Returns null for anything that
// is not Ethernet DHCP.
export function parse(p) {
	if (type(p) != 'string' || length(p) < 240)
		return null;

	const op = u8(p, 0);

	if ((op != 1 && op != 2) || u8(p, 1) != 1 || u8(p, 2) != 6)
		return null;

	if (u16(p, 236) != 0x6382 || u16(p, 238) != 0x5363)
		return null;

	const r = {
		op: (op == 1) ? 'request' : 'reply',
		xid: sprintf('%04x%04x', u16(p, 4), u16(p, 6)),
		ciaddr: ip4(p, 12),
		yiaddr: ip4(p, 16),
		chaddr: mac(p, 28),
		type: null
	};
	const opts = {};
	let off = 240;

	while (off < length(p)) {
		const code = ord(p, off);

		if (code == 255)
			break;

		if (code == 0) {
			off++;
			continue;
		}

		const len = ord(p, off + 1);

		if (len == null || off + 2 + len > length(p))
			break;

		// repeated options are concatenated (RFC 3396)
		opts[code] = (opts[code] ?? '') + substr(p, off + 2, len);
		off += 2 + len;
	}

	if (length(opts[53]) == 1)
		r.type = MSG[ord(opts[53], 0)] ?? sprintf('type%d', ord(opts[53], 0));

	if (opts[12] != null)
		r.hostname = clean(opts[12], 63);

	if (opts[60] != null)
		r.vendor_class = clean(opts[60], 128);

	if (opts[55] != null) {
		r.prl = [];

		for (let i = 0; i < length(opts[55]); i++)
			push(r.prl, ord(opts[55], i));
	}

	if (opts[61] != null)
		r.client_id = hex(opts[61]);

	if (opts[77] != null)
		r.user_class = user_class(opts[77]);

	if (opts[81] != null)
		r.fqdn = client_fqdn(opts[81]);

	if (length(opts[50]) == 4)
		r.requested_ip = ip4(opts[50], 0);

	if (length(opts[54]) == 4)
		r.server_id = ip4(opts[54], 0);

	if (length(opts[57]) == 2)
		r.max_size = u16(opts[57], 0);

	return r;
};

// The client's own address, as far as this message tells.
export function client_ip(r) {
	if (r?.op == 'reply' && (r.type == 'ack' || r.type == 'offer') && r.yiaddr != '0.0.0.0')
		return (r.type == 'ack') ? r.yiaddr : null;

	if (r?.op == 'request' && r.ciaddr != '0.0.0.0')
		return r.ciaddr;

	return null;
};
