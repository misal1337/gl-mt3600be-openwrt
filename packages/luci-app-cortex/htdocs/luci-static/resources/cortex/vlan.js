'use strict';
'require baseclass';

/*
 * Bridge VLANs for the Cortex UI: UniFi-style networks (one VLAN each) and
 * port profiles (native network + tagged networks) on a DSA bridge with VLAN
 * filtering, written the OpenWrt way: `config bridge-vlan` sections on the
 * LAN bridge ('lan1:u*' = untagged + PVID, 'lan2:t' = tagged) and VLAN
 * networks on `br-lan.N`.
 *
 * The Default network (lan) sits on the bare bridge while VLAN filtering is
 * off. The first bridge VLAN moves it to br-lan.<its VLAN> (br-lan.1), the
 * usual OpenWrt DSA layout: OpenWrt 25.12's netifd (2026-02-26) deletes the
 * bridge's default VLAN 1 and adds every bridge-vlan to the bridge itself as
 * a tagged member only, so untagged LAN frames never reached a network left
 * on the bare bridge (no DHCP, no access). `local_pvid` (netifd 2026-10-28)
 * is not in 25.12 and is no longer written; a section that has it is
 * migrated (uci-defaults 27-beryl7-lanvlan, and here on the next write).
 * Wi-Fi on lan or on a VLAN network joins through br-lan.N as an untagged
 * PVID member of N (netifd's vlan device hotplug).
 *
 * This file is pure logic. It reads with `io.sections(conf, type)` and writes
 * with `io.add(conf, type) -> sid`, `io.put(conf, sid, opt, val)` (only stages
 * a change when the value differs; empty unsets) and `io.remove(conf, sid)`,
 * so it runs unchanged on LuCI's uci and in the host unit tests
 * (tests/vlan in luci-app-cortex). Options it does not manage are kept.
 * Licensed to the public under the Apache License 2.0.
 */

/* netifd's list handling: a list, or an option holding words */
function words(v) {
	if (v == null) return [];

	return (Array.isArray(v) ? v : [ v ]).reduce((a, x) => a.concat(String(x).split(/\s+/)), []).filter(Boolean);
}

/* 'lan1:u*' -> { port, untagged, pvid } (netifd bridge_vlan_port_flags_parse) */
function parseEntry(raw) {
	const i = raw.indexOf(':');
	const port = i < 0 ? raw : raw.slice(0, i);
	const fl = i < 0 ? '' : raw.slice(i + 1);

	return { port, raw, untagged: fl.indexOf('t') < 0, pvid: fl.indexOf('*') >= 0 };
}

const fmt = (port, native) => native ? `${port}:u*` : `${port}:t`;
const same = (a, b) => a.untagged == b.untagged && a.pvid == b.pvid;
const byNum = (a, b) => a - b;
const uniq = (l) => l.filter((x, i) => l.indexOf(x) == i);

const MODES = [ 'all', 'none', 'custom' ];
const HINT = 'cortex_tagged';	/* per-port "Tagged VLAN Management" choice, on the bridge device */

/*
 * Read the current layout.
 * Returns null when the LAN is not on a bridge, else:
 * { bridge: { sid, name, ports }, filtering, defNet, defVid, defOnBare,
 *   nets: [{ name, vid, dev, def }], vlans: { vid: { sid, entries, local_pvid } },
 *   managed: [vid], unmanaged: [vid], ports: { port: { native, tagged, mode } } }
 */
function model(io) {
	const devs = io.sections('network', 'device');
	const ifs = io.sections('network', 'interface');
	const lan = ifs.filter((s) => s['.name'] == 'lan')[0];
	const vdev = (n) => devs.filter((d) => d.name == n && d.type == '8021q')[0];
	const isBr = (n) => devs.some((d) => d.name == n && d.type == 'bridge');
	const lanDev = lan?.device || '';
	const cand = vdev(lanDev)?.ifname || lanDev.replace(/\.\d+$/, '');
	const brName = isBr(cand) ? cand : isBr('br-lan') ? 'br-lan' : null;

	if (!brName)
		return null;

	const br = devs.filter((d) => d.name == brName && d.type == 'bridge')[0];
	const ports = words(br.ports);
	const bvs = io.sections('network', 'bridge-vlan').filter((v) => v.device == brName && +v.vlan >= 1 && +v.vlan <= 4094);
	const filtering = bvs.length > 0 || br.vlan_filtering == '1';
	const vlans = {};

	bvs.forEach((v) => {
		vlans[+v.vlan] ??= { sid: v['.name'], vid: +v.vlan, entries: words(v.ports).map(parseEntry), local_pvid: v.local_pvid == '1' };
	});

	/* the vid a device carries on this bridge: 0 = the bare bridge, null = not on it */
	const vidOf = (dev) => {
		if (!dev) return null;
		if (dev == brName) return 0;

		const vd = vdev(dev);

		if (vd) return vd.ifname == brName && +vd.vid >= 1 ? +vd.vid : null;

		const m = /^(.+)\.(\d+)$/.exec(dev);

		return m && m[1] == brName && +m[2] >= 1 && +m[2] <= 4094 ? +m[2] : null;
	};

	const bareVid = !filtering ? 1 : (bvs.filter((v) => v.local_pvid == '1')[0] ? +bvs.filter((v) => v.local_pvid == '1')[0].vlan : null);
	const nets = ifs.filter((s) => s['.name'] != 'loopback' && vidOf(s.device) != null).map((s) => {
		const v = vidOf(s.device);

		return { name: s['.name'], vid: v == 0 ? bareVid : v, dev: s.device, bare: v == 0 };
	}).filter((n) => n.vid != null);
	const defN = nets.filter((n) => n.name == 'lan')[0] || nets.filter((n) => n.bare)[0] || nets.filter((n) => n.vid == 1)[0];

	nets.forEach((n) => n.def = n === defN);

	const managed = uniq(nets.map((n) => n.vid)).sort(byNum);
	const unmanaged = Object.keys(vlans).map(Number).filter((v) => managed.indexOf(v) < 0).sort(byNum);
	const hints = {};

	words(br[HINT]).forEach((h) => { const [ p, m ] = h.split(':'); if (MODES.indexOf(m) >= 0) hints[p] = m; });

	const state = {};

	ports.forEach((p) => {
		let native = null, tagged = [];

		if (!filtering) {
			/* no VLAN filtering: every port carries every VLAN, the Default one untagged */
			native = defN ? defN.vid : 1;
			tagged = managed.filter((v) => v != native);
		}
		else {
			let pvid = null, ut = null;

			Object.values(vlans).sort((a, b) => a.vid - b.vid).forEach((v) => {
				const e = v.entries.filter((x) => x.port == p)[0];

				if (!e) return;
				if (e.pvid) pvid = v.vid; else if (e.untagged && ut == null) ut = v.vid;

				tagged.push(v.vid);
			});

			native = pvid ?? ut;
			tagged = tagged.filter((v) => v != native);
		}

		/* a network whose VLAN has no section yet (just created) does not count */
		const others = managed.filter((v) => v != native && (!filtering || vlans[v]));
		const tm = tagged.filter((v) => managed.indexOf(v) >= 0);
		const all = others.every((v) => tm.indexOf(v) >= 0);
		let mode;

		if (hints[p] == 'all' && all) mode = 'all';
		else if (hints[p] == 'none' && !tm.length) mode = 'none';
		else if (hints[p] == 'custom' && !(all && others.length)) mode = 'custom';
		else mode = !others.length ? (tm.length ? 'custom' : 'all') : all ? 'all' : tm.length ? 'custom' : 'none';

		state[p] = { native, tagged: tagged.sort(byNum), mode, custom: mode == 'custom' ? tm : [] };
	});

	return {
		bridge: { sid: br['.name'], name: brName, ports },
		filtering, nets, vlans, managed, unmanaged, ports: state,
		defNet: defN?.name || null, defVid: defN ? defN.vid : 1, defOnBare: !!defN?.bare,
		netOf: (vid) => nets.filter((n) => n.vid == vid).sort((a, b) => b.def - a.def)[0] || null,
		vidOfNet: (name) => nets.filter((n) => n.name == name)[0]?.vid ?? null
	};
}

/* A copy of the port profiles, for editing. */
function profiles(m) {
	const out = {};

	Object.keys(m.ports).forEach((p) => {
		const s = m.ports[p];

		out[p] = { native: s.native, mode: s.mode, custom: s.custom.slice() };
	});

	return out;
}

/* Is vid tagged on a port with this profile? (all: everything but the native one) */
function carries(pr, vid) {
	return pr.native != vid && (pr.mode == 'all' || (pr.mode == 'custom' && pr.custom.indexOf(vid) >= 0));
}

/*
 * Stage the wanted layout.
 * want: {
 *   profiles: { port: { native: vid|null, mode, custom: [vid] } }   (missing ports keep theirs)
 *   vids: [vid]          managed VLANs after the change (default: m.managed)
 *   renames: { old: new } a network's VLAN ID changed (the section is kept)
 *   ports: [port]        bridge ports after the change (default: m.bridge.ports)
 * }
 * Returns the number of bridge-vlan sections written.
 */
function write(io, m, want) {
	want = want || {};

	const ports = want.ports || m.bridge.ports;
	const ren = want.renames || {};
	const back = {};

	Object.keys(ren).forEach((o) => back[ren[o]] = +o);

	const vids = uniq((want.vids || m.managed.map((v) => ren[v] ?? v)).map(Number)).sort(byNum);
	const pr = profiles(m);

	/* current profiles follow renamed VLANs and lose removed ones;
	   profiles passed in are already in terms of the new VLAN IDs */
	Object.values(pr).forEach((x) => {
		const map = (v) => ren[v] ?? v;

		/* a port whose native network goes away falls back to the Default one */
		if (x.native != null && vids.indexOf(map(x.native)) < 0 && m.unmanaged.indexOf(x.native) < 0)
			x.native = vids.indexOf(m.defVid) >= 0 ? m.defVid : null;
		else if (x.native != null)
			x.native = map(x.native);

		x.custom = x.custom.map(map).filter((v) => vids.indexOf(v) >= 0);
	});
	const base = JSON.parse(JSON.stringify(pr));

	Object.assign(pr, want.profiles || {});
	ports.forEach((p) => pr[p] ??= { native: m.defVid, mode: 'all', custom: [] });

	/* ports whose profile does not change keep their entries as written (also odd ones from LuCI) */
	const keep = {};

	ports.forEach((p) => keep[p] = m.filtering && !!base[p] && JSON.stringify(base[p]) == JSON.stringify(pr[p]) && !Object.keys(ren).length);

	/* managed VLANs: the profile decides */
	vids.forEach((vid) => {
		const old = m.vlans[back[vid] ?? vid];
		const ents = old ? old.entries : [];
		const list = ports.filter((p) => pr[p].native == vid || carries(pr[p], vid)).map((p) => {
			const e = parseEntry(fmt(p, pr[p].native == vid));
			const o = ents.filter((x) => x.port == p)[0];

			return o && (keep[p] || same(o, e)) ? o.raw : e.raw;
		});
		let sid = old?.sid;

		if (!sid) {
			sid = io.add('network', 'bridge-vlan');
			io.put('network', sid, 'device', m.bridge.name);
		}

		io.put('network', sid, 'vlan', String(vid));
		io.put('network', sid, 'ports', list);

		/* 25.12's netifd has no local_pvid (see the top of this file) */
		io.put('network', sid, 'local_pvid', null);
	});

	/* the Default network leaves the bare bridge for br-lan.<vid> */
	if (m.defOnBare && vids.indexOf(m.defVid) >= 0) {
		const def = io.sections('network', 'interface').filter((s) => s['.name'] == m.defNet)[0];

		if (def) io.put('network', def['.name'], 'device', `${m.bridge.name}.${m.defVid}`);
	}

	/* managed VLANs that are gone */
	m.managed.forEach((vid) => {
		if (vids.indexOf(vid) < 0 && ren[vid] == null && m.vlans[vid])
			io.remove('network', m.vlans[vid].sid);
	});

	/* VLANs set up elsewhere (no network): keep them, minus ports that left the
	   bridge; a port with a native network keeps that as its only untagged one */
	m.unmanaged.forEach((vid) => {
		if (vids.indexOf(vid) >= 0)
			return;

		const v = m.vlans[vid];
		const list = v.entries.filter((e) => ports.indexOf(e.port) >= 0).map((e) =>
			(pr[e.port].native != null && pr[e.port].native != vid && (e.untagged || e.pvid)) ? fmt(e.port, false) : e.raw);

		io.put('network', v.sid, 'ports', list);
	});

	io.put('network', m.bridge.sid, HINT, ports.map((p) => `${p}:${pr[p].mode}`));

	return vids.length;
}

/* Bridge port that a browser session comes in on, from its address. */
function session(snap, remote, m) {
	const ip = String(remote || '').replace(/^::ffff:/i, '').toLowerCase();

	if (!ip || !snap)
		return null;

	const c = (snap.clients || []).concat(snap.llonly || []).filter((x) => [ x.ip ].concat(x.ipaddrs || [], x.ip6addrs || [])
		.some((a) => a && String(a).toLowerCase() == ip))[0];

	return { ip, mac: c?.mac || null, port: c?.port && m && m.bridge.ports.indexOf(c.port) >= 0 ? c.port : null };
}

/*
 * Would this layout cut the session off its management VLAN on its port?
 * sess: { port, vid }. Untagged sessions must keep that VLAN native; a
 * session that comes in tagged must keep it tagged. Returns a reason or null.
 */
function cuts(m, sess, want) {
	if (!sess?.port || sess.vid == null || !m.ports[sess.port])
		return null;

	const ports = want.ports || m.bridge.ports;
	const p = sess.port;

	if (ports.indexOf(p) < 0)
		return 'removed';

	const cur = m.ports[p];
	const nu = Object.assign(profiles(m), want.profiles || {})[p];
	const ren = want.renames || {};
	const vid = ren[sess.vid] ?? sess.vid;
	const vids = want.vids || m.managed;

	if (vids.indexOf(vid) < 0)
		return 'vlan';

	if (cur.native == sess.vid)
		return nu.native == vid ? null : 'native';

	return carries(nu, vid) || nu.native == vid ? null : 'tagged';
}

/* "Native: Default · Tagged: All" parts for a port */
function summary(m, port, label) {
	const s = m?.ports[port];

	if (!s)
		return null;

	const name = (vid) => vid == null ? null : (m.netOf(vid) ? label(m.netOf(vid).name) : `VLAN ${vid}`);
	const tagged = s.mode == 'all' ? 'all' : s.mode == 'none' ? 'none' : s.tagged.map(name);

	return { native: s.native == null ? null : name(s.native), tagged, mode: s.mode, filtering: m.filtering };
}

/*
 * Firewall for a new network with its own zone (UniFi's isolated network):
 * zone net_N (input REJECT, forward REJECT, output ACCEPT), a forwarding to
 * wan when `internet`, and input rules for DHCP and DNS (and DHCPv6/ICMPv6
 * when `v6`). Other zones stay blocked: fw4's default forward policy and no
 * forwarding to or from lan.
 */
function zoneName(io, net, vid) {
	const taken = io.sections('firewall', 'zone').map((z) => z.name);
	let n = vid ? `net_${vid}` : `net_${net}`.slice(0, 11);

	for (let i = 2; taken.indexOf(n) >= 0; i++)
		n = `${n.slice(0, 9)}_${i}`;

	return n;
}

/* an input rule of an isolated zone */
function zoneRule(io, zone, name, props) {
	const r = io.add('firewall', 'rule');

	io.put('firewall', r, 'name', name);
	io.put('firewall', r, 'src', zone);
	Object.keys(props).forEach((k) => io.put('firewall', r, k, props[k]));
	io.put('firewall', r, 'target', 'ACCEPT');
}

/* the IPv6 input rules (DHCPv6, router and neighbour discovery) */
function v6Rules(io, zone) {
	zoneRule(io, zone, `Allow-${zone}-DHCPv6`, { proto: 'udp', dest_port: '547', family: 'ipv6' });
	zoneRule(io, zone, `Allow-${zone}-ICMPv6`, { proto: 'icmp', family: 'ipv6',
		icmp_type: [ 'router-solicitation', 'neighbour-solicitation', 'neighbour-advertisement' ] });
}

function isolate(io, net, zone, o) {
	o = o || {};

	const z = io.add('firewall', 'zone');
	const rule = (name, props) => zoneRule(io, zone, name, props);

	io.put('firewall', z, 'name', zone);
	io.put('firewall', z, 'network', [ net ]);
	io.put('firewall', z, 'input', 'REJECT');
	io.put('firewall', z, 'output', 'ACCEPT');
	io.put('firewall', z, 'forward', 'REJECT');

	if (o.internet && io.sections('firewall', 'zone').some((x) => x.name == 'wan')) {
		const f = io.add('firewall', 'forwarding');

		io.put('firewall', f, 'src', zone);
		io.put('firewall', f, 'dest', 'wan');
	}

	rule(`Allow-${zone}-DHCP`, { proto: 'udp', dest_port: '67', family: 'ipv4' });
	rule(`Allow-${zone}-DNS`, { proto: 'tcp udp', dest_port: '53' });

	if (o.v6)
		v6Rules(io, zone);

	return z;
}

/* IPv6 turned on or off later for a network in a zone isolate() made: its
   DHCPv6 / ICMPv6 rules follow (isolate() adds them only at creation, so a
   network given IPv6 afterwards had its router and neighbour discovery
   rejected by the zone and got no IPv6) */
function v6Allow(io, net, on) {
	io.sections('firewall', 'zone').forEach((z) => {
		const nets = words(z.network);

		if (!/^net_/.test(z.name || '') || nets.length != 1 || nets[0] != net)
			return;

		const mine = io.sections('firewall', 'rule').filter((r) => r.src == z.name &&
			(r.name == `Allow-${z.name}-DHCPv6` || r.name == `Allow-${z.name}-ICMPv6`));

		if (on && mine.length == 2) return;
		mine.forEach((r) => io.remove('firewall', r['.name']));
		if (on) v6Rules(io, z.name);
	});
}

/* Remove a zone this module made for a network, when nothing else is in it. */
function unisolate(io, net) {
	io.sections('firewall', 'zone').forEach((z) => {
		const nets = words(z.network);

		if (!/^net_/.test(z.name || '') || nets.length != 1 || nets[0] != net)
			return;

		[ 'forwarding', 'rule', 'redirect', 'nat' ].forEach((t) => io.sections('firewall', t)
			.filter((x) => x.src == z.name || x.dest == z.name).forEach((x) => io.remove('firewall', x['.name'])));
		io.remove('firewall', z['.name']);
	});
}

/*
 * What netifd will program for this layout, per bridge member and for the
 * bridge itself (used by the tests and the network-namespace check):
 * { members: { port: [{ vid, pvid, untagged }] }, self: [{ vid, pvid, untagged }] }
 */
function netifd(m) {
	const out = { members: {}, self: [] };

	if (!m.filtering) {
		m.bridge.ports.forEach((p) => out.members[p] = [ { vid: 1, pvid: true, untagged: true } ]);
		out.self.push({ vid: 1, pvid: true, untagged: true });

		return out;
	}

	const vl = Object.values(m.vlans).sort((a, b) => a.vid - b.vid);

	m.bridge.ports.forEach((p) => {
		let pvid = null, ut = null;
		const l = [];

		vl.forEach((v) => {
			const e = v.entries.filter((x) => x.port == p)[0];

			if (!e) return;
			if (e.pvid) pvid = v.vid; else if (e.untagged && ut == null) ut = v.vid;

			l.push({ vid: v.vid, untagged: e.untagged });
		});

		const pv = pvid ?? ut;

		out.members[p] = l.map((x) => ({ vid: x.vid, pvid: x.vid == pv, untagged: x.untagged }));
	});

	/* 25.12's netifd: the bridge is a tagged member of each VLAN, never its PVID */
	out.self = vl.map((v) => ({ vid: v.vid, pvid: false, untagged: false }));

	return out;
}

return baseclass.extend({
	HINT: HINT,
	words: words,
	parseEntry: parseEntry,
	model: model,
	profiles: profiles,
	carries: carries,
	write: write,
	session: session,
	cuts: cuts,
	summary: summary,
	zoneName: zoneName,
	isolate: isolate,
	unisolate: unisolate,
	v6Allow: v6Allow,
	netifd: netifd
});
