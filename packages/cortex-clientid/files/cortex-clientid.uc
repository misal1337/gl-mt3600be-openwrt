#!/usr/bin/ucode -S
// cortex-clientid: collect identity facts for the clients on the LAN bridge
// and publish them for the rpcd object cortex.clientid.
//
// Sources: neighbour table and bridge FDB (presence, IPv4), passive DHCP and
// mDNS capture on a packet socket (with the sender's MAC), the sender of
// ARP requests (all there is for many clients in AP mode), active mDNS
// browsing, reverse DNS against the upstream resolver, NetBIOS node status,
// and the offline OUI table. Everything stays on the box.
//
// Output: /tmp/cortex-clientid/clients.json (rewritten when something
// changes), persisted facts in /etc/cortex-clientid/cache.json (at most
// every 10 minutes, only when facts changed).
//
// Device images: with "Device icons from ui.com" on (uci cortex.ui
// device_icons, the default), Ubiquiti's public device list is downloaded
// at most once a day into RUNDIR and each client is matched to one of its
// devices in a child process (cortex.clientid.fingerprint); the output
// gets dev_id, dev_name and dev_vendor for the browser's static.ui.com
// images. Nothing of it is kept on flash.
//
// Traffic history: every 30 s the per-MAC byte counters of nlbwmon
// are sampled into in-RAM ring buffers (cortex.clientid.history; 1 h at
// 1 min, 24 h at 5 min, 64 clients), served by the ubus method history.
// The same samples give each client's live rate (RUNDIR/rates.json),
// which rpcd "list" hands to the UI as "rates". In AP mode the traffic is
// bridged and nlbwmon does not see it: the Wi-Fi driver's counters are used.
'use strict';

import * as uloop from 'uloop';
import * as socket from 'socket';
import * as fs from 'fs';
import * as rtnl from 'rtnl';
import { md5 } from 'digest';
import { connect } from 'ubus';
import { cursor } from 'uci';
import * as dns from 'cortex.clientid.dns';
import * as dhcp from 'cortex.clientid.dhcp';
import * as mdns from 'cortex.clientid.mdns';
import * as oui from 'cortex.clientid.oui';
import { identify } from 'cortex.clientid.classify';
import * as hist from 'cortex.clientid.history';
import * as fp from 'cortex.clientid.fingerprint';
import { normmac, ip4num, num2ip4, u16, ip4, mac as mac_at } from 'cortex.clientid.wire';

// The init script's reload sends SIGHUP, also to an instance procd has
// only just started; by default that would kill it. Ignore it until the
// real handler is installed (uloop.signal below, before the slow start-up).
signal('SIGHUP', 'ignore');

const RUNDIR = '/tmp/cortex-clientid';
const OUT = RUNDIR + '/clients.json';
const PERSIST_DIR = '/etc/cortex-clientid';
const PERSIST = PERSIST_DIR + '/cache.json';

if (ARGV[0] == 'unpack-oui') {
	fs.mkdir(RUNDIR);
	exit(oui.unpack(oui.PACK, RUNDIR) ? 0 : 1);
}

// children of the device image matching (see "fingerprints" below)
if (ARGV[0] == 'fp-fetch')
	exit(fp.fetch(RUNDIR) ? 0 : 1);

if (ARGV[0] == 'fp-match')
	exit(fp.run(RUNDIR) ? 0 : 1);

if (ARGV[0] == 'fp-index')
	exit(fp.build_picker(RUNDIR) ? 0 : 1);

/* ------------------------------------------------------------ config */

const CFG_DEFAULTS = {
	network: 'lan',
	device: null,
	max_clients: 512,
	rdns: true,
	mdns: true,
	netbios: true,
	dhcp: true,
	sweep_interval: 1800,     // NetBIOS sweep of the subnet (0 = off)
	persist_interval: 600,    // minimum seconds between flash writes
	debug: false
};

const cfg = {
	...CFG_DEFAULTS,
	fingerprint: false        // device images from ui.com: fp_enabled()
};

// Read cortex.clientid into cfg, at start and again on SIGHUP (the init
// script's reload); options that are gone fall back to their defaults.
// Every option is read where it is used, so a new value applies from its
// next use; mdns and the network/device are applied by check_net() binding
// the sockets again.
function load_cfg() {
	const s = cursor().get_all('cortex', 'clientid');

	for (let k, v in CFG_DEFAULTS)
		cfg[k] = v;

	for (let k in [ 'network', 'device' ])
		if (s?.[k])
			cfg[k] = s[k];

	for (let k in [ 'rdns', 'mdns', 'netbios', 'dhcp', 'debug' ])
		if (s?.[k] != null)
			cfg[k] = (s[k] == '1' || s[k] == 'true' || s[k] == 'on');

	for (let k in [ 'max_clients', 'sweep_interval', 'persist_interval' ])
		if (s?.[k] != null && match(s[k], /^\d+$/))
			cfg[k] = +s[k];

	cfg.max_clients = min(max(cfg.max_clients, 16), 512);
	cfg.persist_interval = max(cfg.persist_interval, 600);

	if (cfg.sweep_interval > 0)
		cfg.sweep_interval = max(cfg.sweep_interval, 600);
}

load_cfg();

const RDNS_RETRY = 600;      // per MAC, at most every 10 minutes
const RDNS_REFRESH = 1800;   // re-check known names every 30 minutes
const NB_RETRY = 1800;
const MDNS_MIN_GAP = 60;     // active mDNS queries at most once a minute
const MDNS_BROWSE = 900;     // full browse every 15 minutes
const MDNS_REV_GAP = 900;    // per address reverse mDNS question

function log(...a) {
	warn(sprintf('cortex-clientid: %s\n', join(' ', a)));
}

function dbg(...a) {
	if (cfg.debug)
		log(...a);
}

function mono() {
	return clock(true)[0];
}

// milliseconds spent per handler, reported by "status"
let prof = {};
function timed(name, fn) {
	return (...a) => {
		const t0 = clock(true);
		const r = fn(...a);
		const t1 = clock(true);
		prof[name] = (prof[name] ?? 0) + (t1[0] - t0[0]) * 1000 + (t1[1] - t0[1]) / 1000000;
		return r;
	};
}

/* ------------------------------------------------------------ state */

let clients = {};          // MAC -> record
let removed = {};          // MAC -> time: removed by the user, unlisted until it is really there again
let started = time();
let clock_gap = time() - mono(); // time() - mono(): moves when the clock is set
let ip2mac = {};           // IPv4 -> MAC
let mdns_hosts = {};       // "name.local" -> IPv4
let nb_by_ip = {};         // NetBIOS answers for addresses without a MAC yet
let pending = {};          // DNS/NetBIOS transaction id -> { kind, mac, ip, t }
let rev_asked = {};        // IPv4 -> mono() of the last reverse mDNS question
let to_resolve = {};       // instance key -> labels (PTR without SRV/TXT)
let own_macs = {};
let net = { dev: null, ifindex: 0, ip: null, net: 0, mask: 0, bits: 0, gw: null, dns: [] };
let oui_ready = false;
let oui_stamp = null;
let txid = 1 + (time() % 30000);
let stats = { captured: 0, dhcp: 0, mdns: 0, mdns_parsed: 0, rdns_sent: 0, rdns_ok: 0, nb_sent: 0, nb_ok: 0, mdns_queries: 0, sweeps: 0 };
let out_dirty = false, out_timer = null, persist_dirty = false, persist_last = 0;
let last_mdns = -MDNS_MIN_GAP, last_browse = -MDNS_BROWSE, last_sweep = 0, last_refresh = -60;
let ps = null, arps = null, us = null, ds = null, ms = null, ubus = null;
let sock_handles = [], sock_bound = null, net_checked = 0;

function next_id() {
	txid = (txid % 65000) + 1;

	return txid;
}

function in_subnet(ip) {
	const n = ip4num(ip);

	return n != null && net.mask && (n & net.mask) == net.net && n != net.net &&
		n != (net.net | (~net.mask & 0xffffffff)) && ip != net.ip;
}

function mark_out(soon) {
	out_dirty = true;

	if (soon && out_timer)
		out_timer.set(2000);
}

function changed(r) {
	r.id = null;              // cached identify() result
	r.fp_q = r.fp_sig = null; // its device list query and signature
	persist_dirty = true;
	mark_out(true);
}

/* ------------------------------------------------------------ records */

function lookup_vendor(r) {
	if (!oui_ready)
		return;

	const v = oui.lookup(RUNDIR, r.mac);

	r.oui = { vendor: v.vendor, source: v.source };
}

function set_nb(r, nb) {
	if (r.nb?.host != nb.host || r.nb?.group != nb.group) {
		r.nb = { host: nb.host, group: nb.group };
		changed(r);
	}
}

function evict() {
	const macs = keys(clients);

	if (length(macs) <= cfg.max_clients)
		return;

	sort(macs, (a, b) => clients[a].last - clients[b].last);

	for (let i = 0; i < length(macs) - cfg.max_clients; i++) {
		const r = clients[macs[i]];

		if (r.ip && ip2mac[r.ip] == r.mac)
			delete ip2mac[r.ip];

		delete clients[macs[i]];
	}

	persist_dirty = true;
}

// Get (or create) the record of a MAC. seen: bump last_seen.
function touch(mac, ip, seen) {
	// known clients skip the validation (this runs for every packet)
	let r = (type(mac) == 'string') ? clients[uc(mac)] : null;

	if (r) {
		mac = r.mac;
	}
	else {
		mac = normmac(mac);

		if (!mac || own_macs[mac] || mac == '00:00:00:00:00:00' || (int(substr(mac, 0, 2), 16) & 1))
			return null;
	}

	const now = time();

	if (removed[mac]) {
		// an old neighbour entry does not bring a removed device back
		if (!seen)
			return null;

		delete removed[mac];
		persist_dirty = true;
		mark_out(true);
	}

	if (!r) {
		r = clients[mac] = { mac: mac, ip: null, first: now, last: now, oui: null, dhcp: null, mdns: null, rdns: null, nb: null, t: {} };
		lookup_vendor(r);
		changed(r);
		evict();
	}
	else if (seen && now - r.last >= 60) {
		// last_seen at minute resolution keeps the output file quiet
		r.last = now;
		mark_out(false);
	}

	if (ip && r.ip != ip && in_subnet(ip)) {
		if (r.ip && ip2mac[r.ip] == mac)
			delete ip2mac[r.ip];

		const prev = ip2mac[ip];

		if (prev && prev != mac && clients[prev]?.ip == ip)
			clients[prev].ip = null;

		r.ip = ip;
		ip2mac[ip] = mac;
		r.t.rdns = null;      // new address: look it up again soon
		changed(r);

		if (nb_by_ip[ip]) {
			set_nb(r, nb_by_ip[ip]);
			delete nb_by_ip[ip];
		}
	}

	return r;
}

function same(a, b) {
	return sprintf('%J', a) == sprintf('%J', b);
}

/* ------------------------------------------------------------ network */

function read_net() {
	let dev = cfg.device;

	if (!dev) {
		const st = ubus?.call('network.interface', 'status', { interface: cfg.network });

		dev = st?.l3_device ?? st?.device ?? 'br-lan';
		net.dns = st?.['dns-server'] ?? [];

		if (!length(net.dns)) {
			const c = cursor();
			const d = c.get('network', cfg.network, 'dns');

			net.dns = (type(d) == 'array') ? d : (d ? split(d, /\s+/) : []);
		}
	}

	if (!length(net.dns)) {
		for (let l in split(fs.readfile('/tmp/resolv.conf.d/resolv.conf.auto') ?? '', '\n')) {
			const m = match(l, /^nameserver\s+(\d+\.\d+\.\d+\.\d+)/);

			if (m)
				push(net.dns, m[1]);
		}
	}

	net.dns = filter(net.dns, (a) => match(a, /^\d+\.\d+\.\d+\.\d+$/));

	if (!length(net.dns))
		net.dns = [ '127.0.0.1' ];

	net.dev = dev;

	// with VLANs the LAN is br-lan.1: the forwarding table is the bridge's
	net.bridge = dev;

	if (!fs.stat(sprintf('/sys/class/net/%s/brforward', dev)))
		for (let f in fs.lsdir(sprintf('/sys/class/net/%s', dev)) ?? [])
			if (index(f, 'lower_') == 0 && fs.stat(sprintf('/sys/class/net/%s/brforward', substr(f, 6))))
				net.bridge = substr(f, 6);

	net.ifindex = int(trim(fs.readfile(sprintf('/sys/class/net/%s/ifindex', dev)) ?? '0'));
	net.ip = null;
	net.bits = net.mask = net.net = 0;

	for (let a in rtnl.request(rtnl.const.RTM_GETADDR, rtnl.const.NLM_F_DUMP, { family: socket.AF_INET }) ?? []) {
		if (a.dev != dev || !a.address)
			continue;

		// the rescue address of AP mode (169.254.8.1) is on the same bridge
		if (index(a.address, '169.254.') == 0)
			continue;

		const p = split(a.address, '/');
		const bits = +(p[1] ?? 32);

		net.ip = p[0];
		net.bits = bits;
		net.mask = bits ? ((0xffffffff << (32 - bits)) & 0xffffffff) : 0;
		net.net = ip4num(p[0]) & net.mask;
		break;
	}

	net.gw = null;

	for (let r in rtnl.request(rtnl.const.RTM_GETROUTE, rtnl.const.NLM_F_DUMP, { family: socket.AF_INET }) ?? [])
		if (r.table == 254 && !r.dst && r.gateway)
			net.gw = r.gateway;

	for (let d in fs.lsdir('/sys/class/net') ?? []) {
		const m = normmac(trim(fs.readfile(sprintf('/sys/class/net/%s/address', d)) ?? ''));

		if (m)
			own_macs[m] = true;
	}
}

function poll_neigh() {
	// /proc/net/arp rather than an rtnl dump: after a sweep the table holds
	// hundreds of failed entries, and skipping them by the flags column
	// ("%-16s 0x%-10x0x%-10x...") is far cheaper than building objects.
	const arp = split(fs.readfile('/proc/net/arp') ?? '', '\n');

	for (let i = 1; i < length(arp); i++) {
		const l = arp[i];

		if (substr(l, 29, 3) != '0x2' && substr(l, 29, 3) != '0x6')
			continue;

		const f = split(l, /[ ]+/);

		if (f[5] == net.dev)
			touch(f[3], f[0], false);
	}

	// bridge FDB: struct __fdb_entry, 16 bytes each, little endian here
	const fdb = fs.readfile(sprintf('/sys/class/net/%s/brforward', net.bridge));

	for (let off = 0; off + 16 <= length(fdb ?? ''); off += 16) {
		if (ord(fdb, off + 7))   // is_local
			continue;

		const age = ord(fdb, off + 8) | (ord(fdb, off + 9) << 8) | (ord(fdb, off + 10) << 16);

		if (age >= 30000)        // not seen within the last 300 s (USER_HZ 100)
			continue;

		const mac = sprintf('%02X:%02X:%02X:%02X:%02X:%02X', ord(fdb, off), ord(fdb, off + 1), ord(fdb, off + 2),
			ord(fdb, off + 3), ord(fdb, off + 4), ord(fdb, off + 5));

		// the bridge of a VLAN carries the other networks too: only the
		// devices already known with an address on this one
		if (net.bridge == net.dev || clients[mac]?.ip)
			touch(mac, null, true);
	}
}

/* ------------------------------------------------------------ passive capture */

// Classic BPF on the network header (SOCK_DGRAM packet socket): unfragmented
// IPv4 UDP with destination port 67, 68 or 5353, or source port 5353.
const BPF = [
	[ 0x30, 0, 0, 9 ],         // ldb [9]            ip protocol
	[ 0x15, 0, 9, 17 ],        // jeq #17            udp, else drop
	[ 0x28, 0, 0, 6 ],         // ldh [6]            flags/fragment
	[ 0x45, 7, 0, 0x1fff ],    // jset #0x1fff       fragment -> drop
	[ 0xb1, 0, 0, 0 ],         // ldxb 4*([0]&0xf)
	[ 0x48, 0, 0, 2 ],         // ldh [x+2]          destination port
	[ 0x15, 5, 0, 67 ],
	[ 0x15, 4, 0, 68 ],
	[ 0x15, 3, 0, 5353 ],
	[ 0x48, 0, 0, 0 ],         // ldh [x+0]          source port
	[ 0x15, 1, 0, 5353 ],
	[ 0x06, 0, 0, 0 ],         // drop
	[ 0x06, 0, 0, 4096 ]       // accept
];

function on_dhcp(smac, p, dport) {
	const r = dhcp.parse(p);

	if (!r || !r.chaddr)
		return;

	stats.dhcp++;

	if (r.op == 'reply') {
		const ip = dhcp.client_ip(r);

		if (ip)
			touch(r.chaddr, ip, false);

		return;
	}

	if (dport != 67 || !r.type || index([ 'discover', 'request', 'inform' ], r.type) < 0)
		return;

	const rec = touch(r.chaddr, dhcp.client_ip(r), true);

	if (!rec)
		return;

	const d = {
		hostname: r.hostname, fqdn: r.fqdn, vendor_class: r.vendor_class, prl: r.prl,
		user_class: r.user_class, client_id: r.client_id, type: r.type
	};

	for (let k in keys(d))
		if (d[k] == null)
			delete d[k];

	const prev = rec.dhcp;

	// DISCOVER, REQUEST and INFORM may carry different subsets of options.
	for (let k in [ 'hostname', 'fqdn', 'vendor_class', 'prl', 'user_class', 'client_id' ])
		if (prev?.[k] != null && d[k] == null)
			d[k] = prev[k];

	if (!same(prev && { ...prev, t: null }, { ...d, t: null })) {
		rec.dhcp = { ...d, t: time() };
		changed(rec);
		dbg('dhcp', rec.mac, r.type);
	}
}

function mac_for_ip(ip, smac, sip) {
	return (ip == sip) ? smac : ip2mac[ip];
}

function set_mdns_host(r, host) {
	const label = mdns.host_label(split(host, '.'));

	if (!label)
		return;

	r.mdns ??= { host: null, services: {} };

	if (r.mdns.host != label) {
		r.mdns.host = label;
		changed(r);
	}
}

const SERVICE_TTL = 3 * 86400;   // forget services not announced for 3 days

function add_service(r, s) {
	r.mdns ??= { host: null, services: {} };

	const now = time();
	const cur = r.mdns.services[s.type];
	const next = { instance: s.instance ?? cur?.instance, port: s.port ?? cur?.port, txt: { ...(cur?.txt ?? {}), ...(s.txt ?? {}) } };

	if (!cur && length(r.mdns.services) >= 24)
		return;

	if (!same(cur && { ...cur, t: null }, { ...next, t: null })) {
		r.mdns.services[s.type] = { ...next, t: now };
		changed(r);
	}
	else if (now - (cur.t ?? 0) > 3600) {
		cur.t = now;    // refreshed, not a change worth a flash write
	}
}

function prune_services() {
	const now = time();

	for (let mac, r in clients) {
		for (let t, s in r.mdns?.services ?? {}) {
			s.t ??= now;

			if (now - s.t > SERVICE_TTL) {
				delete r.mdns.services[t];
				changed(r);
			}
		}
	}
}

let seen_pkts = {}, seen_count = 0;

function on_mdns(smac, sip, p) {
	stats.mdns++;

	const sender = touch(smac, sip, true);

	// Parsing costs tens of milliseconds on this CPU, so only answers are
	// parsed, and an answer already seen from the same sender in the last
	// 10 minutes (periodic re-announcements, reflections) is skipped.
	if (!sender || length(p) < 12 || !(ord(p, 2) & 0x80))
		return;

	const now = mono();
	const h = md5(smac + p);

	if (seen_pkts[h] != null && now - seen_pkts[h] < 600)
		return;

	if (++seen_count > 512) {
		seen_pkts = {};
		seen_count = 1;
	}

	seen_pkts[h] = now;
	stats.mdns_parsed++;

	const msg = dns.parse(p);

	if (!msg?.qr)
		return;

	const f = mdns.extract(msg);

	// Address records for someone else mean the sender relays (an mDNS
	// reflector on the gateway, a sleep proxy): from then on its records
	// are only attributed through addresses, never to the sender itself.
	let own = false;

	for (let h, ips in f.hosts)
		for (let ip in ips)
			if (ip != sip)
				sender.relay = true;
			else
				own = true;

	// services without an address are credited to the sender only when it
	// also announced its own address in the same packet
	const self_ok = own && !sender.relay && sip != net.gw;

	for (let h, ips in f.hosts) {
		for (let ip in ips) {
			if (length(mdns_hosts) < 1024 || mdns_hosts[h])
				mdns_hosts[h] = ip;

			const r = clients[mac_for_ip(ip, smac, sip)];

			if (r)
				set_mdns_host(r, h);
		}
	}

	for (let ip, h in f.rev) {
		const r = clients[mac_for_ip(ip, smac, sip)];

		if (r)
			set_mdns_host(r, h);
	}


	for (let k, s in f.services) {
		if (!mdns.wanted_service(s.type))
			continue;

		let mac = null;
		const ip = s.target ? (f.hosts[s.target]?.[0] ?? mdns_hosts[s.target]) : null;

		if (ip)
			mac = mac_for_ip(ip, smac, sip);
		else if (self_ok)
			mac = smac;   // no address records: the responder speaks for itself

		if (!mac || !clients[mac])
			continue;

		add_service(clients[mac], s);

		if (!length(s.txt) && !s.port && length(to_resolve) < 32)
			to_resolve[k] = s.labels;
		else
			delete to_resolve[k];
	}

	if (!self_ok)
		return;

	for (let t in f.types)
		if (mdns.wanted_service(t) && !sender.mdns?.services?.[t])
			add_service(sender, { type: t });

	if (f.hinfo && !same(sender.mdns?.hinfo, f.hinfo)) {
		sender.mdns ??= { host: null, services: {} };
		sender.mdns.hinfo = f.hinfo;
		changed(sender);
	}
}

function on_packet() {
	for (let i = 0; i < 64; i++) {
		const addr = {};
		const data = ps.recv(4096, 0, addr);

		if (data == null || !length(data))
			break;

		stats.captured++;

		if (addr.packet_type == 4)  // our own outgoing packets
			continue;

		const ihl = (ord(data, 0) & 15) * 4;

		if ((ord(data, 0) >> 4) != 4 || length(data) < ihl + 8)
			continue;

		const sip = ip4(data, 12);
		const sport = u16(data, ihl), dport = u16(data, ihl + 2);
		const ulen = u16(data, ihl + 4);
		const payload = substr(data, ihl + 8, max(0, ulen - 8));
		const smac = uc(addr.address ?? '');

		if ((dport == 67 || dport == 68) && cfg.dhcp)
			on_dhcp(smac, payload, dport);
		else if ((sport == 5353 || dport == 5353) && cfg.mdns)
			on_mdns(smac, sip, payload);
	}
}

// ARP for IPv4 over Ethernet: who asks tells its own address. (Broadcasts
// only: the bridge keeps the rest between the two.)
function on_arp() {
	for (let i = 0; i < 64; i++) {
		const addr = {};
		const data = arps.recv(64, 0, addr);

		if (data == null || !length(data))
			break;

		if (addr.packet_type == 4 || length(data) < 28 || u16(data, 2) != 0x0800 || ord(data, 4) != 6 || ord(data, 5) != 4)
			continue;

		const smac = mac_at(data, 8), sip = ip4(data, 14);

		// (a probe for a free address, 0.0.0.0, is outside the subnet)
		if (smac == uc(addr.address ?? '') && in_subnet(sip))
			touch(smac, sip, true);
	}
}

/* ------------------------------------------------------------ active probes */

function send_rdns(r) {
	const id = next_id();

	pending[id] = { kind: 'rdns', mac: r.mac, ip: r.ip, t: mono() };
	stats.rdns_sent++;
	ds.send(dns.ptr_query(id, r.ip));
}

function send_nb(ip, mac) {
	const id = next_id();
	const r = clients[ip2mac[ip] ?? mac];

	if (r)
		r.t.nb = mono();

	pending[id] = { kind: 'nb', mac: mac, ip: ip, t: mono() };
	stats.nb_sent++;
	us.send(dns.nbstat_query(id), 0, { family: socket.AF_INET, address: ip, port: 137 });
}

function on_unicast(sock) {
	for (let i = 0; i < 32; i++) {
		const addr = {};
		const data = sock.recv(1500, 0, addr);

		if (data == null || !length(data))
			break;

		const id = u16(data, 0);
		const p = pending[id];

		if (!p)
			continue;

		delete pending[id];

		if (p.kind == 'rdns' && sock == ds) {
			const name = dns.ptr_answer(dns.parse(data));
			const r = clients[p.mac];

			if (!r || r.ip != p.ip)
				continue;

			if (name) {
				stats.rdns_ok++;
				r.t.rdns_ok = true;
			}

			if (r.rdns?.fqdn != name) {
				r.rdns = name ? { fqdn: name } : null;
				changed(r);
			}
		}
		else if (p.kind == 'nb' && sock == us && addr.port == 137 && addr.address == p.ip) {
			const n = dns.nbstat_names(dns.parse_nbstat(data));

			if (!n.host)
				continue;

			stats.nb_ok++;

			const mac = ip2mac[p.ip] ?? p.mac;

			if (mac && clients[mac])
				set_nb(clients[mac], n);
			else if (length(nb_by_ip) < 256)
				nb_by_ip[p.ip] = n;
		}
	}
}

function mdns_send(pkts) {
	for (let p in pkts) {
		ms.send(p, 0, { family: socket.AF_INET, address: '224.0.0.251', port: 5353 });
		stats.mdns_queries++;
	}
}

// One round of active mDNS, at most once a minute: the full browse every
// 15 minutes, otherwise reverse questions for addresses without a .local
// name and SRV/TXT questions for instances seen without them.
function mdns_round(force_browse) {
	const now = mono();

	if (!cfg.mdns || !ms || now - last_mdns < MDNS_MIN_GAP)
		return;

	const pkts = [];

	if (force_browse || now - last_browse >= MDNS_BROWSE) {
		push(pkts, ...mdns.browse_queries(0, 16));
		last_browse = now;
	}

	const addrs = [];

	for (let mac, r in clients) {
		if (!r.ip || r.mdns?.host || length(addrs) >= 32)
			continue;

		if (rev_asked[r.ip] != null && now - rev_asked[r.ip] < MDNS_REV_GAP)
			continue;

		rev_asked[r.ip] = now;
		push(addrs, r.ip);
	}

	if (length(addrs))
		push(pkts, ...mdns.reverse_queries(0, addrs, 16));

	const res = mdns.resolve_query(0, values(to_resolve));

	if (res)
		push(pkts, res);

	to_resolve = {};

	if (!length(pkts))
		return;

	last_mdns = now;
	mdns_send(pkts);
	dbg('mdns round', length(pkts), 'packets');
}

let sweep_queue = [], sweep_timer = null;

// NetBIOS sweep, paced at 16 addresses every 250 ms.
function sweep_step() {
	if (!length(sweep_queue) || !us) {
		sweep_timer?.cancel();
		sweep_timer = null;
		return;
	}

	for (let i = 0; i < 16 && length(sweep_queue); i++) {
		const ip = shift(sweep_queue);

		send_nb(ip, ip2mac[ip]);
	}

	if (!length(sweep_queue)) {
		sweep_timer.cancel();
		sweep_timer = null;
		uloop.timer(4000, poll_neigh);   // pick up the addresses ARP just resolved
	}
}

function start_sweep() {
	if (!cfg.netbios || !cfg.sweep_interval || net.bits < 22 || net.bits > 30)
		return;

	sweep_queue = [];

	const last = net.net | (~net.mask & 0xffffffff);

	for (let n = net.net + 1; n < last && length(sweep_queue) < 1024; n++) {
		const ip = num2ip4(n);

		if (ip != net.ip)
			push(sweep_queue, ip);
	}

	last_sweep = mono();
	stats.sweeps++;
	sweep_timer ??= uloop.interval(250, sweep_step);
	dbg('sweep', length(sweep_queue), 'addresses');
}

function tick() {
	const now = mono();

	for (let id, p in pending)
		if (now - p.t > 5)
			delete pending[id];

	// vendor lookups once the OUI table is unpacked
	if (oui_ready) {
		let n = 0;

		for (let mac, r in clients) {
			if (r.oui == null) {
				lookup_vendor(r);
				changed(r);

				if (++n >= 32)
					break;
			}
		}
	}

	let budget = 16;
	const wall = time();

	// the clock was set (first NTP answer after a power cut): what was seen
	// since the start moves with it, or every quiet device looks long gone
	const gap = wall - now, jump = gap - clock_gap;
	clock_gap = gap;
	if (jump > 60 || jump < -60) {
		for (let mac, r in clients)
			if (r.last >= started)
				r.last = min(r.last + jump, wall);
		started += jump;
		out_dirty = true;
	}

	for (let mac, r in clients) {
		if (budget <= 0)
			break;

		if (!r.ip)
			continue;

		// quiet for 4 minutes: asked, before the page calls it offline
		// (a device that is there answers the ARP question, see on_arp)
		if (us && wall - r.last >= 240 && wall - r.last < 7200 && now - (r.t.probe ?? -240) >= 120) {
			r.t.probe = now;
			send_nb(r.ip, r.mac);
			budget--;
		}

		if (cfg.rdns && ds && (r.t.rdns == null || now - r.t.rdns >= (r.t.rdns_ok ? RDNS_REFRESH : RDNS_RETRY))) {
			r.t.rdns = now;
			send_rdns(r);
			budget--;
		}

		// new addresses get one query right away, the rest wait for the
		// sweep (or the retry interval when sweeping is off)
		if (cfg.netbios && us && (r.t.nb == null || (!cfg.sweep_interval && now - r.t.nb >= NB_RETRY))) {
			send_nb(r.ip, r.mac);
			budget--;
		}
	}

	if (cfg.sweep_interval && now - last_sweep >= cfg.sweep_interval && !length(sweep_queue))
		start_sweep();

	mdns_round(false);
}

/* ------------------------------------------------------------ fingerprints */

const FP_MAX_AGE = 86400;     // refresh the device list once a day
const FP_RETRY = 3600;        // after a failed download

let fp_answers = {};          // query signature -> match result or false
let fp_wanted = {};           // signatures without an answer yet
let fp_asked = {};            // signatures the matcher is working on
let fp_busy = false, fp_ok = false, fp_last_try = -FP_RETRY;
let fp_last_index = -FP_RETRY;

function fp_enabled() {
	const v = cursor().get('cortex', 'ui', 'device_icons');

	return (v == null || v == '1' || v == 'true' || v == 'on');
}

// dev_id, dev_name, dev_vendor_id, dev_vendor, dev_match of a client
// (an empty object until known). The query and its signature are cached
// with r.id; the answer is looked up and a missing one asked for on every
// call, so the queries come back after fp_answers is reset.
function fp_view(r) {
	if (!cfg.fingerprint || !fp_ok)
		return {};

	if (r.fp_sig == null) {
		r.fp_q = fp.query(r.id);
		r.fp_sig = md5(sprintf('%J', r.fp_q));
	}

	const q = r.fp_q, sig = r.fp_sig;
	const a = fp_answers[sig];

	if (a == null && !fp_asked[sig] && length(fp_wanted) < 1024)
		fp_wanted[sig] = q;

	return a || {};
}

function fp_child(arg, done) {
	fp_busy = true;
	uloop.process('/usr/sbin/cortex-clientid', [ arg ], { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, (code) => {
		fp_busy = false;
		done(code);
		mark_out(true);
	});
}

// Every 30 s, one step at most, in a child process: download the list when
// it is missing or a day old, else answer the queries seen since the last
// round. The setting is read each time, so it applies without a restart.
function fp_step() {
	const on = fp_enabled();

	if (on != cfg.fingerprint) {
		cfg.fingerprint = on;
		mark_out(true);
	}

	if (!on || fp_busy)
		return;

	const idx = RUNDIR + '/' + fp.INDEX;
	const st = fs.stat(idx);
	const now = mono();

	if ((!st || time() - st.mtime >= FP_MAX_AGE) && now - fp_last_try >= FP_RETRY) {
		fp_last_try = now;
		fp_child('fp-fetch', (code) => {
			dbg('device list', code == 0 ? 'updated' : 'download failed');
			fp_ok = !!fs.access(idx);

			if (code == 0) {
				fp_answers = {};
				uloop.timer(1000, fp_step);
			}
		});
		return;
	}

	if (!!st != fp_ok) {
		fp_ok = !!st;
		mark_out(true);    // public_view() collects the queries
	}

	if (st && now - fp_last_index >= FP_RETRY && (fs.stat(RUNDIR + '/' + fp.PICKER_INDEX)?.mtime ?? 0) < st.mtime) {
		fp_last_index = now;
		fp_child('fp-index', (code) => {
			dbg('icon catalog', code == 0 ? 'indexed' : 'index failed');
			uloop.timer(1000, fp_step);
		});
		return;
	}

	if (!fp_ok || !length(fp_wanted))
		return;

	const qs = fp_asked = fp_wanted;

	fp_wanted = {};
	fs.writefile(RUNDIR + '/fp-query.json', sprintf('%J', qs));
	fp_child('fp-match', (code) => {
		let a = null;

		if (code == 0) {
			try { a = json(fs.readfile(RUNDIR + '/fp-answer.json') ?? 'null'); }
			catch (e) { a = null; }
		}

		for (let sig in keys(qs))
			if (a && sig in a)
				fp_answers[sig] = a[sig];

		const cached = keys(fp_answers);

		for (let i = 0; i < length(cached) - 2048; i++)
			delete fp_answers[cached[i]];

		fp_asked = {};

		fs.unlink(RUNDIR + '/fp-query.json');
		fs.unlink(RUNDIR + '/fp-answer.json');
	});
}

/* ------------------------------------------------------------ output */

function public_view(r) {
	if (r.id == null) {
		r.id = identify({ ...r, gateway: (r.ip != null && r.ip == net.gw) });
		r.fp_q = r.fp_sig = null;
	}

	return {
		...r.id,
		...fp_view(r),
		ipaddr: r.ip,
		first_seen: r.first,
		last_seen: r.last
	};
}

function write_out() {
	if (!out_dirty)
		return;

	const o = { updated: time(), started: started, removed: keys(removed), clients: {} };

	for (let mac in sort(keys(clients)))
		o.clients[mac] = public_view(clients[mac]);

	fs.writefile(OUT + '.new', sprintf('%J', o));
	fs.rename(OUT + '.new', OUT);
	out_dirty = false;
}

function persist(force) {
	if (!persist_dirty || (!force && mono() - persist_last < cfg.persist_interval))
		return;

	const o = { version: 1, saved: time(), oui: oui_stamp, removed: removed, clients: {} };

	for (let mac, r in clients) {
		o.clients[mac] = {
			first: r.first, last: r.last - (r.last % 3600), ip: r.ip, oui: r.oui,
			dhcp: r.dhcp, mdns: r.mdns, rdns: r.rdns, nb: r.nb
		};
	}

	fs.mkdir(PERSIST_DIR, 0o755);

	if (fs.writefile(PERSIST + '.new', sprintf('%J', o)) != null)
		fs.rename(PERSIST + '.new', PERSIST);

	persist_dirty = false;
	persist_last = mono();
	dbg('persisted', length(o.clients), 'clients');
}

function restore() {
	let o = null;

	try { o = json(fs.readfile(PERSIST) ?? 'null'); }
	catch (e) { o = null; }

	if (type(o?.removed) == 'object')
		for (let mac, t in o.removed)
			if (normmac(mac))
				removed[normmac(mac)] = t;

	if (type(o?.clients) != 'object')
		return;

	for (let mac, c in o.clients) {
		mac = normmac(mac);

		if (!mac || type(c) != 'object')
			continue;

		clients[mac] = {
			mac: mac, ip: null, first: c.first ?? time(), last: c.last ?? time(),
			oui: (o.oui == oui_stamp) ? c.oui : null,
			dhcp: c.dhcp, mdns: c.mdns, rdns: c.rdns, nb: c.nb, t: {}
		};
	}

	evict();
	mark_out(false);
}

/* ------------------------------------------------------------ ubus */

function counts() {
	const s = { clients: length(clients), names: {}, vendor_oui: 0, vendor_private: 0, classes: {}, with_ip: 0 };

	for (let mac, r in clients) {
		const v = public_view(r);

		if (v.name_source) s.names[v.name_source] = (s.names[v.name_source] ?? 0) + 1;
		if (v.vendor_source == 'oui' && v.vendor) s.vendor_oui++;
		if (v.private_mac) s.vendor_private++;
		if (r.ip) s.with_ip++;

		s.classes[v.class] = (s.classes[v.class] ?? 0) + 1;
	}

	return s;
}

function refresh(mac) {
	const now = mono();

	if (mac) {
		const r = clients[normmac(mac)];

		if (!r)
			return false;

		r.t.rdns = null;
		r.t.nb = null;

		if (r.ip)
			delete rev_asked[r.ip];
	}
	else {
		if (now - last_refresh < 60)
			return true;

		last_refresh = now;

		for (let m, r in clients) {
			r.t.rdns = null;
			r.t.nb = null;
		}

		rev_asked = {};
		last_browse = -MDNS_BROWSE;
	}

	poll_neigh();
	tick();

	// still bound by the once-a-minute mDNS limit; retry when it lapses
	if (now - last_mdns < MDNS_MIN_GAP)
		uloop.timer((MDNS_MIN_GAP - (now - last_mdns) + 1) * 1000, () => mdns_round(false));

	return true;
}

/* ------------------------------------------------------------ traffic history */

const NLBW = '/usr/sbin/nlbw';
const RATES = RUNDIR + '/rates.json';
const traffic = hist.create({ max_clients: 64 });
const rate_state = {};

// over a reboot and a firmware update, by neophoenix-keep
const SAVED = '/tmp/neophoenix-keep/devices';
const SAVED_FLASH = '/etc/neophoenix-keep/devices.gz';

function load_traffic() {
	const text = fs.readfile(SAVED);

	if (!text)
		return;

	fs.unlink(SAVED);

	try {
		if (!hist.load(traffic, json(text)))
			log('saved traffic history: not usable');
	}
	catch (e) { log('saved traffic history:', e); }
}

function save_traffic() {
	const d = hist.dump(traffic);

	fs.unlink(SAVED);

	if (!d)
		return true;

	fs.mkdir('/tmp/neophoenix-keep', 0700);

	return fs.writefile(SAVED + '.new', sprintf('%J', d)) != null && fs.rename(SAVED + '.new', SAVED) != null;
}

load_traffic();

// AP mode: what the Wi-Fi driver counted per station, added up over its
// reconnects (a new association starts at 0 again). The station's upload is
// what the radio received. Wired clients pass the bridge uncounted: none.
const sta = {};

function wifi_rows() {
	const now = {};

	for (let dev in ubus?.call('iwinfo', 'devices', {})?.devices ?? []) {
		if (ubus.call('iwinfo', 'info', { device: dev })?.mode != 'Master')
			continue;

		for (let s in ubus.call('iwinfo', 'assoclist', { device: dev })?.results ?? []) {
			const m = normmac(s.mac), rx = s.tx?.bytes, tx = s.rx?.bytes;

			if (m && rx != null && tx != null)
				now[dev + ' ' + m] = [ m, rx, tx ];
		}
	}

	for (let k, v in now) {
		const t = sta[v[0]] ??= { rx: 0, tx: 0, last: {} }, l = t.last[k] ?? [ null, 0, 0 ];

		t.rx += v[1] >= l[1] ? v[1] - l[1] : v[1];
		t.tx += v[2] >= l[2] ? v[2] - l[2] : v[2];
		t.last[k] = v;
	}

	const rows = [];

	for (let m in keys(sta)) {
		for (let k in keys(sta[m].last))
			if (!now[k])
				delete sta[m].last[k];

		if (length(sta[m].last))
			push(rows, [ m, sta[m].rx, sta[m].tx, null ]);
		else if (length(sta) > 256)
			delete sta[m];
	}

	return rows;
}

let traffic_ap = null;

function book_traffic(rows) {
	const now = time();

	hist.sample(traffic, now, rows, mono());

	// live rates for the UI (rpcd "list" serves them as "rates"), so the
	// browser does not run nlbw itself
	const o = { updated: now, rates: hist.rates(rate_state, now, rows) };

	if (fs.writefile(RATES + '.new', sprintf('%J', o)) != null)
		fs.rename(RATES + '.new', RATES);
}

// nlbwmon can stop answering for good: it waits without a limit for the kernel's
// list of connections, which can get lost while connections come and go (VPNs
// switched on and off). Asked directly, this program waited with it, and the
// dashboard, Clients and Insights pages never loaded. So: asked by a child, 10
// seconds at most, and one that does not answer is started again (at most every
// 5 minutes).
const NLBW_OUT = RUNDIR + '/nlbw.json';
const CHILD_ENV = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };
let nlbw_busy = false, nlbw_again = null;

function book_nlbw(txt) {
	let d = null;

	try { d = json(txt); }
	catch (e) { return; }

	const col = {};

	for (let i, c in d?.columns ?? [])
		col[c] = i;

	if (col.mac == null || col.rx_bytes == null || col.tx_bytes == null)
		return;

	const rows = map(d.data ?? [], (r) => [ normmac(r[col.mac]), r[col.rx_bytes], r[col.tx_bytes], col.conns != null ? r[col.conns] : null ]);

	book_traffic(rows);
}

function ask_nlbw() {
	if (nlbw_busy)
		return;

	let late = false, limit = null;

	const child = uloop.process('/bin/sh', [ '-c', `exec ${NLBW} -c json -g mac > ${NLBW_OUT} 2>/dev/null` ], CHILD_ENV, (code) => {
		nlbw_busy = false;
		limit?.cancel();

		const txt = (code == 0 && !late) ? fs.readfile(NLBW_OUT) : null;

		fs.unlink(NLBW_OUT);

		if (txt && !traffic_ap)
			book_nlbw(txt);
	});

	if (!child)
		return;

	nlbw_busy = true;
	limit = uloop.timer(10000, () => {
		late = true;
		system(`kill -9 ${child.pid()} 2>/dev/null`);

		if (nlbw_again != null && mono() - nlbw_again < 300)
			return;

		nlbw_again = mono();
		log('nlbwmon does not answer, started again');
		uloop.process('/etc/init.d/nlbwmon', [ 'restart' ], CHILD_ENV, () => {});
	});
}

function sample_traffic() {
	const ap = cursor().get('neophoenix', 'mode', 'mode') == 'ap';

	// the other counters: nothing to compare the last ones with
	if (traffic_ap != null && ap != traffic_ap) {
		for (let m in keys(traffic.totals)) delete traffic.totals[m];
		for (let m in keys(rate_state)) delete rate_state[m];
	}
	traffic_ap = ap;

	if (ap)
		return book_traffic(wifi_rows());

	if (!fs.access(NLBW, 'x'))
		return;

	ask_nlbw();
}

// Remove a device: everything kept about it, and unlisted until it is heard again
function forget(mac) {
	const r = clients[mac];

	if (r?.ip && ip2mac[r.ip] == mac)
		delete ip2mac[r.ip];

	for (let o in [ clients, traffic.rings, traffic.totals, rate_state, sta ])
		delete o[mac];

	// (the other devices' are written again at the next reboot)
	fs.unlink(SAVED_FLASH);
	removed[mac] = time();

	const macs = sort(keys(removed), (a, b) => removed[a] - removed[b]);

	while (length(macs) > 256)
		delete removed[shift(macs)];

	out_dirty = persist_dirty = true;
	write_out();
	persist(true);

	return true;
}

function publish() {
	ubus = connect();

	if (!ubus) {
		log('ubus connect failed');
		return;
	}

	ubus.publish('cortex-clientid', {
		refresh: {
			args: { mac: '' },
			call: (req) => ({ ok: refresh(req.args?.mac) })
		},
		forget: {
			args: { mac: '' },
			call: (req) => {
				const mac = normmac(req.args?.mac);

				return { ok: mac ? forget(mac) : false };
			}
		},
		history: {
			args: { mac: '', range: '' },
			call: (req) => {
				const mac = normmac(req.args?.mac);
				const q = mac ? hist.query(traffic, mac, req.args?.range ?? '1h') : null;

				return q ? { mac: mac, range: req.args?.range ?? '1h', ...q } : { error: 'invalid arguments' };
			}
		},
		// (neophoenix-keep; root only)
		save: {
			call: (req) => save_traffic() ? { ok: true } : 2
		},
		status: {
			call: (req) => ({
				...counts(), stats: stats, cpu_ms: prof,
				fingerprint: { enabled: cfg.fingerprint, ready: fp_ok, answers: length(fp_answers), pending: length(fp_wanted) }, history: { clients: length(traffic.rings), bytes: hist.size(traffic), last: traffic.last }, oui_ready: oui_ready, device: net.dev, address: net.ip,
				gateway: net.gw, dns: net.dns, rss_kb: +(match(fs.readfile('/proc/self/status') ?? '', /VmRSS:\s+(\d+)/)?.[1] ?? 0)
			})
		}
	});
}

/* ------------------------------------------------------------ sockets */

function open_sockets() {
	ps = socket.create(socket.AF_PACKET, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK, 0);

	if (ps && ps.setopt(socket.SOL_SOCKET, socket.SO_ATTACH_FILTER, { filter: BPF }) &&
	    ps.bind({ family: socket.AF_PACKET, protocol: 0x0800, interface: net.dev, address: '' }))
		push(sock_handles, uloop.handle(ps, timed('packet', on_packet), uloop.ULOOP_READ));
	else {
		log('packet socket:', socket.error());
		ps = null;
	}

	arps = socket.create(socket.AF_PACKET, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK, 0);

	if (arps && arps.bind({ family: socket.AF_PACKET, protocol: 0x0806, interface: net.dev, address: '' }))
		push(sock_handles, uloop.handle(arps, timed('arp', on_arp), uloop.ULOOP_READ));
	else {
		log('arp socket:', socket.error());
		arps?.close();
		arps = null;
	}

	// Listen on the LAN only: both UDP sockets are tied to the LAN device,
	// so nothing on a WAN or VLAN zone can reach them.
	us = socket.create(socket.AF_INET, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK, 0);

	if (us && us.setopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, net.dev) &&
	    us.bind({ family: socket.AF_INET, address: net.ip, port: 0 }))
		push(sock_handles, uloop.handle(us, () => on_unicast(us), uloop.ULOOP_READ));
	else {
		log('udp socket:', socket.error());
		us?.close();
		us = null;
	}

	// Reverse DNS goes to the configured resolver, which may be local
	// (127.0.0.1) or upstream, so this socket isn't tied to the LAN;
	// connecting it means it only accepts replies from that resolver.
	ds = socket.create(socket.AF_INET, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK, 0);

	if (ds && ds.connect({ family: socket.AF_INET, address: net.dns[0], port: 53 }))
		push(sock_handles, uloop.handle(ds, () => on_unicast(ds), uloop.ULOOP_READ));
	else {
		log('dns socket:', socket.error());
		ds?.close();
		ds = null;
	}

	if (!cfg.mdns)
		return;

	ms = socket.create(socket.AF_INET, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK, 0);

	if (!ms) {
		log('mdns socket:', socket.error());
		return;
	}

	if (!ms.setopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, net.dev)) {
		log('mdns socket:', socket.error());
		ms.close();
		ms = null;
		return;
	}

	ms.setopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1);
	ms.setopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096);

	// Port 5353 gets multicast answers everyone can hear (the wildcard
	// address is needed to receive 224.0.0.251; SO_BINDTODEVICE above keeps
	// it to the LAN); if another
	// responder holds it exclusively, ask from an ephemeral port (legacy
	// unicast answers, still captured by the packet socket).
	if (!ms.bind({ family: socket.AF_INET, address: '0.0.0.0', port: 5353 }))
		log('mdns: port 5353 busy, using legacy unicast queries');
	else
		ms.setopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, { multiaddr: '224.0.0.251', address: net.ip, ifindex: net.ifindex });

	ms.setopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, { multiaddr: '0.0.0.0', address: net.ip, ifindex: net.ifindex });
	ms.setopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255);
	ms.setopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, false);

	// the packet socket parses everything; just drain this one
	push(sock_handles, uloop.handle(ms, timed('drain', () => { for (let i = 0; i < 64 && length(ms.recv(2048) ?? ''); i++); }), uloop.ULOOP_READ));
}

function net_key() {
	return join(' ', [ net.dev, net.ifindex, net.ip, net.bits, net.dns[0] ]);
}

function close_sockets() {
	for (let h in sock_handles)
		h?.delete();

	for (let s in [ ps, arps, us, ds, ms ])
		s?.close();

	sock_handles = [];
	ps = arps = us = ds = ms = null;
	pending = {};
	sweep_queue = [];
}

// Backstop for the procd interface trigger: when the LAN device (netifd
// recreating the bridge), its address or the resolver changed, bind the
// sockets again. Every 10 minutes, every minute while there is no address,
// and at once on SIGHUP (the init script's reload). rebind: bind anew
// even when the LAN is the same (the mdns option changed).
function check_net(force, rebind) {
	const now = mono();

	if (!force && net.ip && now - net_checked < 600)
		return;

	net_checked = now;
	read_net();

	if (!net.ip || (!rebind && net_key() == sock_bound))
		return;

	log(rebind ? 'settings changed' : 'LAN changed', 'on', net.dev, net.ip, '- binding the sockets again');
	close_sockets();
	open_sockets();
	sock_bound = net_key();
	poll_neigh();
}

/* ------------------------------------------------------------ OUI */

function start_oui() {
	const st = fs.stat(oui.PACK);

	oui_stamp = st ? sprintf('%d-%d', st.size, st.mtime) : null;

	if (!st)
		return;

	const mark = RUNDIR + '/oui.stamp';

	if (oui.ready(RUNDIR) && trim(fs.readfile(mark) ?? '') == oui_stamp) {
		oui_ready = true;
		return;
	}

	// expand in a child so the parsing never shows up in our RSS
	uloop.process('/usr/sbin/cortex-clientid', [ 'unpack-oui' ], { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, (code) => {
		if (code == 0) {
			fs.writefile(mark, oui_stamp);
			oui_ready = true;
			dbg('oui table ready');
		}
		else {
			log('oui unpack failed', code);
		}
	});
}

/* ------------------------------------------------------------ main */

fs.mkdir(RUNDIR, 0o755);
uloop.init();

// SIGHUP (reload): take it over before the slow start-up work. uloop
// delivers it once uloop.run() is running, so a reload during start-up
// still re-reads the config.
uloop.signal('HUP', () => {
	const mdns_was = cfg.mdns;

	load_cfg();
	check_net(true, cfg.mdns != mdns_was);
});

publish();
read_net();

if (!net.ip)
	log('no IPv4 address on', net.dev, '- probes stay idle until it has one');

start_oui();
restore();
open_sockets();
sock_bound = net.ip ? net_key() : null;
net_checked = mono();
poll_neigh();

// first sweep 20 s after start, then every sweep_interval
last_sweep = mono() - cfg.sweep_interval + 20;

out_timer = uloop.timer(2000, () => {
	timed('write', write_out)();
	out_timer.set(out_dirty ? 2000 : 15000);
});

uloop.interval(30000, timed('tick', tick));

uloop.timer(5000, timed('traffic', sample_traffic));
uloop.interval(30000, timed('traffic', sample_traffic));   // nlbwmon refreshes every 30 s

uloop.interval(60000, timed('neigh', poll_neigh));
uloop.interval(60000, check_net);
uloop.interval(60000, () => { prune_services(); persist(false); });

uloop.timer(15000, fp_step);
uloop.interval(30000, fp_step);
uloop.timer(3000, () => { mdns_round(true); tick(); });

const stop = () => {
	write_out();
	persist(true);
	uloop.end();
};

uloop.signal('TERM', stop);
uloop.signal('INT', stop);
uloop.run();
