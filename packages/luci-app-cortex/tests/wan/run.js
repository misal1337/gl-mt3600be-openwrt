#!/usr/bin/env node
/*
 * Host unit tests for cortex/wan.js read()/save() of IPv4 over IPv6
 * (DS-Lite, MAP-E, MAP-T) on WAN connections: uci is an in-memory store, LuCI's baseclass and the VLAN
 * modules are stubbed; cortex/set.js's put() semantics are copied (an
 * empty value unsets). Addresses are documentation ones (RFC 3849/5737).
 *
 *   node run.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '../../htdocs/luci-static/resources/cortex/wan.js');
const L = { toArray: (x) => x == null || x === '' ? [] : Array.isArray(x) ? x : String(x).split(/\s+/).filter(Boolean) };

function world(sections, sqm) {
	const confs = { network: sections.map((s) => Object.assign({}, s)), dhcp: [], sqm: (sqm || []).map((s) => Object.assign({}, s)), firewall: [ { '.name': 'wanzone', '.type': 'zone', name: 'wan', network: [ 'wan' ] } ] };
	let nid = 0;
	const find = (c, sid) => (confs[c] || []).filter((s) => s['.name'] == sid)[0];
	const uci = {
		sections: (c, t) => confs[c].filter((s) => !t || s['.type'] == t),
		get: (c, sid, o) => o == null ? find(c, sid) : find(c, sid)?.[o],
		set: (c, sid, o, v) => { find(c, sid)[o] = v; },
		unset: (c, sid, o) => { delete find(c, sid)[o]; },
		add: (c, t, name) => { const sid = name || `new${++nid}`; confs[c].push({ '.name': sid, '.type': t }); return sid; },
		remove: (c, sid) => { confs[c] = confs[c].filter((s) => s['.name'] != sid); }
	};
	const ip2n = (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip.split('.').reduce((a, b) => a * 256 + +b, 0) : null;
	const set = {
		put(c, sid, o, v) {
			const empty = v == null || v === '' || (Array.isArray(v) && !v.length);

			if (empty) { if (uci.get(c, sid, o) != null) uci.unset(c, sid, o); }
			else uci.set(c, sid, o, v);
		},
		mask2bits: (m) => { const n = ip2n(m); return n == null ? (/^\d+$/.test(m) ? +m : null) : n.toString(2).replace(/0+$/, '').length; },
		bits2mask: (b) => { const n = b ? (0xffffffff << (32 - b)) >>> 0 : 0; return [ 24, 16, 8, 0 ].map((s) => (n >>> s) & 255).join('.'); },
		cidr(s) { const ip = L.toArray(s?.ipaddr)[0]; return ip ? (ip.indexOf('/') > 0 ? ip : `${ip}/${this.mask2bits(s.netmask || '255.255.255.0') ?? 24}`) : null; }
	};
	const code = fs.readFileSync(SRC, 'utf8');
	const wan = new Function('baseclass', 'uci', 'set', 'vlan', 'vui', 'L', '_', code)({ extend: (o) => o }, uci, set, { model: () => null }, {}, L, (s) => s);

	return { wan, confs, net: (sid) => find('network', sid) || null };
}

let pass = 0, fail = 0;

function t(name, fn) {
	try { fn(); pass++; }
	catch (e) { fail++; console.log(`FAIL ${name}: ${e.message}`); }
}

function eq(a, b, what) {
	if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
}

const WAN = [ { '.name': 'wan', '.type': 'interface', proto: 'dhcp', device: 'eth1' },
	{ '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: 'eth1', reqaddress: 'try', reqprefix: 'auto' } ];

t('untouched DHCP and PPPoE saves change nothing', () => {
	for (const w of [ WAN, [ { '.name': 'wan', '.type': 'interface', proto: 'pppoe', device: 'eth1', username: 'u', password: 'p', ipv6: 'auto' } ] ]) {
		const { wan, net } = world(w);
		const a = JSON.stringify([ net('wan'), net('wan6') ]);

		wan.save('wan', wan.read(net('wan')), [ 'eth1' ]);
		eq(JSON.stringify([ net('wan'), net('wan6') ]), a, w[0].proto);
	}
});

t('DHCP to DS-Lite: the interface is the tunnel over wan6', () => {
	const { wan, net } = world(WAN);
	const v = wan.read(net('wan'));

	eq([ v.proto, v.v6mode ], [ 'dhcp', 'dhcpv6' ], 'read');
	Object.assign(v, { proto: 'v4v6', v4v6: 'dslite', aftr: 'aftr.example.net' });
	wan.save('wan', v, [ 'eth1' ]);
	eq([ net('wan').proto, net('wan').peeraddr, net('wan').tunlink, net('wan').device ], [ 'dslite', 'aftr.example.net', 'wan6', 'eth1' ], 'tunnel');
	eq([ net('wan6').proto, net('wan6').device, net('wan6').iface_dslite, net('wan6').iface_map ], [ 'dhcpv6', 'eth1', '0', '0' ], 'companion');
	const r = wan.read(net('wan'));
	eq([ r.proto, r.v4v6, r.aftr, r.port, r.v6mode ], [ 'v4v6', 'dslite', 'aftr.example.net', 'eth1', 'dhcpv6' ], 'reads back');
});

t('untouched DS-Lite save changes nothing', () => {
	const { wan, net } = world(WAN);
	const v = wan.read(net('wan'));

	Object.assign(v, { proto: 'v4v6', v4v6: 'dslite', aftr: '2001:db8::2' });
	wan.save('wan', v, [ 'eth1' ]);
	const a = JSON.stringify([ net('wan'), net('wan6') ]);
	wan.save('wan', wan.read(net('wan')), [ 'eth1' ]);
	eq(JSON.stringify([ net('wan'), net('wan6') ]), a, 'same');
});

t('DS-Lite to MAP-E drops the AFTR and writes the rule', () => {
	const { wan, net } = world(WAN);
	let v = wan.read(net('wan'));

	Object.assign(v, { proto: 'v4v6', v4v6: 'dslite', aftr: 'aftr.example.net' });
	wan.save('wan', v, [ 'eth1' ]);
	v = wan.read(net('wan'));
	Object.assign(v, { v4v6: 'map-e', br: '2001:db8::1', mapip4: '192.0.2.0', mapip4len: '24', mapip6: '2001:db8:100::', mapip6len: '40', ealen: '16', psidlen: '', psidoffset: '' });
	wan.save('wan', v, [ 'eth1' ]);
	const w = net('wan');
	eq([ w.proto, w.type, w.peeraddr, w.ipaddr, w.ip4prefixlen, w.ip6prefix, w.ip6prefixlen, w.ealen, w.psidlen, w.offset, w.tunlink ],
		[ 'map', 'map-e', '2001:db8::1', '192.0.2.0', '24', '2001:db8:100::', '40', '16', undefined, undefined, 'wan6' ], 'map');
	eq(w.encaplimit, undefined, 'no DS-Lite option left');
	const r = wan.read(w);
	eq([ r.proto, r.v4v6, r.br, r.mapip6len, r.aftr ], [ 'v4v6', 'map-e', '2001:db8::1', '40', '' ], 'reads back');
});

t('MAP-E to MAP-T changes only the type', () => {
	const { wan, net } = world(WAN);
	let v = wan.read(net('wan'));

	Object.assign(v, { proto: 'v4v6', v4v6: 'map-e', br: '2001:db8::1', mapip4: '192.0.2.0', mapip4len: '24', mapip6: '2001:db8:100::', mapip6len: '40', ealen: '16' });
	wan.save('wan', v, [ 'eth1' ]);
	v = wan.read(net('wan'));
	v.v4v6 = 'map-t';
	wan.save('wan', v, [ 'eth1' ]);
	eq([ net('wan').proto, net('wan').type, net('wan').peeraddr ], [ 'map', 'map-t', '2001:db8::1' ], 'map-t');
});

t('back to DHCP removes the tunnel options and the companion flags', () => {
	const { wan, net } = world(WAN);
	let v = wan.read(net('wan'));

	Object.assign(v, { proto: 'v4v6', v4v6: 'map-e', br: '2001:db8::1', mapip4: '192.0.2.0', mapip4len: '24', mapip6: '2001:db8:100::', mapip6len: '40', ealen: '16' });
	wan.save('wan', v, [ 'eth1' ]);
	v = wan.read(net('wan'));
	v.proto = 'dhcp';
	wan.save('wan', v, [ 'eth1' ]);
	const w = net('wan');
	eq([ w.proto, w.device, w.type, w.peeraddr, w.ipaddr, w.tunlink, w.ealen ], [ 'dhcp', 'eth1', undefined, undefined, undefined, undefined, undefined ], 'dhcp');
	eq([ net('wan6').iface_dslite, net('wan6').iface_map ], [ undefined, undefined ], 'companion flags gone');
});

t('new IPv4 over IPv6 connection gets a companion', () => {
	const { wan, net } = world([]);
	const v = Object.assign(wan.read(null), { name: 'wan', port: 'eth1', proto: 'v4v6', v4v6: 'dslite', aftr: 'aftr.example.net', v6mode: 'dhcpv6' });

	wan.save(null, v, [ 'eth1' ]);
	eq([ net('wan').proto, net('wan').tunlink, net('wan6')?.proto, net('wan6')?.device ], [ 'dslite', 'wan6', 'dhcpv6', 'eth1' ], 'new');
});

/* Gateway Ports: the WAN port as a LAN port, and back */
const BR = { '.name': 'br', '.type': 'device', name: 'br-lan', type: 'bridge', ports: [ 'eth1' ] };
const LANIF = { '.name': 'lan', '.type': 'interface', proto: 'static', device: 'br-lan' };
const there = (w, sqm) => {
	const x = world([ BR, LANIF ].concat(w), sqm);
	const was = JSON.stringify(x.confs);

	return Object.assign(x, { was, now: () => JSON.stringify(x.confs) });
};
const DHCP0 = [ { '.name': 'wan', '.type': 'interface', proto: 'dhcp', device: 'eth0' },
	{ '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: 'eth0', cortex_v6pass: '1' } ];

t('WAN port to LAN: parked, in the bridge, and back unchanged', () => {
	const { wan, net, was, now } = there(DHCP0, [ { '.name': 'q', '.type': 'queue', interface: 'eth0', enabled: '1' } ]);

	eq(wan.toLan('wan'), true, 'to LAN');
	eq([ net('wan').disabled, net('wan6').disabled, net('br').ports ], [ '1', '1', [ 'eth1', 'eth0' ] ], 'parked');
	eq([ wan.wans().length, wan.parked('eth0'), wan.parked('eth1'), wan.freeName() ], [ 0, 'wan', null, 'wan2' ], 'no connection meanwhile');
	eq(wan.lastLan('eth1'), false, 'two LAN ports');
	eq(wan.toWan('wan'), true, 'to WAN');
	eq(now(), was, 'as before');
});

t('PPPoE at 1500 on a VLAN: the jumbo MTU goes with it', () => {
	const { wan, net, confs } = there([ { '.name': 'wan', '.type': 'interface', proto: 'pppoe', device: 'eth0.744', mtu: '1500', username: 'u', password: 'p' },
		{ '.name': 'wan6', '.type': 'interface', proto: 'dhcpv6', device: '@wan' } ]);
	const jumbo = () => confs.network.filter((d) => d.mtu == '1508').map((d) => d.name);

	wan.mtuDevs('eth0.744').forEach((d) => wan.devMtu(d, true, 'wan'));
	eq(jumbo(), [ 'eth0', 'eth0.744' ], 'before');
	wan.toLan('wan');
	eq([ jumbo(), net('br').ports, net('wan').password ], [ [], [ 'eth1', 'eth0' ], 'p' ], 'LAN');
	wan.toWan('wan');
	eq([ jumbo(), net('br').ports, net('wan').disabled, net('wan6').disabled ], [ [ 'eth0', 'eth0.744' ], [ 'eth1' ], undefined, undefined ], 'WAN');
});

t('a connection that was off comes back off', () => {
	const { wan, was, now } = there([ Object.assign({}, DHCP0[0], { disabled: '1', cortex_off: '1' }) ]);

	wan.toLan('wan');
	wan.toWan('wan');
	eq(now(), was, 'still off');
});

t('a port something else uses stays a WAN', () => {
	const { wan, was, now } = there(DHCP0.concat({ '.name': 'iptv', '.type': 'interface', proto: 'dhcp', device: 'eth0.10' }));

	eq([ wan.shared('wan'), wan.toLan('wan') ], [ true, false ], 'refused');
	eq(now(), was, 'nothing changed');
});

t('WAN 2 made and removed while the WAN is parked', () => {
	const { wan, net } = there(DHCP0);

	wan.toLan('wan');
	wan.save(null, Object.assign(wan.read(null), { port: 'eth1', name: wan.freeName() }), [ 'eth0', 'eth1' ]);
	eq([ net('wan2').device, net('br').ports, wan.lastLan('eth0') ], [ 'eth1', [ 'eth0' ], true ], 'swapped');
	wan.remove('wan2', [ 'eth0', 'eth1' ]);
	eq([ net('br').ports, wan.parked('eth0') ], [ [ 'eth0', 'eth1' ], 'wan' ], 'both LAN');
});

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
