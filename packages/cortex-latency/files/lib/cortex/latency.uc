// cortex.latency: internet latency to a few well-known hosts (UniFi's
// "Internet" latency strip: Google, Microsoft, Cloudflare by default).
//
// Each probe cycle resolves a target once (DNS time is not counted), then
// sends ICMP echoes; a target that answers none (microsoft.com drops ICMP)
// is measured by the TCP handshake time to port 443 instead (SYN out to
// SYN-ACK in, as seen by a non-blocking connect). The method used is
// reported per cycle.
//
// Favicons are fetched by the router (curl, HTTPS only, small limits),
// recognised by their magic bytes (PNG, ICO, GIF, JPEG, WebP; never SVG:
// served from the router's origin it could run script) and handed to the UI
// as data: URIs over rpcd, so the browser never talks to third parties.
//
// Everything here needs only the fs and socket modules, so the helpers are
// unit-tested on the build host (tests/).
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as socket from 'socket';

export const MAX_TARGETS = 6;
export const MAX_SHOWN = 3;		/* targets shown (measured) at once: the dashboard's row has three */
export const INTERVALS = [ 30, 60, 120, 300 ];
export const METHODS = [ 'auto', 'icmp', 'tcp' ];
export const TCP_PORT = 443;
export const HIST_KEEP = 1440;		/* one day at one-minute cycles */
export const SPARK = 60;		/* status sparkline: the last hour */
export const ICON_MAX = 102400;		/* bytes */
export const PAGE_SCAN = 262144;	/* bytes of HTML read (the start of the page) */

export const DEFAULTS = [
	{ id: 'google', name: 'Google', host: 'google.com', enabled: true, method: 'auto' },
	{ id: 'microsoft', name: 'Microsoft', host: 'microsoft.com', enabled: true, method: 'auto' },
	{ id: 'cloudflare', name: 'Cloudflare', host: 'cloudflare.com', enabled: true, method: 'auto' }
];

/* monotonic milliseconds (float) */
export function now() {
	const c = clock(true);

	return c[0] * 1000.0 + c[1] / 1000000.0;
};

export function round1(v) {
	return v == null ? null : int(v * 10 + (v < 0 ? -0.5 : 0.5)) / 10.0;
};

/* ---------------------------------------------------------------------
 * validation
 *
 * ucode regexes are POSIX with REG_NEWLINE: ^ and $ also match at a line
 * break, and matching stops at a NUL byte. So every validator first checks
 * the bytes one by one, and only then uses a regex for the structure.
 * ------------------------------------------------------------------ */

/* every byte of s is in one of the [lo, hi] ranges */
function bytes_in(s, ranges) {
	for (let i = 0; i < length(s); i++) {
		const c = ord(s, i);
		let hit = false;

		for (let r in ranges)
			if (c >= r[0] && c <= r[1]) {
				hit = true;
				break;
			}

		if (!hit)
			return false;
	}

	return true;
}

/* a-z 0-9 . : - */
const HOST_BYTES = [ [ 0x61, 0x7a ], [ 0x30, 0x3a ], [ 0x2d, 0x2e ] ];
/* a-z 0-9 _ */
const ID_BYTES = [ [ 0x61, 0x7a ], [ 0x30, 0x39 ], [ 0x5f, 0x5f ] ];
/* printable ASCII without space */
const URL_BYTES = [ [ 0x21, 0x7e ] ];

/*
 * A hostname, IPv4 or IPv6 address, normalised (lower case, no trailing
 * dot), or null. Nothing else gets through: no scheme, path, port, user
 * info, brackets, spaces or shell metacharacters.
 */
export function valid_host(h) {
	if (type(h) != 'string')
		return null;

	h = lc(trim(h));

	if (substr(h, -1) == '.' && length(h) > 1)
		h = substr(h, 0, -1);

	if (length(h) < 1 || length(h) > 253 || !bytes_in(h, HOST_BYTES))
		return null;

	/* IPv4: four decimal octets, no leading zeros (no octal ambiguity) */
	if (match(h, /^[0-9.]+$/)) {
		const o = split(h, '.');

		if (length(o) != 4)
			return null;

		for (let x in o)
			if (!match(x, /^(0|[1-9][0-9]{0,2})$/) || +x > 255)
				return null;

		return h;
	}

	/* IPv6: hex digits, colons, optional embedded IPv4; no zone, no brackets */
	if (index(h, ':') >= 0) {
		if (!match(h, /^[0-9a-f:.]+$/) || length(h) > 45)
			return null;

		const a = iptoarr(h);

		return (a && length(a) == 16) ? arrtoip(a) : null;
	}

	/* hostname: LDH labels, at least two, top label not numeric */
	const labels = split(h, '.');

	if (length(labels) < 2)
		return null;

	for (let l in labels)
		if (!match(l, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/))
			return null;

	if (match(labels[length(labels) - 1], /^[0-9]+$/))
		return null;

	return h;
};

export function is_ip(h) {
	return iptoarr(h ?? '') != null;
};

/* display name: 1-32 characters, no control characters */
export function valid_name(n) {
	if (type(n) != 'string')
		return null;

	n = trim(n);

	/* no control characters (C0, DEL) and no angle brackets */
	if (!length(n) || length(n) > 64 || !bytes_in(n, [ [ 0x20, 0x3b ], [ 0x3d, 0x3d ], [ 0x3f, 0x7e ], [ 0x80, 0xff ] ]))
		return null;

	/* at most 32 characters (UTF-8 aware) */
	const chars = length(match(n, /[\x01-\x7f]|[\xc0-\xff][\x80-\xbf]*/g) ?? []);

	return chars >= 1 && chars <= 32 ? n : null;
};

export function valid_id(id) {
	return type(id) == 'string' && bytes_in(id, ID_BYTES) && match(id, /^[a-z][a-z0-9_]{0,15}$/) ? id : null;
};

/* a new section id for a host: "cloudflare" for cloudflare.com, unique */
export function make_id(host, taken) {
	let base = is_ip(host) ? 'ip' : replace(lc(split(replace(host, /^www\./, ''), '.')[0]), /[^a-z0-9]/g, '');

	if (!match(base, /^[a-z]/))
		base = `t${base}`;

	base = substr(base, 0, 12);

	if (!(base in taken))
		return base;

	for (let i = 2; ; i++)
		if (!(`${base}${i}` in taken))
			return `${base}${i}`;
};

function truthy(v) {
	return v === true || v == 1 || v == '1' || v == 'true' || v == 'on' || v == 'yes';
}

/*
 * Validated target list: [{ id?, name, host, enabled?, method? }] ->
 * { targets: [{ id, name, host, enabled, method }] } or
 * { error, index, field, message }. Ids are kept when valid and unique,
 * else made from the host.
 */
export function check_targets(list) {
	if (type(list) != 'array')
		return { error: 'targets', index: null, field: null, message: 'targets must be a list' };

	if (length(list) > MAX_TARGETS)
		return { error: 'targets', index: null, field: null, message: `at most ${MAX_TARGETS} targets` };

	const out = [], hosts = {}, ids = {};

	for (let i = 0; i < length(list); i++) {
		const t = list[i];

		if (type(t) != 'object')
			return { error: 'targets', index: i, field: null, message: 'each target must be an object' };

		const name = valid_name(t.name);
		const host = valid_host(t.host);
		const method = t.method ?? 'auto';

		if (!name)
			return { error: 'name', index: i, field: 'name', message: 'Enter a name of 1 to 32 characters.' };

		if (!host)
			return { error: 'host', index: i, field: 'host', message: 'Enter a hostname, IPv4 or IPv6 address (no URL, port or path).' };

		if (hosts[host])
			return { error: 'host', index: i, field: 'host', message: 'This address is already in the list.' };

		if (!(method in METHODS))
			return { error: 'method', index: i, field: 'method', message: 'method must be auto, icmp or tcp' };

		hosts[host] = true;
		push(out, { id: valid_id(t.id), name, host, enabled: t.enabled == null ? true : truthy(t.enabled), method });
	}

	if (length(filter(out, (t) => t.enabled)) > MAX_SHOWN) {
		let n = 0, at = 0;

		for (let i = 0; i < length(out); i++)
			if (out[i].enabled && ++n > MAX_SHOWN) { at = i; break; }

		return { error: 'enabled', index: at, field: 'enabled', message: `Show at most ${MAX_SHOWN} targets.` };
	}

	/* keep given ids (first one wins), then make new ones */
	for (let t in out)
		if (t.id && !ids[t.id]) ids[t.id] = true; else t.id = null;

	for (let t in out)
		if (!t.id) {
			t.id = make_id(t.host, ids);
			ids[t.id] = true;
		}

	return { targets: out };
};

export function check_interval(v) {
	v = +v;

	return v in INTERVALS ? v : null;
};

/* ---------------------------------------------------------------------
 * statistics
 * ------------------------------------------------------------------ */

/*
 * One probe cycle: round trips in ms (null = lost) -> record
 * { t, avg, min, max, jit, sent, lost, m }. jit is the mean absolute
 * difference between consecutive answered probes (RFC 3550 style, not
 * smoothed), null with fewer than two answers.
 */
export function cycle(rtts, method, t) {
	const ok = filter(rtts, (v) => v != null);
	const n = length(ok);
	let sum = 0, j = 0;

	for (let i = 0; i < n; i++) {
		sum += ok[i];

		if (i)
			j += ok[i] > ok[i - 1] ? ok[i] - ok[i - 1] : ok[i - 1] - ok[i];
	}

	return {
		t: t ?? time(),
		avg: n ? round1(sum / n) : null,
		min: n ? round1(min(...ok)) : null,
		max: n ? round1(max(...ok)) : null,
		jit: n > 1 ? round1(j / (n - 1.0)) : null,
		sent: length(rtts),
		lost: length(rtts) - n,
		m: method
	};
};

/*
 * Statistics over a list of cycle records (oldest first):
 * current (newest answered average, null if the newest cycle got nothing),
 * avg (weighted by answers), min, max, jitter (mean of the per-cycle jitter
 * weighted by its intervals, plus the cycle-to-cycle changes of the
 * average), loss (percent of probes), samples.
 */
export function stats(recs) {
	let sent = 0, lost = 0, sum = 0, n = 0, lo = null, hi = null, jsum = 0, jn = 0, prev = null;

	for (let r in recs) {
		sent += r.sent ?? 0;
		lost += r.lost ?? 0;

		const ok = (r.sent ?? 0) - (r.lost ?? 0);

		if (r.avg == null || ok <= 0) {
			continue;
		}

		sum += r.avg * ok;
		n += ok;
		lo = (lo == null || r.min < lo) ? r.min : lo;
		hi = (hi == null || r.max > hi) ? r.max : hi;

		if (r.jit != null && ok > 1) {
			jsum += r.jit * (ok - 1);
			jn += ok - 1;
		}

		if (prev != null) {
			jsum += r.avg > prev ? r.avg - prev : prev - r.avg;
			jn++;
		}

		prev = r.avg;
	}

	const last = length(recs) ? recs[length(recs) - 1] : null;

	return {
		current: last?.avg,
		avg: n ? round1(sum / n) : null,
		min: lo,
		max: hi,
		jitter: jn ? round1(jsum / jn) : null,
		loss: sent ? round1(lost * 100.0 / sent) : null,
		samples: length(recs)
	};
};

/* ---------------------------------------------------------------------
 * history: one text line per cycle, "t avg min max jit sent lost m"
 * ("-" for none; m: i = ICMP, t = TCP, - = nothing answered)
 * ------------------------------------------------------------------ */

const MCODE = { icmp: 'i', tcp: 't' };
const MNAME = { i: 'icmp', t: 'tcp' };

function num(v) {
	return v == null ? '-' : sprintf('%.1f', v);
}

export function fmt_line(r) {
	return sprintf('%d %s %s %s %s %d %d %s', r.t, num(r.avg), num(r.min), num(r.max), num(r.jit), r.sent, r.lost, MCODE[r.m] ?? '-');
};

export function parse_line(l) {
	const f = split(trim(l ?? ''), ' ');

	if (length(f) != 8 || !match(f[0], /^[0-9]+$/))
		return null;

	const v = (x) => x == '-' ? null : +x;

	return { t: +f[0], avg: v(f[1]), min: v(f[2]), max: v(f[3]), jit: v(f[4]), sent: +f[5], lost: +f[6], m: MNAME[f[7]] };
};

/* history file: first line "# <host>", then records; returns [] when the host differs */
export function hist_read(path, host, since) {
	const text = fs.readfile(path);
	const out = [];

	if (!text)
		return out;

	const lines = split(text, '\n');

	if (host != null && lines[0] != `# ${host}`)
		return out;

	for (let l in lines) {
		if (substr(l, 0, 1) == '#' || l == '')
			continue;

		const r = parse_line(l);

		if (r && (since == null || r.t >= since))
			push(out, r);
	}

	return out;
};

export function hist_write(path, host, recs) {
	const tmp = `${path}.tmp`;

	if (!fs.writefile(tmp, `# ${host}\n` + join('', map(recs, (r) => fmt_line(r) + '\n'))))
		return false;

	return fs.rename(tmp, path);
};

export function hist_append(path, rec) {
	const f = fs.open(path, 'a');

	if (!f)
		return false;

	f.write(fmt_line(rec) + '\n');
	f.close();

	return true;
};

/*
 * Points for a chart: records -> [[t, avg, min, max, loss%]...], merged into
 * buckets of `step` seconds (0: one point per record), oldest first.
 */
export function series(recs, step) {
	if (!step) {
		return map(recs, (r) => [ r.t, r.avg, r.min, r.max, r.sent ? round1(r.lost * 100.0 / r.sent) : null ]);
	}

	const out = [];
	let cur = null, group = [];

	function flush() {
		if (!length(group)) return;

		const s = stats(group);

		push(out, [ cur, s.avg, s.min, s.max, s.loss ]);
		group = [];
	}

	for (let r in recs) {
		const b = r.t - r.t % step;

		if (b !== cur) {
			flush();
			cur = b;
		}

		push(group, r);
	}

	flush();

	return out;
};

/* ---------------------------------------------------------------------
 * DNS
 * ------------------------------------------------------------------ */

/*
 * Resolve a host to one address: an IP literal as is, else the first IPv4
 * address (the default route here is IPv4), else the first IPv6 one.
 * Returns { address, family } or null.
 */
export function resolve(host, v6ok) {
	if (is_ip(host))
		return { address: host, family: index(host, ':') >= 0 ? 6 : 4 };

	const ai = socket.addrinfo(host, null, { socktype: socket.SOCK_STREAM });
	let v6 = null;

	for (let a in (ai ?? [])) {
		if (a.family == socket.AF_INET)
			return { address: a.addr.address, family: 4 };

		if (a.family == socket.AF_INET6 && !v6)
			v6 = { address: a.addr.address, family: 6 };
	}

	return v6ok === false ? null : v6;
};

/* ---------------------------------------------------------------------
 * ICMP echo
 * ------------------------------------------------------------------ */

export function checksum(s) {
	let sum = 0;
	const n = length(s);

	for (let i = 0; i + 1 < n; i += 2)
		sum += (ord(s, i) << 8) | ord(s, i + 1);

	if (n % 2)
		sum += ord(s, n - 1) << 8;

	while (sum > 0xffff)
		sum = (sum & 0xffff) + (sum >> 16);

	return ~sum & 0xffff;
};

/* echo request: type 8 (IPv4) or 128 (IPv6), id, seq, 16-byte payload */
export function echo_packet(v6, id, seq) {
	const body = chr(id >> 8, id & 255, seq >> 8, seq & 255) + 'cortex-latency\0\0';
	const head = chr(v6 ? 128 : 8, 0);

	/* ICMPv6: the kernel fills in the checksum (it covers a pseudo header) */
	const ck = v6 ? 0 : checksum(head + chr(0, 0) + body);

	return head + chr(ck >> 8, ck & 255) + body;
};

/*
 * An echo reply: { id, seq } or null. raw: a raw IPv4 socket hands over the
 * IP header too.
 */
export function parse_reply(pkt, v6, raw) {
	let off = 0;

	if (pkt == null)
		return null;

	if (raw && !v6) {
		if (length(pkt) < 20 || (ord(pkt, 0) >> 4) != 4)
			return null;

		off = (ord(pkt, 0) & 15) * 4;
	}

	if (length(pkt) < off + 8 || ord(pkt, off) != (v6 ? 129 : 0) || ord(pkt, off + 1) != 0)
		return null;

	return { id: (ord(pkt, off + 4) << 8) | ord(pkt, off + 5), seq: (ord(pkt, off + 6) << 8) | ord(pkt, off + 7) };
};

/*
 * A ping socket (SOCK_DGRAM, when net.ipv4.ping_group_range allows it) or a
 * raw socket (root). Connected to the target, so only its packets arrive.
 */
function icmp_open(addr, v6) {
	const fam = v6 ? socket.AF_INET6 : socket.AF_INET;
	const proto = v6 ? 58 : 1;
	let raw = false;
	let s = socket.create(fam, socket.SOCK_DGRAM, proto);

	if (!s) {
		s = socket.create(fam, socket.SOCK_RAW, proto);
		raw = true;
	}

	if (!s)
		return null;

	if (!s.connect({ address: addr, port: 0 })) {
		s.close();
		return null;
	}

	return { s, raw };
}

let icmp_seq = 0;

/* an echo id: the clock's nanoseconds (no math module needed) */
function noise() {
	const c = clock(true);

	return c ? c[1] & 0xffff : 0;
}

/*
 * count echoes spaced gap ms apart, then wait up to tmo ms after the last
 * one. Returns { rtts: [ms|null...], error }.
 */
export function probe_icmp(addr, v6, count, tmo, gap) {
	count ??= 3;
	tmo ??= 1000;
	gap ??= 100;

	const o = icmp_open(addr, v6);

	if (!o)
		return { rtts: null, error: `icmp socket: ${socket.error() ?? 'failed'}` };

	const id = (time() ^ noise()) & 0xffff;
	const sent = {}, rtts = [];
	const NB = socket.MSG_DONTWAIT;
	let i = 0, next = now(), end = null;

	for (let k = 0; k < count; k++)
		push(rtts, null);

	while (true) {
		const t = now();

		if (i < count && t >= next) {
			const seq = icmp_seq = (icmp_seq + 1) & 0xffff;

			sent[seq] = { k: i, t: now() };
			o.s.send(echo_packet(v6, id, seq), socket.MSG_NOSIGNAL);
			i++;
			next = t + gap;

			if (i == count)
				end = now() + tmo;

			continue;
		}

		if (end != null && t >= end)
			break;

		const wait = max(1, int((i < count ? next : end) - t));
		const ev = socket.poll(wait, [ o.s, socket.POLLIN ]);

		if (!ev || !ev[0] || !(ev[0][1] & socket.POLLIN))
			continue;

		/* drain what is there */
		while (true) {
			const pkt = o.s.recv(1500, NB);

			if (pkt == null || pkt == '')
				break;

			const r = parse_reply(pkt, v6, o.raw);
			const s = r ? sent[r.seq] : null;

			/* a ping socket rewrites the id; a raw one sees every echo reply */
			if (s && (!o.raw || r.id == id) && rtts[s.k] == null)
				rtts[s.k] = now() - s.t;
		}

		if (i == count && length(filter(rtts, (v) => v != null)) == count)
			break;
	}

	o.s.close();

	return { rtts, error: null };
};

/* ---------------------------------------------------------------------
 * TCP connect time
 * ------------------------------------------------------------------ */

/*
 * Handshake time to addr:port, count times (one after the other, gap ms
 * apart). The non-blocking connect returns once the SYN-ACK is in; the
 * socket is closed straight away, nothing is sent. Returns
 * { rtts: [ms|null...], error }.
 */
export function probe_tcp(addr, port, count, tmo, gap) {
	count ??= 3;
	tmo ??= 1500;
	gap ??= 100;

	const rtts = [];
	let err = null;

	for (let k = 0; k < count; k++) {
		if (k)
			sleep(gap);

		const t0 = now();
		const s = socket.connect({ address: addr, port: port ?? TCP_PORT }, null, { socktype: socket.SOCK_STREAM }, tmo);
		const dt = now() - t0;

		if (s) {
			push(rtts, dt);
			s.close();
		}
		else {
			push(rtts, null);
			err = dt >= tmo - 5 ? 'timeout' : (socket.error() ?? 'connect failed');
		}
	}

	return { rtts, error: length(filter(rtts, (v) => v != null)) ? null : err };
};

/* ---------------------------------------------------------------------
 * favicons
 * ------------------------------------------------------------------ */

/* image type from the magic bytes; SVG and everything else -> null */
export function sniff(d) {
	if (type(d) != 'string' || length(d) < 4)
		return null;

	if (substr(d, 0, 8) == '\x89PNG\r\n\x1a\n')
		return 'png';

	/* ICONDIR: reserved 0, type 1, at least one image */
	if (substr(d, 0, 4) == '\x00\x00\x01\x00' && length(d) >= 22 && (ord(d, 4) | (ord(d, 5) << 8)) > 0)
		return 'ico';

	if (substr(d, 0, 6) == 'GIF87a' || substr(d, 0, 6) == 'GIF89a')
		return 'gif';

	if (substr(d, 0, 3) == '\xff\xd8\xff')
		return 'jpeg';

	if (length(d) >= 12 && substr(d, 0, 4) == 'RIFF' && substr(d, 8, 4) == 'WEBP')
		return 'webp';

	return null;
};

/* looks like SVG/XML/HTML: refused even if a server calls it an image */
export function is_svg(d) {
	const head = lc(substr(replace(d ?? '', /^(\xef\xbb\xbf|[ \t\r\n])+/, ''), 0, 512));

	return substr(head, 0, 1) == '<' || index(head, '<svg') >= 0;
};

export const MIME = { png: 'image/png', ico: 'image/x-icon', gif: 'image/gif', jpeg: 'image/jpeg', webp: 'image/webp' };

/* a data: URI for a checked image, or null */
export function data_uri(d) {
	const t = sniff(d);

	if (!t || is_svg(d) || length(d) > ICON_MAX)
		return null;

	return `data:${MIME[t]};base64,${b64enc(d)}`;
};

function attr(tag, name) {
	const m = match(tag, regexp(`[ \t\r\n/]${name}[ \t\r\n]*=[ \t\r\n]*("([^"]*)"|'([^']*)'|([^ \t\r\n>]+))`, 'i'));

	if (!m)
		return null;

	return m[2] ?? m[3] ?? m[4];
}

function unescape_html(s) {
	s = replace(s, /&#x([0-9a-fA-F]+);/g, (m, h) => { const c = hex(h); return c > 32 && c < 127 ? chr(c) : ''; });
	s = replace(s, /&#([0-9]+);/g, (m, d) => { const c = +d; return c > 32 && c < 127 ? chr(c) : ''; });

	return replace(replace(replace(replace(s, /&quot;/g, '"'), /&#39;|&apos;/g, "'"), /&lt;|&gt;/g, ''), /&amp;/g, '&');
}

/* scheme://host[:port] of a URL, or null */
function origin(u) {
	const m = match(u, /^(https?):\/\/([^\/?#]+)/);

	return m ? `${m[1]}://${m[2]}` : null;
}

/* absolute URL for an href found on page `base` (both strings), or null */
export function url_resolve(base, href) {
	href = trim(href ?? '');

	if (href == '' || match(href, /^(data|javascript|blob|about|file):/i))
		return null;

	if (match(href, /^https?:\/\//i))
		return href;

	const o = origin(base);

	if (!o)
		return null;

	if (substr(href, 0, 2) == '//')
		return `${split(o, ':')[0]}:${href}`;

	if (substr(href, 0, 1) == '/')
		return o + href;

	/* relative to the page's directory, without its query */
	let dir = replace(replace(base, /[?#].*$/, ''), /[^\/]*$/, '');

	if (dir == `${o}`) dir = `${o}/`;
	if (substr(dir, 0, length(o) + 1) != `${o}/`) dir = `${o}/`;

	return dir + href;
};

/*
 * A URL the router may fetch: HTTPS (or HTTP when allowed), a DNS name
 * host (no IP literal, no localhost, no user info), optional port, and a
 * path of plain URL characters only (it is passed to curl quoted, but stays
 * strict anyway). Returns the URL without a fragment, or null.
 */
export function safe_url(u, http_ok) {
	if (type(u) != 'string' || !bytes_in(u, URL_BYTES))
		return null;

	u = replace(u, /#.*$/, '');

	const m = match(u, /^(https?):\/\/([a-zA-Z0-9.-]+)(:[0-9]{1,5})?(\/[A-Za-z0-9._~!$&()*+,;=:@%\/?-]*)?$/);

	if (!m || (m[1] != 'https' && !http_ok))
		return null;

	const host = valid_host(m[2]);

	if (!host || is_ip(host) || host == 'localhost' || match(host, /\.(local|lan|home|internal|localhost)$/))
		return null;

	return u;
};

/*
 * Icon links of a page, best first: <link rel="icon">, "shortcut icon",
 * "apple-touch-icon(-precomposed)". SVG ones (type or .svg) are skipped;
 * mask-icon and others are ignored. Sizes near 32-64 px rank first.
 */
export function html_icons(html, base) {
	const head = substr(html ?? '', 0, PAGE_SCAN);
	const out = [];
	const seen = {};

	for (let m in (match(head, /<link[ \t\r\n][^>]*>/gi) ?? [])) {
		const tag = m[0];
		const rel = ' ' + lc(replace(attr(tag, 'rel') ?? '', /[ \t\r\n]+/g, ' ')) + ' ';
		const href = attr(tag, 'href');
		const ty = lc(attr(tag, 'type') ?? '');
		const sizes = lc(attr(tag, 'sizes') ?? '');
		let score;

		if (!href)
			continue;

		if (index(rel, ' apple-touch-icon ') >= 0 || index(rel, ' apple-touch-icon-precomposed ') >= 0)
			score = 200;
		else if (index(rel, ' icon ') >= 0)
			score = 100;
		else
			continue;

		const url = url_resolve(base, unescape_html(href));

		if (!url || index(ty, 'svg') >= 0 || match(url, /\.svgz?([?#]|$)/i) || seen[url])
			continue;

		/* prefer about 48 px: a 16 px icon is blurry, a 512 px one is large */
		const sz = match(sizes, /^([0-9]+)x[0-9]+/);

		if (sz)
			score += (+sz[1] >= 32 ? 0 : 40) + (+sz[1] > 64 ? (+sz[1] - 64) / 16 : (+sz[1] < 32 ? 32 - +sz[1] : 0));
		else if (sizes != 'any')
			score += 20;

		seen[url] = true;
		push(out, { url, score, rel: trim(rel), sizes: sizes || null });
	}

	return map(sort(out, (a, b) => a.score - b.score), (x) => x.url);
};

export function sh_quote(s) {
	return "'" + replace(s, "'", "'\\''") + "'";
};

/*
 * One curl GET into `file`: { code, url (after redirects), size, error }.
 * HTTPS only unless http_ok; at most 3 redirects, 10 s. An image over `cap`
 * bytes is refused; a page (o.page) is cut at `cap` instead, through head:
 * the icon links are near the top, and some home pages are over a megabyte.
 */
export function curl(url, file, cap, o) {
	o ??= {};

	const proto = o.http_ok ? '=http,https' : '=https';
	const err = `${file}.err`;
	const args = [
		'curl', '-sS', '-L', '--max-redirs', '3', '--proto', proto, '--proto-redir', proto,
		'--max-time', `${o.max_time ?? 10}`, '--connect-timeout', '5',
		'-A', 'Mozilla/5.0 (compatible; cortex-latency/1.0; +https://openwrt.org)',
		'-H', 'Accept: text/html,image/avif,image/webp,image/png,image/*;q=0.8,*/*;q=0.5',
		'-w', '%{stderr}\n%{http_code} %{size_download} %{url_effective}\n'
	];

	if (!o.page)
		push(args, '--max-filesize', `${cap}`, '-o', file);
	else
		push(args, '-o', '-');

	/* tests: a local HTTPS server under a real-looking name */
	if (o.cacert)
		push(args, '--cacert', o.cacert);

	for (let r in split(o.resolve ?? '', ','))
		if (bytes_in(r, URL_BYTES) && match(r, /^[a-z0-9.-]+:[0-9]+:[0-9.]+$/))
			push(args, '--resolve', r);

	push(args, '--', url);

	fs.unlink(file);
	fs.unlink(err);

	const cmd = join(' ', map(args, sh_quote)) + ` 2>${sh_quote(err)}` +
		(o.page ? ` | head -c ${+cap} > ${sh_quote(file)}` : '');
	const rc = system(cmd);
	const out = fs.readfile(err) ?? '';
	const m = match(out, /([0-9]{3}) ([0-9]+) (\S+)\s*$/);
	const size = fs.stat(file)?.size ?? 0;

	fs.unlink(err);

	/* a page cut short by head ends curl with a write error: that is fine */
	const ok = m && +m[1] >= 200 && +m[1] <= 299 && (o.page ? size > 0 : rc == 0);

	if (!ok) {
		fs.unlink(file);

		const msg = trim(split(out, '\n')[0] ?? '');

		return {
			code: m ? +m[1] : 0, url: m?.[3],
			error: index(out, '(63)') >= 0 ? 'too large' : (m && +m[1] && (+m[1] < 200 || +m[1] > 299) ? `HTTP ${m[1]}` :
				(msg != '' ? substr(msg, 0, 120) : `curl exit ${rc}`))
		};
	}

	if (size > cap) {
		fs.unlink(file);
		return { code: +m[1], url: m[3], error: 'too large' };
	}

	return { code: +m[1], url: m[3], size, error: null };
};

/*
 * Fetch the icon of a host: https://<host>/, its <link rel=icon> candidates
 * (at most 3 tried), then /favicon.ico on the final origin and on the host,
 * and http://<host>/favicon.ico as the last resort. tmp: a scratch
 * directory. Returns { ok, type, data, url, tried } or { ok: false, error, tried }.
 */
export function fetch_icon(host, tmp, o) {
	o ??= {};

	const base = o.base ?? `https://${host}/`;
	const page = `${tmp}/page.html`, img = `${tmp}/icon.bin`;
	const tried = [], cands = [];
	const deadline = now() + (o.budget ?? 45000);
	let why = null;

	const r = curl(base, page, PAGE_SCAN, { ...o, page: true });
	let eff = base;

	push(tried, { url: base, error: r.error });

	if (!r.error) {
		eff = r.url ?? base;
		push(cands, ...slice(html_icons(fs.readfile(page, PAGE_SCAN) ?? '', eff), 0, 3));
	}

	fs.unlink(page);

	const eo = origin(eff);

	push(cands, `${eo ?? `https://${host}`}/favicon.ico`);

	if (eo != `https://${host}`)
		push(cands, `https://${host}/favicon.ico`);

	const done = {};

	for (let u in cands) {
		u = safe_url(u, o.http_ok);

		if (!u || done[u] || now() > deadline)
			continue;

		done[u] = true;

		const c = curl(u, img, ICON_MAX, o);
		let err = c.error;

		if (!err) {
			const d = fs.readfile(img) ?? '';

			if (is_svg(d))
				err = 'SVG refused';
			else if (!sniff(d))
				err = 'not a PNG, ICO, GIF, JPEG or WebP image';
			else {
				fs.unlink(img);
				push(tried, { url: u, error: null });

				return { ok: true, type: sniff(d), data: d, url: c.url ?? u, tried };
			}
		}

		push(tried, { url: u, error: err });
		why = err;
		fs.unlink(img);
	}

	/* last resort: plain HTTP for the host's /favicon.ico (redirects to HTTPS are fine) */
	if (!o.no_http && now() < deadline) {
		const u = `http://${host}/favicon.ico`;
		const c = curl(u, img, ICON_MAX, { ...o, http_ok: true });

		if (!c.error) {
			const d = fs.readfile(img) ?? '';

			fs.unlink(img);

			if (!is_svg(d) && sniff(d)) {
				push(tried, { url: u, error: null });
				return { ok: true, type: sniff(d), data: d, url: c.url ?? u, tried };
			}

			push(tried, { url: u, error: 'not an image' });
		}
		else
			push(tried, { url: u, error: c.error });

		fs.unlink(img);
	}

	return { ok: false, error: why ?? r.error ?? 'no icon found', tried };
};
