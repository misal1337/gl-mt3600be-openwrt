// rpcd ucode plugin: object "cortex.zerotier" for Settings > VPN > ZeroTier.
//
//   status  -> { installed, enabled, network, lan, live, traffic }
//              live: what neophoenix-zerotier watch wrote last (nothing is
//              asked here: rpcd serves one request at a time)
//   join    { network, lan }   join a network, or another one
//   leave                      forget it; the router's ZeroTier ID stays
//   set     { enabled, lan }   only what is given
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, access } from 'fs';
import { cursor } from 'uci';

const INIT = '/etc/init.d/neophoenix-zerotier', NET = '/sys/class/net/ztnp0/statistics';

function save(o) {
	const d = '/tmp/neophoenix-zt-rpc';
	system([ 'mkdir', '-p', d ]);
	const c = cursor('/etc/config', d);
	c.load('neophoenix');
	c.set('neophoenix', 'zerotier', 'zerotier');
	for (let k, v in o) {
		if (v == null) c.delete('neophoenix', 'zerotier', k);
		else c.set('neophoenix', 'zerotier', k, v);
	}
	const ok = c.commit('neophoenix');
	system([ 'rm', '-rf', d ]);
	return ok ? { ok: true } : { ok: false, error: 'Could not save.' };
}

function follow(restart) {
	system(`( /usr/sbin/neophoenix-zerotier firewall; ${restart ? `${INIT} restart` : ':'} ) </dev/null >/dev/null 2>&1 &`);
}

const methods = {
	status: {
		call: function() {
			const c = cursor(), g = (k) => c.get('neophoenix', 'zerotier', k);
			const on = g('enabled') == '1';
			let live = null;
			try { live = json(readfile('/var/run/neophoenix/zerotier.json') ?? 'null'); } catch (e) {}
			return { installed: !!access('/usr/bin/zerotier-one'), enabled: on, network: g('network') ?? null, lan: g('lan') == '1',
				live: on ? live : null,
				traffic: access(NET) ? { rx: +trim(readfile(`${NET}/rx_bytes`) ?? '0'), tx: +trim(readfile(`${NET}/tx_bytes`) ?? '0') } : null };
		}
	},

	join: {
		args: { network: '', lan: false },
		call: function(req) {
			const n = lc(trim(req.args?.network ?? ''));
			if (!match(n, /^[0-9a-f]{16}$/)) return { ok: false, error: 'A Network ID has 16 characters: digits and the letters a to f.' };
			const r = save({ network: n, enabled: '1', lan: req.args?.lan ? '1' : '0', allowed: null });
			if (r.ok) follow(true);
			return r;
		}
	},

	leave: {
		call: function() {
			const r = save({ network: null, enabled: '0', allowed: null });
			if (r.ok) follow(true);
			return r;
		}
	},

	set: {
		args: { enabled: true, lan: true },
		call: function(req) {
			const o = {}, a = req.args ?? {};
			if (a.enabled != null) o.enabled = a.enabled ? '1' : '0';
			if (a.lan != null) o.lan = a.lan ? '1' : '0';
			if (o.enabled == '1' && !cursor().get('neophoenix', 'zerotier', 'network')) return { ok: false, error: 'Join a network first.' };
			const r = save(o);
			if (r.ok) follow(a.enabled != null);
			return r;
		}
	}
};

return { 'cortex.zerotier': methods };
