// Host-side tests for cortex.latency: host and target validation,
// statistics (jitter, loss), the history format, ICMP packets, favicon
// parsing and checks (link rel extraction, magic bytes, SVG refusal, size
// cap), and, with the fake servers of fake_server.py (FAKE env: their
// ports as JSON), TCP connect timing, ICMP to the loopback and the
// favicon fetcher over HTTPS.
'use strict';

import * as fs from 'fs';
import * as lat from 'cortex.latency';

let pass = 0, fail = 0;

function ok(c, what) {
	if (c) pass++;
	else { fail++; warn(`FAIL ${what}\n`); }
}

function norm(v) {
	return replace(sprintf('%J', v), /([0-9])\.0([^0-9]|$)/g, '$1$2');
}

function eq(a, b, what) {
	ok(norm(a) == norm(b), `${what}: got ${sprintf('%J', a)}, want ${sprintf('%J', b)}`);
}

/* ---- host validation ---- */

const good = {
	'google.com': 'google.com', 'Google.COM': 'google.com', ' cloudflare.com ': 'cloudflare.com', 'one.one.one.one.': 'one.one.one.one',
	'xn--bcher-kva.example': 'xn--bcher-kva.example', 'a-b.example.org': 'a-b.example.org',
	'192.0.2.1': '192.0.2.1', '0.0.0.0': '0.0.0.0', '2001:db8::1': '2001:db8::1', '2001:DB8:0:0:0:0:0:1': '2001:db8::1',
	'::ffff:192.0.2.1': '::ffff:192.0.2.1'
};

for (let k in keys(good))
	eq(lat.valid_host(k), good[k], `valid_host(${k})`);

for (let h in [ 'http://google.com', 'https://google.com/', 'google.com:443', 'google.com/path', 'a b.com', 'g;rm -rf /.com',
                '$(id).com', '`id`.com', 'goo|gle.com', "go'ogle.com", 'go"ogle.com', 'localhost', 'com', '1.2.3.256', '01.2.3.4',
                '1.2.3', '1.2.3.4.5', '[::1]', 'fe80::1%eth0', '', ' ', '-a.com', 'a-.com', 'a..com', '.com', 'example.123',
                'user@host.com', 'host.com?x', 'host.com#x', 'h\nost.com', 'ho st.com', 'a.com\0b', '::g', '1:2:3:4:5:6:7:8:9',
                substr(join('.', map([ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30,
                31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64 ], () => 'abcd')), 0, 300) + '.com',
                null, 5, [ 'google.com' ] ])
	eq(lat.valid_host(h), null, `valid_host(${sprintf('%J', h)}) rejected`);

eq(lat.valid_host(`${join('', map([ 1, 2, 3, 4, 5, 6, 7 ], () => 'abcdefghij'))}.com`), null, 'label over 63 rejected');

/* ---- names, ids, target lists ---- */

eq(lat.valid_name(' Google '), 'Google', 'name trimmed');
eq(lat.valid_name('Ünïcødé ✓'), 'Ünïcødé ✓', 'unicode name');
eq(lat.valid_name(''), null, 'empty name');
eq(lat.valid_name('a\x01b'), null, 'control character');
eq(lat.valid_name('<b>x</b>'), null, 'angle brackets');
eq(lat.valid_name('a\nb'), null, 'newline in a name');
eq(lat.valid_id('google\nx'), null, 'newline in an id');
eq(lat.valid_id('google'), 'google', 'id');
eq(lat.valid_name('12345678901234567890123456789012'), '12345678901234567890123456789012', '32 characters');
eq(lat.valid_name('123456789012345678901234567890123'), null, '33 characters');
eq(lat.make_id('www.cloudflare.com', {}), 'cloudflare', 'id from host');
eq(lat.make_id('google.com', { google: true, google2: true }), 'google3', 'id made unique');
eq(lat.make_id('192.0.2.1', {}), 'ip', 'id for an address');
eq(lat.make_id('1password.com', {}), 't1password', 'id starts with a letter');

let v = lat.check_targets([ { name: 'Google', host: 'google.com', id: 'google' }, { name: 'Quad9', host: '9.9.9.9', enabled: '0', method: 'tcp' } ]);

eq(v.targets, [ { id: 'google', name: 'Google', host: 'google.com', enabled: true, method: 'auto' }, { id: 'ip', name: 'Quad9', host: '9.9.9.9', enabled: false, method: 'tcp' } ], 'check_targets');
eq(lat.check_targets([ { name: 'A', host: 'a.example.com' }, { name: 'B', host: 'A.example.com' } ]).index, 1, 'duplicate host');
eq(lat.check_targets([ { name: 'A', host: 'https://a.example.com' } ]).field, 'host', 'URL refused');
eq(lat.check_targets([ { name: '', host: 'a.example.com' } ]).field, 'name', 'empty name refused');
eq(lat.check_targets([ { name: 'A', host: 'a.example.com', method: 'udp' } ]).field, 'method', 'bad method');
eq(lat.check_targets(map([ 1, 2, 3, 4, 5, 6, 7 ], (i) => ({ name: `T${i}`, host: `t${i}.example.com` }))).error, 'targets', 'at most 6');
eq(length(lat.check_targets(map([ 1, 2, 3, 4, 5, 6 ], (i) => ({ name: `T${i}`, host: `t${i}.example.com` }))).targets), 6, 'six is fine');
eq(lat.check_targets([]).targets, [], 'empty list');
eq(lat.check_targets('x').error, 'targets', 'not a list');
eq(map(lat.check_targets([ { id: 'x', name: 'A', host: 'a.example.com' }, { id: 'x', name: 'B', host: 'b.example.com' }, { id: 'BAD id', name: 'C', host: 'c.example.com' } ]).targets, (t) => t.id),
	[ 'x', 'b', 'c' ], 'duplicate and invalid ids replaced');
eq(lat.check_interval('60'), 60, 'interval 60');
eq(lat.check_interval(45), null, 'interval 45 refused');
eq(map(lat.check_targets(lat.DEFAULTS).targets, (t) => t.id), [ 'google', 'microsoft', 'cloudflare' ], 'defaults are valid');

/* ---- statistics ---- */

let c = lat.cycle([ 10, 12, null, 11 ], 'icmp', 100);

eq(c, { t: 100, avg: 11, min: 10, max: 12, jit: 1.5, sent: 4, lost: 1, m: 'icmp' }, 'cycle: avg, min, max, jitter, loss');
eq(lat.cycle([ null, null, null ], null, 5), { t: 5, avg: null, min: null, max: null, jit: null, sent: 3, lost: 3, m: null }, 'cycle: all lost');
eq(lat.cycle([ 7.25 ], 'tcp', 5).jit, null, 'one answer: no jitter');
eq(lat.cycle([ 20, 10, 30 ], 'tcp', 5).jit, 15, 'jitter is the mean |delta| in send order');

const recs = [
	lat.cycle([ 10, 12, 11 ], 'icmp', 0),	/* avg 11, jit 1.5 (3 in 2) */
	lat.cycle([ 20, null, null ], 'icmp', 60),	/* avg 20 */
	lat.cycle([ null, null, null ], null, 120),
	lat.cycle([ 14, 14, 14 ], 'icmp', 180)	/* avg 14, jit 0 */
];
let s = lat.stats(recs);

/* avg: (11*3 + 20*1 + 14*3) / 7 = 13.57; jitter: (1.5*2 + 0*2 + |20-11| + |14-20|) / (2 + 2 + 1 + 1) = 3;
 * loss: 5 of 12 probes */
eq(s, { current: 14, avg: 13.6, min: 10, max: 20, jitter: 3, loss: 41.7, samples: 4 }, 'stats over cycles');
eq(lat.stats([]), { current: null, avg: null, min: null, max: null, jitter: null, loss: null, samples: 0 }, 'stats of nothing');
eq(lat.stats([ recs[2] ]).loss, 100, 'all lost: 100% loss');
eq(lat.stats([ recs[0], recs[2] ]).current, null, 'current is null when the newest cycle got nothing');

/* ---- history lines and files ---- */

eq(lat.fmt_line(recs[0]), '0 11.0 10.0 12.0 1.5 3 0 i', 'fmt_line');
eq(lat.fmt_line(recs[2]), '120 - - - - 3 3 -', 'fmt_line, lost');
eq(lat.parse_line(lat.fmt_line(recs[1])), recs[1], 'parse_line round trip');
eq(lat.parse_line('garbage'), null, 'parse_line garbage');
eq(lat.parse_line('1 2 3 4 5 6 7 t').m, 'tcp', 'parse_line method');

const tmp = trim(fs.popen('mktemp -d').read('all'));
const hf = `${tmp}/h`;

ok(lat.hist_write(hf, 'a.example.com', [ recs[0] ]), 'hist_write');
ok(lat.hist_append(hf, recs[3]), 'hist_append');
eq(length(lat.hist_read(hf, 'a.example.com')), 2, 'hist_read');
eq(length(lat.hist_read(hf, 'a.example.com', 100)), 1, 'hist_read since');
eq(lat.hist_read(hf, 'b.example.com'), [], 'hist_read: other host -> nothing');
eq(lat.series(recs, 0)[1], [ 60, 20, 20, 20, 66.7 ], 'series per cycle');
eq(lat.series(recs, 120), [ [ 0, 13.3, 10, 20, 33.3 ], [ 120, 14, 14, 14, 50 ] ], 'series in buckets');

/* ---- ICMP packets ---- */

eq(lat.checksum(chr(0x45, 0, 0, 0x73, 0, 0, 0x40, 0, 0x40, 0x11, 0, 0, 0xc0, 0xa8, 0, 1, 0xc0, 0xa8, 0, 0xc7)), 0xb861, 'checksum (RFC 1071 style example)');

const ep = lat.echo_packet(false, 0x1234, 7);

eq(lat.checksum(ep), 0, 'echo request checksums to zero');
eq([ ord(ep, 0), ord(ep, 4), ord(ep, 5), ord(ep, 7), length(ep) ], [ 8, 0x12, 0x34, 7, 24 ], 'echo request layout');
eq(ord(lat.echo_packet(true, 1, 1), 0), 128, 'ICMPv6 echo request type');

const reply = chr(0, 0, 0, 0, 0x12, 0x34, 0, 7) + 'x';

eq(lat.parse_reply(reply, false, false), { id: 0x1234, seq: 7 }, 'reply (ping socket)');
eq(lat.parse_reply(chr(0x45) + substr('...................', 0, 19) + reply, false, true), { id: 0x1234, seq: 7 }, 'reply after an IPv4 header (raw socket)');
eq(lat.parse_reply(ep, false, false), null, 'an echo request is not a reply');
eq(lat.parse_reply(chr(129, 0, 0, 0, 0, 1, 0, 2), true, true), { id: 1, seq: 2 }, 'ICMPv6 reply');
eq(lat.parse_reply('abc', false, false), null, 'short packet');

/* ---- favicon checks ---- */

const PNG = '\x89PNG\r\n\x1a\n' + '\0\0\0\rIHDR';
const ICO = '\0\0\x01\0\x01\0' + '\x10\x10\0\0\x01\0\x20\0\x10\0\0\0\x16\0\0\0';

eq(lat.sniff(PNG), 'png', 'PNG magic');
eq(lat.sniff(ICO), 'ico', 'ICO magic');
eq(lat.sniff('\0\0\x01\0\0\0' + '................'), null, 'ICO without images');
eq(lat.sniff('\0\0\x02\0\x01\0' + '................'), null, 'CUR refused');
eq(lat.sniff('GIF89a....'), 'gif', 'GIF magic');
eq(lat.sniff('\xff\xd8\xff\xe0..JFIF'), 'jpeg', 'JPEG magic');
eq(lat.sniff('RIFF\x10\0\0\0WEBPVP8 '), 'webp', 'WebP magic');
eq(lat.sniff('RIFF\x10\0\0\0WAVEfmt '), null, 'RIFF that is not WebP');
eq(lat.sniff('<svg xmlns="http://www.w3.org/2000/svg"/>'), null, 'SVG is not an accepted image');
eq(lat.sniff('<?xml version="1.0"?><svg/>'), null, 'XML SVG refused');
eq(lat.sniff('<html><body>'), null, 'HTML refused');
eq(lat.sniff('BM\x36\0\0\0'), null, 'BMP refused');
eq(lat.sniff(''), null, 'empty');
ok(lat.is_svg('\xef\xbb\xbf  <svg>'), 'SVG with BOM and spaces detected');
ok(lat.is_svg('<?xml version="1.0"?>'), 'XML detected');
ok(!lat.is_svg(PNG), 'PNG is not SVG');
eq(lat.data_uri(PNG), `data:image/png;base64,${b64enc(PNG)}`, 'data URI');
eq(lat.data_uri('<svg onload="alert(1)">'), null, 'no data URI for SVG');

let big = PNG;

while (length(big) <= lat.ICON_MAX) big += big;

eq(lat.data_uri(big), null, 'no data URI over the size cap');
eq(lat.data_uri(substr(big, 0, lat.ICON_MAX)), `data:image/png;base64,${b64enc(substr(big, 0, lat.ICON_MAX))}`, 'exactly at the cap is fine');

/* ---- link rel extraction ---- */

const html = `<html><head>
<link rel="stylesheet" href="/a.css">
<link rel="icon" type="image/svg+xml" href="/i.svg">
<link rel="icon" href="/vector.svg?v=2">
<link rel="mask-icon" href="/m.png">
<link rel="apple-touch-icon" href="apple.png">
<link rel="icon" sizes="16x16" href="//cdn.example.net/16.png">
<link rel=icon sizes=48x48 href=/48.png>
<link rel="shortcut icon" href="/favicon.ico?a=1&amp;b=2">
<link rel="icon" href="javascript:alert(1)">
<link rel="icon" href="data:image/png;base64,AAAA">
<link rel="ICON" sizes="512x512" href="https://img.example.org/512.png">
</head>`;

eq(lat.html_icons(html, 'https://www.example.com/dir/page?q=1'), [
	'https://www.example.com/48.png',
	'https://www.example.com/favicon.ico?a=1&b=2',
	'https://img.example.org/512.png',
	'https://cdn.example.net/16.png',
	'https://www.example.com/dir/apple.png'
], 'html_icons: order, SVG/mask/javascript:/data: skipped, URLs resolved');
eq(lat.html_icons('<html><body>no head</body></html>', 'https://example.com/'), [], 'no links');
eq(lat.html_icons(`<link rel="icon" href="/late.png">`, 'not a url'), [], 'unresolvable base');

eq(lat.url_resolve('https://example.com', 'x.png'), 'https://example.com/x.png', 'relative to a bare origin');
eq(lat.url_resolve('https://example.com:8443/a/b', '../c.png'), 'https://example.com:8443/a/../c.png', 'relative path kept (curl normalises dot segments)');
eq(lat.url_resolve('http://example.com/', '//cdn.example.com/i.png'), 'http://cdn.example.com/i.png', 'protocol-relative');

eq(lat.safe_url('https://www.example.com/favicon.ico?v=2#frag'), 'https://www.example.com/favicon.ico?v=2', 'safe URL, fragment dropped');
eq(lat.safe_url('http://www.example.com/favicon.ico'), null, 'HTTP refused');
eq(lat.safe_url('http://www.example.com/favicon.ico', true), 'http://www.example.com/favicon.ico', 'HTTP when allowed');
for (let u in [ 'https://192.0.2.1/x.png', 'https://[::1]/x.png', 'https://localhost/x.png', 'https://router.lan/x.png', 'https://user@example.com/x.png',
                "https://example.com/x'y.png", 'https://example.com/x y.png', 'https://example.com/x"y.png', 'https://example.com/$(id)`x`', 'ftp://example.com/x.png',
                'https://example.com/a\nb', 'https://intranet/x.png' ])
	eq(lat.safe_url(u), null, `unsafe URL ${sprintf('%J', u)}`);

eq(lat.sh_quote("it's"), "'it'\\''s'", 'shell quoting');

/* ---- live probes against the fake servers ---- */

let fake = null;

try { fake = json(getenv('FAKE') ?? 'null'); } catch (e) {}

if (fake) {
	let p = lat.probe_tcp('127.0.0.1', fake.tcp, 3, 1000, 10);

	eq(length(filter(p.rtts, (x) => x != null)), 3, 'TCP: three handshakes');
	ok(p.rtts[0] > 0 && p.rtts[0] < 100, `TCP: loopback handshake time is small (${p.rtts[0]} ms)`);
	ok(type(p.rtts[0]) == 'double', 'TCP: fractional milliseconds');
	eq(p.error, null, 'TCP: no error');

	const t0 = lat.now();

	p = lat.probe_tcp('127.0.0.1', fake.full, 1, 300, 0);

	const dt = lat.now() - t0;

	eq(p.rtts, [ null ], 'TCP: no SYN-ACK -> lost');
	eq(p.error, 'timeout', 'TCP: timeout reported');
	ok(dt >= 290 && dt < 1000, `TCP: gave up after the timeout (${dt} ms)`);

	/* a closed port answers RST: lost, not a latency */
	const closed = fake.full + 1 == fake.tcp ? fake.full + 2 : fake.full + 1;

	p = lat.probe_tcp('127.0.0.1', closed, 1, 500, 0);
	eq(p.rtts, [ null ], 'TCP: refused -> lost');

	const ic = lat.probe_icmp('127.0.0.1', false, 3, 500, 20);

	if (ic.rtts) {
		eq(length(filter(ic.rtts, (x) => x != null)), 3, 'ICMP: three echoes to the loopback');
		ok(ic.rtts[0] >= 0 && ic.rtts[0] < 50, `ICMP: loopback round trip is small (${ic.rtts[0]} ms)`);
	}
	else
		warn(`skip ICMP: ${ic.error} (needs ping_group_range or root)\n`);

	/* favicon fetcher over HTTPS */
	if (fake.https) {
		const host = 'fav.example.com';
		const o = { cacert: getenv('CACERT'), resolve: `${host}:${fake.https}:127.0.0.1,${host}:443:127.0.0.1`, no_http: true, max_time: 5 };
		const base = `https://${host}:${fake.https}`;
		let r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/` });

		eq([ r.ok, r.type, r.url ], [ true, 'png', `${base}/i48.png?v=1&x=2` ], 'fetch: the 48 px icon link wins');
		eq(substr(r.data, 0, 8), '\x89PNG\r\n\x1a\n', 'fetch: PNG data');

		r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/svgonly/` });
		eq([ r.ok, r.type, r.url ], [ true, 'ico', `${base}/favicon.ico` ], 'fetch: SVG disguised as PNG refused, /favicon.ico used');
		ok(length(filter(r.tried, (x) => x.error == 'SVG refused')) == 1, 'fetch: the SVG refusal is recorded');

		r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/huge/` });
		eq([ r.ok, r.type ], [ true, 'ico' ], 'fetch: oversize icon refused, /favicon.ico used');
		ok(length(filter(r.tried, (x) => x.error == 'too large')) == 1, `fetch: size cap recorded (${sprintf('%J', r.tried)})`);

		r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/redirect` });
		eq([ r.ok, r.url ], [ true, `${base}/i48.png?v=1&x=2` ], 'fetch: links resolved against the redirect target');

		r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/big-page/` });
		eq([ r.ok, r.url ], [ true, `${base}/i48.png?big` ], 'fetch: a large page is cut, not refused');

		const c2 = lat.curl(`${base}/to-http`, `${tmp}/x`, 1000, o);

		ok(c2.error != null, `fetch: redirect to plain HTTP refused (${c2.error})`);
		ok(lat.curl(`http://${host}:${fake.https}/`, `${tmp}/x`, 1000, o).error != null, 'fetch: plain HTTP URL refused');
		eq(lat.curl(`${base}/nothing`, `${tmp}/x`, 1000, o).error, 'HTTP 404', 'fetch: HTTP errors reported');
		ok(!fs.stat(`${tmp}/x`), 'fetch: no file left after an error');

		/* no candidate at all: the page has no icon and /favicon.ico is SVG elsewhere */
		r = lat.fetch_icon(host, tmp, { ...o, base: `${base}/nothing/` });
		eq([ r.ok, r.type ], [ true, 'ico' ], 'fetch: page missing, /favicon.ico still found');
	}
}

fs.popen(`rm -rf '${tmp}'`)?.close();

print(`cortex.latency: ${pass} passed, ${fail} failed\n`);
exit(fail ? 1 : 0);
