// rpcd ucode plugin: object "cortex.tools" for the NeoPhoenix pages Multi-WAN,
// Parental Controls, Router Mode, File Sharing and Management (schedules,
// side switch). Settings are staged as UCI by the pages (/etc/config/
// neophoenix, pbr) and carried out by /usr/sbin/neophoenix-tools; this
// object reports live state and does the two things that cannot wait for
// Apply:
//
//   status            -> { switch: 'on'|'off'|null, leds_dark, blocked: [mac],
//                          dmz, mode: 'router'|'ap', ap_addr,
//                          drives: [ { dev, label, fs, mount, size, free } ],
//                          wan: { iface: 'online'|'offline'|... },
//                          have: { mwan3, pbr, ksmbd, minidlna, webdav, conntrack, switch, screen },
//                          share_user }
//   mode_set { mode } -> { ok, address } | { ok: false, error }
//       router <-> ap (Access Point). AP: the WAN port joins the LAN bridge,
//       the LAN takes its address from the router in front (DHCP) and stops
//       handing out addresses; 169.254.8.1 stays as a rescue address for a
//       PC plugged in directly. The router-mode settings are kept in
//       /etc/neophoenix/router/ and put back by mode_set router. Applied
//       2 s after the answer (the page loses this address).
//   zapret            -> { have, enabled, running, vpn: 'kind name' | '', strategy, find: Find What Works progress }
//   zapret_set { on, force } -> { ok } | { ok: false, vpn } | { ok: false, error }
//   zapret_find { hosts } -> { ok } | { ok: false, error }: Find What Works, in the background
//       Zapret Unblocking (/usr/sbin/neophoenix-zapret). Turning it on while
//       a VPN carries all traffic answers { ok: false, vpn } unless force:
//       with force that VPN is turned off first (Tailscale itself stays,
//       only its exit node is cleared)
//   share_user { user, password } -> { ok } | { ok: false, error }
//       the File Sharing account: Samba (ksmbd.adduser) and WebDAV (MD5
//       crypt in /etc/neophoenix/webdav.htpasswd); the password is not kept
//       anywhere else
//   sla { iface } -> { ok, servers: [ { name, ip, latency, loss, up } ], online_for }
//       SLA Monitor of one connection: Cloudflare 1.1.1.1 and Google 8.8.8.8,
//       pinged through it (mwan3 use)
//   root_password { old, new } -> { ok, blank } | { ok: false, error, wrong_old }
//       the administrator password (user root: this web interface and SSH,
//       one password for both). The old password is checked first against
//       /etc/shadow (blank when none is set); a blank new one removes the
//       password. Neither is stored or logged; a wrong old password waits
//       2 s before answering.
'use strict';

import { readfile, writefile, popen, access, lsdir, chmod, mkdir, stat } from 'fs';
import { cursor } from 'uci';

const q = (s) => `'${replace(s, "'", "'\\''")}'`;

function sh(cmd) {
	const p = popen(`${cmd} 2>/dev/null`, 'r');
	if (!p) return '';
	const out = p.read('all') ?? '';
	p.close();
	return out;
}

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const KEEP = '/etc/neophoenix/router';

function drives() {
	const out = [];
	/* nothing plugged in: no need to look into every partition */
	if (!length(filter(lsdir('/sys/block') ?? [], (n) => match(n, /^(sd|mmcblk|nvme)/)))) return out;
	const info = split(sh('block info'), '\n');
	/* the disk the firmware runs from (eMMC: Flint 2, Slate 7 Pro): its partitions
	   are the router's own, unless one was mounted under /mnt by hand */
	let sys = null;
	for (let l in info) {
		const m = match(l, /^\/dev\/(mmcblk[0-9]+|nvme[0-9]+n[0-9]+|sd[a-z]+)p?[0-9]*:.* MOUNT="\/(rom)?"/);
		if (m) sys = m[1];
	}
	for (let l in info) {
		const m = match(l, /^(\/dev\/(sd[a-z]+[0-9]*|mmcblk[0-9]+p[0-9]+|nvme[0-9]+n[0-9]+p[0-9]+)):(.*)$/);
		if (!m) continue;
		const kv = {};
		for (let a in match(m[3], /[A-Z_]+="[^"]*"/g) ?? []) {
			const x = match(a[0], /^([A-Z_]+)="(.*)"$/);
			if (x) kv[x[1]] = x[2];
		}
		if (!kv.TYPE || kv.TYPE == 'swap') continue;
		if (sys && match(substr(m[1], 5 + length(sys)), /^p?[0-9]*$/) && substr(m[1], 5, length(sys)) == sys && index(kv.MOUNT ?? '', '/mnt') != 0) continue;
		const d = { dev: m[1], label: kv.LABEL ?? null, fs: kv.TYPE, mount: kv.MOUNT ?? null, size: null, free: null };
		if (d.mount) {
			const df = split(trim(sh(`df -k ${q(d.mount)} | tail -n 1`)), /\s+/);
			if (length(df) >= 4) { d.size = +df[1] * 1024; d.free = +df[3] * 1024; }
		}
		push(out, d);
	}
	return out;
}

function wan_states() {
	const r = {};
	for (let n in (lsdir('/var/run/mwan3track') ?? [])) {
		if (!match(n, /^[A-Za-z0-9_.-]+$/)) continue;
		r[n] = trim(readfile(`/var/run/mwan3track/${n}/STATUS`) ?? '') || 'unknown';
	}
	return r;
}

function lan_addr() {
	try {
		const st = json(sh('ifstatus lan'));
		return st?.['ipv4-address']?.[0]?.address ?? null;
	} catch (e) { return null; }
}

/* the bridge device section named br-lan (or the LAN's device; br-lan.1 -> br-lan) */
function bridge(c) {
	const dev = replace(c.get('network', 'lan', 'device') ?? 'br-lan', /\.[0-9]+$/, '');
	let sid = null;
	c.foreach('network', 'device', (s) => { if (s.name == dev && s.type == 'bridge') sid = s['.name']; });
	return sid;
}

function to_ap(c) {
	const br = bridge(c);
	if (!br) return 'The LAN is not a bridge; this mode needs one.';
	const wdev = c.get('network', 'wan', 'device');

	mkdir('/etc/neophoenix'); mkdir(KEEP);
	for (let f in [ 'network', 'dhcp', 'firewall' ])
		writefile(`${KEEP}/${f}`, readfile(`/etc/config/${f}`) ?? '');

	/* the WAN port becomes a LAN port */
	if (wdev && !match(wdev, /^@/)) {
		let ports = c.get('network', br, 'ports') ?? [];
		if (type(ports) != 'array') ports = split(ports, /\s+/);
		if (index(ports, wdev) < 0) push(ports, wdev);
		c.set('network', br, 'ports', ports);
		/* a WAN's own MAC address (wan.js, portMac) is not for the LAN */
		const own = c.get('neophoenix', 'portmac', wdev);
		if (own) c.foreach('network', 'device', (s) => { if (s.name == wdev && s.macaddr == own) c.delete('network', s['.name'], 'macaddr'); });
	}
	for (let w in [ 'wan', 'wan6' ])
		if (c.get('network', w)) c.set('network', w, 'disabled', '1');

	/* the LAN: an address from the router in front, IPv4 and IPv6 */
	for (let o in [ 'ipaddr', 'netmask', 'ip6assign', 'gateway', 'dns', 'broadcast' ])
		c.delete('network', 'lan', o);
	c.set('network', 'lan', 'proto', 'dhcp');
	c.set('network', 'lan6', 'interface');
	c.set('network', 'lan6', 'proto', 'dhcpv6');
	c.set('network', 'lan6', 'device', '@lan');
	c.set('network', 'lan6', 'reqaddress', 'try');
	c.set('network', 'lan6', 'reqprefix', 'no');
	c.set('network', 'lan_rescue', 'interface');
	c.set('network', 'lan_rescue', 'proto', 'static');
	c.set('network', 'lan_rescue', 'device', c.get('network', 'lan', 'device') ?? 'br-lan');
	c.set('network', 'lan_rescue', 'ipaddr', '169.254.8.1/16');

	/* no DHCP or router adverts of our own: the router in front does that */
	if (c.get('dhcp', 'lan')) {
		c.set('dhcp', 'lan', 'ignore', '1');
		c.set('dhcp', 'lan', 'dhcpv4', 'disabled');
		c.set('dhcp', 'lan', 'dhcpv6', 'disabled');
		c.set('dhcp', 'lan', 'ra', 'disabled');
		c.set('dhcp', 'lan', 'ndp', 'disabled');
	}

	c.foreach('firewall', 'zone', (z) => {
		if (z.name != 'lan') return;
		let nets = z.network ?? [];
		if (type(nets) != 'array') nets = split(nets, /\s+/);
		for (let n in [ 'lan6', 'lan_rescue' ]) if (index(nets, n) < 0) push(nets, n);
		c.set('firewall', z['.name'], 'network', nets);
	});
	return null;
}

function to_router() {
	if (!access(`${KEEP}/network`))
		return 'The router-mode settings were not found (/etc/neophoenix/router).';
	for (let f in [ 'network', 'dhcp', 'firewall' ]) {
		const s = readfile(`${KEEP}/${f}`);
		if (length(s)) writefile(`/etc/config/${f}`, s);
	}
	system(`rm -rf ${KEEP}`);
	/* kept before an update: what that update changed in the firewall */
	system('[ ! -f /rom/etc/uci-defaults/93_neophoenix-blocks ] || sh /rom/etc/uci-defaults/93_neophoenix-blocks >/dev/null 2>&1');
	return null;
}

/* whether this dnsmasq can fill nftables sets: asked once */
let nftset = null;

const methods = {
	status: {
		call: function() {
			const st = {};
			for (let l in split(sh('/usr/sbin/neophoenix-tools status'), '\n')) {
				const m = match(l, /^([a-z_]+)=(.*)$/);
				if (m) st[m[1]] = trim(m[2]);
			}
			const c = cursor();
			c.load('neophoenix');
			c.load('network');
			const ap = c.get('neophoenix', 'mode', 'mode') == 'ap';
			return {
				switch: st.switch in [ 'on', 'off' ] ? st.switch : null,
				leds_dark: st.leds_dark == '1',
				blocked: filter(split(st.blocked ?? '', ' '), (x) => match(x, MAC)),
				dmz: st.dmz == '1',
				mode: ap ? 'ap' : 'router',
				ap_addr: ap ? lan_addr() : null,
				drives: drives(),
				wan: wan_states(),
				share_user: c.get('neophoenix', 'share', 'user') ?? null,
				have: {
					mwan3: !!access('/etc/init.d/mwan3'),
					pbr: !!access('/etc/init.d/pbr'),
					ksmbd: !!access('/etc/init.d/ksmbd'),
					minidlna: !!access('/etc/init.d/minidlna'),
					webdav: !!access('/usr/sbin/lighttpd') && !!access('/etc/init.d/neophoenix-webdav'),
					conntrack: !!access('/usr/sbin/conntrack'),
					switch: !!access('/etc/rc.button/BTN_0') && !!access('/sys/firmware/devicetree/base/gpio-keys/button-mode'),
					screen: !!access('/etc/config/glinet_panel'),
					nftset: (nftset ??= index(sh('dnsmasq --version'), ' nftset') >= 0)
				}
			};
		}
	},

	mode_set: {
		args: { mode: '' },
		call: function(req) {
			const mode = req.args?.mode ?? '';
			if (!(mode in [ 'router', 'ap' ])) return { ok: false, error: 'Unknown mode.' };
			const c = cursor();
			c.load('neophoenix');
			const cur = c.get('neophoenix', 'mode', 'mode') == 'ap' ? 'ap' : 'router';
			if (cur == mode) return { ok: true };

			c.load('network'); c.load('dhcp'); c.load('firewall');
			const err = mode == 'ap' ? to_ap(c) : to_router();
			if (err) return { ok: false, error: err };
			if (mode == 'ap') { c.commit('network'); c.commit('dhcp'); c.commit('firewall'); }

			c.set('neophoenix', 'mode', 'mode');
			c.set('neophoenix', 'mode', 'mode', mode);
			c.commit('neophoenix');

			system('(sleep 2; /etc/init.d/network restart; sleep 3; /etc/init.d/firewall reload; /etc/init.d/dnsmasq restart; /etc/init.d/odhcpd restart) >/dev/null 2>&1 &');
			return { ok: true, address: mode == 'ap' ? '169.254.8.1' : null };
		}
	},

	zapret: {
		call: function() {
			if (!access('/usr/bin/nfqws') || !access('/usr/sbin/neophoenix-zapret')) return { have: false };
			const st = json(sh('/usr/sbin/neophoenix-zapret status') || '{}') ?? {};
			const f = json(sh('/usr/sbin/neophoenix-zapret findstatus') || '{}') ?? {};
			return { have: true, enabled: !!st.enabled, running: !!st.running, vpn: trim(st.vpn ?? ''), strategy: st.strategy ?? '',
				test: filter(split(st.test ?? '', ' '), length), find: f };
		}
	},

	/* Find What Works: tries the strategies in the background (about a
	   minute or two); progress and results come back in zapret.find */
	zapret_find: {
		args: { hosts: [] },
		call: function(req) {
			if (!access('/usr/bin/nfqws')) return { ok: false, error: 'Zapret is not installed.' };
			/* the test sites: up to 5 names, kept for the next test */
			const hosts = filter(req.args?.hosts ?? [], (h) => type(h) == 'string' && match(h, /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/) && length(h) <= 253);
			if (length(req.args?.hosts ?? []) && length(hosts) != length(req.args.hosts))
				return { ok: false, error: 'Enter site names such as example.com.' };
			if (length(hosts) > 5) return { ok: false, error: 'Enter up to 5 sites.' };
			if (!length(hosts) && !length(trim(sh("uci -q get neophoenix.zapret.test"))))
				return { ok: false, error: 'Enter a site your provider blocks, such as example.com.' };
			if (length(hosts)) {
				const c = cursor();
				c.load('neophoenix');
				if (!c.get('neophoenix', 'zapret')) c.set('neophoenix', 'zapret', 'zapret');
				c.set('neophoenix', 'zapret', 'test', hosts);
				c.commit('neophoenix');
			}
			if (trim(sh('/usr/sbin/neophoenix-zapret vpn')))
				return { ok: false, error: 'A VPN carries all traffic now; turn it off to test.' };
			system('/usr/sbin/neophoenix-zapret find >/dev/null 2>&1 &');
			return { ok: true };
		}
	},

	zapret_set: {
		args: { on: false, force: false },
		call: function(req) {
			if (!access('/usr/bin/nfqws')) return { ok: false, error: 'Zapret is not installed.' };
			const on = !!req.args?.on;
			if (on) {
				const vpn = trim(sh('/usr/sbin/neophoenix-zapret vpn'));
				if (vpn && !req.args?.force) return { ok: false, vpn };
				if (vpn) sh('/usr/sbin/neophoenix-zapret vpnoff');
			}
			const c = cursor();
			c.load('neophoenix');
			if (!c.get('neophoenix', 'zapret')) c.set('neophoenix', 'zapret', 'zapret');
			c.set('neophoenix', 'zapret', 'enabled', on ? '1' : '0');
			c.commit('neophoenix');
			sh(`/etc/init.d/neophoenix-zapret ${on ? 'enable' : 'disable'}; /etc/init.d/neophoenix-zapret restart`);
			return { ok: true };
		}
	},

	share_user: {
		args: { user: '', password: '' },
		call: function(req) {
			const u = req.args?.user ?? '', p = req.args?.password ?? '';
			if (!match(u, /^[a-z_][a-z0-9_-]{0,31}$/)) return { ok: false, error: 'Use lower-case letters, digits, - and _ for the user name.' };
			if (length(p) < 8 || length(p) > 128 || index(p, '\n') >= 0) return { ok: false, error: 'Use a password of 8 to 128 characters.' };

			if (access('/usr/sbin/ksmbd.adduser')) {
				const f = '/var/run/np-share.pw';
				writefile(f, ''); chmod(f, 0o600); writefile(f, p);
				system(`ksmbd.adduser -d ${q(u)} >/dev/null 2>&1; ksmbd.adduser -a ${q(u)} -p "$(cat ${f})" >/dev/null 2>&1; rm -f ${f}`);
			}
			mkdir('/etc/neophoenix');
			const f = '/var/run/np-share.pw';
			writefile(f, ''); chmod(f, 0o600); writefile(f, p);
			const hash = trim(sh(`uhttpd -m "$(cat ${f})"; rm -f ${f}`));
			if (!match(hash, /^\$1\$/)) return { ok: false, error: 'The password could not be stored.' };
			const pw = '/etc/neophoenix/webdav.htpasswd';
			writefile(pw, ''); chmod(pw, 0o600);
			writefile(pw, `${u}:${hash}\n`);

			const c = cursor();
			c.load('neophoenix');
			if (!c.get('neophoenix', 'share')) c.set('neophoenix', 'share', 'share');
			c.set('neophoenix', 'share', 'user', u);
			c.commit('neophoenix');
			/* the services pick up the account */
			system('rm -f /var/run/neophoenix/share.sig; /usr/sbin/neophoenix-tools apply >/dev/null 2>&1 &');
			return { ok: true };
		}
	},

	root_password: {
		args: { old: '', new: '' },
		call: function(req) {
			const o = req.args?.old ?? '', n = req.args?.new ?? '';
			const bad = (p) => type(p) != 'string' || length(p) > 128 || match(p, /[\n\r]/) || index(p, "\u0000") >= 0;

			if (bad(o) || bad(n))
				return { ok: false, error: 'Use a password of at most 128 characters, on one line.' };

			/* the current hash: '' = no password */
			let h = null;
			for (let l in split(readfile('/etc/shadow') ?? '', '\n')) {
				const f = split(l, ':');
				if (f[0] == 'root') { h = f[1] ?? ''; break; }
			}
			if (h == null)
				return { ok: false, error: 'The root account was not found.' };

			/* the old password, hashed with the same salt (openssl passwd) */
			let right = false;
			if (h == '')
				right = (o == '');
			else {
				const m = match(h, /^\$([156])\$([^$]{1,16})\$/);
				if (m && o != '') {
					const t = '/var/run/np-rootpw.old';
					writefile(t, ''); chmod(t, 0o600); writefile(t, o);
					right = trim(sh(`openssl passwd -${m[1]} -salt ${q(m[2])} -stdin < ${t}; rm -f ${t}`)) == h;
				}
			}
			if (!right) {
				sleep(2000);
				return { ok: false, wrong_old: true, error: 'The current password is not right.' };
			}

			if (n == '')
				return system('passwd -d root >/dev/null 2>&1') == 0 ? { ok: true, blank: true } : { ok: false, error: 'The password could not be removed.' };

			/* busybox passwd reads each line in one go: the second after a pause (as LuCI does) */
			const t = '/var/run/np-rootpw.new';
			writefile(t, ''); chmod(t, 0o600); writefile(t, `${n}\n`);
			const rc = system(`(cat ${t}; sleep 1; cat ${t}) | passwd root >/dev/null 2>&1; r=$?; rm -f ${t}; exit $r`);

			return rc == 0 ? { ok: true, blank: false } : { ok: false, error: 'The password could not be set.' };
		}
	},

	/* SLA Monitor of one Internet connection: Cloudflare (1.1.1.1) and Google
	   (8.8.8.8), three pings each (-A: the next as soon as a reply is in, about 0.1 s in all)
	   through that connection (mwan3 use binds
	   them to it, so each WAN is measured on its own), both at once */
	sla: {
		args: { iface: '' },
		call: function(req) {
			const i = req.args?.iface ?? '';
			if (!match(i, /^[A-Za-z0-9_.-]{1,32}$/)) return { ok: false, error: 'Unknown connection.' };
			const via = access('/usr/sbin/mwan3') && length(trim(sh(`uci -q get mwan3.${q(i)}`))) ? `/usr/sbin/mwan3 use ${q(i)} ` : '';
			const tmp = `/var/run/np-sla.${replace(i, /[^A-Za-z0-9_]/g, '_')}`;
			const SRV = [ [ 'Cloudflare', '1.1.1.1' ], [ 'Google', '8.8.8.8' ] ];

			sh(join(' & ', map(SRV, (s, n) => `${via}ping -A -q -c 3 -W 1 -w 2 ${s[1]} > ${tmp}.${n} 2>/dev/null`)) + '; wait');

			const out = map(SRV, (s, n) => {
				const t = readfile(`${tmp}.${n}`) ?? '';
				system(`rm -f ${tmp}.${n}`);
				const m = match(t, /([0-9]+) packets transmitted, ([0-9]+) (packets )?received/);
				const r = match(t, /= [0-9.]+\/([0-9.]+)\//);
				const sent = +(m?.[1] ?? 0), got = +(m?.[2] ?? 0);
				return { name: s[0], ip: s[1], latency: r ? +r[1] : null, loss: sent ? int((sent - got) * 100 / sent + 0.5) : null, up: got > 0 };
			});
			/* how long the connection has been online, as Multi-WAN sees it */
			const on = +(trim(readfile(`/var/run/mwan3track/${i}/ONLINE`) ?? '0'));
			const now = +(split(readfile('/proc/uptime') ?? '0', '.')[0]);
			return { ok: true, servers: out, online_for: on > 0 && now >= on ? now - on : null };
		}
	}
};

return { 'cortex.tools': methods };
