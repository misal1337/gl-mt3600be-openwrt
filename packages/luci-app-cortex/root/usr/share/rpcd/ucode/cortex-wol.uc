// rpcd ucode plugin: object "cortex.wol", Wake on LAN for wired LAN devices
// (the dashboard's WoL pane).
//
//   list           -> { devices: [ { mac, port, ip, hostname, link, speed, awake, seen, pinned, name } ] }
//   wake { mac }   -> { ok } | { error }
//   pin { mac, name } / unpin { mac } -> { ok } | { error }
//
// Pinned devices (Client Devices > a device > Pin to Wake on LAN) come first
// in the list and are never dropped from it. Only a device the router has
// seen behind a wired LAN port can be pinned, and not while it is on Wi-Fi
// (Wake on LAN over Wi-Fi does not work); kept in /etc/cortex/wol-pins.json.
//
// A sleeping PC drops out of the bridge table within minutes, so every MAC
// seen behind a wired LAN port (not Wi-Fi) is remembered in
// /etc/cortex/wol.json (written only when a new one or a new port shows
// up). "awake": the port's link is up above 10 Mbit/s (a shut-down PC keeps
// a 10 Mbit/s link for Wake on LAN). The magic packet is a UDP broadcast to
// port 9 on each LAN bridge; a NIC looks for the pattern in any frame.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, writefile, rename, mkdir, stat, lsdir } from 'fs';
import * as socket from 'socket';

const STORE = '/etc/cortex/wol.json';
const PINS = '/etc/cortex/wol-pins.json';
const MAX = 64;

const hex2 = (n) => sprintf('%02x', n);

/* the LAN bridges: br-lan and other bridges of the "lan" firewall zone are
   not guessed; every bridge whose name starts with br-lan */
function bridges() {
	return filter(lsdir('/sys/class/net') || [], (n) => match(n, /^br-lan/) && stat(`/sys/class/net/${n}/brforward`) != null);
}

/* where a magic packet goes out: the bare bridge while it does not filter
   VLANs; with VLAN filtering (a VLAN network exists) the bridge itself is
   only a tagged member (OpenWrt 25.12 netifd), so untagged frames sent on it
   are dropped: then every VLAN device on it (br-lan.1 = the LAN, br-lan.N) */
function senders() {
	const out = [];

	for (let br in bridges()) {
		if (trim(readfile(`/sys/class/net/${br}/bridge/vlan_filtering`) || '0') != '1') {
			push(out, br);
			continue;
		}

		for (let n in (lsdir('/sys/class/net') || []))
			if (index(n, br + '.') == 0 && match(substr(n, length(br) + 1), /^[0-9]+$/))
				push(out, n);
	}

	return out;
}

/* a wired port: not a Wi-Fi interface (no phy80211 / wireless dir) */
function wired(dev) {
	return stat(`/sys/class/net/${dev}/phy80211`) == null && stat(`/sys/class/net/${dev}/wireless`) == null;
}

/* the physical port behind a port name (a VLAN like eth1.10 -> eth1) */
function phys(dev) {
	return split(dev, '.')[0];
}

function link(dev) {
	const p = phys(dev);
	const up = trim(readfile(`/sys/class/net/${p}/operstate`) || '') == 'up';
	const sp = +trim(readfile(`/sys/class/net/${p}/speed`) || '-1');

	return { link: up, speed: up && sp > 0 ? sp : null };
}

/* the bridge forwarding table: { mac: port } of the non-local entries on wired ports */
function fdb() {
	const out = {};

	for (let br in bridges()) {
		const byNo = {};

		for (let p in (lsdir(`/sys/class/net/${br}/brif`) || [])) {
			const no = hex(trim(readfile(`/sys/class/net/${br}/brif/${p}/port_no`) || ''));

			if (no == no) byNo[no] = p; /* NaN: unreadable */
		}

		/* struct __fdb_entry: mac[6], port_no, is_local, ageing u32, port_hi, pad, unused u16 */
		const bin = readfile(`/sys/class/net/${br}/brforward`) || '';

		for (let o = 0; o + 16 <= length(bin); o += 16) {
			if (ord(bin, o + 7))
				continue;
			const no = ord(bin, o + 6) | (ord(bin, o + 12) << 8);
			const p = byNo[no];
			let mac = [];

			for (let i = 0; i < 6; i++) push(mac, hex2(ord(bin, o + i)));
			mac = uc(join(':', mac));
			/* multicast/broadcast never; locally administered addresses are fine */
			if (p && wired(p) && !(hex(substr(mac, 0, 2)) & 1))
				out[mac] = p;
		}
	}

	return out;
}

function leases() {
	const out = {};

	for (let l in split(readfile('/tmp/dhcp.leases') || '', '\n')) {
		const f = split(l, ' ');

		if (length(f) >= 4)
			out[uc(f[1])] = { ip: f[2], hostname: f[3] != '*' ? f[3] : null };
	}

	return out;
}

function load() {
	let d;

	try { d = json(readfile(STORE) || '{}'); } catch (e) { d = {}; }

	return type(d) == 'object' ? d : {};
}

function save(d, f) {
	f ??= STORE;
	mkdir('/etc/cortex');
	writefile(`${f}.tmp`, sprintf('%J', d)) && rename(`${f}.tmp`, f);
}

function pins() {
	let d;

	try { d = json(readfile(PINS) || '{}'); } catch (e) { d = {}; }

	return type(d) == 'object' ? d : {};
}

/* a MAC behind a Wi-Fi port of a LAN bridge now */
function onWifi(mac) {
	for (let br in bridges()) {
		const byNo = {};

		for (let p in (lsdir(`/sys/class/net/${br}/brif`) || []))
			byNo[hex(trim(readfile(`/sys/class/net/${br}/brif/${p}/port_no`) || ''))] = p;

		const bin = readfile(`/sys/class/net/${br}/brforward`) || '';

		for (let o = 0; o + 16 <= length(bin); o += 16) {
			let m = [];

			for (let i = 0; i < 6; i++) push(m, hex2(ord(bin, o + i)));
			if (uc(join(':', m)) != mac)
				continue;

			const p = byNo[ord(bin, o + 6) | (ord(bin, o + 12) << 8)];

			if (p && !wired(p))
				return true;
		}
	}

	return false;
}

const MAC_RE = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;

const methods = {
	list: {
		call: function() {
			const known = load(), now = fdb(), ls = leases(), pin = pins();
			let changed = false;

			for (let mac, p in now) {
				const k = known[mac];

				/* the time of the last change only: no flash write on every look */
				if (!k || k.port != p) {
					known[mac] = { port: p, seen: time() };
					changed = true;
				}
			}

			/* pinned first (in the order pinned), then the newest by first/last
			   port change; only unpinned ones beyond MAX are dropped */
			const macs = sort(keys(known), (a, b) => ((pin[b] ? 1 : 0) - (pin[a] ? 1 : 0)) ||
				(pin[a] && pin[b] ? (pin[a].at || 0) - (pin[b].at || 0) : 0) || (known[b].seen || 0) - (known[a].seen || 0));

			if (length(macs) > MAX) {
				for (let m in slice(macs, MAX))
					if (!pin[m]) delete known[m];
				changed = true;
			}
			if (changed) save(known);

			return {
				devices: map(filter(macs, (m) => !!known[m]), (mac) => {
					const port = now[mac] || known[mac].port;
					const l = link(port);

					return {
						mac: mac, port: port, here: !!now[mac],
						ip: ls[mac]?.ip, hostname: ls[mac]?.hostname,
						link: l.link, speed: l.speed,
						awake: l.link && l.speed != null && l.speed > 10,
						seen: known[mac].seen,
						pinned: !!pin[mac], name: pin[mac]?.name || null
					};
				})
			};
		}
	},

	pin: {
		args: { mac: '', name: '' },
		call: function(req) {
			const mac = uc(req.args?.mac || ''), name = trim(`${req.args?.name ?? ''}`);

			if (!match(mac, MAC_RE))
				return { error: 'mac must look like AA:BB:CC:DD:EE:FF' };
			if (length(name) > 64 || match(name, /[[:cntrl:]<>]/))
				return { error: 'Use up to 64 characters, without < or >.' };
			if (!load()[mac] && !fdb()[mac])
				return { error: 'This device has not been seen on a LAN cable. Wake on LAN works only for wired devices.' };
			if (onWifi(mac))
				return { error: 'This device is on Wi-Fi now. Wake on LAN works only over a LAN cable.' };

			const p = pins();

			p[mac] = { name: length(name) ? name : null, at: p[mac]?.at || time() };
			save(p, PINS);

			return { ok: true };
		}
	},

	unpin: {
		args: { mac: '' },
		call: function(req) {
			const mac = uc(req.args?.mac || ''), p = pins();

			if (p[mac]) {
				delete p[mac];
				save(p, PINS);
			}

			return { ok: true };
		}
	},

	wake: {
		args: { mac: '' },
		call: function(req) {
			const mac = uc(req.args?.mac || '');

			if (!match(mac, MAC_RE))
				return { error: 'mac must look like AA:BB:CC:DD:EE:FF' };

			const m = hexdec(replace(mac, /:/g, ''));
			let pkt = '\xff\xff\xff\xff\xff\xff';

			for (let i = 0; i < 16; i++) pkt += m;

			let sent = 0;

			for (let br in senders()) {
				const s = socket.create(socket.AF_INET, socket.SOCK_DGRAM);

				if (!s) continue;
				s.setopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1);
				s.setopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, br);
				/* twice to port 9 and once to 7: some NICs and BIOSes miss the first */
				for (let port in [ 9, 9, 7 ])
					if (s.send(pkt, 0, { address: '255.255.255.255', port: port }) != null) sent++;
				s.close();
			}

			return sent ? { ok: true, sent } : { error: `could not send: ${socket.error() || 'no LAN bridge'}` };
		}
	}
};

return { 'cortex.wol': methods };
