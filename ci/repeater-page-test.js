// Settings > Repeater (view/cortex/set/repeater.js) with a made-up router: the
// saved networks keep their places while the router switches, a band that cannot
// be scanned says why, and no list ends up as "[object HTMLDivElement]" (an
// array put into the page as one child). Run by lint.sh
'use strict';
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, '../packages/luci-app-cortex/htdocs/luci-static/resources/view/cortex/set/repeater.js'), 'utf8');
String.prototype.format ??= function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };
let bad = 0;
const ok = (name, got, want) => { const a = JSON.stringify(got), b = JSON.stringify(want); console.log(a === b ? `PASS repeater page: ${name}` : `FAIL repeater page: ${name}: ${a}, not ${b}`); if (a !== b) bad = 1; };
/* as LuCI: the children are a node or a list of nodes and texts; anything else becomes its text */
const txt = (c) => c == null ? '' : c.T !== undefined ? c.T : Array.isArray(c) ? c.map(() => '[object HTMLDivElement]').join(',') : String(c);
const kids = (c) => (Array.isArray(c) ? c : [ c ]).map(txt).join('|');
const E = (t, a, c) => ({ T: kids(a && a.constructor === Object && a.T === undefined ? c : a), isConnected: true, contains: () => false });
const ups = (o, act, prio = {}) => o.map((n) => ({ id: n.toLowerCase(), ssid: n, radio: 'radio1', encryption: 'psk2', active: n == act, prio: prio[n] || 0 }));

function page(replies) {
	let rows = [], tell = [];
	const set = { table: (c, r) => { if (c.length == 7) rows = r.map((u) => u.ssid); return { T: kids(r.map((x) => x.ssid)) }; }, box: (t, i, b) => ({ T: kids(b) }), info: (t) => ({ T: t }), status: (o, t) => ({ T: t }), chip: (t) => ({ T: t }), toast: (...a) => tell.push(a[1]) };
	const ui = { addNotification: () => tell.push('TOP'), hideModal() {}, showModal() {} };
	const v = new Function('view', 'dom', 'ui', 'rpc', 'set', 'data', 'cui', 'E', '_', 'L', 'document', 'setTimeout', 'clearTimeout', src)(
		{ extend: (o) => o }, { content: (n, c) => { n.T = kids(c); } }, ui,
		{ declare: (d) => (...a) => Promise.resolve(replies[d.method]?.(...a) ?? { ok: true }) }, set, { icon: () => '' }, { icon: () => '' }, E, (s) => s,
		{ resolveDefault: (p, d) => Promise.resolve(p).catch(() => d), url: (u) => u }, { activeElement: null }, () => 0, () => {});
	return { v, rows: () => rows.join(' '), tell, start: (st) => v.render([ null, st, {} ]), see: (st) => { v.st = st; v.draw(); } };
}
const st = (order, act, up, on, prio) => ({ enabled: true, uplinks: ups(order, act, prio), station: { ssid: on, radio: 'radio1' }, wwan: { up }, radios: [ { name: 'radio1', band: '5g' }, { name: 'radio0', band: '2g' } ] });

(async () => {
	let now = st([ 'Home', 'Hotel', 'Cafe' ], 'Home', true, 'Home'), p = page({ status: () => now, prefer: () => { now = st([ 'Hotel', 'Home', 'Cafe' ], 'Hotel', false, 'Home'); } });
	p.start(now); ok('as the router has them', p.rows(), 'Home Hotel Cafe');
	const go = p.v.pick(now.uplinks[1], true); ok('at the click', p.rows(), 'Home Hotel Cafe');
	await go; ok('the router has reordered them: the rows stay', p.rows(), 'Home Hotel Cafe'); ok('nothing on top moves the page', p.tell, [ 'Switching to Hotel…' ]);
	p.see(st([ 'Hotel', 'Home', 'Cafe' ], 'Hotel', true, 'Home')); ok('still on the old one', p.rows(), 'Home Hotel Cafe');
	p.see(st([ 'Hotel', 'Home', 'Cafe' ], 'Hotel', true, 'Hotel')); ok('connected: the new order', p.rows(), 'Hotel Home Cafe');

	now = st([ 'Home', 'Hotel', 'Cafe' ], 'Home', true, 'Home'); p = page({ status: () => now, prefer: () => ({ ok: false, error: 'no' }) }); p.start(now);
	await p.v.pick(now.uplinks[2], true); ok('refused: as before', p.rows(), 'Home Hotel Cafe');
	now = st([ 'Home', 'Hotel', 'Cafe' ], 'Home', true, 'Home', { Cafe: 1, Home: 2 }); p = page({ status: () => now }); p.start(now); ok('by priority', p.rows(), 'Cafe Home Hotel');

	p = page({ status: () => now, scan: (r) => r == 'radio0' ? { results: [], error: 'The radio is busy.' } : { results: [ { ssid: 'Net', encryption: 'psk2', channel: 36, signal: -50, quality: 80 } ] } });
	p.start(now); await p.v.doScan(); ok('a band that failed says why', [ /2\.4 GHz: The radio is busy\./.test(p.v.root.T), /\[object/.test(p.v.root.T) ], [ true, false ]);
	process.exit(bad);
})().catch((e) => { console.log('FAIL repeater page:', e.stack); process.exit(1); });
