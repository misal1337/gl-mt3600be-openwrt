// cortex.clash: address ranges that two networks of this router both use.
//
// A VPN that brings the LAN's own range, or two VPNs with the same one: the
// kernel sends those addresses to only one of them, and Tailscale's routes
// (table 52) even come before the LAN's, which locks everybody out. Here:
// who has which range (IPv4), which of them overlap, and who gets the traffic.
// Used by neophoenix-clash (every VPN) and neophoenix-zerotier.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { popen } from 'fs';

const VPN = { wireguard: true, amneziawg: true, openvpn: true };

function run(cmd) {
	const p = popen(`${cmd} 2>/dev/null`, 'r');
	const out = p?.read('all') ?? '';
	p?.close();
	return out;
}

// "192.168.8.1/24" -> { base, len, cidr: "192.168.8.0/24" }, or null
function range(s) {
	const m = match(s ?? '', /^([0-9]+)\.([0-9]+)\.([0-9]+)\.([0-9]+)(\/([0-9]+))?$/);
	if (!m) return null;
	let n = 0;
	for (let i = 1; i <= 4; i++) {
		if (+m[i] > 255) return null;
		n = n * 256 + +m[i];
	}
	const len = m[6] != null ? +m[6] : 32;
	if (len > 32) return null;
	const size = 1 << (32 - len);
	n -= n % size;
	return { base: n, len, cidr: sprintf('%d.%d.%d.%d/%d', n >> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255, len) };
}

// the range both have (the smaller of the two), or null
function common(a, b) {
	const small = a.len >= b.len ? a : b, big = a.len >= b.len ? b : a;
	const size = 1 << (32 - big.len);
	return small.base - small.base % size == big.base ? small : null;
}

// every range in use: { kind: lan | wan | tailscale | zerotier | wireguard | ..., name, dev, net, table }
function ranges() {
	const out = [], devs = { tailscale0: { kind: 'tailscale', name: 'tailscale' }, ztnp0: { kind: 'zerotier', name: 'zerotier' } };
	let d;
	try { d = json(run('ubus call network.interface dump')); } catch (e) { return out; }

	for (let i in (d.interface ?? [])) {
		if (!i.up || i.interface == 'loopback') continue;
		const dev = i.l3_device ?? i.device;
		if (!dev) continue;
		if (VPN[i.proto]) {
			devs[dev] = { kind: i.proto, name: i.interface };
			// its own address is no range (Proton gives every tunnel the same one); a server's subnet is
			for (let a in (i['ipv4-address'] ?? []))
				if (a.mask < 32) push(out, { ...devs[dev], dev, net: range(`${a.address}/${a.mask}`), table: 'main' });
			continue;
		}
		if (devs[dev]) continue;
		// (the LAN has a gateway in access point mode, and is still the LAN)
		const gw = filter(i.route ?? [], (r) => r.target == '0.0.0.0' && r.mask == 0)[0]?.nexthop;
		for (let a in (i['ipv4-address'] ?? []))
			push(out, { kind: i.interface != 'lan' && (gw || i.proto != 'static') ? 'wan' : 'lan', name: i.interface, dev, gw, src: a.address, net: range(`${a.address}/${a.mask}`), table: 'main' });
	}

	const seen = {}, full = {};
	for (let l in split(run('ip -4 route show table all type unicast'), '\n')) {
		const m = match(l, /^(unicast )?([0-9.]+(\/[0-9]+)?) .*dev ([^ ]+)/), o = m ? devs[m[4]] : null, net = o ? range(m[2]) : null;
		if (!net) continue;
		const t = match(l, / table ([^ ]+)/)?.[1] ?? 'main';
		if (t != 'main' && t != '52') continue;
		// a tunnel for everything, written in pieces (0.0.0.0/1, 128.0.0.0/1 ...)
		if (net.len < 8) full[m[4]] = true;
		if (seen[`${m[4]} ${net.cidr}`]) continue;
		seen[`${m[4]} ${net.cidr}`] = true;
		push(out, { ...o, dev: m[4], net, table: t });
	}
	const uniq = {};
	return filter(out, (r) => {
		const k = `${r.dev} ${r.net?.cidr}`;
		if (!r.net || uniq[k] || (full[r.dev] && r.kind != 'lan' && r.kind != 'wan')) return false;
		return uniq[k] = true;
	});
}

// the networks in list (of others) that overlap with r
function against(r, list) {
	const out = [];
	for (let o in list) {
		if (o.dev == r.dev) continue;
		const both = common(r.net, o.net);
		if (!both) continue;
		const own = o.kind == 'lan' || o.kind == 'wan' ? o : r.kind == 'lan' || r.kind == 'wan' ? r : null, vpn = own == o ? r : o;
		// a VPN's wider range in the same table leaves the LAN's own alone
		if (own && vpn.table == 'main' && vpn.net.len < own.net.len) continue;
		push(out, { with: o, both });
	}
	return out;
}

export { run, range, common, ranges, against };
