// The app counter (cortex/appcount.uc), its catalogue and the flow list
// (cortex/flowlog.uc), run by node: the modules use only what ucode and JavaScript share, plus the shims below.
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const R = path.join(__dirname, '../packages/luci-app-cortex/root/usr/share/');
const shim = `const keys = Object.keys, length = (x) => x == null ? null : x.length, push = (a, v) => a.push(v), lc = (s) => s.toLowerCase(),
	rtrim = (s, c) => { while (s.endsWith(c)) s = s.slice(0, -1); return s; }, index = (s, x) => s.indexOf(x), substr = (s, o, n) => s.substr(o, n),
	ord = (s, o) => o < s.length ? s.charCodeAt(o) : null, split = (s, x) => s.split(x), join = (x, a) => a.join(x), max = Math.max, min = Math.min, match = (s, r) => s.match(r), shift = (a) => a.shift(),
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
assert.deepStrictEqual(o.open.split('\n'), [ `${T + 30} ${T} o A 1.1.1.1 6 443 5000 30 3 #6/443 www.example.com`,
	`${T + 30} ${T + 30} o B 1.1.1.1 6 443 5000 1 1 #6/443 other.example.com`, `${T + 30} ${T + 30} i A 2.2.2.2 17 53 77 3 4 #6/443 -` ]);
F.sweep(fl, T + 100); assert.strictEqual(fl.n, 3);
F.sweep(fl, T + 300); o = F.overview(fl);
assert.strictEqual(fl.n, 0); assert.strictEqual(o.open, ''); assert.strictEqual(o.cur.split('\n').length, 3);
/* it has an end: the newest 50,000 finished ones, the open ones and the names too */
for (let i = 0; i < 60000; i++) { F.add(fl, [ 'o', 'A', '3.3.3.3', '6', '443', String(i), '1', '1' ], 'x', T + 400 + (i >> 5)); if (i % 1000 == 0) F.sweep(fl, T + 400 + (i >> 5)); }
F.sweep(fl, T + 9e5); o = F.overview(fl);
assert.strictEqual(o.max, 50000); assert.strictEqual(o.chunks.length, 100); assert.strictEqual(fl.n, 0);
assert(o.chunks.every((c, i) => c[2] == 500 && (!i || c[0] == o.chunks[i - 1][0] + 1)));
assert.strictEqual(F.chunk(fl, o.chunks[0][0]).text.split('\n').length, 500); assert.strictEqual(F.chunk(fl, 0).text, null);
for (let i = 0; i < 9000; i++) F.add(fl, [ 'o', 'A', '4.4.4.4', '6', '443', String(i), '1', '1' ], 'x', T + 1e6);
assert(fl.n <= 8000);
for (let i = 0; i < 30000; i++) F.learn(fl, 'A', 'n.example.com', [ `9.${i >> 16}.${(i >> 8) & 255}.${i & 255}` ]);
assert(Object.keys(fl.names).length + Object.keys(fl.old).length <= 8010);
console.log(`apps: ${Object.keys(cat.apps).length} apps, ${Object.keys(seen).length} domains, ok`);
