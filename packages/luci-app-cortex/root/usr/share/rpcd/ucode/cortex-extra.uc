// rpcd ucode plugin: object "cortex.extra" for the NeoPhoenix settings pages.
//
//   mtu_probe { iface }  -> { ok, mtu, device, device_mtu, target } | { ok: false, error }
//       the largest packet that leaves through the connection unfragmented:
//       a binary search with "don't fragment" pings (iputils ping -M do) to
//       1.1.1.1, else 8.8.8.8, from the connection's own device
//   certs                -> { certs: [ { section, domain, server, exists,
//                             expires, issuer, web } ], log: [ lines ] }
//       the ACME certificates (/etc/config/acme, /etc/ssl/acme) and the last
//       lines acme.sh logged
//   acme_eab { email, kid, hmac } -> { ok, error }
//       registers the ACME account for Google Trust Services, which needs
//       an External Account Binding (Google Cloud: Public CA › EAB key)
//   acme_renew           -> { ok }   issue/renew now (/etc/init.d/acme renew)
//   upstream6 { action: status|install|remove, host, user, password }
//       -> { ok, kind, installed, allowed: [..], fingerprint, iaid, zone } | { ok: false, error }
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

import { readfile, writefile, popen, access, lsdir, chmod } from 'fs';
import { cursor } from 'uci';

const IFACE = /^[A-Za-z0-9_.-]{1,32}$/;
const DEV = /^[A-Za-z0-9_.@-]{1,32}$/;
const LEDS = { blue: 'blue:status', white: 'white:status' };

function sh(cmd) {
	const p = popen(`${cmd} 2>&1`, 'r');
	if (!p) return { code: -1, out: '' };
	const out = p.read('all') ?? '';
	return { code: p.close(), out };
}

const q = (s) => `'${replace(s, "'", "'\\''")}'`;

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

const methods = {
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
			const out = [];
			c.foreach('acme', 'cert', (s) => {
				const d = type(s.domains) == 'array' ? s.domains[0] : s.domains;
				if (!d) return;
				const f = `/etc/ssl/acme/${d}.fullchain.crt`;
				let expires = null, issuer = null;
				if (access(f)) {
					const r = sh(`openssl x509 -noout -enddate -issuer -in ${q(f)}`);
					const e = match(r.out, /notAfter=(.*)/), o = match(r.out, /O ?= ?([^,
]+)/);
					expires = e ? e[1] : null;
					issuer = o ? o[1] : null;
				}
				push(out, { section: s['.name'], domain: d, server: s.acme_server ?? 'letsencrypt', enabled: s.enabled != '0',
					exists: !!access(f), expires, issuer, web: s.cortex_web == '1' });
			});
			const log = filter(split(sh('logread -e acme 2>/dev/null | tail -n 6').out, '\n'), length);
			return { certs: out, log: map(log, (l) => replace(l, /CF_Token="[^"]*"/g, 'CF_Token="…"')) };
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
				allowed: filter(split(trim(r.allowed ?? ''), ' '), (x) => length(x) > 0)
			};
		}
	},

	acme_eab: {
		args: { email: '', kid: '', hmac: '' },
		call: function(req) {
			const a = req.args ?? {};
			if (!match(a.email ?? '', /^[^@\s'"]+@[^@\s'"]+\.[A-Za-z]{2,}$/)) return { ok: false, error: 'Enter a valid e-mail address.' };
			if (!match(a.kid ?? '', /^[A-Za-z0-9_-]{8,}$/) || !match(a.hmac ?? '', /^[A-Za-z0-9_=-]{16,}$/))
				return { ok: false, error: 'Enter the EAB key ID and HMAC key from Google Cloud.' };
			if (!access('/usr/lib/acme/client/acme.sh', 'x')) return { ok: false, error: 'acme.sh is not installed.' };
			const r = sh(`/usr/lib/acme/client/acme.sh --home /etc/acme --register-account --server google -m ${q(a.email)} --eab-kid ${q(a.kid)} --eab-hmac-key ${q(a.hmac)}`);
			return r.code == 0 ? { ok: true } : { ok: false, error: trim(substr(r.out, -300)) || 'Registration failed.' };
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
	}
};

return { 'cortex.extra': methods };
