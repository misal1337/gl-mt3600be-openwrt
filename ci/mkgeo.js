// Makes the country list of Insights > Flows (htdocs .../cortex/geo.bin) from
// two CSV files "first,last,CC" (IPv4, IPv6): node ci/mkgeo.js v4.csv v6.csv out
// Source: github.com/sapics/ip-location-db, geo-whois-asn-country (CC0 1.0).
//
// geo.bin, gzip: "NPG1", then for IPv4 (addresses as numbers) and IPv6 (their
// first 48 bits): u32 count, the distances between the starts as varints, a
// byte per start: the country's place in the list of codes at the end (2
// letters each; 0 "--": none). A range lasts until the next start.
'use strict';
const fs = require('fs'), zlib = require('zlib');
const [ , , f4, f6, out ] = process.argv;
const v4 = (a) => a.split('.').reduce((n, x) => n * 256 + +x, 0);
const v6 = (a) => {
	const [ h, t ] = a.split('::'), H = h ? h.split(':') : [], T = t ? t.split(':') : [];
	const g = t == null ? H : [ ...H, ...Array(8 - H.length - T.length).fill('0'), ...T ];
	return g.slice(0, 3).reduce((n, x) => n * 65536 + parseInt(x, 16), 0);
};
// not on the Internet, whatever the list says (it has some under AU)
const NONE4 = [ '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3' ];
const NONE6 = [ '::/16', '2001:db8::/32', 'fc00::/6' ];
const codes = [ '--' ], parts = [ Buffer.from('NPG1') ];
const code = (c) => { let i = codes.indexOf(c); if (i < 0) i = codes.push(c) - 1; if (i > 255) throw new Error('too many countries'); return i; };

function family(file, num, bits, none) {
	const at = [];
	let next = 0;
	for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
		const [ a, b, c ] = l.trim().split(',');
		if (!/^[A-Z]{2}$/.test(c || '')) continue;
		const x = num(a), y = num(b);
		if (y < next) continue;               // inside the /48 before it
		const s = Math.max(x, next);
		if (s > next) at.push([ next, 0 ]);
		at.push([ s, code(c) ]);
		next = y + 1;
	}
	at.push([ next, 0 ]);
	for (const x of none) {
		const [ a, l ] = x.split('/'), lo = num(a), hi = lo + 2 ** (bits - l);
		let after = 0;
		for (const e of at) if (e[0] <= hi) after = e[1];
		for (let i = at.length - 1; i >= 0; i--) if (at[i][0] >= lo && at[i][0] <= hi) at.splice(i, 1);
		at.push([ lo, 0 ], [ hi, after ]);
		at.sort((p, q) => p[0] - q[0]);
	}
	const m = at.filter((e, i) => !i || e[1] != at[i - 1][1]);
	const n = Buffer.alloc(4), d = [];
	n.writeUInt32LE(m.length);
	m.forEach((e, i) => { let v = e[0] - (i ? m[i - 1][0] : 0); while (v >= 128) { d.push(v % 128 + 128); v = Math.floor(v / 128); } d.push(v); });
	parts.push(n, Buffer.from(d), Buffer.from(m.map((e) => e[1])));
	console.log(file.split(/[\\/]/).pop(), m.length);
}
family(f4, v4, 32, NONE4);
family(f6, v6, 48, NONE6);
parts.push(Buffer.from(codes.join('')));
const z = zlib.gzipSync(Buffer.concat(parts), { level: 9 });
fs.writeFileSync(out, z);
console.log(codes.length - 1, 'countries', z.length, 'bytes');
