#!/usr/bin/env node
/*
 * Host unit tests for cortex/vlan.js: fixtures (uci text) -> the module's
 * staged changes -> expected uci text. The module runs as-is; LuCI's
 * baseclass is stubbed and uci is an in-memory store with the same
 * put/add/remove semantics the views use (set.put only records a change
 * when the value differs).
 *
 *   node run.js            run all cases
 *   node run.js --update   rewrite the expected files (review the diff!)
 *   node run.js --emit F   print the netifd plan of fixture F as JSON
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SRC = path.join(ROOT, '../../htdocs/luci-static/resources/cortex/vlan.js');

String.prototype.format = function() {
	const a = [ ...arguments ];

	return this.replace(/%[sd]/g, () => String(a.shift()));
};

function loadVlan() {
	const code = fs.readFileSync(SRC, 'utf8');
	const baseclass = { extend: (o) => o };

	return new Function('baseclass', 'L', '_', code)(baseclass, {}, (s) => s);
}

/* ---- in-memory uci ---- */
function parse(text) {
	const confs = {};
	let conf = null, sec = null;

	text.split('\n').forEach((line) => {
		const t = line.trim();
		let m;

		if (!t || t[0] == '#')
			return;

		if ((m = /^package\s+'?([\w-]+)'?$/.exec(t))) {
			conf = confs[m[1]] = { n: 0, sections: [] };
		}
		else if ((m = /^config\s+'?([\w-]+)'?(?:\s+'([^']*)')?$/.exec(t))) {
			const anon = m[2] == null;

			sec = { '.type': m[1], '.name': anon ? `cfg${String(conf.sections.length).padStart(2, '0')}` : m[2], '.anonymous': anon };
			conf.sections.push(sec);
		}
		else if ((m = /^option\s+([\w-]+)\s+'([^']*)'$/.exec(t))) {
			sec[m[1]] = m[2];
		}
		else if ((m = /^list\s+([\w-]+)\s+'([^']*)'$/.exec(t))) {
			(sec[m[1]] = Array.isArray(sec[m[1]]) ? sec[m[1]] : []).push(m[2]);
		}
		else {
			throw new Error(`bad fixture line: ${line}`);
		}
	});

	return confs;
}

function store(text) {
	const confs = parse(text);
	const changes = [];
	let nid = 0;
	const find = (c, sid) => confs[c].sections.filter((s) => s['.name'] == sid)[0];

	const io = {
		changes,
		sections: (c, t) => (confs[c]?.sections || []).filter((s) => !t || s['.type'] == t).map((s, i) => Object.assign({ '.index': i }, s)),
		get: (c, sid, o) => find(c, sid)?.[o],
		add(c, t) {
			const sid = `new${++nid}`;

			confs[c].sections.push({ '.type': t, '.name': sid, '.anonymous': true });
			changes.push([ 'add', c, sid, t ]);

			return sid;
		},
		/* uci.add with a name (networks.js names its interfaces) */
		named(c, t, name, opts) {
			confs[c].sections.push(Object.assign({ '.type': t, '.name': name, '.anonymous': false }, opts));
			changes.push([ 'add', c, name, t ]);
		},
		remove(c, sid) {
			confs[c].sections = confs[c].sections.filter((s) => s['.name'] != sid);
			changes.push([ 'remove', c, sid ]);
		},
		/* the same rules as cortex/set.js put() */
		put(c, sid, opt, val) {
			const s = find(c, sid);
			const cur = s[opt];
			const empty = val == null || val === '' || (Array.isArray(val) && !val.length);

			if (empty) {
				if (cur != null) { delete s[opt]; changes.push([ 'unset', c, sid, opt ]); }

				return;
			}

			const arr = (v) => Array.isArray(v) ? v : [ v ];

			if (cur != null && arr(cur).join('\n') === arr(val).join('\n') && Array.isArray(cur) == Array.isArray(val))
				return;

			if (cur != null && !Array.isArray(cur) && Array.isArray(val) && val.length == 1 && cur === val[0])
				return;

			s[opt] = Array.isArray(val) ? val.slice() : val;
			changes.push([ 'set', c, sid, opt, val ]);
		},
		dump(c) {
			return [ `package ${c}`, '' ].concat(confs[c].sections.map((s) => {
				const head = s['.anonymous'] ? `config ${s['.type']}` : `config ${s['.type']} '${s['.name']}'`;
				const body = Object.keys(s).filter((k) => k[0] != '.').map((k) => Array.isArray(s[k]) ?
					s[k].map((v) => `\tlist ${k} '${v}'`).join('\n') : `\toption ${k} '${s[k]}'`);

				return [ head ].concat(body).join('\n') + '\n';
			})).join('\n');
		}
	};

	return io;
}

/* used by netns.js */
if (require.main !== module) {
	module.exports = { store, loadVlan };
	return;
}

/* ---- cases ---- */
const V = loadVlan();
const fx = (n) => fs.readFileSync(path.join(ROOT, 'fixtures', n), 'utf8');
const prof = (native, mode, custom) => ({ native, mode, custom: custom || [] });
const eq = (a, b) => JSON.stringify(a) == JSON.stringify(b);
const asserts = [];

function check(name, cond, info) {
	asserts.push([ name, !!cond, info ]);
}

const CASES = {
	/* the box today: lan on br-lan, no VLANs. Turning filtering on must not change what the kernel does. */
	'migrate-noop': { fixture: 'box.uci', run(io, m) {
		const before = V.netifd(m);

		check('box: not filtering yet', !m.filtering);
		check('box: lan is VLAN 1 on the bare bridge', m.defNet == 'lan' && m.defVid == 1 && m.defOnBare);
		check('box: every port Default + Allow All', Object.values(m.ports).every((p) => p.native == 1 && p.mode == 'all'));
		V.write(io, m, {});

		const m2 = V.model(io);

		check('migrated: filtering', m2.filtering);
		/* the ports keep their VLANs; the LAN moves from the bare bridge to br-lan.1
		   (25.12's netifd: the bridge is only a tagged member of VLAN 1) */
		check('migrated: port VLAN state identical (no-op for traffic)', eq(V.netifd(m2).members, before.members), JSON.stringify(V.netifd(m2)));
		check('migrated: lan on br-lan.1', io.sections('network', 'interface').filter((x) => x['.name'] == 'lan')[0]?.device == 'br-lan.1');
		check('migrated: profiles unchanged', eq(V.profiles(m2), V.profiles(m)));

		const n = io.changes.length;

		V.write(io, m2, {});
		check('second write stages nothing', io.changes.length == n, io.changes.slice(n));
	} },

	/* br-lan.N networks on a non-filtering bridge (every port a trunk): keep that behaviour */
	'migrate-existing': { fixture: 'trunk.uci', run(io, m) {
		check('trunk: VLAN networks found', eq(m.nets.map((n) => [ n.name, n.vid ]), [ [ 'lan', 1 ], [ 'guest', 20 ], [ 'iot', 30 ] ]));
		check('trunk: every port carries 20 and 30 tagged', Object.values(m.ports).every((p) => eq(p.tagged, [ 20, 30 ])));
		V.write(io, m, {});

		const m2 = V.model(io);

		check('migrated: same port VLANs', eq(V.profiles(m2), V.profiles(m)));
		check('migrated: lan1 = 1 untagged pvid, 20 + 30 tagged', eq(V.netifd(m2).members.lan1, [
			{ vid: 1, pvid: true, untagged: true }, { vid: 20, pvid: false, untagged: false }, { vid: 30, pvid: false, untagged: false } ]));
	} },

	/* Port Manager edits on a migrated layout */
	'port-profiles': { fixture: 'trunk.uci', run(io, m) {
		V.write(io, m, {});
		m = V.model(io);
		V.write(io, m, { profiles: {
			lan2: prof(20, 'none'),          /* access port on Guest */
			lan3: prof(null, 'custom', [ 30 ]), /* tagged-only trunk for IoT */
			lan4: prof(1, 'none')            /* Default only */
		} });

		const m2 = V.model(io);

		check('lan1 untouched: Default, Allow All', eq(m2.ports.lan1, { native: 1, tagged: [ 20, 30 ], mode: 'all', custom: [] }));
		check('lan2: native 20, block all', eq(m2.ports.lan2, { native: 20, tagged: [], mode: 'none', custom: [] }));
		check('lan3: no native, custom 30', eq(m2.ports.lan3, { native: null, tagged: [ 30 ], mode: 'custom', custom: [ 30 ] }));
		check('lan4: Default, block all', eq(m2.ports.lan4, { native: 1, tagged: [], mode: 'none', custom: [] }));
		check('lan3 has no pvid (tagged frames only)', V.netifd(m2).members.lan3.every((x) => !x.pvid));
	} },

	/* a new VLAN network reaches the "Allow All" ports only; it gets its own zone */
	'new-network': { fixture: 'trunk.uci', run(io, m) {
		V.write(io, m, {});
		m = V.model(io);
		V.write(io, m, { profiles: { lan2: prof(20, 'none'), lan3: prof(null, 'custom', [ 30 ]) } });

		/* what networks.js stages: the interface on br-lan.40, then the bridge VLAN and the zone */
		const sid = 'cam';

		io.named('network', 'interface', sid, { device: 'br-lan.40', proto: 'static', ipaddr: '192.168.40.1', netmask: '255.255.255.0' });
		m = V.model(io);
		V.write(io, m, { vids: m.managed });
		V.isolate(io, sid, V.zoneName(io, sid, 40), { internet: true });

		const m2 = V.model(io);

		check('40 tagged on lan1 and lan4 (Allow All)', eq(m2.ports.lan1.tagged, [ 20, 30, 40 ]) && eq(m2.ports.lan4.tagged, [ 20, 30, 40 ]));
		check('40 not on lan2 (block all) or lan3 (custom)', m2.ports.lan2.tagged.indexOf(40) < 0 && m2.ports.lan3.tagged.indexOf(40) < 0);
	} },

	/* VLAN ID change keeps the bridge-vlan section (and its unknown options) */
	'rename-vid': { fixture: 'trunk.uci', run(io, m) {
		V.write(io, m, {});
		m = V.model(io);
		V.write(io, m, { profiles: { lan2: prof(20, 'none'), lan3: prof(null, 'custom', [ 20 ]) } });
		m = V.model(io);
		io.put('network', 'guest', 'device', 'br-lan.25');
		V.write(io, m, { renames: { 20: 25 } });

		const m2 = V.model(io);

		check('guest is VLAN 25', m2.vidOfNet('guest') == 25);
		check('lan2 native follows to 25', m2.ports.lan2.native == 25 && m2.ports.lan2.mode == 'none');
		check('lan3 custom follows to 25', eq(m2.ports.lan3.custom, [ 25 ]));
		check('no section for 20 left', !m2.vlans[20]);
	} },

	/* removing a network removes its VLAN; ports that had it native get no native */
	'remove-network': { fixture: 'trunk.uci', run(io, m) {
		V.write(io, m, {});
		m = V.model(io);
		V.write(io, m, { profiles: { lan2: prof(30, 'none'), lan3: prof(1, 'custom', [ 30 ]) } });
		m = V.model(io);
		io.remove('network', 'iot');
		V.write(io, m, { vids: m.managed.filter((v) => v != 30) });

		const m2 = V.model(io);

		check('VLAN 30 gone', !m2.vlans[30]);
		check('lan2 falls back to Default native', m2.ports.lan2.native == 1 && m2.ports.lan2.mode == 'none');
	} },

	/* a port taken for WAN leaves every bridge VLAN; given back it is Default + Allow All */
	'wan-port': { fixture: 'trunk.uci', run(io, m) {
		V.write(io, m, {});
		m = V.model(io);
		io.put('network', m.bridge.sid, 'ports', [ 'lan1', 'lan2', 'lan3' ]);
		V.write(io, m, { ports: [ 'lan1', 'lan2', 'lan3' ] });

		let m2 = V.model(io);

		check('lan4 in no bridge VLAN', Object.values(m2.vlans).every((v) => v.entries.every((e) => e.port != 'lan4')));
		io.put('network', m2.bridge.sid, 'ports', [ 'lan1', 'lan2', 'lan3', 'lan4' ]);
		V.write(io, m2, { ports: [ 'lan1', 'lan2', 'lan3', 'lan4' ] });
		m2 = V.model(io);
		check('lan4 back as Default + Allow All', eq(m2.ports.lan4, { native: 1, tagged: [ 20, 30 ], mode: 'all', custom: [] }));
	} },

	/* LuCI-made layout: lan on br-lan.1, an L2-only VLAN 99, unknown options */
	'luci-layout': { fixture: 'luci.uci', run(io, m) {
		check('luci: filtering, lan = VLAN 1 not on the bare bridge', m.filtering && m.defVid == 1 && !m.defOnBare);
		check('luci: 99 is unmanaged', eq(m.unmanaged, [ 99 ]));

		const n = io.changes.length;

		V.write(io, m, { profiles: V.profiles(m) });
		check('luci: a no-op write only adds the profile hint', io.changes.slice(n).every((c) => c[3] == V.HINT), io.changes.slice(n));
		V.write(io, V.model(io), { profiles: { lan4: prof(1, 'all') } });

		const m2 = V.model(io);

		check('luci: lan4 native 1, 99 kept tagged on it', m2.ports.lan4.native == 1 && m2.vlans[99].entries.some((e) => e.port == 'lan4' && !e.untagged));
	} },

	/* anti-lockout: the browser is on lan1, untagged VLAN 1 */
	'lockout': { fixture: 'box.uci', run(io, m) {
		const s = { port: 'lan1', vid: 1 };

		check('moving lan1 native to 20 cuts', V.cuts(m, s, { profiles: { lan1: prof(20, 'all') } }) == 'native');
		check('None native on lan1 cuts', V.cuts(m, s, { profiles: { lan1: prof(null, 'all') } }) == 'native');
		check('block all on lan1 is fine', V.cuts(m, s, { profiles: { lan1: prof(1, 'none') } }) == null);
		check('changing lan2 is fine', V.cuts(m, s, { profiles: { lan2: prof(null, 'none') } }) == null);
		check('taking lan1 out of the bridge cuts', V.cuts(m, s, { ports: [ 'lan2', 'lan3', 'lan4' ] }) == 'removed');
		const mt = V.model(store(fx('trunk.uci')));

		check('session on a tagged VLAN must stay tagged', V.cuts(mt, { port: 'lan1', vid: 20 }, { profiles: { lan1: prof(1, 'none') } }) == 'tagged');
		check('session on a tagged VLAN: custom keeping it is fine', V.cuts(mt, { port: 'lan1', vid: 20 }, { profiles: { lan1: prof(1, 'custom', [ 20 ]) } }) == null);

		const snap = { clients: [ { mac: '02:00:00:00:00:01', ip: '192.168.1.100', ipaddrs: [ '192.168.1.100' ], ip6addrs: [], port: 'lan1' } ] };

		check('session from REMOTE_ADDR', eq(V.session(snap, '::ffff:192.168.1.100', m), { ip: '192.168.1.100', mac: '02:00:00:00:00:01', port: 'lan1' }));
		check('unknown address: no port', V.session(snap, '192.168.1.7', m).port == null);
	} },

	/* firewall for an isolated network, then its removal */
	'firewall': { fixture: 'box.uci', run(io) {
		io.named('network', 'interface', 'guest', { device: 'br-lan.20', proto: 'static', ipaddr: '192.168.20.1', netmask: '255.255.255.0' });

		const z = V.zoneName(io, 'guest', 20);

		check('zone name net_20', z == 'net_20');
		V.isolate(io, 'guest', z, { internet: true, v6: true });
		check('zone name stays unique', V.zoneName(io, 'guest', 20) != 'net_20');
	} },

	'firewall-remove': { fixture: 'box.uci', run(io) {
		io.named('network', 'interface', 'guest', { device: 'br-lan.20', proto: 'static' });
		V.isolate(io, 'guest', 'net_20', { internet: true });
		V.unisolate(io, 'guest');
		check('nothing of net_20 left', !io.sections('firewall').some((s) => s.name == 'net_20' || s.src == 'net_20' || s.dest == 'net_20'));
	} }
};

/* ---- runner ---- */
const update = process.argv.indexOf('--update') >= 0;
const emit = process.argv.indexOf('--emit');

if (emit > 0) {
	const io = store(fs.readFileSync(process.argv[emit + 1], 'utf8'));

	process.stdout.write(JSON.stringify(V.netifd(V.model(io)), null, 1) + '\n');
	process.exit(0);
}

let fail = 0;

Object.keys(CASES).forEach((name) => {
	const c = CASES[name];
	const io = store(fx(c.fixture));

	asserts.length = 0;

	try {
		c.run(io, V.model(io));
	}
	catch (e) {
		asserts.push([ `exception: ${e.stack}`, false ]);
	}

	const out = [ 'network', 'firewall' ].map((k) => io.dump(k)).join('\n');
	const exp = path.join(ROOT, 'expected', `${name}.uci`);
	let ok = asserts.every((a) => a[1]);

	if (update)
		fs.writeFileSync(exp, out);
	else if (!fs.existsSync(exp) || fs.readFileSync(exp, 'utf8') != out) {
		ok = false;
		fs.writeFileSync(path.join(ROOT, `${name}.actual`), out);
		asserts.push([ `output differs from expected/${name}.uci (see ${name}.actual)`, false ]);
	}

	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
	asserts.filter((a) => !a[1]).forEach((a) => console.log(`     - ${a[0]}${a[2] ? `: ${JSON.stringify(a[2])}` : ''}`));
	fail += ok ? 0 : 1;
});

console.log(fail ? `${fail} case(s) failed` : 'all cases passed');
process.exit(fail ? 1 : 0);
