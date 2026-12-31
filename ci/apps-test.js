// The app counter (cortex/appcount.uc) and its catalogue, run by node: the
// module uses only what ucode and JavaScript share, plus the shims below.
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const R = path.join(__dirname, '../packages/luci-app-cortex/root/usr/share/');
const src = fs.readFileSync(R + 'ucode/cortex/appcount.uc', 'utf8');
const names = [...src.matchAll(/^export function (\w+)/gm)].map((m) => m[1]);
const shim = `const keys = Object.keys, length = (x) => x == null ? null : x.length, push = (a, v) => a.push(v), lc = (s) => s.toLowerCase(),
	rtrim = (s, c) => { while (s.endsWith(c)) s = s.slice(0, -1); return s; }, index = (s, x) => s.indexOf(x), substr = (s, o, n) => s.substr(o, n),
	ord = (s, o) => o < s.length ? s.charCodeAt(o) : null, split = (s, x) => s.split(x), join = (x, a) => a.join(x), max = Math.max,
	arrtoip = (b) => b.length == 4 ? b.join('.') : b.reduce((a, v, i) => i % 2 ? a : a.concat(((v << 8) | b[i + 1]).toString(16)), []).join(':');`;
const m = new Function(shim + src.replace(/^export /gm, '') + `\nreturn { ${names.join(', ')} };`)();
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
assert.strictEqual(m.count(st, '192.168.8.2 1.2.3.4 6 443 100 10\nfd00::2 1.2.3.4 17 443 5 1\n192.168.8.2 9.9.9.9 6 443 7 7\nbad line\n192.168.8.2 9.9.9.9 6 3389 1 1\n192.168.8.2 17.5.7.8 6 443 2 2\n', T), 5);
const by = (now) => Object.fromEntries(m.status(st, now).apps.map((a) => [ a.id, [ a.rx, a.tx ] ]));
assert.deepStrictEqual(by(T), { youtube: [ 105, 11 ], '#6/443': [ 7, 7 ], rdp: [ 1, 1 ], apple: [ 2, 2 ] });
/* the same address asked for under a name that is no app: this device only */
m.learn(st, '192.168.8.2', 'shop.example.com', [ '1.2.3.4' ], T);
m.count(st, '192.168.8.2 1.2.3.4 6 443 50 0\n192.168.8.3 1.2.3.4 6 443 50 0', T + 3600);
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
console.log(`apps: ${Object.keys(cat.apps).length} apps, ${Object.keys(seen).length} domains, ok`);
