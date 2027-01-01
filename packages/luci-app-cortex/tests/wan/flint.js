#!/usr/bin/env node
/*
 * Gateway Ports on the Flint 2: six ports (eth1 = WAN, lan1 to lan5 = LAN),
 * each switched to WAN and back by its drop-down, over the real cortex/wan.js;
 * and the MAC address of its own a LAN port has while it is a WAN (portMac).
 *
 *   node flint.js
 */
'use strict';
const P=['eth1','lan1','lan2','lan3','lan4','lan5'];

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

const MAC = Object.fromEntries([ 1, 2, 3, 4, 5 ].map((n) => [ `lan${n}`, `02:00:5e:${n}0:53:01` ]));

function router({ ap, wifi = true, macs = true } = {}) {
	const conf = {
		network: [ { '.name': 'br', '.type': 'device', name: 'br-lan', type: 'bridge', ports: [ 'lan1','lan2','lan3','lan4','lan5' ] },
			{ '.name': 'lan', '.type': 'interface', proto: 'static', device: 'br-lan' },
			{ '.name': 'wan', '.type': 'interface', proto: 'pppoe', device: 'eth1', username: 'u', password: 'p' },
			{ '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: '@wan' } ],
		firewall: [ { '.name': 'z', '.type': 'zone', name: 'wan', network: [ 'wan', 'wan6' ] } ],
		wireless: wifi ? [ { '.name': 'radio1', '.type': 'wifi-device' }, { '.name': 'ap', '.type': 'wifi-iface', mode: 'ap', network: 'lan', device: 'radio1' } ] : [],
		neophoenix: macs ? [ Object.assign({ '.name': 'portmac', '.type': 'portmac' }, MAC) ] : ap ? [ { '.name': 'mode', '.type': 'mode', mode: 'ap' } ] : []
	};
	let seq = 0;
	const find = (c, s) => (conf[c] || []).find((x) => x['.name'] == s);
	const uci = {
		sections: (c, t) => (conf[c] || []).filter((s) => !t || s['.type'] == t),
		get: (c, s, o) => o == null ? find(c, s) : find(c, s)?.[o],
		set: (c, s, o, v) => { find(c, s)[o] = v; },
		unset: (c, s, o) => { delete find(c, s)[o]; },
		add: (c, t, n = `cfg${++seq}`) => { (conf[c] ??= []).push({ '.name': n, '.type': t }); return n; },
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

	Object.assign(page, { ports: P, live: {}, list() {}, update() {}, connLabel: (n) => n, portSpeed: () => '', chipOf: () => '',
		snap: { ports: P.map((device)=>({ device, up: true, speed: 1000 })) } });

	const walk = (n, f, out = []) => { if (n && typeof n == 'object') { if (f(n)) out.push(n); [].concat(n.kids || [], n.cells || []).forEach((k) => walk(k, f, out)); } return out; };
	const cell = (dev) => walk(page.portsBox(), (n) => n.cells)[0].cells[P.indexOf(dev)];
	const opts = (dev) => { const c = cell(dev); return c.tag == 'select' ? c.kids.map((o) => o.kids[0]) : null; };
	const pick = (dev, i, yes = true) => {
		const c = cell(dev);

		modal = note = null;
		c.attr.change({ target: { value: c.kids[i].attr.value } });
		if (modal && yes) walk({ kids: modal.b }, (n) => /negative/.test(n.attr?.class || ''))[0].attr.click();
		return note ? 'refused' : 'ok';
	};
	const mac = (p) => conf.network.find((x) => x['.type'] == 'device' && x.name == p)?.macaddr || '';
	const macsNow = () => P.map((p) => mac(p) ? p : '').filter(Boolean).join(' ');
	const state = () => P.map((p) => L.toArray(find('network', 'br').ports).includes(p) ? 'LAN' : wan.wans().find((w) => wan.portOf(w['.name']) == p)?.['.name'] || '?').join(' ');

	return { opts, pick, state, mac, macsNow, wan, find, conf: () => JSON.stringify(conf), cell };
}

let fail = 0;
const eq = (what, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) { fail++; console.log(`FAIL ${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); } };


let r = router();

eq('default', [ r.state(), r.macsNow() ], [ 'wan LAN LAN LAN LAN LAN', '' ]);
for (const p of P) eq(`choices of ${p}`, r.opts(p)?.length, 2);
for (const p of P.slice(1)) {
	r = router();
	const first = r.conf();
	eq(`${p} to WAN`, [ r.pick(p, 1), r.state(), r.macsNow(), r.mac(p) ], [ 'ok', P.map((x) => x == 'eth1' ? 'wan' : x == p ? 'wan2' : 'LAN').join(' '), p, MAC[p] ]);
	r.pick(p, 0);
	eq(`${p} back: no device section left`, [ r.state(), r.macsNow(), JSON.parse(r.conf()).network.length ], [ 'wan LAN LAN LAN LAN LAN', '', JSON.parse(first).network.length ]);
}

r = router();
for (const p of P.slice(1)) eq(`${p}, one after the other`, r.pick(p, 1), 'ok');
eq('six WANs, all different', [ r.state(), r.macsNow(), new Set(P.slice(1).map(r.mac)).size ], [ 'wan wan2 wan3 wan4 wan5 wan7', 'lan1 lan2 lan3 lan4 lan5', 5 ]);
for (const p of P) r.pick(p, 0);
eq('all LAN again', [ r.state(), r.macsNow() ], [ 'LAN LAN LAN LAN LAN LAN', '' ]);

r = router({ wifi: false });
for (const p of P.slice(1, 5)) r.pick(p, 1);
eq('no Wi-Fi: the last LAN port stays', [ r.pick('lan5', 1), r.mac('lan5') ], [ 'refused', '' ]);

/* a connection moved between ports: the address belongs to the port */
r = router();
r.wan.movePort('wan', 'lan3', P);
eq('WAN moved to lan3', [ r.state(), r.macsNow() ], [ 'LAN LAN LAN wan LAN LAN', 'lan3' ]);
r.wan.movePort('wan', 'lan4', P);
eq('and on to lan4', [ r.state(), r.macsNow() ], [ 'LAN LAN LAN LAN wan LAN', 'lan4' ]);
r.wan.movePort('wan', 'eth1', P);
eq('and back to eth1', [ r.state().split(' ').sort().join(' '), r.macsNow() ], [ 'LAN LAN LAN LAN LAN wan', '' ]);

/* MAC Address Clone wins, and gives way when it is turned off */
r = router();
r.pick('lan2', 1);
r.wan.save('wan2', Object.assign(r.wan.read(r.find('network', 'wan2')), { macaddr: '02:00:5e:99:53:01' }), P);
eq('MAC Address Clone', [ r.macsNow(), r.find('network', 'wan2').macaddr ], [ '', '02:00:5e:99:53:01' ]);
r.wan.save('wan2', Object.assign(r.wan.read(r.find('network', 'wan2')), { macaddr: '' }), P);
eq('Clone off', r.macsNow(), 'lan2');

/* what else the port's device section holds stays */
r = router();
r.wan.devMtu('lan1', true, null);
r.pick('lan1', 1);
eq('with an MTU', r.mac('lan1'), MAC.lan1);
r.pick('lan1', 0);
eq('the MTU stays', JSON.parse(r.conf()).network.find((x) => x.name == 'lan1'), { '.name': 'cfg1', '.type': 'device', name: 'lan1', mtu: '1508' });

r = router({ macs: false });
r.pick('lan1', 1);
eq('a router without the list: nothing set', r.macsNow(), '');

console.log(fail ? `flint: ${fail} failed` : 'flint: ok');
process.exit(fail ? 1 : 0);
