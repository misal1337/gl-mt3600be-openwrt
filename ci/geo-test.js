// The country lookup (cortex/geo.js) on its list (cortex/geo.bin), run by node
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const D = path.join(__dirname, '../packages/luci-app-cortex/htdocs/luci-static/resources/cortex/');
global.window = global;
global.fetch = async () => new Response(fs.readFileSync(D + 'geo.bin'));
const geo = new Function('baseclass', 'L', fs.readFileSync(D + 'geo.js', 'utf8'))({ extend: (o) => o }, { resource: (x) => x });
geo.load().then(() => {
	for (const [ ip, c ] of [ [ '1.0.0.0', 'AU' ], [ '1.0.1.7', 'CN' ], [ '192.168.8.1', '' ], [ '192.167.1.1', 'IT' ], [ '192.169.0.1', 'US' ], [ '172.20.1.1', '' ], [ '203.0.113.9', '' ], [ '10.0.0.1', '' ], [ '100.100.1.5', '' ], [ '0.0.0.0', '' ], [ '255.255.255.255', '' ],
		[ 'fd00::2', '' ], [ 'fe80::1', '' ], [ '::1', '' ], [ '2001:200::1', 'AU' ] ])
		assert.strictEqual(geo.country(ip), c, ip);
	/* with the CSV files as arguments: every range's first and last address */
	let n = 0, bad = 0;
	for (const f of process.argv.slice(2)) for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
		const [ a, b, c ] = l.trim().split(',');
		if (c) for (const ip of [ a, b ]) { n++; if (geo.country(ip) != c) bad++; }
	}
	for (const c of [ 'IN', 'US', 'DE', 'SG' ]) assert(fs.existsSync(D + `flags/${c.toLowerCase()}.svg`), c);
	console.log(`geo: ok${n ? `, ${bad} of ${n} range ends differ` : ''}`);
}).catch((e) => { console.error(e); process.exit(1); });
