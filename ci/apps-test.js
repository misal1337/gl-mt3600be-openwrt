// The app counter (cortex/appcount.uc), its catalogue and the flow list
// (cortex/flowlog.uc), run by node: the modules use only what ucode and JavaScript share, plus the shims below.
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const R = path.join(__dirname, '../packages/luci-app-cortex/root/usr/share/');
const shim = `const keys = Object.keys, length = (x) => x == null ? null : x.length, push = (a, v) => a.push(v), lc = (s) => s.toLowerCase(),
	rtrim = (s, c) => { while (s.endsWith(c)) s = s.slice(0, -1); return s; }, index = (s, x) => s.indexOf(x), substr = (s, o, n) => s.substr(o, n),
	ord = (s, o) => o < s.length ? s.charCodeAt(o) : null, split = (s, x) => s.split(x), join = (x, a) => a.join(x), max = Math.max, min = Math.min, match = (s, r) => s.match(r), replace = (s, a, b) => s.replace(a, b), shift = (a) => a.shift(),
	iptoarr = (s) => { if (!s.includes(':')) return s.split('.').map(Number); const [ a, b ] = s.split('::'), h = (x) => x ? x.split(':').map((v) => parseInt(v, 16)) : [], p = h(a), q = h(b); return [ ...p, ...Array(8 - p.length - q.length).fill(0), ...q ].flatMap((v) => [ v >> 8, v & 255 ]); },
	arrtoip = (b) => b.length == 4 ? b.join('.') : b.reduce((a, v, i) => i % 2 ? a : a.concat(((v << 8) | b[i + 1]).toString(16)), []).join(':');`;
const load = (f) => {
	const src = fs.readFileSync(R + 'ucode/cortex/' + f, 'utf8');
	const names = [...src.matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]);
	return new Function(shim + src.replace(/^export /gm, '') + `\nreturn { ${names.join(', ')} };`)();
};
const m = load('appcount.uc');
const cat = JSON.parse(fs.readFileSync(R + 'neophoenix/apps.json', 'utf8'));

// every app has a name; every domain is written as it is looked up, once
const seen = {};
for (const [ id, a ] of Object.entries(cat.apps)) {
	assert(a.name && Array.isArray(a.domains), id);
	for (const d of a.domains) {
		assert(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d), d);
		assert(!seen[d], `${d} twice`);
		seen[d] = id;
	}
}
for (const id of [ ...cat.nets.map((x) => x[1]), ...Object.values(cat.ports) ]) assert(cat.apps[id], id);
/* the page has a logo for every app */
const logos = fs.readFileSync(path.join(__dirname, '../packages/luci-app-cortex/htdocs/luci-static/resources/cortex/applogos.js'), 'utf8');
for (const id of Object.keys(cat.apps)) assert(new RegExp(`^\\t${id}: `, 'm').test(logos), `no logo: ${id}`);

const st = m.create(cat);
for (const [ n, id ] of [ [ 'r3---sn-abc.googlevideo.com', 'youtube' ], [ 'WWW.YouTube.com.', 'youtube' ], [ 'notyoutube.com', null ], [ 'com', null ], [ '', null ],
	[ 'play.google.com', 'googleplay' ], [ 'www.google.com', 'google' ], [ 'live.hotstar.com', 'hotstar' ], [ 'jiotvapi.cdn.jio.com', 'jiotv' ], [ 'www.jio.com', 'jio' ] ])
	assert.strictEqual(m.app_of(st, n), id, n);

/* DNS answers: a CNAME first, then an A and an AAAA record */
const w = (n) => String.fromCharCode(n >> 8, n & 255), nm = (s) => s.split('.').map((l) => String.fromCharCode(l.length) + l).join('') + '\0';
const rr = (t, d) => '\xc0\x0c' + w(t) + w(1) + '\0\0\0\x3c' + w(d.length) + d;
const msg = (name, rrs, flags = 0x8180) => w(7) + w(flags) + w(1) + w(rrs.length) + w(0) + w(0) + nm(name) + w(1) + w(1) + rrs.join('');
const ok = msg('i.ytimg.com', [ rr(5, nm('cdn.example.net')), rr(1, '\x01\x02\x03\x04'), rr(28, '\x20\x01' + '\0'.repeat(13) + '\x09') ]);
assert.deepStrictEqual(m.answer(ok), { name: 'i.ytimg.com', ips: [ '1.2.3.4', '2001:0:0:0:0:0:0:9' ] });
assert.strictEqual(m.answer(msg('a.b', [ rr(1, 'abcd') ], 0x0100)), null, 'a question');
assert.strictEqual(m.answer(msg('a.b', [], 0x8183)), null, 'no such name');
/* cut short anywhere, or noise: no error, no endless loop */
for (let i = 0; i < ok.length; i++) m.answer(ok.slice(0, i));
for (let i = 0; i < 20000; i++) m.answer(Array.from({ length: i % 90 }, () => String.fromCharCode(Math.random() * 256)).join(''));

const T = 1000 * 3600;
m.learn(st, '192.168.8.2', 'i.ytimg.com', [ '1.2.3.4' ], T);
assert.strictEqual(m.count(st, 'o 192.168.8.2 1.2.3.4 6 443 50001 100 10\no fd00::2 1.2.3.4 17 443 50002 5 1\no 192.168.8.2 9.9.9.9 6 443 50003 7 7\nbad line\no 192.168.8.2 9.9.9.9 6 3389 50004 1 1\no 192.168.8.2 17.5.7.8 6 443 50005 2 2\no 192.168.8.1 1.2.3.4 6 443 50006 9 9\ni fd00::2 fe80::1 58 0 0 9 9\n', T, { '192.168.8.1': true, 'fe80::1': true }), 5, 'the router itself is left out');
const by = (now) => Object.fromEntries(m.status(st, now).apps.map((a) => [ a.id, [ a.rx, a.tx ] ]));
assert.deepStrictEqual(by(T), { youtube: [ 105, 11 ], '#6/443': [ 7, 7 ], rdp: [ 1, 1 ], apple: [ 2, 2 ] });
/* the same address asked for under a name that is no app: this device only */
m.learn(st, '192.168.8.2', 'shop.example.com', [ '1.2.3.4' ], T);
m.count(st, 'o 192.168.8.2 1.2.3.4 6 443 1 50 0\no 192.168.8.3 1.2.3.4 6 443 1 50 0', T + 3600);
assert.deepStrictEqual(by(T + 3600).youtube, [ 155, 11 ]);
assert.deepStrictEqual(by(T + 3600)['#6/443'], [ 57, 7 ]);
/* 24 hours, then gone */
assert.strictEqual(by(T + 24 * 3600).rdp, undefined);
assert.deepStrictEqual(by(T + 24 * 3600).youtube, [ 50, 0 ]);
/* names outside the catalogue are not kept; the list has an end */
const s2 = m.create(cat);
m.learn(s2, 'c', 'private.example.org', [ '5.5.5.5' ], T);
assert.strictEqual(s2.n, 0);
for (let i = 0; i < 20000; i++) m.learn(s2, 'c', 'youtube.com', [ `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}` ], T + i);
assert(s2.n <= 6000 && s2.n == Object.keys(s2.addr).length, String(s2.n));

/* the flow list: one connection is one line, with the name its device asked for */
const F = load('flowlog.uc'), fl = F.create();
F.learn(fl, 'A', 'WWW.Example.com', [ '1.1.1.1' ]);
F.learn(fl, 'B', 'other.example.com', [ '1.1.1.1' ]);
F.learn(fl, 'A', 'bad name\nx', [ '2.2.2.2' ]);
const add = (l, app, now) => m.count(m.create(cat), l, now, {}, (w) => F.add(fl, w, app, now));
add('o A 1.1.1.1 6 443 5000 10 1', '#6/443', T);
add('o A 1.1.1.1 6 443 5000 20 2\no B 1.1.1.1 6 443 5000 1 1\ni A 2.2.2.2 17 53 77 3 4', '#6/443', T + 30);
let o = F.overview(fl);
assert.deepStrictEqual(o.open.split('\n'), [ `${T + 30} ${T} o A 1.1.1.1 6 443 5000 30 3 #6/443 www.example.com - -`,
	`${T + 30} ${T + 30} o B 1.1.1.1 6 443 5000 1 1 #6/443 other.example.com - -`, `${T + 30} ${T + 30} i A 2.2.2.2 17 53 77 3 4 #6/443 - - -` ]);
/* the interface it left or came by is told a little later */
F.via(fl, 'o A 1.1.1.1 6 443', 'eth0'); F.via(fl, 'i 2.2.2.2', 'phy0.1-sta0');
assert(/www\.example\.com eth0 -\n.*other\.example\.com - -\n.* phy0\.1-sta0 -$/.test(F.overview(fl).open), F.overview(fl).open);
for (let i = 0; i < 9000; i++) F.via(fl, `i 8.${i}`, 'eth0');
assert(fl.nv <= 4000);
fl.vias = {}; fl.vold = {}; fl.nv = 0;
F.sweep(fl, T + 100); assert.strictEqual(fl.n, 3);
F.sweep(fl, T + 300); o = F.overview(fl);
assert.strictEqual(fl.n, 0); assert.strictEqual(o.open, ''); assert.strictEqual(o.cur.split('\n').length, 3);
/* it has an end: the newest 100,000 finished ones, the open ones and the names too */
for (let i = 0; i < 120000; i++) { F.add(fl, [ 'o', 'A', '3.3.3.3', '6', '443', String(i), '1', '1' ], 'x', T + 400 + (i >> 5)); if (i % 1000 == 0) F.sweep(fl, T + 400 + (i >> 5)); }
F.sweep(fl, T + 9e5); o = F.overview(fl);
assert.strictEqual(o.max, 100000); assert.strictEqual(o.chunks.length, 200); assert.strictEqual(fl.n, 0);
assert(o.chunks.every((c, i) => c[2] == 500 && (!i || c[0] == o.chunks[i - 1][0] + 1)));
assert.strictEqual(F.chunk(fl, o.chunks[0][0]).text.split('\n').length, 500); assert.strictEqual(F.chunk(fl, 0).text, null);
for (let i = 0; i < 9000; i++) F.add(fl, [ 'o', 'A', '4.4.4.4', '6', '443', String(i), '1', '1' ], 'x', T + 1e6);
assert(fl.n <= 8000);
for (let i = 0; i < 30000; i++) F.learn(fl, 'A', 'n.example.com', [ `9.${i >> 16}.${(i >> 8) & 255}.${i & 255}` ]);
assert(Object.keys(fl.names).length + Object.keys(fl.old).length <= 8010);

/* over a reboot: the same list, the open ones too; a broken line is left out */
{
	const f1 = F.create(), f2 = F.create();
	for (let i = 0; i < 1203; i++) F.add(f1, [ 'o', 'A', '3.3.3.3', '6', '443', String(i), '1', '2' ], 'x', T + i);
	F.sweep(f1, T + 1300);
	F.add(f1, [ 'i', 'A', '::1', '17', '53', '7', '5', '6' ], '#17/53', T + 1300, 3);
	const d = F.dump(f1).join('\n').split('\n');
	assert(f1.n > 1 && f1.chunks.length >= 2);
	for (const l of [ 'x', '', '1 2 o A B', ...F.dump(f1), '5 5 q A B 6 1 1 1 1 x - - -' ]) F.load(f2, l);
	assert.strictEqual(f2.chunks.length, 2); assert.strictEqual(f2.chunks[1].from, f1.chunks[1].from); assert.strictEqual(f2.chunks[1].seq, 1);
	assert.deepStrictEqual(F.dump(f2).join('\n').split('\n'), d); assert.strictEqual(d.length, 1204); assert.strictEqual(f2.n, 0);
	assert(d.some((l) => / 17 53 7 5 6 #17\/53 - - 3$/.test(l)));
	F.forget(f2, T + 1100); const left = F.dump(f2).join('\n').split('\n');
	assert(left.every((l) => +l.split(' ')[0] >= T + 1000) && left.length >= 104 && left.length < 604, String(left.length));
	F.forget(f2, T + 1e6); assert.deepStrictEqual(F.dump(f2), []);
}

/* which rule blocked it, from the kernel's own account (nft monitor trace) */
const Y = load('why.uc'), y = Y.create();
const pk = (id, tab, ch, iif, a, b, l4) => `trace id ${id} ${tab} ${ch} packet: iif "${iif}" ether saddr c6:6e:4d:03:8a:1f ether daddr 94:83:c4:c9:a7:49 ${a.includes(':') ? 'ip6' : 'ip'} saddr ${a} ${b.includes(':') ? 'ip6' : 'ip'} daddr ${b} ip dscp cs0 ip ttl 64 ${l4} `;
const tr = [
	/* rejected by the default of the wan zone; the address changes on the way */
	pk('a1', 'inet np_blocked', 'note', 'eth0', '5.6.7.8', '10.0.0.2', 'ip protocol tcp ip length 60 tcp sport 4000 tcp dport 206 tcp flags == syn'),
	pk('a1', 'inet fw4', 'input', 'eth0', '5.6.7.8', '192.168.1.206', 'ip protocol tcp tcp sport 4000 tcp dport 3389'),
	'trace id a1 inet fw4 input rule iifname { "usb0", "eth0" } jump input_wan comment "!fw4: Handle wan IPv4/IPv6 input traffic" (verdict jump input_wan)',
	'trace id a1 inet fw4 reject_from_wan rule iifname { "usb0", "eth0" } counter packets 1454 bytes 235521 jump handle_reject comment "!fw4: reject wan IPv4/IPv6 traffic" (verdict jump handle_reject)',
	'trace id a1 inet fw4 handle_reject rule meta l4proto tcp reject with tcp reset comment "!fw4: Reject TCP traffic" (verdict drop)',
	/* a rule for one address, no comment, a pipe in it */
	pk('b2', 'inet np_blocked', 'note', 'eth0', '9.9.9.9', '10.0.0.2', 'ip protocol udp udp sport 1 udp dport 53'),
	'trace id b2 inet mine in rule ip saddr 9.9.9.9 counter packets 1 bytes 2 fwmark | x drop (verdict drop)',
	/* no rule: no route */
	pk('c3', 'inet np_blocked', 'lan', 'br-lan', '2409:40c0:f::1', '2a07:a8c0::61:2634', 'ip6 nexthdr tcp ip6 length 44 tcp sport 5 tcp dport 443'),
	'trace id c3 inet fw4 dstnat verdict continue ', 'trace id c3 inet fw4 prerouting policy accept ',
	/* let through after all, and one cut off: nothing is said about them */
	pk('c4', 'inet np_blocked', 'lan', 'br-lan', '2409:40c0:f::7', '2600::7', 'ip6 nexthdr tcp tcp sport 5 tcp dport 443'), 'trace id c4 inet fw4 prerouting policy accept ', 'trace id c4 inet np_blocked post policy accept ',
	pk('c5', 'inet np_blocked', 'lan', 'br-lan', '2409:40c0:f::8', '2600::8', 'ip6 nexthdr tcp tcp sport 5 tcp dport 443'),
	/* a policy; ping has no port */
	pk('d4', 'inet np_blocked', 'lan', 'br-lan', '192.168.8.2', '1.1.1.1', 'ip protocol icmp ip length 84 icmp type echo-request icmp code 0'),
	'trace id d4 inet fw4 forward policy drop ', 'noise', '' ];
assert.strictEqual(Y.read(y, tr.join('\n')), 6);
{ const y2 = Y.create(); Y.known(y2, y.texts); assert.deepStrictEqual(y2.texts, y.texts); Y.read(y2, tr.join('\n')); assert.deepStrictEqual(y2.texts, y.texts, 'the same numbers after a reboot'); }
const w4 = (...a) => { const n = Y.why(y, ...a); return n == null ? null : y.texts[n]; };
assert.strictEqual(w4('i', '10.0.0.2', '5.6.7.8', '6', '206'), 'fw4|reject_from_wan|!fw4: reject wan IPv4/IPv6 traffic|');
assert.strictEqual(w4('i', '10.0.0.2', '77.7.7.7', '6', '206'), 'fw4|reject_from_wan|!fw4: reject wan IPv4/IPv6 traffic|', 'the same port, somebody else');
assert.strictEqual(w4('i', '10.0.0.2', '77.7.7.7', '6', '207'), null);
assert.strictEqual(w4('i', '10.0.0.2', '9.9.9.9', '17', '53'), 'mine|in||ip saddr 9.9.9.9 fwmark   x drop');
assert.strictEqual(w4('i', '10.0.0.2', '9.9.9.8', '17', '53'), null, 'a rule for one address says nothing about others');
assert.strictEqual(w4('o', '2409:40c0:f::1', '2a07:a8c0::61:2634', '6', '443'), 'route');
assert.strictEqual(w4('o', '2409:40c0:f::2', '2a07:a8c0::61:2634', '6', '443'), null);
assert.strictEqual(w4('o', '2409:40c0:f::1', '2600::1', '17', '3478'), 'route', 'the same old address, anywhere');
assert.strictEqual(w4('o', '2409:40c0:f::1', 'fd00::1', '17', '3478'), null);
assert.strictEqual(w4('o', '192.168.8.2', '1.1.1.1', '1', '0'), 'fw4|forward||');
for (const n of [ '7', '8' ]) assert.strictEqual(w4('o', '2409:40c0:f::' + n, '2600::' + n, '6', '443'), null);
assert.strictEqual(w4('o', '192.168.8.2', '9.9.9.9', '1', '0'), 'fw4|forward||', 'the same device');
assert.strictEqual(w4('o', '192.168.8.3', '1.1.1.1', '1', '0'), null, 'another device may have other rules');
for (let i = 0; i < 5000; i++) Y.read(y, pk('e' + i, 'inet x', 'y', 'eth0', '5.5.' + (i >> 8) + '.' + (i & 255), '10.0.0.2', 'ip protocol tcp tcp sport 1 tcp dport 1') + '\ntrace id e' + i + ' inet x y rule ip saddr 1.1.1.1 meta mark ' + i + ' drop (verdict drop)');
assert(y.texts.length <= 200 && y.n <= 1001);
const bf = F.create(20);
assert.strictEqual(F.add(bf, [ 'i', 'R', '5.6.7.8', '6', '206', '0', '3', '0' ], '#6/206', T, null), 3);
assert.strictEqual(F.add(bf, [ 'i', 'R', '5.6.7.8', '6', '206', '0', '2', '0' ], '#6/206', T, 0), 5);
assert.strictEqual(F.overview(bf).open, `${T} ${T} i R 5.6.7.8 6 206 0 5 0 #6/206 - - 0`);
F.add(bf, [ 'o', 'A', 'B', '6', '1', '0', '1', '0' ], '#6/1', T);
F.explain(bf, (...a) => a.join() == 'o,A,B,6,1' ? 7 : assert.fail(a.join()));
assert(/ B 6 1 0 1 0 #6\/1 - - 7$/.test(F.overview(bf).open));

/* rules younger than the trace: known by their number only */
const yy = Y.create();
Y.read(yy, [ pk('d1', 'inet np_blocked', 'lan', 'br-lan', '192.168.8.7', '1.1.1.1', 'ip protocol tcp tcp sport 5 tcp dport 443'), 'trace id d1 inet neophoenix_ks forward unknown rule handle 8 (verdict drop)',
	pk('d2', 'inet np_blocked', 'lan', 'br-lan', '192.168.8.8', '1.1.1.1', 'ip protocol tcp tcp sport 5 tcp dport 443'), 'trace id d2 inet neophoenix_pc forward unknown rule handle 3 (verdict drop)', 'x' ].join('\n'));
assert.strictEqual(yy.texts[Y.why(yy, 'o', '192.168.8.7', '1.1.1.1', '6', '443')], 'neophoenix_ks|forward||');
assert.strictEqual(yy.texts[Y.why(yy, 'o', '192.168.8.8', '1.1.1.1', '6', '443')], 'neophoenix_pc|forward||');
assert(!yy.again);
Y.read(yy, [ pk('d3', 'inet np_blocked', 'lan', 'br-lan', '192.168.8.9', '1.1.1.1', 'ip protocol tcp tcp sport 5 tcp dport 443'), 'trace id d3 inet fw4 forward unknown rule handle 900 (verdict jump handle_reject)', 'trace id d3 inet fw4 handle_reject unknown rule handle 901 (verdict drop)', 'x' ].join('\n'));
assert(Y.why(yy, 'o', '192.168.8.9', '1.1.1.1', '6', '443') == null);
assert(yy.again);

/* a full list still fits into an answer over ubus (1 MB) */
const big = F.create(), bigb = F.create(20), long = 'x'.repeat(60) + '.' + 'y'.repeat(60) + '.' + 'z'.repeat(60) + '.example.com';
for (const [ fl2, n ] of [ [ big, 8000 ], [ bigb, 8000 ] ])
	for (let i = 0; i < n; i++) { const ip = `2001:db8:1234:5678:9abc:def0:${i.toString(16)}:1`; F.learn(fl2, 'c', long, [ ip ]); F.add(fl2, [ 'o', '2001:db8:1234:5678:9abc:def0:1234:5678', ip, '6', '443', '50000', '1234567890', '1234567890' ], '#6/443', T); }
for (const x of [ big, bigb ]) for (let i = 0; i < 499; i++) x.cur.push(F.overview(x).open.split('\n')[0]);
assert(JSON.stringify([ F.overview(big), F.overview(bigb) ]).length < 950000);
assert(F.overview(big).open.endsWith(' - -') && F.overview(big).open.includes('.example.com '), 'the end of a long name is kept');

/* somebody guessing passwords on an open port */
const K = load('knock.uc');
let kn = K.create(), from = 1000;
const hit = (ip, port, t, o = {}) => K.tried(kn, [ o.dir || 'i', '192.168.1.206', ip, '6', port, String(o.from || from++), '0', '0' ], t, o.rx ?? 500);
for (let i = 1; i < 20; i++) assert.strictEqual(hit('5.6.7.8', '3389', T + i), null);
const note = hit('5.6.7.8', '3389', T + 20);
assert(note.kind == 'knock' && note.service == 'Remote Desktop' && note.n == 20 && note.remote == '5.6.7.8');
for (let i = 0; i < 100; i++) assert.strictEqual(hit('5.6.7.8', '3389', T + 21 + i), null, 'once a day');
for (let i = 0; i < 100; i++) for (const [ ip, port, o ] of [ [ '9.9.9.9', '443' ], [ '192.168.1.9', '3389' ], [ '100.100.1.206', '3389' ], [ 'fe80::1', '22' ], [ '5.5.5.5', '3389', { dir: 'o' } ],
	[ '5.5.5.6', '3389', { rx: 60 } ], [ '5.5.5.7', '22', { from: 7 } ] ]) assert.strictEqual(hit(ip, port, T + 1e4, o), null, ip);
for (let i = 0; i < 100; i++) assert.strictEqual(hit('7.7.7.7', '22', T + i * 300), null, 'now and then is no guessing');
/* many: at most one notice in ten minutes and five a day; one IPv6 host is its /64 */
kn = K.create(); let notes = 0;
for (let i = 0; i < 40000; i++) if (hit(`2001:db8:1:2:${(i >> 4).toString(16)}::1`, '22', T + (i >> 3))) notes++;
assert.strictEqual(notes, 1);
kn = K.create(); notes = 0;
for (let i = 0; i < 40000; i++) if (hit(`8.${i / 20 >> 8 & 255}.${i / 20 & 255}.1`, '22', T + i)) notes++;
assert.strictEqual(notes, 5);
/* others cannot make it forget somebody */
kn = K.create();
for (let i = 0; i < 19; i++) hit('5.6.7.8', '22', T + i);
for (let i = 0; i < 3000; i++) hit(`9.9.${i >> 8}.${i & 255}`, '22', T + 30);
assert(kn.n <= 501 && kn.n == Object.keys(kn.by).length, String(kn.n));
assert(hit('5.6.7.8', '22', T + 40));
console.log(`apps: ${Object.keys(cat.apps).length} apps, ${Object.keys(seen).length} domains, ok`);
