#!/usr/bin/env node
/*
 * Gateway Ports (view/cortex/set/internet.js portsBox) over the real
 * cortex/wan.js: both ports switched between WAN and LAN by their
 * drop-downs, as on the Beryls (eth0 = WAN, eth1 = LAN).
 *
 *   node ports.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const RES = path.join(__dirname, '../../htdocs/luci-static/resources');
const L = { toArray: (x) => x == null || x === '' ? [] : Array.isArray(x) ? x : String(x).split(/\s+/).filter(Boolean), resolveDefault: () => new Promise(() => {}) };
if (!String.prototype.format) String.prototype.format = function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };

/* any property or call of a module that does not matter here */
const any = () => new Proxy(function () {}, { get: (t, k) => k === Symbol.toPrimitive ? () => '' : any(), apply: () => any() });
const load = (file, given) => {
	const code = fs.readFileSync(path.join(RES, file), 'utf8');
	const names = [ ...code.matchAll(/^'require ([\w./-]+)(?: as (\w+))?';/gm) ].map((m) => m[2] || m[1].split('.').pop());
	const all = Object.assign(Object.fromEntries(names.map((n) => [ n, any() ])), given);

	return new Function(...Object.keys(all), code)(...Object.values(all));
};

function router({ ap, wifi = true } = {}) {
	const conf = {
		network: [ { '.name': 'br', '.type': 'device', name: 'br-lan', type: 'bridge', ports: [ 'eth1' ] },
			{ '.name': 'lan', '.type': 'interface', proto: 'static', device: 'br-lan' },
			{ '.name': 'wan', '.type': 'interface', proto: 'pppoe', device: 'eth0', username: 'u', password: 'p' },
			{ '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: '@wan' } ],
		firewall: [ { '.name': 'z', '.type': 'zone', name: 'wan', network: [ 'wan', 'wan6' ] } ],
		wireless: wifi ? [ { '.name': 'radio1', '.type': 'wifi-device' }, { '.name': 'ap', '.type': 'wifi-iface', mode: 'ap', network: 'lan', device: 'radio1' } ] : [],
		neophoenix: ap ? [ { '.name': 'mode', '.type': 'mode', mode: 'ap' } ] : []
	};
	const find = (c, s) => (conf[c] || []).find((x) => x['.name'] == s);
	const uci = {
		sections: (c, t) => (conf[c] || []).filter((s) => !t || s['.type'] == t),
		get: (c, s, o) => o == null ? find(c, s) : find(c, s)?.[o],
		set: (c, s, o, v) => { find(c, s)[o] = v; },
		unset: (c, s, o) => { delete find(c, s)[o]; },
		add: (c, t, n) => { (conf[c] ??= []).push({ '.name': n, '.type': t }); return n; },
		remove: (c, s) => { conf[c] = conf[c].filter((x) => x['.name'] != s); }
	};
	const put = (c, s, o, v) => v == null || v === '' || Array.isArray(v) && !v.length ? delete find(c, s)[o] : uci.set(c, s, o, v);
	const set = { put, commit: () => Promise.resolve(), mask2bits: () => 24, bits2mask: () => '', cidr: () => null,
		table: (cols, rows) => ({ cells: rows.map((r) => cols[1][1](r)) }) };
	const E = (tag, attr, kids) => ({ tag, attr: attr || {}, kids: [].concat(kids ?? []) });
	const vui = { io: {}, wanGuard: () => null };
	const wan = load('cortex/wan.js', { baseclass: { extend: (o) => o }, uci, set, vlan: { model: () => null }, vui, L, _: (s) => s });
	let modal = null, note = null;
	const ui = { showModal: (t, b) => { modal = { t, b }; }, hideModal: () => { modal = null; }, addNotification: () => { note = true; } };
	const inet = load('cortex/inet.js', { baseclass: { extend: (o) => o }, uci, set, wan, L, E, _: (s) => s, rpc: { declare: () => () => new Promise(() => {}) } });
	const page = load('view/cortex/set/internet.js', { view: { extend: (o) => o }, inet, uci, set, ui, wan, vui, L, E, _: (s) => s, confirm: () => true,
		wanform: { removeExtras: () => {} }, data: { icon: () => '', portLabel: () => 'LAN', portTile: () => '' },
		rpc: { declare: () => () => new Promise(() => {}) } });

	Object.assign(page, { ports: [ 'eth0', 'eth1' ], live: {}, list() {}, update() {}, connLabel: (n) => n, portSpeed: () => '', chipOf: () => '',
		snap: { ports: [ { device: 'eth0', up: true, speed: 1000 }, { device: 'eth1', up: true, speed: 1000 } ] } });

	const walk = (n, f, out = []) => { if (n && typeof n == 'object') { if (f(n)) out.push(n); [].concat(n.kids || [], n.cells || []).forEach((k) => walk(k, f, out)); } return out; };
	const cell = (dev) => walk(page.portsBox(), (n) => n.cells)[0].cells[dev == 'eth0' ? 0 : 1];
	const opts = (dev) => { const c = cell(dev); return c.tag == 'select' ? c.kids.map((o) => o.kids[0]) : null; };
	const pick = (dev, i, yes = true) => {
		const c = cell(dev);

		modal = note = null;
		c.attr.change({ target: { value: c.kids[i].attr.value } });
		if (modal && yes) walk({ kids: modal.b }, (n) => /negative/.test(n.attr?.class || ''))[0].attr.click();
		return note ? 'refused' : 'ok';
	};
	const state = () => [ 'eth0', 'eth1' ].map((p) => L.toArray(find('network', 'br').ports).includes(p) ? 'LAN' : wan.wans().find((w) => wan.portOf(w['.name']) == p)?.['.name'] || '?').join(' ');

	return { opts, pick, state, conf: () => JSON.stringify(conf), cell };
}

let fail = 0;
const eq = (what, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) { fail++; console.log(`FAIL ${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); } };

/* 0 = LAN, 1 = WAN in the drop-down */
let r = router(), first = r.conf();
eq('default', r.state(), 'wan LAN');
eq('choices', [ r.opts('eth0'), r.opts('eth1') ], [ [ 'LAN', 'wan' ], [ 'LAN', 'wan2' ] ]);
r.pick('eth0', 0, false); eq('cancelled', r.conf(), first);
r.pick('eth0', 0); eq('both LAN', r.state(), 'LAN LAN');
eq('choices, both LAN', [ r.opts('eth0'), r.opts('eth1') ], [ [ 'LAN', 'wan' ], [ 'LAN', 'wan2' ] ]);
r.pick('eth0', 1); eq('back', r.conf(), first);
r.pick('eth0', 0); r.pick('eth1', 1); eq('swapped', r.state(), 'LAN wan2');
r.pick('eth0', 1); eq('both WAN', r.state(), 'wan wan2');
r.pick('eth1', 0); eq('back from both', r.state(), 'wan LAN');
r.pick('eth0', 0); r.pick('eth1', 1); r.pick('eth1', 0); eq('both LAN again', r.state(), 'LAN LAN');
r.pick('eth0', 1); r.pick('eth1', 1); eq('both WAN again', r.state(), 'wan wan2');

r = router({ wifi: false });
eq('no Wi-Fi: the last LAN port', [ r.pick('eth1', 1), r.state() ], [ 'refused', 'wan LAN' ]);
r.pick('eth0', 0); r.pick('eth1', 1);
eq('no Wi-Fi: the last LAN port, swapped', [ r.pick('eth0', 1), r.state() ], [ 'refused', 'LAN wan2' ]);

eq('Access Point: nothing to choose', router({ ap: true }).opts('eth0'), null);

console.log(fail ? `${fail} failed` : 'Gateway Ports: ok');
process.exit(fail ? 1 : 0);
