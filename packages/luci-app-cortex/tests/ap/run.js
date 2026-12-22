#!/usr/bin/env node
/*
 * Host unit tests for the dashboard chart's sources (view/cortex/dashboard.js
 * uplinkDev, updateSources) in Access Point mode, and that Router mode is as
 * it was. The view is loaded with LuCI's modules stubbed.
 *
 *   node run.js [dashboard.js]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const code = fs.readFileSync(process.argv[2] || path.join(__dirname, '../../htdocs/luci-static/resources/view/cortex/dashboard.js'), 'utf8');

function load() {
	const any = () => new Proxy(function () {}, { get: (t, k) => k == Symbol.toPrimitive ? () => '' : any(), apply: () => any(), construct: () => any() });
	const names = [ ...code.matchAll(/^'require ([\w./-]+)(?: as (\w+))?';/gm) ].map((m) => m[2] || m[1].replace(/[^a-zA-Z0-9_]/g, '_'));
	const own = { uci: { get: () => null }, view: { extend: (o) => o }, dom: { content: () => {} },
		cui: { store: () => null }, data: { connName: (n) => n, wanLabel: (n) => n } };
	const env = { L: { toArray: (x) => x == null ? [] : [].concat(x), resolveDefault: () => Promise.resolve() }, _: (s) => s, E: () => ({}), document: any(), window: any() };
	const args = Object.assign({}, env);
	names.forEach((n) => { args[n] = own[n] || any(); });
	return new Function(...Object.keys(args), `${code.replace(/^return view\.extend\(/m, 'const V = view.extend(')}\nreturn { V, uplinkDev };`)(...Object.values(args));
}

/* the devices the Internet view offers, and the one the card follows */
function run(m, snap, activeOnly = true) {
	const dev = m.uplinkDev(snap, '__first');
	const self = Object.assign(Object.create(m.V), { snap, dev, activeOnly, chartView: 'internet', isp: null, sourceMenu: { value: '' }, drawPick() {} });
	self.updateSources();
	return [ dev && dev.name, Array.from(self.sources.keys()).join() ];
}

const port = (device, up = true) => ({ device, up });
const lan = { interface: 'lan', device: 'br-lan', l3_device: 'br-lan', up: true, proto: 'dhcp' };
const lan6 = { interface: 'lan6', device: 'br-lan', l3_device: 'br-lan', up: true, proto: 'dhcpv6' };
const wan = (up) => ({ interface: 'wan', device: 'eth1', l3_device: 'eth1', up, available: true, proto: 'dhcp', 'ipv4-address': up ? [ { address: '192.0.2.2' } ] : [] });
const snap = (o) => Object.assign({ uplink: { kind: 'lan', iface: lan }, wans: [], lan, ports: [], wifaces: [], devices: { eth1: { link: { carrier: true } } }, netcfg: {}, clients: [] }, o);
const gw = (p) => [ { gateway: false, port: 'eth0' }, { gateway: true, port: p } ];

let bad = 0;
function eq(name, got, want) {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) bad++;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)} != ${JSON.stringify(want)}`}`);
}

const two = [ port('eth0'), port('eth1') ];
eq('AP, one cable', run(load(), snap({ ports: [ port('eth0', false), port('eth1') ] })), [ 'eth1', 'eth1' ]);
eq('AP, two cables, router on eth1', run(load(), snap({ ports: two, clients: gw('eth1') })), [ 'eth1', 'eth1' ]);
eq('AP, two cables, router on eth0', run(load(), snap({ ports: two, clients: gw('eth0') })), [ 'eth0', 'eth0' ]);
eq('AP with IPv6', run(load(), snap({ ports: two, clients: gw('eth1'), wans: [ lan6 ] })), [ 'eth1', 'eth1' ]);
const m = load();
run(m, snap({ ports: two, clients: gw('eth1') }));
eq('AP, the router is quiet for a while', run(m, snap({ ports: two })), [ 'eth1', 'eth1' ]);
eq('AP, its cable is out', run(m, snap({ ports: [ port('eth0'), port('eth1', false) ] })), [ 'eth0', 'eth0' ]);
eq('Router, Internet up', run(load(), snap({ uplink: { kind: 'wan', iface: wan(true) }, wans: [ wan(true) ], ports: two })), [ 'eth1', 'eth1' ]);
eq('Router, WAN down, gateway on the LAN', run(load(), snap({ wans: [ wan(false) ], ports: two, clients: gw('eth0') })), run(load(), snap({ wans: [ wan(false) ], ports: two })));
eq('Router, no uplink', run(load(), snap({ uplink: null, wans: [ wan(false) ], ports: two })), [ 'br-lan', 'eth1' ]);
process.exit(bad ? 1 : 0);
