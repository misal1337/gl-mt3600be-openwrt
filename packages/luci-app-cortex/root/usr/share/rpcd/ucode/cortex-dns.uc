// rpcd ucode plugin: object "cortex.dns", the DNS servers really in use, for
// the Dashboard. Not the settings: what dnsmasq runs with now (its generated
// configuration, its conf-dir and the servers of the connections) and, for
// Encrypted DNS, the open connections of the running proxy.
//
//   status -> { servers: [ { addr, port, iface, dev, proto, url, name, peer, up } ],
//               fallback, connecting, from }
//     proto: plain | vpn (plain DNS inside a VPN tunnel) | doh | doh3 | dot |
//            dnscrypt | local (another resolver on this router)
//     iface: the connection that gave the server; null: used for all of them
//     url, peer: DNS over HTTPS: its address, and the server's IP address while
//            a connection is open (DNS over TLS too).
//     peers: every address it has a connection open to now
//     addrs: the addresses an encrypted server is reached at, IPv4 and IPv6 (the
//            IPv6 ones only while the router has a way out over IPv6); null for
//            a server of the user's own over HTTPS. doh3 only while it is not on HTTP/2: a server
//            set to HTTP/3 that cannot be reached over QUIC says doh
//     up: false: nothing listens for it now
//     fallback: neophoenix-dnsguard added servers (each with fallback: true),
//            the usual ones do not answer
//     connecting: Encrypted DNS does not answer (yet), neophoenix-dnsguard opens it
//            again; nothing is asked unencrypted meanwhile
//     from: with several connections up dnsmasq asks the servers of all of them
//            and stays with the fastest, whichever connection gave it: the
//            connection (its IPv4 name) whose servers get most of the lookups,
//            counted in the kernel's connection table (about the last minute);
//            null: not known. use: a server's share of them in per cent
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, readlink, glob, access, basename, popen } from 'fs';

/* (tests: another root) */
const R = getenv('NP_DNS_ROOT') ?? '';
const TUNNEL = /^(tailscale|awg|wg|pia|tun|ovpn|nord|proton|mullvad)/;

const read = (f) => readfile(R + f) ?? '';

/* the first dnsmasq's configuration with its conf-dir's files */
function config() {
	for (let f in glob(`${R}/var/etc/dnsmasq.conf.*`) ?? []) {
		const t = readfile(f) ?? '', dir = match(t, /(^|\n)conf-dir=([^\n,]+)/)?.[2];
		if (!dir) continue;
		let extra = '', fall = '';
		for (let c in sort(glob(`${R}${dir}/*`) ?? []))
			if (basename(c) == 'neophoenix-dnsfallback.conf') fall = readfile(c) ?? '';
			else extra += '\n' + (readfile(c) ?? '');
		return { text: `${t}\n${extra}`, fall };
	}
	return null;
}

/* "server=" lines for every name (not "/domain/..."): address[#port][@device] */
function upstreams(text) {
	const out = [];
	for (let l in split(text, '\n')) {
		const m = match(trim(l), /^server=([0-9A-Fa-f:.]+)(%[^#@]+)?(#([0-9]+))?(@([^@#]+))?/);
		if (m) push(out, { addr: m[1], port: +(m[4] ?? 53), dev: m[6] ?? null, iface: null });
	}
	return out;
}

/* the connections' servers ("# Interface wan", "nameserver ...") */
function resolv(text) {
	const f = match(text, /(^|\n)resolv-file=([^\n]+)/)?.[2], out = [];
	let iface = null;
	for (let l in split(f ? read(f) : '', '\n')) {
		let m = match(l, /^# Interface (.+)$/);
		if (m) { iface = trim(m[1]); continue; }
		m = match(l, /^nameserver[ \t]+([0-9A-Fa-f:.]+)/);
		if (m) push(out, { addr: m[1], port: 53, dev: null, iface });
	}
	return out;
}

/* "0100007F:13BD" of /proc/net/{tcp,udp}[6] -> [ address, port ] */
function sock(h) {
	const p = split(h, ':'), b = [];
	for (let w = 0; w < length(p[0]); w += 8)
		for (let i = 6; i >= 0; i -= 2) push(b, hex(substr(p[0], w + i, 2)));
	let a = arrtoip(b) ?? '';
	return [ replace(a, /^::ffff:([0-9.]+)$/, '$1'), hex(p[1]) ];
}

/* every socket: { inode: { net, local: [a, p], peer: [a, p] } } */
function sockets() {
	const out = {};
	for (let n in [ 'tcp', 'tcp6', 'udp', 'udp6' ])
		for (let l in slice(split(read(`/proc/net/${n}`), '\n'), 1)) {
			const f = split(trim(l), /[ ]+/);
			/* tcp: established only (01) */
			if (length(f) < 10 || (substr(n, 0, 3) == 'tcp' && f[3] != '01')) continue;
			out[f[9]] = { net: substr(n, 0, 3), local: sock(f[1]), peer: sock(f[2]) };
		}
	return out;
}

/* the resolvers on this router: { port: { comm, args, socks } }. Looking at
   every process takes most of the time: those of last time first */
let procs = [];
function listeners(ports, full) {
	const all = sockets(), out = {}, hit = [];
	for (let c in full ? glob(`${R}/proc/[0-9]*/comm`) ?? [] : procs) {
		const comm = trim(readfile(c) ?? '');
		if (!match(comm, /^(https-dns-proxy|stubby|dnscrypt-proxy|unbound|smartdns|AdGuardHome|dnsproxy|named|kresd)$/)) continue;
		push(hit, c);
		const dir = substr(c, 0, length(c) - 5), socks = [];
		for (let fd in glob(`${dir}/fd/*`) ?? []) {
			const i = match(readlink(fd) ?? '', /^socket:\[([0-9]+)\]$/)?.[1];
			if (i && all[i]) push(socks, all[i]);
		}
		const args = split(readfile(`${dir}/cmdline`) ?? '', '\0');
		const me = { comm, args, socks };
		if (comm == 'https-dns-proxy') {
			const i = index(args, '-p');
			if (i >= 0) out[args[i + 1]] = me;
		}
		else
			for (let s in socks) if (s.net == 'udp' && s.peer[1] == 0) out[`${s.local[1]}`] ??= me;
	}
	if (!full && length(filter(ports, (p) => !out[`${p}`]))) return listeners(ports, true);
	procs = hit;
	return out;
}

/* our stubby's server in the list of Encrypted DNS (its port there + 400:
   /etc/init.d/cortex-doh), named as the page does: by its URL */
function dotUrl(port) {
	const t = read('/etc/config/https-dns-proxy');
	for (let s in split(t, /\nconfig /))
		if (+(match(s, /\toption listen_port '?([0-9]+)/)?.[1] ?? 0) + 400 == port && match(s, /^https-dns-proxy/))
			return match(s, /\toption resolver_url '([^']+)'/)?.[1] ?? null;
	return null;
}

/* a way out over IPv6 */
let six = null;
function v6() {
	if (six == null) {
		six = false;
		for (let l in split(read('/proc/net/ipv6_route'), '\n')) {
			const f = split(trim(l), /[ ]+/);
			if (length(f) >= 10 && f[1] == '00' && f[0] == '00000000000000000000000000000000' && f[9] != 'lo') { six = true; break; }
		}
	}
	return six;
}

/* a server's addresses, each written one way */
function reach(list, four) {
	const out = [];
	for (let a in list) {
		const b = iptoarr(a);
		if (b && (length(b) == 4 || (!four && v6()))) push(out, arrtoip(b));
	}
	return length(out) ? out : null;
}

/* the addresses these sockets lead to, each once */
function peersOf(socks) {
	const out = [];
	for (let x in socks) if (!(x.peer[0] in out)) push(out, x.peer[0]);
	return out;
}

/* a server on the router itself: what it asks, and how */
const known = {};
function through(s, l) {
	const me = l[`${s.port}`];
	if (!me) return { ...s, proto: 'local', up: false };
	if (me.comm == 'stubby') return { ...s, proto: 'dot', name: me.comm, url: dotUrl(s.port), up: true,
		peer: filter(me.socks, (x) => x.net == 'tcp' && x.peer[1] == 853)[0]?.peer?.[0] ?? null,
		peers: peersOf(filter(me.socks, (x) => x.net == 'tcp' && x.peer[1] == 853)),
		addrs: reach(map(match(read(`/var/etc/neophoenix-dot/${s.port}.yml`), /address_data: [0-9A-Fa-f:.]+/g) ?? [], (m) => substr(m[0], 14)), false) };
	if (me.comm == 'dnscrypt-proxy') return { ...s, proto: 'dnscrypt', name: me.comm, up: true };
	if (me.comm != 'https-dns-proxy') return { ...s, proto: 'local', name: me.comm, up: true };
	const u = index(me.args, '-r'), out = filter(me.socks, (x) => x.peer[1] == 443);
	const quic = filter(out, (x) => x.net == 'udp')[0], tcp = filter(out, (x) => x.net == 'tcp')[0];
	/* (no connection open now: as it was last) */
	const want = index(me.args, '-q') >= 0, h3 = want && (length(out) ? !tcp : known[s.port] ?? true);
	if (length(out) || !want) known[s.port] = want ? h3 : null;
	return { ...s, proto: h3 ? 'doh3' : 'doh', url: u >= 0 ? me.args[u + 1] : null, peer: ((h3 ? quic : tcp) ?? quic)?.peer?.[0] ?? null, peers: peersOf(out), up: true,
		addrs: reach(split(trim(read(`/var/etc/neophoenix-doh/${s.port}`)), ' '), index(me.args, '-4') >= 0) };
}

/* is this device a VPN tunnel: its kind, else its name */
const tunnel = (dev) => !!dev && (!!match(read(`/sys/class/net/${dev}/uevent`), /DEVTYPE=(wireguard|amneziawg)/) ||
	access(`${R}/sys/class/net/${dev}/tun_flags`) || !!match(dev, TUNNEL));

/* one spelling per address (the connection table writes IPv6 out in full) */
const norm = (a) => join('.', iptoarr(a) ?? []);

/* this router's own addresses: a device's lookups past the router do not count */
function mine() {
	const out = {};
	for (let l in split(read('/proc/net/if_inet6'), '\n')) {
		const h = split(l, ' ')[0], b = [];
		if (length(h) != 32) continue;
		for (let i = 0; i < 32; i += 2) push(b, hex(substr(h, i, 2)));
		out[join('.', b)] = true;
	}
	let a = null;
	for (let l in split(read('/proc/net/fib_trie'), '\n')) {
		const m = match(l, /\|-- ([0-9.]+)/);
		if (m) a = m[1];
		else if (a && match(l, /host LOCAL/)) out[a] = true;
	}
	return out;
}

/* lookups per server ({ address: count }) in the connection table: each has
   a source port of its own, so an entry of its own */
function lookups() {
	const p = popen(`grep -F ' dport=53 ' '${R}/proc/net/nf_conntrack' 2>/dev/null`, 'r'), out = {};
	if (!p) return out;
	const me = mine();
	for (let l in split(p.read('all') ?? '', '\n')) {
		const m = match(l, / src=([^ ]+) dst=([^ ]+) sport=[0-9]+ dport=53 /);
		if (m && me[norm(m[1])]) { const d = norm(m[2]); out[d] = (out[d] ?? 0) + 1; }
	}
	p.close();
	return out;
}

const base = (n) => replace(n ?? '', /_?6$/, '');
let asked = null;

/* whose servers are asked. It stays until another's get clearly more */
function measure(list) {
	const give = filter(list, (s) => s.iface), sum = {};
	if (!length(give)) return null;
	const n = lookups();
	let all = 0, top = null;
	for (let s in give) {
		s.use = n[norm(s.addr)] ?? 0;
		all += s.use;
		sum[base(s.iface)] = (sum[base(s.iface)] ?? 0) + s.use;
	}
	for (let k, v in sum) if (top == null || v > sum[top]) top = k;
	if (asked != null && sum[asked] == null) asked = null;
	if (all >= 5 && (asked == null || sum[top] > sum[asked] * 1.5)) asked = top;
	for (let s in give) s.use = all >= 5 ? int(s.use * 100 / all + 0.5) : null;
	return length(sum) ? asked : null;
}

function status() {
	six = null;
	const c = config();
	if (!c) return { servers: [], fallback: false, connecting: false, from: null };
	const fall = map(upstreams(c.fall), (s) => ({ ...s, fallback: true }));
	let list = upstreams(c.text);
	if (!match(c.text, /(^|\n)no-resolv[ \t]*(\n|$)/)) list = [ ...list, ...resolv(c.text) ];
	list = [ ...fall, ...list ];
	const loc = (a) => match(a, /^127\./) || a == '::1', seen = {}, out = [];
	const here = map(filter(list, (s) => loc(s.addr)), (s) => s.port), l = length(here) ? listeners(here, false) : {};
	for (let s in list) {
		const k = `${s.addr}#${s.port}@${s.dev ?? ''}/${s.iface ?? ''}`;
		if (seen[k]) continue;
		seen[k] = true;
		push(out, loc(s.addr) ? through(s, l) : { ...s, proto: tunnel(s.dev) ? 'vpn' : 'plain', up: true });
	}
	return { from: measure(out), servers: out, fallback: length(fall) > 0,
		connecting: !length(fall) && length(here) > 0 && substr(read('/var/run/neophoenix-dnsguard'), 0, 10) == 'connecting' };
}

return { 'cortex.dns': { status: { call: status } } };
