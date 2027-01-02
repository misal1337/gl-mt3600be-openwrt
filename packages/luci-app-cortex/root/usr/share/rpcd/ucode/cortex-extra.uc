// rpcd ucode plugin: object "cortex.extra" for the NeoPhoenix settings pages.
//
//   mtu_probe { iface }  -> { ok, mtu, device, device_mtu, target } | { ok: false, error }
//       the largest packet that leaves through the connection unfragmented:
//       a binary search with "don't fragment" pings (iputils ping -M do) to
//       1.1.1.1, else 8.8.8.8, from the connection's own device
//   certs                -> { certs: [ { section, domain, server, exists,
//                             expires, issuer, web, running, failed } ], log: [ lines ] }
//       the ACME certificates (/etc/config/acme, /etc/ssl/acme) and the last
//       lines acme.sh logged; running: acme.sh works on the domain now;
//       failed: { time, reason } when the last request failed after the
//       certificate was written (acme's hook moves the state to
//       /etc/acme/<domain>[_ecc].failed-<unix time>)
//   health               -> { wans: { iface: [ [ hour, ms | null ] ] }, now }
//       the hourly Cloudflare latency per WAN (/usr/libexec/cortex-health)
//   region               -> { installed, on, both, countries: [cc], list: [ [cc, name] ],
//                             active }
//       Region Blocking: banIP's country feed (ipdeny.com zones in nftables
//       sets, checked on the first packet of a connection)
//   region_set { on, countries, both } -> { ok, run } | { ok: false, error }
//       saves it; the page then starts or stops banIP with rc init (banIP
//       has no config reload trigger); inbound only, or both directions (devices cannot
//       reach those countries either)
//   acme_eab { email, kid, hmac } -> { ok, error }
//       registers the ACME account for Google Trust Services, which needs
//       an External Account Binding (Google Cloud: Public CA › EAB key)
//   ddns_check { service, zone, token } -> { ok, unknown } | { ok: false, field, error }
//       does the provider take this token, and is the zone there? Only
//       Cloudflare is asked (one read, nothing is changed); unknown: no answer
//   ddns_state           -> { states: { section: { on, ok, ip, at, error } }, google }
//       each Dynamic DNS entry: ok: the record was brought up to date at (unix
//       time), ip: what the DNS answers, error: what went wrong since; google:
//       this router has its account with Google Trust Services
//   acme_renew           -> { ok }   issue/renew now (/etc/init.d/acme renew)
//   upstream6 { action: status|install|remove, host, user, password }
//       -> { ok, kind, installed, active, issue, allowed: [..], fingerprint, iaid, zone } | { ok: false, error }
//       lets Internet IPv6 through the router in front (an OpenWrt modem)
//       to this router only, over SSH (/usr/libexec/cortex-upstream6); the
//       password is used for this call and never stored
//   cert_export { domain } -> { ok, cert, key } | { ok: false, error }
//       an issued certificate (full chain) and its private key, to save
//       on the PC; only for a domain of a cert section in /etc/config/acme
//   leds                 -> { leds: [ { name, color, on } ], mode, low, custom }
//   leds_set { mode, low } -> { ok }
//       mode: default | blue | white | both | off; low: a dimmer light by
//       fast blinking (the LEDs are GPIO on/off lights); written as UCI
//       system LED sections (led_np_*) and applied at once. "default"
//       removes them and restores the boot state (blue on).
'use strict';

import { readfile, writefile, popen, open, access, lsdir, chmod, realpath, stat } from 'fs';
import { cursor } from 'uci';

const IFACE = /^[A-Za-z0-9_.-]{1,32}$/;
const DEV = /^[A-Za-z0-9_.@-]{1,32}$/;
/* the two status LEDs: blue:status / white:status on the Beryl 7,
   blue:run / white:system on the Beryl AX (GL-MT3000) */
const LEDS = access('/sys/class/leds/blue:run') && !access('/sys/class/leds/blue:status')
	? { blue: 'blue:run', white: 'white:system' } : { blue: 'blue:status', white: 'white:status' };

function sh(cmd) {
	const p = popen(`${cmd} 2>&1`, 'r');
	if (!p) return { code: -1, out: '' };
	const out = p.read('all') ?? '';
	return { code: p.close(), out };
}

const q = (s) => `'${replace(s, "'", "'\\''")}'`;

/* the countries OpenVPN tunnels exit in, kept over reboots so a tunnel that
   is off still shows one: { name: { cc, country, at } }, at = the mtime of
   its /etc/openvpn/<name>.ovpn (a new file under the same name starts over) */
const OVPN_CC = '/etc/cortex/ovpn-countries.json';
const ovpnAt = (n) => stat(`/etc/openvpn/${n}.ovpn`)?.mtime ?? 0;
function ovpnCountries() {
	let k = null;
	try { k = json(readfile(OVPN_CC) ?? '{}'); } catch (e) { k = null; }
	return type(k) == 'object' ? k : {};
}

/* certificate file -> { id, expires, issuer } (certs) */
const cert_seen = {};

function dfping() {
	for (let p in [ '/usr/bin/ping', '/bin/ping', '/usr/sbin/ping' ]) {
		if (!access(p, 'x')) continue;
		const r = sh(`${p} -M do -c 1 -W 1 -s 100 127.0.0.1`);
		if (!match(r.out, /invalid option|unrecognized option|usage/i)) return p;
	}
	return null;
}

function led_state() {
	return map(keys(LEDS), (k) => ({
		name: k, sysfs: LEDS[k],
		on: +(trim(readfile(`/sys/class/leds/${LEDS[k]}/brightness`) ?? '0')) > 0,
		present: !!access(`/sys/class/leds/${LEDS[k]}`)
	}));
}

/* hints: what luci-rpc getHostHints returns ({ MAC: { ipaddrs, ip6addrs,
   name } }), from the neighbour table, this router's own addresses, the
   DHCP leases (v4 and v6) and the static hosts and /etc/ethers, in about
   10 ms instead of 250 (rpcd answers one call at a time, so every page
   waited for it) */
function hints() {
	const h = {};
	const at = (mac) => {
		mac = uc(mac ?? '');
		if (!match(mac, /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/) || mac == '00:00:00:00:00:00') return null;
		return h[mac] ??= { ipaddrs: [], ip6addrs: [] };
	};
	const add = (mac, ip) => {
		const e = at(mac);
		if (!e || !ip) return;
		const l = index(ip, ':') >= 0 ? e.ip6addrs : e.ipaddrs;
		if (index(l, ip) < 0) push(l, ip);
	};
	const name = (mac, n) => { const e = at(mac); if (e && n && n != '*' && !e.name) e.name = n; };

	const sh = (cmd) => { const f = popen(`${cmd} 2>/dev/null`, 'r'); const o = f?.read('all') ?? ''; f?.close(); return o; };
	/* neighbours of the LANs only: what is seen on an Internet connection (the
	   gateway, the network a repeater joined, a server a route made look local)
	   or in a VPN is not a device of this router */
	const c = cursor();
	const wan = {}, out = {};
	c.load('firewall');
	c.foreach('firewall', 'zone', (z) => { if (z.name == 'wan') for (let n in type(z.network) == 'array' ? z.network : split(z.network ?? '', ' ')) wan[n] = true; });
	for (let i in (json(sh('ubus call network.interface dump') || '{}') ?? {}).interface ?? [])
		if (wan[i.interface])
			for (let d in [ i.l3_device, i.device ]) if (d) out[d] = true;
	for (let l in split(sh('ip neigh show'), '\n')) {
		const m = match(l, /^(\S+) dev (\S+) lladdr (\S+)/);
		if (m && !out[m[2]] && !match(m[2], /^(ztnp|zt|tailscale|tun|tap|wg|awg|ovpn|proton|nord|pia|mullvad)/) && !match(l, / FAILED$/)) add(m[3], m[1]);
	}
	/* this router's own interfaces */
	for (let l in split(sh('ip -o addr show'), '\n')) {
		const m = match(l, /^\d+: (\S+)\s+inet6? (\S+)\//);
		if (m && m[1] != 'lo') add(trim(readfile(`/sys/class/net/${split(m[1], '@')[0]}/address`) ?? ''), m[2]);
	}
	/* names: static hosts first, then the leases, then /etc/ethers */
	c.load('dhcp');
	c.foreach('dhcp', 'host', (x) => { for (let mac in type(x.mac) == 'array' ? x.mac : split(x.mac ?? '', ' ')) name(mac, x.name); });
	for (let l in split(readfile('/tmp/dhcp.leases') ?? '', '\n')) {
		const f = split(l, ' ');
		if (length(f) >= 4) { add(f[1], f[2]); name(f[1], f[3]); }
	}
	const v6 = json(sh('ubus call dhcp ipv6leases') || '{}') ?? {};
	for (let dev, d in v6.device ?? {})
		for (let x in d.leases ?? []) {
			const mac = length(x.duid ?? '') >= 12 ? join(':', match(substr(x.duid, -12), /../g)) : null;
			if (!mac || !h[uc(mac)]) continue;
			for (let a in x['ipv6-addr'] ?? []) add(mac, a.address);
			name(mac, x.hostname);
		}
	for (let l in split(readfile('/etc/ethers') ?? '', '\n')) {
		const f = match(l, /^\s*(\S+)\s+(\S+)/);
		if (f) name(f[1], f[2]);
	}
	return h;
}

const methods = {
	hints: {
		call: hints
	},

	/* ONU/ONT access (Settings › Internet, cortex/onu.js): the kernel's way
	   to the ONU's address (ip route get: the port it leaves by and the
	   source address), one ping, and the ONU's MAC once it has answered */
	onu: {
		args: { ip: '' },
		call: function(req) {
			const ip = req.args?.ip ?? '';
			if (!match(ip, /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/)) return { ok: false, error: 'Not an IPv4 address.' };

			const rt = trim(sh(`ip -4 route get ${ip}`).out);
			const f = (k) => match(rt, regexp(` ${k} (\\S+)`))?.[1];
			const reachable = sh(`ping -c 1 -W 1 ${ip}`).code == 0;
			const mac = match(sh(`ip neigh show ${ip}`).out, /lladdr (\S+)/)?.[1];

			return { ok: true, dev: f('dev'), src: f('src'), via: f('via'), reachable, mac: mac ? uc(mac) : null };
		}
	},

	/* band and signal of a mobile modem in front (neophoenix-modem, which
	   asks in the background: this answers at once with what is known) */
	modem: {
		call: function() {
			const j = json(readfile('/var/run/neophoenix/modem.json') || '{}') ?? {}, now = clock(true)[0];
			if (j.t == null || now - j.t >= 4 || now < j.t)
				system('/usr/libexec/neophoenix-modem </dev/null >/dev/null 2>&1 &');
			const wans = {};
			for (let k, m in j.wans ?? {}) if (now - m.t < 90) wans[k] = m;
			return { wans };
		}
	},

	/* the model of the modem in front, over SSH once (neophoenix-modem-model):
	   -> { ok, model, id } | { ok: false, error: refused | nossh | silent | ... } */
	modem_model: {
		args: { iface: '', password: '' },
		call: function(req) {
			const a = req.args ?? {}, pw = '/var/run/neophoenix/modem-model.pw';
			if (!match(a.iface ?? '', /^[A-Za-z0-9_]{1,32}$/)) return { ok: false, error: 'interface' };
			writefile(pw, '');
			chmod(pw, 0o600);
			writefile(pw, a.password ?? '');
			const p = popen(`/usr/libexec/neophoenix-modem-model '${a.iface}' 2>/dev/null`);
			const out = p?.read('all') ?? '';
			p?.close();
			system(`rm -f ${pw}`);
			const get = (k) => match(out, regexp(`(^|\n)${k}=([^\n]*)`))?.[2];
			return get('model') ? { ok: true, model: get('model'), id: get('id') } : { ok: false, error: get('error') ?? 'silent' };
		}
	},

	/* PPPoE connections that are on but not up, and why: the last word of pppd
	   in the system log. { wans: { wan: { reason, vlan, port } } }; reason:
	   pado (nobody answers: as a rule the VLAN ID), pads (answered, but no
	   session), auth, lcp (cut off while signing in), link (no cable), wait.
	   And DHCP connections on a port with a cable whose requests nobody has
	   answered for 20 seconds: reason dhcp */
	pppoe: {
		call: function() {
			const u = cursor(), conf = [], wans = {};
			u.foreach('network', 'interface', (s) => {
				if (s.disabled == '1' || s.cortex_off == '1') return;
				if (s.proto == 'pppoe' || s.proto == 'dhcp' && match(s.device ?? '', /^(eth|lan|wan)[0-9]*(\.[0-9]+)?$/)) push(conf, s);
			});
			if (!length(conf)) return { wans };
			let ifs = [];
			try { ifs = json(sh('ubus -S call network.interface dump').out).interface; } catch (e) {}
			const off = filter(conf, (s) => !length(filter(ifs, (i) => i.interface == s['.name'] && i.up)));
			for (let s in off) {
				if (s.proto != 'dhcp') continue;
				const dev = s.device, port = split(dev, '.')[0];
				if (trim(readfile(`/sys/class/net/${port}/carrier`) ?? '') != '1') continue;
				/* how long its DHCP client has been asking */
				const st = split(readfile(`/proc/${trim(readfile(`/var/run/udhcpc-${dev}.pid`) ?? '0')}/stat`) ?? '', ' ');
				if (st[1] != '(udhcpc)' || +split(readfile('/proc/uptime'), ' ')[0] - +st[21] / 100 < 20) continue;
				wans[s['.name']] = { reason: 'dhcp', port, vlan: +(match(dev, /\.([0-9]+)$/)?.[1] ?? 0) };
			}
			const down = filter(off, (s) => s.proto == 'pppoe');
			if (!length(down)) return { wans };

			/* whose pppd wrote a line: kept, as each attempt is a process of its own */
			const f = '/var/run/neophoenix/pppoe-pids';
			let pids = {};
			try { pids = json(readfile(f)); } catch (e) {}
			const had = length(pids);
			for (let p in split(trim(sh('pidof pppd').out), ' ')) {
				const a = split(readfile(`/proc/${p}/cmdline`) ?? '', chr(0)), i = index(a, 'ipparam');
				if (i >= 0 && a[i + 1]) pids[p] = a[i + 1];
			}
			if (length(pids) > 200) pids = {};
			if (length(pids) != had) { system('mkdir -p /var/run/neophoenix'); writefile(f, sprintf('%J', pids)); }

			const lines = split(sh("logread -e 'pppd\\[' 2>/dev/null | tail -n 200").out, '\n');
			for (let s in down) {
				const n = s['.name'], dev = `${s.device ?? ''}`, port = split(dev, '.')[0];
				let reason = 'wait';
				for (let l in lines) {
					const p = match(l, /pppd\[([0-9]+)\]: (.*)$/);
					if (!p || (pids[p[1]] ? pids[p[1]] != n : length(down) > 1)) continue;
					if (match(p[2], /waiting for PADO|Discovery phase 1/)) reason = 'pado';
					else if (match(p[2], /waiting for PADS|Discovery phase 2|PAD[OS]: .*Error/)) reason = 'pads';
					else if (match(p[2], /authentication failed|failed to authenticate/i)) reason = 'auth';
					else if (reason != 'auth' && match(p[2], /^(LCP: timeout|LCP terminated|Connection terminated|Modem hangup|No response to)/)) reason = 'lcp';
				}
				if (length(port) && trim(readfile(`/sys/class/net/${port}/carrier`) ?? '') != '1') reason = 'link';
				wans[n] = { reason, port, vlan: +(match(dev, /\.([0-9]+)$/)?.[1] ?? 0) };
			}
			return { wans };
		}
	},

	/* the VLAN ID a provider answers on, PPPoE or DHCP (neophoenix-vlanscan,
	   under a minute): start it, then ask without start how far it is */
	vlan_scan: {
		args: { iface: '', start: false },
		call: function(req) {
			const n = req.args?.iface ?? '', f = '/var/run/neophoenix/vlanscan.json';
			if (!match(n, /^[A-Za-z0-9_]{1,32}$/) || !match(cursor().get('network', n, 'proto') ?? '', /^(pppoe|dhcp)$/))
				return { state: 'failed', error: 'iface' };
			let st = null;
			try { st = json(readfile(f)); } catch (e) {}
			const running = st?.state == 'running' && time() - st.t < 15;
			if (req.args?.start && !running) {
				st = { iface: n, state: 'running', step: 0, total: 0, found: [], t: time() };
				system('mkdir -p /var/run/neophoenix');
				writefile(f, sprintf('%J', st));
				system(`/usr/libexec/neophoenix-vlanscan ${n} </dev/null >/dev/null 2>&1 &`);
				return st;
			}
			if (!st || st.iface != n) return { state: 'none' };
			return st.state == 'running' && !running ? { ...st, state: 'failed', error: 'stopped' } : st;
		}
	},

	/* bring an ONU/ONT access interface (onu_<wan>) up again */
	onu_up: {
		args: { iface: '' },
		call: function(req) {
			const ifc = req.args?.iface ?? '';
			if (!match(ifc, /^onu_[A-Za-z0-9_]{1,24}$/)) return { ok: false, error: 'Not an ONU/ONT access interface.' };
			return { ok: sh(`ifup ${ifc}`).code == 0 };
		}
	},

	mtu_probe: {
		args: { iface: '' },
		call: function(req) {
			const ifc = req.args?.iface ?? '';
			if (!match(ifc, IFACE)) return { ok: false, error: 'Unknown connection.' };

			let st = null;
			try { st = json(sh(`ifstatus ${q(ifc)}`).out); } catch (e) {}
			const dev = st?.l3_device ?? st?.device;
			if (!st?.up || !dev || !match(dev, DEV))
				return { ok: false, error: 'The connection is not up.' };

			const ping = dfping();
			if (!ping) return { ok: false, error: 'This firmware has no ping with "don\'t fragment" (iputils-ping).' };

			const devmtu = +(trim(readfile(`/sys/class/net/${dev}/mtu`) ?? '1500')) || 1500;
			const ok = (target, mtu) => sh(`${ping} -M do -c 1 -W 1 -s ${mtu - 28} -I ${q(dev)} ${target}`).code == 0;

			let target = null;
			for (let t in [ '1.1.1.1', '8.8.8.8', '9.9.9.9' ])
				if (ok(t, 576) || ok(t, 576)) { target = t; break; }
			if (!target) return { ok: false, error: 'No answer from 1.1.1.1, 8.8.8.8 or 9.9.9.9 through this connection.' };

			let lo = 576, hi = devmtu;
			if (ok(target, hi))
				lo = hi;
			else
				while (hi - lo > 1) {
					const mid = int((lo + hi) / 2);
					/* a lost reply is not "too big": try twice */
					if (ok(target, mid) || ok(target, mid)) lo = mid; else hi = mid;
				}

			return { ok: true, mtu: lo, device: dev, device_mtu: devmtu, target };
		}
	},

	certs: {
		call: function() {
			const c = cursor();
			c.load('acme');
			const out = [], acme = lsdir('/etc/acme') ?? [];
			let ps = null, logs = null;
			/* asked once for all certificates */
			const log_of = () => logs ??= sh('logread -e acme 2>/dev/null').out;
			c.foreach('acme', 'cert', (s) => {
				const d = type(s.domains) == 'array' ? s.domains[0] : s.domains;
				if (!d) return;
				const f = `/etc/ssl/acme/${d}.fullchain.crt`;
				let expires = null, issuer = null;
				const st = stat(f), ct = st?.mtime ?? 0;
				/* openssl takes the longest: asked again once the file is another one */
				if (st && cert_seen[f]?.id == `${ct}-${st.size}-${st.inode}`) {
					expires = cert_seen[f].expires;
					issuer = cert_seen[f].issuer;
				}
				else if (st) {
					const r = sh(`openssl x509 -noout -enddate -issuer -in ${q(f)}`);
					const e = match(r.out, /notAfter=(.*)/), o = match(r.out, /O ?= ?([^,
]+)/);
					expires = e ? e[1] : null;
					issuer = o ? o[1] : null;
					if (expires) cert_seen[f] = { id: `${ct}-${st.size}-${st.inode}`, expires, issuer };
				}
				/* in progress: an acme.sh for this domain runs (busybox ps shows the arguments) */
				const running = s.cortex_manual != '1' &&
					length(filter(ps ??= filter(split(sh('ps w').out, '\n'), (l) => index(l, 'acme.sh') >= 0), (l) => index(l, d) >= 0)) > 0;
				/* failed: acme's state moved aside after the certificate (if any) was written */
				let ft = 0;
				for (let n in acme)
					for (let pre in [ `${d}_ecc.failed-`, `${d}.failed-` ])
						if (index(n, pre) == 0) ft = max(ft, +substr(n, length(pre)) || 0);
				let failed = null;
				if (!running && ft > ct) {
					const why = filter(split(log_of(), '\n'), (l) => match(l, /error|fail|invalid|timeout|timed out|refused|not found/i));
					failed = { time: ft, reason: length(why) ? replace(replace(why[-1], /^.*?]: /, ''), /CF_Token="[^"]*"/g, 'CF_Token="…"') : null };
				}
				push(out, { section: s['.name'], domain: d, server: s.acme_server ?? 'letsencrypt', enabled: s.enabled != '0',
					exists: !!access(f), expires, issuer, web: s.cortex_web == '1', manual: s.cortex_manual == '1', running, failed });
			});
			const log = slice(filter(split(log_of(), '\n'), length), -6);
			return { certs: out, log: map(log, (l) => replace(l, /CF_Token="[^"]*"/g, 'CF_Token="…"')) };
		}
	},

	/*
	 * A certificate obtained elsewhere (e.g. Let's Encrypt with certbot on
	 * a PC) for a Dynamic DNS name of this router: stored like an issued one
	 * (/etc/ssl/acme/<name>.fullchain.crt and .key) with an acme cert
	 * section that is off (np_m_*, cortex_manual), so acme.sh never replaces
	 * it and the padlock, Download and "use it for the web page" work alike.
	 */
	cert_import: {
		args: { domain: '', cert: '', key: '', web: false },
		call: function(req) {
			const a = req.args ?? {};
			const d = a.domain ?? '', crt = a.cert ?? '', key = a.key ?? '';
			const c = cursor();
			let known = false;

			/* Cloudflare's form is "host@zone" ("@zone": the zone itself), with
			   or without lookup_host */
			const cf = (x) => x ? replace(replace(x, /^@/, ''), '@', '.') : x;
			c.load('ddns');
			c.foreach('ddns', 'service', (s) => {
				if (s.lookup_host == d || s.domain == d || cf(s.domain) == d) known = true;
			});
			if (!known || !match(d, /^[A-Za-z0-9*_.-]{1,253}$/) || index(d, '..') >= 0)
				return { ok: false, error: 'This name is not a Dynamic DNS name of this router.' };
			if (length(crt) > 65536 || length(key) > 16384 || !match(crt, /-----BEGIN CERTIFICATE-----/) || !match(key, /-----BEGIN [A-Z ]*PRIVATE KEY-----/))
				return { ok: false, error: 'Choose the certificate (fullchain, PEM) and its private key (PEM).' };
			/* the certificate file is world-readable: never a key in it */
			if (match(crt, /PRIVATE KEY-----/))
				return { ok: false, error: 'The certificate file also holds a private key. Choose the certificate alone.' };

			/* checks with openssl: the name, the dates and the key pair */
			const tc = '/var/run/cortex-certimp.crt', tk = '/var/run/cortex-certimp.key';
			writefile(tk, ''); chmod(tk, 0o600);
			writefile(tc, crt); writefile(tk, key);
			const fail = (e) => { system(`rm -f ${tc} ${tk}`); return { ok: false, error: e }; };
			if (access('/usr/bin/openssl')) {
				const host = replace(d, /^\*\./, 'x.');
				if (!match(sh(`openssl x509 -noout -checkhost ${q(host)} -in ${tc}`).out, /does match/))
					return fail(`The certificate is not for ${d}.`);
				if (sh(`openssl x509 -noout -checkend 0 -in ${tc} >/dev/null && echo ok`).out != 'ok\n')
					return fail('The certificate has expired.');
				const p1 = sh(`openssl x509 -noout -pubkey -in ${tc}`).out;
				const p2 = sh(`openssl pkey -pubout -in ${tk}`).out;
				if (!length(p1) || p1 != p2)
					return fail('The private key does not belong to this certificate.');
			}

			system('mkdir -p /etc/ssl/acme');
			const f = `/etc/ssl/acme/${d}`;
			system(`mv ${tc} ${q(f + '.fullchain.crt')} && chmod 644 ${q(f + '.fullchain.crt')} && mv ${tk} ${q(f + '.key')} && chmod 600 ${q(f + '.key')}`);

			const sid = 'np_m_' + substr(replace(d, /[^A-Za-z0-9]/g, '_'), 0, 40);
			c.load('acme');
			/* an automatic (acme.sh) section for the same name gives way */
			c.foreach('acme', 'cert', (s) => {
				const x = type(s.domains) == 'array' ? s.domains[0] : s.domains;
				if (x == d && s['.name'] != sid) c.delete('acme', s['.name']);
			});
			c.set('acme', sid, 'cert');
			c.set('acme', sid, 'enabled', '0');
			c.set('acme', sid, 'domains', [ d ]);
			c.set('acme', sid, 'cortex_manual', '1');
			c.set('acme', sid, 'cortex_web', a.web ? '1' : '0');
			c.commit('acme');

			/* the web page takes it a moment after this answer: restarting uhttpd
			   at once cut the answer off (the page said the router did not answer)
			   (and also when it is not for the web page: an earlier upload for it may
			   have been, neophoenix-sni drops it then) */
			system('(sleep 3; ACTION=issued /bin/sh /etc/hotplug.d/acme/50-neophoenix-web) >/dev/null 2>&1 &');

			return { ok: true, web: !!a.web };
		}
	},

	cert_export: {
		args: { domain: '' },
		call: function(req) {
			const d = req.args?.domain ?? '';
			const c = cursor();
			let known = false;

			c.load('acme');
			c.foreach('acme', 'cert', (s) => {
				const x = type(s.domains) == 'array' ? s.domains[0] : s.domains;
				if (x == d) known = true;
			});
			/* a configured name only (no path from the caller) */
			if (!known || !match(d, /^[A-Za-z0-9*_.-]{1,253}$/) || index(d, '..') >= 0)
				return { ok: false, error: 'No certificate is set up for this name.' };

			const cert = readfile(`/etc/ssl/acme/${d}.fullchain.crt`);
			const key = readfile(`/etc/ssl/acme/${d}.key`);

			if (!cert || !key)
				return { ok: false, error: 'The certificate has not been issued yet.' };

			return { ok: true, cert, key };
		}
	},

	upstream6: {
		args: { action: '', host: '', user: '', password: '' },
		call: function(req) {
			const a = req.args ?? {};
			const act = a.action ?? 'status';
			const host = trim(a.host ?? ''), user = trim(a.user ?? '') || 'root';

			if (!(act in [ 'status', 'install', 'remove' ]))
				return { ok: false, error: 'Unknown action.' };
			if (!match(host, /^[A-Za-z0-9.:-]{1,253}$/) || !match(user, /^[a-z_][a-z0-9_-]{0,31}$/))
				return { ok: false, error: 'Enter the address and user name of the router in front.' };

			/* the password: a 0600 file the helper reads and deletes at once */
			const pw = '/var/run/cortex-upstream6.pw';
			writefile(pw, '');
			chmod(pw, 0o600);
			writefile(pw, a.password ?? '');

			const p = popen(`/usr/libexec/cortex-upstream6 ${act} '${host}' '${user}' 2>/dev/null`);
			const out = p?.read('all') ?? '';
			p?.close();
			system(`rm -f ${pw}`);

			const r = {};
			for (let l in split(out, '\n')) {
				const m = match(l, /^([a-z]+)=(.*)$/);
				if (m) r[m[1]] = m[2];
			}
			if (r.error) return { ok: false, error: r.error, fingerprint: r.fingerprint };
			if (!r.kind) return { ok: false, error: 'No answer from the router.', fingerprint: r.fingerprint };

			return {
				ok: true, kind: r.kind, model: r.model || null, fingerprint: r.fingerprint || null,
				installed: r.installed == '1', iaid: r.iaid || null, zone: r.zone || null,
				/* the live state, not only the saved setup (null: not reported) */
				active: r.active == null ? null : r.active == '1', issue: r.issue || null,
				allowed: filter(split(trim(r.allowed ?? ''), ' '), (x) => length(x) > 0)
			};
		}
	},

	acme_eab: {
		args: { email: '', kid: '', hmac: '' },
		call: function(req) {
			const a = req.args ?? {};
			/* (ucode: \s inside [ ] is the letter s and a backslash) */
			if (!match(a.email ?? '', /^[^@[:space:]'"\\]+@[^@[:space:]'"\\]+\.[A-Za-z]{2,}$/)) return { ok: false, error: 'Enter a valid e-mail address.' };
			if (!match(a.kid ?? '', /^[A-Za-z0-9_-]{8,}$/) || !match(a.hmac ?? '', /^[A-Za-z0-9_=-]{16,}$/))
				return { ok: false, error: 'Enter the EAB HMAC key and key ID from Google Cloud.' };
			if (!access('/usr/lib/acme/client/acme.sh', 'x')) return { ok: false, error: 'acme.sh is not installed.' };
			const r = sh(`/usr/lib/acme/client/acme.sh --home /etc/acme --register-account --server google -m ${q(a.email)} --eab-kid ${q(a.kid)} --eab-hmac-key ${q(a.hmac)}`);
			return r.code == 0 ? { ok: true } : { ok: false, error: trim(substr(r.out, -300)) || 'Registration failed.' };
		}
	},

	ddns_check: {
		args: { service: '', zone: '', token: '' },
		call: function(req) {
			const a = req.args ?? {}, tok = a.token ?? '', zone = a.zone ?? '';
			if (a.service != 'cloudflare.com-v4') return { ok: true, unknown: true };
			if (!match(zone, /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/)) return { ok: false, field: 'zone', error: 'Enter the zone, such as example.com.' };
			if (!match(tok, /^[A-Za-z0-9_.-]{20,200}$/)) return { ok: false, field: 'token', error: 'This is not a Cloudflare API token: it has letters, numbers, - and _ only.' };
			/* (the token in a file only root reads, never on a command line) */
			const f = trim(sh('umask 077; mktemp /tmp/.ddnsck.XXXXXX').out);
			if (!match(f, /^\/tmp\/\.ddnsck\.[A-Za-z0-9]+$/)) return { ok: true, unknown: true };
			writefile(f, `header = "Authorization: Bearer ${tok}"\n`);
			const r = sh(`curl -sS -m 10 -K ${f} 'https://api.cloudflare.com/client/v4/zones?name=${zone}'; rm -f ${f}`);
			let j = null;
			try { j = json(r.out); } catch (e) { j = null; }
			if (type(j) != 'object' || j.success == null) return { ok: true, unknown: true };
			if (!j.success) return { ok: false, field: 'token', error: 'Cloudflare does not accept this token.' };
			if (!length(j.result)) return { ok: false, field: 'zone', error: `This token has no access to the zone ${zone}.` };
			return { ok: true };
		}
	},

	ddns_state: {
		call: function() {
			const c = cursor(), states = {}, up = clock(true)[0], now = time();
			const rd = (f) => trim(readfile(f) ?? '');
			c.load('ddns');
			c.foreach('ddns', 'service', (s) => {
				const n = s['.name'];
				if (!match(n, /^[A-Za-z0-9_]+$/)) return;
				const at = +rd(`/var/run/ddns/${n}.update`) || 0;
				/* what was logged since it last worked */
				let error = null;
				for (let l in split(readfile(`/var/log/ddns/${n}.log`) ?? '', '\n')) {
					if (match(l, /update successful|Starting main loop|already up to date/)) error = null;
					const m = match(l, /^ *[0-9]+ +(WARN|ERROR|CRIT|ALERT|EMERG) *: *(.*)$/);
					if (m && !match(m[2], /PID|[Tt]erminated|retry [0-9]/)) error = substr(replace(m[2], / - TERMINATE$/, ''), 0, 200);
				}
				states[n] = { on: s.enabled == '1', ok: at > 0 && !error, ip: match(rd(`/var/run/ddns/${n}.ip`), /^[0-9A-Fa-f.:]+$/)?.[0], at: at > 0 ? now - max(0, up - at) : null, error };
			});
			return { states, google: match(readfile('/etc/acme/ca/dv.acme-v02.api.pki.goog/directory/ca.conf') ?? '', /ACCOUNT_URL=.?https/) != null };
		}
	},

	acme_renew: {
		call: function() {
			system('(/etc/init.d/acme renew) >/dev/null 2>&1 &');
			return { ok: true };
		}
	},

	leds: {
		call: function() {
			const c = cursor();
			c.load('system');
			const s = c.get_all('system', 'led_np_blue');
			const w = c.get_all('system', 'led_np_white');
			let mode = 'default';
			if (s || w) {
				const on = (x) => x && x.trigger != 'none';
				mode = on(s) && on(w) ? 'both' : on(s) ? 'blue' : on(w) ? 'white' : 'off';
			}
			return { leds: led_state(), mode, low: (s?.trigger == 'timer' || w?.trigger == 'timer') };
		}
	},

	leds_set: {
		args: { mode: '', low: false },
		call: function(req) {
			const mode = req.args?.mode ?? '';
			const low = !!req.args?.low;
			if (index([ 'default', 'blue', 'white', 'both', 'off' ], mode) < 0) return { ok: false, error: 'Unknown LED mode.' };

			const c = cursor();
			c.load('system');
			for (let k in keys(LEDS)) c.delete('system', `led_np_${k}`);

			if (mode != 'default')
				for (let k in keys(LEDS)) {
					const on = mode == 'both' || mode == k;
					const sid = `led_np_${k}`;
					c.set('system', sid, 'led');
					c.set('system', sid, 'name', `NeoPhoenix ${k}`);
					c.set('system', sid, 'sysfs', LEDS[k]);
					/* low: 1 ms on, 3 ms off, faster than the eye sees */
					c.set('system', sid, 'trigger', !on ? 'none' : low ? 'timer' : 'default-on');
					c.set('system', sid, 'default', on ? '1' : '0');
					if (on && low) { c.set('system', sid, 'delayon', '1'); c.set('system', sid, 'delayoff', '3'); }
				}
			c.commit('system');

			/* apply now; "default" puts the boot state back (blue on, white off) */
			for (let k in keys(LEDS)) {
				const p = `/sys/class/leds/${LEDS[k]}`;
				if (!access(p)) continue;
				const on = mode == 'default' ? k == 'blue' : (mode == 'both' || mode == k);
				system(`echo none > ${p}/trigger; echo ${on ? 1 : 0} > ${p}/brightness`);
			}
			if (mode != 'default') system('/etc/init.d/led restart >/dev/null 2>&1');
			return { ok: true };
		}
	},

	/* the dashboard's health line: /etc/cortex/health.log (see
	   /usr/libexec/cortex-health), per WAN [ [ hour, ms | null (down) ] ] */
	/* one VPN at a time: the one running and the ones turned off for it (neophoenix-vpnguard) */
	vpn: {
		call: function() {
			/* rpcd answers one question at a time and asking the guard takes
			   ~80 ms: its last check's answer is given (a check follows in the
			   background), unless the settings changed since or it is old */
			const f = '/var/run/neophoenix/vpn.status', t = stat(f)?.mtime ?? 0;
			let r = null;
			if (time() >= t && time() - t < 90 && !length(filter([ 'network', 'neophoenix', 'cortex-tailscale' ], (n) => (stat(`/etc/config/${n}`)?.mtime ?? 0) >= t)))
				try { r = json(readfile(f) ?? 'null'); } catch (e) { r = null; }
			if (r)
				system('/usr/sbin/neophoenix-vpnguard later >/dev/null 2>&1 &');
			else {
				const p = popen('/usr/sbin/neophoenix-vpnguard status 2>/dev/null', 'r');
				try { r = json(p?.read('all') ?? 'null'); } catch (e) { r = null; }
				p?.close();
			}
			r ??= { running: null, blocked: [] };
			/* networks with the same addresses (neophoenix-clash) */
			try { r.clashes = json(readfile('/var/run/neophoenix/clash.json') ?? 'null')?.clashes ?? []; } catch (e) { r.clashes = []; }
			/* AmneziaWG tunnels without a name of their own: the country they exit
			   in, as the VPN page's table shows them (found by cortex.awg) */
			r.names = {};
			let known = {};
			try { known = json(readfile('/etc/amneziawg/.countries') ?? '{}') ?? {}; } catch (e) {}
			cursor().foreach('network', 'interface', (s) => {
				if (s.proto == 'amneziawg' && !s.cortex_label && known[s['.name']]?.country)
					r.names[s['.name']] = known[s['.name']].country;
			});
			/* the same for OpenVPN tunnels (vpn_where keeps them) */
			const oc = ovpnCountries();
			cursor().foreach('network', 'interface', (s) => {
				const k = oc[s['.name']];
				if (s.proto == 'openvpn' && !s.cortex_label && k?.country && k.at == ovpnAt(s['.name']))
					r.names[s['.name']] = k.country;
			});
			/* for the dashboard's VPN button: the name given on the VPN page
			   and the provider (Proton VPN, NordVPN, PIA, Mullvad), which the page reads itself */
			if (r.running && r.running.kind != 'tailscale') {
				const c = cursor();
				r.running.label = c.get('network', r.running.name, 'cortex_label') ?? r.names[r.running.name] ?? null;
				r.running.provider = c.get('network', r.running.name, 'cortex_provider') ?? null;
				/* the server's address as the kernel uses it now (the VPN page's Server):
				   the dashboard shows it and its network in place of the tunnel's own */
				r.running.server = null;
				if (match(r.running.name, /^[A-Za-z0-9_.-]{1,32}$/)) {
					const p = popen(`${r.running.kind == 'amneziawg' ? 'awg' : r.running.kind == 'openvpn' ? '/usr/sbin/neophoenix-ovpn' : 'wg'} show '${r.running.name}' endpoints 2>/dev/null`, 'r');
					const ep = p?.read('all') ?? '';
					p?.close();
					r.running.server = match(ep, /\t\[?([0-9a-fA-F:.]+)\]?:[0-9]+/)?.[1] ?? null;
				}
			}
			return r;
		}
	},

	/* the lights on the VPN page's tabs: the tunnels whose server does not
	   answer (they stay "up"), and Tailscale's state: "" (off or not signed
	   in), up or down. A tunnel: no handshake for 200 s although it sends
	   keepalives, or none ever although it sent something. No keys leave here. */
	/* for Settings > Management, read only: { cpu (C), fan: { rpm, start } | null };
	   start: the temperature at which the kernel starts the fan */
	thermal: {
		call: function() {
			const T = '/sys/class/thermal', H = '/sys/class/hwmon';
			const rd = (f) => { const v = trim(readfile(f) ?? ''); return match(v, /^-?[0-9]+$/) ? +v : null; };
			let cpu = null, fan = null;
			for (let h in (lsdir(H) ?? []))
				if (trim(readfile(`${H}/${h}/name`) ?? '') == 'pwmfan') fan = { rpm: rd(`${H}/${h}/fan1_input`), start: null };
			for (let z in (lsdir(T) ?? [])) {
				const d = `${T}/${z}`;
				if (index(z, 'thermal_zone') != 0 || !match(readfile(`${d}/type`) ?? '', /^cpu/)) continue;
				cpu = rd(`${d}/temp`);
				for (let c in (fan ? lsdir(d) ?? [] : [])) {
					if (!match(c, /^cdev[0-9]+$/) || trim(readfile(`${d}/${c}/type`) ?? '') != 'pwm-fan') continue;
					const t = rd(`${d}/trip_point_${rd(`${d}/${c}_trip_point`)}_temp`);
					if (t != null && (fan.start == null || t < fan.start)) fan.start = t;
				}
				break;
			}
			if (fan?.start != null) fan.start /= 1000;
			return { cpu: cpu == null ? null : cpu / 1000.0, fan };
		}
	},

	vpn_lights: {
		call: function() {
			const age = {}, dead = [];
			for (let t in [ 'wg', 'awg' ]) {
				const p = popen(`command -v ${t} >/dev/null && ${t} show all dump 2>/dev/null`, 'r');
				for (let l in split(p?.read('all') ?? '', '\n')) {
					const f = split(l, '\t');	/* interface, key, psk, endpoint, allowed, handshake, rx, tx, keepalive */
					if (length(f) != 9) continue;
					const hs = +f[5] || 0, trying = match(f[8], /^[1-9]/) || (!hs && +f[7] > 0);
					const ok = hs ? (time() - hs < 200 || !trying) : !trying;
					age[f[0]] = age[f[0]] || ok;
				}
				p?.close();
			}
			for (let n, ok in age) if (!ok) push(dead, n);

			let ts = '';
			if (system('pidof tailscaled >/dev/null 2>&1') == 0) {
				/* (~30 ms: the last answer is given, the next one fetched meanwhile) */
				const f = '/tmp/cortex/ts-self.json', old = time() - (stat(f)?.mtime ?? 0);
				const ask = `mkdir -p /tmp/cortex; tailscale status --json --peers=false > ${f}.n 2>/dev/null; mv ${f}.n ${f}`;
				let s = null;
				if (old >= 60 || old < 0) system(ask);
				else if (old >= 4) system(`(${ask}) >/dev/null 2>&1 &`);
				try { s = json(readfile(f) ?? 'null'); } catch (e) { s = null; }
				ts = (s?.BackendState in [ 'NeedsLogin', 'NeedsMachineAuth', 'Stopped' ]) ? '' :
					s?.BackendState == 'Running' && s?.Self?.Online ? 'up' : 'down';
			}
			return { dead, tailscale: ts };
		}
	},

	/* the country each WireGuard and OpenVPN client tunnel exits in, for the
	   flags on the VPN page: { name: "IN" }. Asked through the tunnel itself, as
	   cortex.awg does for AmneziaWG, kept in /tmp for an hour (no answer: 5
	   minutes). Only tunnels that take all addresses: the others (servers,
	   Site-to-Site) do not reach the Internet. Tailscale exit nodes as
	   "exit:<node id>": asked while one is in use, then remembered. */
	vpn_where: {
		call: function() {
			const dir = '/tmp/cortex-vpn-geo', out = {}, full = {};
			const ask = (f, dev, to, known) => {
				/* the question's own mark, taken over after a minute */
				if (time() - +trim(readfile(`${f}.busy`) ?? '0') < 60) return;
				system(`mkdir -p ${dir}`);
				writefile(`${f}.busy`, `${time()}`);
				const q = match(to, /^[A-Za-z0-9_.:-]*$/) ? to : '';
				system(`(r=$(curl -s -m 8 --interface '${dev}' https://geo.svc.ui.com/geo 2>/dev/null); ` +
					/* (no answer: a country already known stays) */
					`case "$r" in {*}) ;; *) ${known ? 'exit 0' : 'r=null'} ;; esac; ` +
					`printf '{"to":"%s","time":%s,"geo":%s}' '${q}' "$(date +%s)" "$r" > '${f}.n' && ` +
					`mv '${f}.n' '${f}') >/dev/null 2>&1 &`);
			};
			const exits = (o) => {
				const keep = '/etc/cortex/exit-countries.json', f = `${dir}/exit-node.json`;
				let known = {}, g = null, id = null;
				try { known = json(readfile(keep) ?? '{}') ?? {}; } catch (e) { known = {}; }
				if (trim(readfile('/var/run/neophoenix/vpn.running') ?? '') == 'tailscale exit-node') {
					const p = popen('tailscale debug prefs 2>/dev/null', 'r');
					try { id = json(p?.read('all') ?? 'null')?.ExitNodeID; } catch (e) { id = null; }
					p?.close();
				}
				if (match(id ?? '', /^[A-Za-z0-9]{4,40}$/)) {
					try { g = json(readfile(f) ?? 'null'); } catch (e) { g = null; }
					if (g && g.to != id) g = null;
					const cc = match(g?.geo?.country_code ?? '', /^[A-Za-z]{2}$/) ? uc(g.geo.country_code) : null;
					if (cc && known[id] != cc) {
						known[id] = cc;
						system('mkdir -p /etc/cortex');
						writefile(keep, sprintf('%J', known));
					}
					if (!g || time() - (g.time ?? 0) >= (cc ? 3600 : 300)) ask(f, 'tailscale0', id, cc);
				}
				for (let n, cc in known) o[`exit:${n}`] = cc;
				return o;
			};
			const c = cursor();
			const oc = ovpnCountries();
			let ocDirty = false;
			c.load('network');
			c.foreach('network', null, (s) => {
				if (!match(s['.type'], /^wireguard_/) || !s.endpoint_host) return;
				const a = s.allowed_ips ?? [];
				for (let x in (type(a) == 'array' ? a : split(a, ' ')))
					if (x in [ '0.0.0.0/0', '0.0.0.0/1' ]) full[substr(s['.type'], 10)] = s.endpoint_host;
			});
			c.foreach('network', 'interface', (s) => {
				const n = s['.name'];
				if (!match(n, /^[A-Za-z0-9_.-]{1,15}$/) || !(s.proto == 'openvpn' || (s.proto == 'wireguard' && full[n]))) return;
				const f = `${dir}/${n}.json`, to = full[n] ?? '';
				let g = null;
				try { g = json(readfile(f) ?? 'null'); } catch (e) { g = null; }
				if (g && g.to != to) g = null;
				/* asked before this OpenVPN file was imported: about another server */
				if (g && s.proto == 'openvpn' && (g.time ?? 0) < ovpnAt(n)) g = null;
				if (match(g?.geo?.country_code ?? '', /^[A-Za-z]{2}$/)) out[n] = uc(g.geo.country_code);
				if (out[n] && s.proto == 'openvpn') {
					const at = ovpnAt(n), cn = match(g.geo.country_name ?? '', /^[A-Za-z .,'()-]{2,60}$/) ? g.geo.country_name : null;
					if (oc[n]?.cc != out[n] || oc[n]?.at != at || (cn && oc[n]?.country != cn)) {
						oc[n] = { cc: out[n], country: cn ?? oc[n]?.country ?? out[n], at };
						ocDirty = true;
					}
				}
				/* a country kept from earlier, until the tunnel is asked again */
				if (!out[n] && s.proto == 'openvpn' && oc[n]?.cc && oc[n].at == ovpnAt(n)) out[n] = oc[n].cc;
				if (s.disabled == '1' || !access(`/sys/class/net/${n}`)) return;
				if (g && time() - (g.time ?? 0) < (out[n] ? 3600 : 300)) return;
				ask(f, n, to, out[n]);
			});
			/* tunnels that are gone */
			for (let n in keys(oc))
				if (c.get('network', n, 'proto') != 'openvpn') { delete oc[n]; ocDirty = true; }
			if (ocDirty) {
				system('mkdir -p /etc/cortex');
				writefile(`${OVPN_CC}.n`, sprintf('%J', oc));
				system(`mv -f ${OVPN_CC}.n ${OVPN_CC}`);
			}
			return exits(out);
		}
	},

	/* the addresses the Internet sees through each connected client tunnel, for
	   the list on the VPN page's Info tab: { name: { v4, v6 } }. Asked through the
	   tunnel (a name, not 1.1.1.1: some providers send that one another way), kept in /tmp for 10 minutes or
	   until the tunnel connects anew; IPv6 only with an address of its own */
	vpn_ips: {
		call: function() {
			const dir = '/tmp/cortex-vpn-ip', out = {}, c = cursor(), full = {};
			c.load('network');
			c.foreach('network', null, (s) => {
				if (!match(s['.type'], /^wireguard_/)) return;
				const a = s.allowed_ips ?? [];
				for (let x in (type(a) == 'array' ? a : split(a, ' ')))
					if (x in [ '0.0.0.0/0', '0.0.0.0/1' ]) full[substr(s['.type'], 10)] = true;
			});
			c.foreach('network', 'interface', (s) => {
				const n = s['.name'];
				if (!match(n, /^[A-Za-z0-9_.-]{1,15}$/) || s.disabled == '1' || s.listen_port ||
				    !(s.proto in [ 'openvpn', 'amneziawg' ] || (s.proto == 'wireguard' && full[n]))) return;
				const id = trim(readfile(`/sys/class/net/${n}/ifindex`) ?? ''), f = `${dir}/${n}.json`;
				if (!match(id, /^[0-9]+$/)) return;
				const on = trim(readfile('/var/run/neophoenix/vpn.running') ?? ''), all = match(on, / /) && split(on, ' ')[1] == n ? 1 : 0;
				let g = null;
				try { g = json(readfile(f) ?? 'null'); } catch (e) { g = null; }
				/* Route All changes what IPv6 can do */
				if (g && (g.id != +id || g.all != all)) g = null;
				if (g) out[n] = { v4: g.v4 || null, v6: g.v6 || null };
				if (g && time() - (g.time ?? 0) < (g.v4 ? 600 : 60)) return;
				if (time() - +trim(readfile(`${f}.busy`) ?? '0') < 30) return;
				system(`mkdir -p ${dir}`);
				writefile(`${f}.busy`, `${time()}`);
				const ask = (fam, host) => `$(curl -${fam} -s -m 6 --interface '${n}' 'https://${host}/cdn-cgi/trace' 2>/dev/null | sed -n 's/^ip=\\([0-9A-Fa-f:.]*\\)$/\\1/p')`;
				/* Route All off: the router has no IPv6 route into the tunnel. This
				   question alone gets one, in a table only packets bound to the
				   tunnel's device look at, and it is taken away again */
				const DST = '2606:4700:4700::1111', rule = `oif '${n}' lookup 94 pref 984`, route = `${DST}/128 dev '${n}' table 94 metric ${id}`;
				const on6 = all ? '' : `ip -6 rule del ${rule} 2>/dev/null; ip -6 route replace ${route}; ip -6 rule add ${rule}; `;
				const off6 = all ? '' : `ip -6 rule del ${rule}; ip -6 route del ${route}; `;
				system(`(a=${ask(4, 'speed.cloudflare.com')}; b=; grep -v '^fe80' /proc/net/if_inet6 | grep -q ' ${n}$' && { ${on6}b=${ask(6, `[${DST}]`)}; ${off6}}; ` +
					`printf '{"id":${id},"all":${all},"time":%s,"v4":"%s","v6":"%s"}' "$(date +%s)" "$a" "$b" > '${f}.n' && mv '${f}.n' '${f}') >/dev/null 2>&1 &`);
			});
			return out;
		}
	},

	/* after a switch on the VPN page: is the tunnel there, and does its server
	   answer? { up, ms }. start: asks anew in the background (neophoenix-vpntest ping) */
	vpn_check: {
		args: { name: 'name', start: false },
		call: function(req) {
			const n = req.args?.name ?? '', dir = '/tmp/cortex-vpn-test';

			if (!match(n, /^[A-Za-z0-9_.-]{1,15}$/) || !(cursor().get('network', n, 'proto') in [ 'wireguard', 'amneziawg', 'openvpn' ]))
				return { up: false, ms: null };

			const up = !!access(`/sys/class/net/${n}`), run = `${dir}/${n}.ask`, st = stat(run);
			if (req.args?.start) system(`mkdir -p ${dir}; rm -f '${dir}/${n}.ping' '${run}'`);
			const ms = trim(readfile(`${dir}/${n}.ping`) ?? '');
			if (up && ms == '' && (req.args?.start || st == null || time() - st.mtime > 13)) {
				writefile(run, '');
				system(`/usr/libexec/neophoenix-vpntest '${n}' '${n}' ping >/dev/null 2>&1 &`);
			}
			return { up, ms: match(ms, /^[0-9]+$/) ? +ms : null };
		}
	},

	/* the Test button of the VPN page's Info tab: { state: "running" | "busy" |
	   "done" | "none", ms, down, up, error }. start: a new test in the background
	   (neophoenix-vpntest, about 20 seconds, one at a time); else its result */
	vpn_test: {
		args: { name: 'name', start: false, node: 'node' },
		call: function(req) {
			const n = req.args?.name ?? '', dir = '/tmp/cortex-vpn-test';

			if (!match(n, /^[A-Za-z0-9_.-]{1,15}$/)) return { state: 'none', error: 'invalid VPN' };

			const st = stat(`${dir}/running`), busy = st != null && time() - st.mtime < 60 ? trim(readfile(`${dir}/running`) ?? '') : null;

			if (busy != null) {
				let live = null;
				if (busy == n && !req.args?.start) try { live = json(readfile(`${dir}/${n}.live`) ?? 'null'); } catch (e) { live = null; }
				return { state: busy == n ? 'running' : 'busy', live };
			}
			if (req.args?.start) {
				const ts = n == 'tailscale', dev = ts ? 'tailscale0' : n;
				const c = cursor(), proto = c.get('network', n, 'proto');

				/* an exit node not in use forwards nothing: only the delay to it */
				const node = ts && trim(readfile('/var/run/neophoenix/vpn.running') ?? '') != 'tailscale exit-node' ? req.args?.node ?? '' : null;
				if (node != null ? !match(node, /^100\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/) : !ts &&
				    (!(proto in [ 'wireguard', 'amneziawg', 'openvpn' ]) || c.get('network', n, 'listen_port')))
					return { state: 'none', error: 'invalid VPN' };
				if (!access(`/sys/class/net/${dev}`)) return { state: 'done', error: 'not connected' };
				system(`mkdir -p ${dir}; rm -f '${dir}/${n}.json'`);
				writefile(`${dir}/running`, n);
				system(`/usr/libexec/neophoenix-vpntest '${n}' '${dev}'${node != null ? ` node ${node}` : ''} >/dev/null 2>&1 &`);
				return { state: 'running' };
			}

			let r = null;
			try { r = json(readfile(`${dir}/${n}.json`) ?? 'null'); } catch (e) { r = null; }
			return r ? { state: 'done', ...r } : { state: 'none' };
		}
	},

	/* the dashboard's VPN switch, Off: Route All of the VPN carrying all
	   traffic now, and only that one, off (neophoenix-vpnguard off) */
	vpn_off: {
		args: { kind: 'kind', name: 'name' },
		call: function(req) {
			const k = req.args?.kind, n = req.args?.name;

			if (!(k in [ 'wireguard', 'amneziawg', 'openvpn', 'tailscale' ]) || !match(n ?? '', /^[A-Za-z0-9_.-]{1,32}$/))
				return { ok: false, error: 'invalid VPN' };

			return { ok: system(`/usr/sbin/neophoenix-vpnguard off '${k}' '${n}' >/dev/null 2>&1`) == 0 };
		}
	},

	/* Route All of the VPN carrying all traffic now: on again after a restart, or off (the default) */
	vpn_keep: {
		args: { on: false },
		call: function(req) {
			return { ok: system(`/usr/sbin/neophoenix-vpnguard keep ${req.args?.on ? 'on' : 'off'} >/dev/null 2>&1`) == 0 };
		}
	},

	/* USB Ethernet adapters on the LAN (any USB network device in the LAN's
	   bridge, whatever the board or the bridge is called; on NeoPhoenix
	   hotplug 25-beryl7-usblan puts them there): the Gateway Ports list adds
	   them after the built-in ports.
	   usb_speed is the USB link (480 = USB 2, 5000 / 10000 / 20000 = USB 3),
	   which caps the Ethernet speed whatever the port negotiates. */
	usbports: {
		call: function() {
			const out = [];
			/* the LAN bridge: network.lan.device (OpenWrt 21.02+), else br-lan */
			const c = cursor();
			let br = replace(c.get('network', 'lan', 'device') ?? 'br-lan', /\.[0-9]+$/, '');	/* br-lan.1 once VLANs exist */
			if (!match(br, DEV)) br = 'br-lan';
			for (let n in sort(lsdir('/sys/class/net') ?? [])) {
				const dev = realpath(`/sys/class/net/${n}/device`);
				if (!dev || index(dev, '/usb') < 0 || !match(n, DEV)) continue;
				if (realpath(`/sys/class/net/${n}/master`) != realpath(`/sys/class/net/${br}`)) continue;
				/* .../2-1/2-1:1.0: the USB device is the interface's parent */
				const u = replace(dev, /\/[^\/]+$/, '');
				const rd = (f) => trim(readfile(`${u}/${f}`) ?? '');
				push(out, { name: n, role: 'lan', usb: true,
					usb_speed: +rd('speed') || null, vid: rd('idVendor'), pid: rd('idProduct'),
					product: rd('product') || null, max_power: rd('bMaxPower') || null });
			}
			return { ports: out };
		}
	},

	/* USB Internet in use: a phone, a hotspot stick or a 4G/5G modem on USB
	   that is not part of the LAN (hotplug 30-beryl7-usbwan made it a
	   connection). The Gateway Ports list shows it after the built-in ports,
	   with its USB link (usb_speed in Mb/s: 480 USB 2, 5000 / 10000 / 20000
	   USB 3), USB version, maker and product. No speed to choose: the USB
	   link is what the two ends agreed on. */
	/* Internet page, Latency column: one ping to 1.1.1.1 through each
	   connection with a default route that is up, all at once (2 s at most),
	   kept 20 s. (mwan3 times its pings only with check_quality, which
	   would change how failover decides.) */
	/* does IPv6 work, router and devices: the last check (neophoenix-nat6 check, every minute) */
	ip6: {
		call: function() {
			try { return json(readfile('/var/run/neophoenix/ip6.json')); } catch (e) { return {}; }
		}
	},

	wanping: {
		call: function() {
			const f = '/tmp/neophoenix-wanping.json';
			const st = stat(f);

			if (st && time() - st.mtime < 20) {
				const old = json(readfile(f) ?? '{}');
				if (type(old?.ms) == 'object') return old;
			}
			const dump = json(sh('ubus call network.interface dump').out || '{}')?.interface ?? [];
			const jobs = [];
			for (let i in dump) {
				const dev = i.l3_device, n = i.interface;
				if (!i.up || !dev || !match(dev, DEV) || !match(n ?? '', DEV) || match(n, /^(loopback|lan)/)) continue;
				if (!length(filter(i.route ?? [], (r) => r.target == '0.0.0.0' && r.mask == 0))) continue;
				/* (marked 0xf00, Multi-WAN's "leave it alone": it gave the ping of
				   every other connection the Primary's mark, and the route looked
				   up for that had no gateway on this device: "-") */
				push(jobs, `(ping -4 -c 3 -i 0.2 -W 2 -m 3840 -I '${dev}' 1.1.1.1 2>/dev/null | sed -n 's/.*time=\\([0-9.]*\\).*/${n} \\1/p') &`);
			}
			/* 3 pings, the middle one: a single lost or slow reply showed "-" or
			   a figure like 671 ms on the Internet page */
			const ms = {}, all = {};
			if (length(jobs)) {
				for (let l in split(sh(`${join(' ', jobs)} wait`).out, '\n')) {
					const m = match(l, /^(\S+) ([0-9.]+)$/);
					if (m) push(all[m[1]] ??= [], +m[2]);
				}
				for (let n, v in all) {
					v = sort(v, (x, y) => x - y);
					ms[n] = v[length(v) >> 1];
				}
			}
			const out = { ms };
			writefile(f, sprintf('%J', out));
			return out;
		}
	},

	/* the bell's notifications (/etc/cortex/notes.json, written by cortex-isp
	   and kept here): delete the given ones; a USB modem's or Ethernet adapter's note is generated
	   by the theme and only remembered as dismissed (for that device) */
	/* VPN tunnels pinned to the Dashboard (its VPN Route All card), at most
	   6, in order; /etc/cortex/vpn-pins.json, the same in every browser */
	vpn_pins: {
		call: function() {
			let p = null;
			try { p = json(readfile('/etc/cortex/vpn-pins.json') ?? 'null'); } catch (e) { p = null; }
			const pins = filter(type(p?.pins) == 'array' ? p.pins : [], (x) => type(x) == 'string' && match(x, IFACE));
			/* a VPN removed while pinned: its pin goes too, or it used up a place
			   and the next VPN of that name was pinned by itself (not when the
			   settings cannot be read: lan is always there) */
			const c = cursor();
			const have = filter(pins, (x) => c.get('network', x) == 'interface');
			if (length(have) < length(pins) && c.get('network', 'lan') == 'interface') {
				writefile('/etc/cortex/vpn-pins.json', sprintf('%J\n', { pins: have }));
				return { pins: have };
			}
			return { pins };
		}
	},

	vpn_pins_set: {
		args: { pins: [] },
		call: function(req) {
			const c = cursor();
			const pins = [];
			for (let x in (type(req.args?.pins) == 'array' ? req.args.pins : []))
				if (type(x) == 'string' && match(x, IFACE) && c.get('network', x) == 'interface' && index(pins, x) < 0 && length(pins) < 6)
					push(pins, x);
			system('mkdir -p /etc/cortex');
			writefile('/etc/cortex/vpn-pins.json', sprintf('%J\n', { pins }));
			return { ok: true, pins };
		}
	},

	/* the router's own screen (neophoenix-panel, the Slate 7 Pro): its Blur IPs,
	   apart from the web interface's, which each browser has for itself */
	panel: {
		call: function() {
			const c = cursor();
			if (!c.load('glinet_panel')) return { screen: false };
			return { screen: true, blur: c.get('glinet_panel', '@panel[0]', 'blur_ips') == '1' };
		}
	},

	panel_blur: {
		args: { on: false },
		call: function(req) {
			const on = !!req.args?.on, c = cursor();

			if (!c.load('glinet_panel'))
				return { ok: false, error: 'This router has no screen.' };

			c.set('glinet_panel', '@panel[0]', 'blur_ips', on ? '1' : '0');
			c.commit('glinet_panel');
			/* the screen follows at once (not waited for: it may be off) */
			system(`ubus -t 3 call lvgl blur '{"on":${on ? 'true' : 'false'}}' >/dev/null 2>&1 &`);
			return { ok: true, on };
		}
	},

	notes_del: {
		args: { ids: [] },
		call: function(req) {
			const F = '/etc/cortex/notes.json';
			const ids = filter(type(req.args?.ids) == 'array' ? req.args.ids : [], (i) => type(i) == 'string' && length(i) < 128);
			let n = null;
			try { n = json(readfile(F) ?? 'null'); } catch (e) { n = null; }
			n = type(n) == 'object' ? n : {};
			const notes = filter(type(n.notes) == 'array' ? n.notes : [], (x) => index(ids, x?.id) < 0);
			let dis = type(n.dismissed) == 'array' ? n.dismissed : [];
			for (let i in ids)
				if (match(i, /^usb(modem|eth):/) && index(dis, i) < 0) push(dis, i);
			dis = slice(dis, -10);
			system('mkdir -p /etc/cortex');
			writefile(F, sprintf('%J\n', { notes, dismissed: dis }));
			return { ok: true, left: length(notes) };
		}
	},

	usbtether: {
		call: function() {
			const out = [];
			const c = cursor();
			let br = replace(c.get('network', 'lan', 'device') ?? 'br-lan', /\.[0-9]+$/, '');
			if (!match(br, DEV)) br = 'br-lan';
			/* the real name of a tethered phone, once it has told it (neophoenix-modem) */
			let wans = {};
			try { wans = json(readfile('/var/run/neophoenix/modem.json'))?.wans ?? {}; } catch (e) {}
			for (let n in sort(lsdir('/sys/class/net') ?? [])) {
				const dev = realpath(`/sys/class/net/${n}/device`);
				if (!dev || index(dev, '/usb') < 0 || !match(n, DEV)) continue;
				/* USB Ethernet adapters on the LAN are usbports' */
				if (realpath(`/sys/class/net/${n}/master`) == realpath(`/sys/class/net/${br}`)) continue;
				/* Wi-Fi on USB is no port */
				if (access(`/sys/class/net/${n}/phy80211`)) continue;
				const u = replace(dev, /\/[^\/]+$/, '');
				const rd = (f) => trim(readfile(`${u}/${f}`) ?? '');
				const drv = replace(realpath(`/sys/class/net/${n}/device/driver`) ?? '', /^.*\//, '');
				let iface = null;
				c.foreach('network', 'interface', (s) => { if (!iface && s.device == n && s.proto != 'dhcpv6') iface = s['.name']; });
				const dc = trim(readfile(`/sys/class/net/${n}/carrier_down_count`) ?? '');
				/* the device coming back on this USB port (hotplug 30-beryl7-usbwan
				   counts each arrival) counts as a drop too */
				const back = +trim(readfile(`/var/run/neophoenix/usbwan-${replace(u, /^.*\//, '')}`) ?? '0') || 0;
				const ph = wans[iface ?? '']?.phone ? wans[iface] : null;
				push(out, { name: n, iface, phone: ph && ph.maker != 'Android' ? `${ph.maker} (Android)` : ph?.usb ?? null, usb_speed: +rd('speed') || null, usb_version: rd('version') || null,
					maker: rd('manufacturer') || null, product: rd('product') || null, vid: rd('idVendor'), pid: rd('idProduct'),
					driver: drv || null, up: trim(readfile(`/sys/class/net/${n}/carrier`) ?? '') == '1',
					drops: (length(dc) ? +dc : 0) + (back > 1 ? back - 1 : 0) });
			}
			return { ports: out };
		}
	},

	/* each Ethernet port's chipset (Gateway Ports), on any board: a built-in
	   port by its PHY driver's name ("RTL8221B-VB-CG 2.5Gbps PHY (C45)" ->
	   "RTL8221B-VB-CG"), a USB adapter by its USB ID, else its driver */
	/* Connection History (Logs): the last events of each Internet
	   connection, newest last, from hotplug.d/iface/67-neophoenix-wanlog
	   (RAM: since the router started). Each: { time, iface, event (down,
	   up, offline, online), cause (link, drop or null) } */
	wanlog: {
		call: function() {
			const out = [];
			for (let l in split(readfile('/tmp/cortex/wanlog') ?? '', '\n')) {
				const m = match(l, /^([0-9]+) ([A-Za-z0-9_]+) (down|up|offline|online) (link|drop|-)$/);
				if (m) push(out, { time: +m[1], iface: m[2], event: m[3], cause: m[4] == '-' ? null : m[4] });
			}
			const up = +(split(readfile('/proc/uptime') ?? '0', ' ')[0]);
			return { events: out, boot: time() - int(up) };
		}
	},

	/* Logs > Connection History > Clear History: empties the list (the link
	   counters the hotplug script keeps per connection stay) */
	wanlog_clear: {
		call: function() {
			const f = '/tmp/cortex/wanlog';

			return { ok: access(f) ? writefile(f, '') != null : true };
		}
	},

	portchips: {
		call: function() {
			const USB = {
				'0bda:8152': 'Realtek RTL8152', '0bda:8153': 'Realtek RTL8153', '0bda:8155': 'Realtek RTL8155',
				'0bda:8156': 'Realtek RTL8156', '0bda:8157': 'Realtek RTL8157', '0bda:815a': 'Realtek RTL8159',
				'0b95:1790': 'ASIX AX88179', '0b95:178a': 'ASIX AX88179A', '0b95:7720': 'ASIX AX88772',
				'0b95:772b': 'ASIX AX88772B', '0b95:772a': 'ASIX AX88772A', '2eca:c101': 'Aquantia AQC111U',
				'0424:7800': 'Microchip LAN7800', '0424:7850': 'Microchip LAN7850', '0424:7500': 'Microchip LAN7500',
				'0424:ec00': 'Microchip LAN9512/9514', '0424:9e00': 'Microchip LAN9500A'
			};
			/* a switch port (Flint 2: LAN 1 to 5) has no phydev link. Its PHY is the one its
			   device tree node points to, else the one with its number on the switch's own bus */
			const MDIO = '/sys/bus/mdio_bus/devices';
			const switch_phy = function(n, dev) {
				const port = match(trim(readfile(`/sys/class/net/${n}/phys_port_name`) ?? ''), /^p([0-9]+)$/);
				if (!port) return null;
				const want = readfile(`/sys/class/net/${n}/of_node/phy-handle`);
				for (let p in lsdir(MDIO) ?? []) {
					const addr = match(p, /:([0-9a-f]+)$/);
					if (want ? readfile(`${MDIO}/${p}/of_node/phandle`) == want
						: addr && hex(addr[1]) == +port[1] && index(realpath(`${MDIO}/${p}`) ?? '', `${dev}/`) == 0)
						return realpath(`${MDIO}/${p}/driver`);
				}
				return null;
			};
			const out = {};
			for (let n in lsdir('/sys/class/net') ?? []) {
				if (!match(n, DEV) || !access(`/sys/class/net/${n}/device`)) continue;
				const dev = realpath(`/sys/class/net/${n}/device`) ?? '';
				const drv = replace(realpath(`/sys/class/net/${n}/device/driver`) ?? '', /^.*\//, '');
				let chip = null;
				if (index(dev, '/usb') >= 0) {
					const u = replace(dev, /\/[^\/]+$/, '');
					const id = `${trim(readfile(`${u}/idVendor`) ?? '')}:${trim(readfile(`${u}/idProduct`) ?? '')}`;
					chip = USB[id] ?? trim(readfile(`${u}/product`) ?? '');
				}
				else {
					const phy = replace(realpath(`/sys/class/net/${n}/phydev/driver`) ?? switch_phy(n, dev) ?? '', /^.*\//, '');
					chip = trim(replace(replace(phy, /\s*\(C45\)$/, ''),
						/\s+(\d+(\.\d+)?\s*(Gbps|GbE|Gb|Mbps)\s+)?(Gigabit\s+)?(Ethernet\s+)?PHY$/i, ''));
					/* "Generic PHY" and friends say nothing: the MAC's driver then */
					if (match(chip, /^Generic/i)) chip = null;
					else if (match(chip, /^RTL/)) chip = `Realtek ${chip}`;
				}
				/* how often the link went down since the router started (the
				   kernel's count: a loose cable or a fibre box restarting) */
				const dc = trim(readfile(`/sys/class/net/${n}/carrier_down_count`) ?? '');
				out[n] = { chip: chip || null, driver: drv || null, drops: length(dc) ? +dc : null };
			}
			return { ports: out };
		}
	},

	/* a radio's channels and what each may do, from the kernel, in the form of
	   rpcd's "iwinfo freqlist". That one keeps the flags of earlier calls: after
	   a 2.4 GHz list the first 13 channels of 5 GHz are "no_80mhz" and "no_160mhz"
	   too, until rpcd restarts. ok is false when the radio cannot be read. */
	freqlist: {
		args: { device: 'radio0' },
		call: function(req) {
			const dev = `${req.args?.device ?? ''}`;
			if (!match(dev, /^[A-Za-z0-9_]+$/)) return { ok: false, results: [] };
			const p = popen(`iwinfo nl80211 phyname ${dev} 2>/dev/null`, 'r');
			const phy = trim(p?.read('all') ?? '');
			p?.close();
			const out = [];
			try {
				const nl = require('nl80211'), C = nl.const;
				const w = filter(nl.request(C.NL80211_CMD_GET_WIPHY, C.NLM_F_DUMP, { split_wiphy_dump: true }) ?? [], (x) => x?.wiphy_name == phy)[0];
				if (!w) return { ok: false, results: [] };
				const now = map(filter(nl.request(C.NL80211_CMD_GET_INTERFACE, C.NLM_F_DUMP, {}) ?? [], (x) => x?.wiphy == w.wiphy), (x) => x.wiphy_freq);
				for (let b in w.wiphy_bands ?? [])
					for (let f in b?.freqs ?? []) {
						const m = f.freq;
						if (f.disabled || !m) continue;
						const flags = [];
						if (f.no_ir) push(flags, 'no_ir');
						if (f.no_ht40_minus) push(flags, 'no_ht40-');
						if (f.no_ht40_plus) push(flags, 'no_ht40+');
						if (f.no_80mhz) push(flags, 'no_80mhz');
						if (f.no_160mhz) push(flags, 'no_160mhz');
						push(out, { band: m < 3000 ? 2 : m < 5925 ? 5 : 6,
							channel: m == 2484 ? 14 : m == 5935 ? 2 : m < 3000 ? (m - 2407) / 5 : m < 5925 ? (m - 5000) / 5 : (m - 5950) / 5,
							mhz: m, restricted: !!f.no_ir && !f.radar, flags, active: index(now, m) >= 0 });
					}
			} catch (e) {
				return { ok: false, results: [] };
			}
			return { ok: length(out) > 0, results: out };
		}
	},

	/* each band's streams, from the radio itself: 4 on the Flint 2
	   (4x4), 2 on the Beryls */
	streams: {
		call: function() {
			const out = {};
			for (let n in lsdir('/sys/class/ieee80211') ?? []) {
				if (!match(n, /^phy[0-9]+$/)) continue;
				const f = popen(`iw phy ${n} info 2>/dev/null`, 'r');
				const t = f?.read('all') ?? '';
				f?.close();
				/* per band ("Band 1:" 2.4 GHz, "Band 2:" 5 GHz): the most streams its
				   MCS sets support ("4 streams: MCS 0-11"); the antenna mask will
				   not do, one radio of the Beryl 7 has both bands in it */
				for (let b in slice(split(t, /\n[ \t]*Band /), 1)) {
					const band = { '1': '2g', '2': '5g' }[substr(b, 0, 1)];
					if (!band) continue;
					for (let l in split(b, '\n')) {
						const m = match(l, /([1-8]) streams: MCS/);
						if (m && +m[1] > (out[band] ?? 0)) out[band] = +m[1];
					}
				}
			}
			return { bands: out };
		}
	},

	health: {
		call: function() {
			const wans = {};
			for (let l in split(trim(readfile('/etc/cortex/health.log') ?? ''), '\n')) {
				const f = split(l, ' ');
				if (length(f) < 3 || !match(f[1], /^[A-Za-z0-9_]+$/)) continue;
				/* f[3]: the SLA set that hour, [ [ name, ms | null ] ] */
				const det = f[3] ? map(split(f[3], ','), (x) => { const p = split(x, ':'); return [ replace(p[0], /_/g, ' '), p[1] == 'down' ? null : +p[1] ]; }) : null;
				push(wans[f[1]] ??= [], det ? [ +f[0], f[2] == 'down' ? null : +f[2], det ] : [ +f[0], f[2] == 'down' ? null : +f[2] ]);
			}
			/* when each connection went down (hotplug 65-cortex-down), and the
			   boot time: one down without a file has been down since boot */
			const down = {};
			for (let n in lsdir('/tmp/cortex/down') ?? []) {
				const t = +trim(readfile(`/tmp/cortex/down/${n}`) ?? '');
				if (t > 0 && match(n, /^[A-Za-z0-9_]+$/)) down[n] = t;
			}
			const up = +split(readfile('/proc/uptime') ?? '0', ' ')[0];
			return { wans, now: time(), down, boot: time() - int(up) };
		}
	},

	region: {
		call: function() {
			if (!access('/etc/init.d/banip')) return { installed: false };
			const c = cursor();
			c.load('banip');
			const g = c.get_all('banip', 'global') ?? {};
			const arr = (v) => type(v) == 'array' ? v : (v ? split(v, /\s+/) : []);
			const list = [];
			const f = open('/etc/banip/banip.countries', 'r');
			if (f) {
				for (let l = f.read('line'); length(l); l = f.read('line')) {
					const m = match(trim(l), /^([a-z][a-z])	[^	]*	(.+)$/);
					if (m) push(list, [ m[1], m[2] ]);
				}
				f.close();
			}
			/* the country sets as nftables has them (banIP's own status
			   script hangs for 30 s when rpcd runs it) */
			const st = popen('nft list sets inet banIP 2>/dev/null', 'r');
			const out = st ? st.read('all') : '';
			if (st) st.close();
			return {
				installed: true,
				on: g.ban_enabled == '1' && index(arr(g.ban_feed), 'country') >= 0,
				both: index(arr(g.ban_feedinout), 'country') >= 0,
				countries: arr(g.ban_country),
				list,
				active: index(out, 'set country.v4') >= 0 || index(out, 'set country.v6') >= 0,
			};
		}
	},

	region_set: {
		args: { on: false, countries: [], both: false },
		call: function(req) {
			if (!access('/etc/init.d/banip')) return { ok: false, error: 'banIP is not installed.' };
			const a = req.args;
			const cc = filter(type(a.countries) == 'array' ? a.countries : [], (x) => match(x, /^[a-z][a-z]$/));
			if (a.on && !length(cc)) return { ok: false, error: 'Pick at least one country.' };
			const c = cursor();
			c.load('banip');
			const arr = (v) => type(v) == 'array' ? v : (v ? split(v, /\s+/) : []);
			const feeds = filter(arr(c.get('banip', 'global', 'ban_feed')), (x) => x != 'country');
			if (a.on) push(feeds, 'country');
			if (length(feeds)) c.set('banip', 'global', 'ban_feed', feeds); else c.delete('banip', 'global', 'ban_feed');
			if (length(cc)) c.set('banip', 'global', 'ban_country', cc); else c.delete('banip', 'global', 'ban_country');
			const io = filter(arr(c.get('banip', 'global', 'ban_feedinout')), (x) => x != 'country');
			if (a.both) push(io, 'country');
			if (length(io)) c.set('banip', 'global', 'ban_feedinout', io); else c.delete('banip', 'global', 'ban_feedinout');
			/* banIP runs only for Region Blocking here: on with it, off without
			   it, unless other feeds were set up in LuCI */
			const run = a.on || length(feeds) > 0;
			c.set('banip', 'global', 'ban_enabled', run ? '1' : '0');
			c.commit('banip');
			/* the page starts or stops banIP through rpcd's "rc init": run
			   from here, its init script holds rpcd for 30 s */
			return { ok: true, run };
		}
	}
};

return { 'cortex.extra': methods };
