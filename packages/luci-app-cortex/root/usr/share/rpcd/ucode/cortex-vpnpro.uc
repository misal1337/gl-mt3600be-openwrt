'use strict';

// rpcd ucode plugin: cortex.vpnpro, the NordVPN side of Settings > VPN.
// The tunnels themselves are plain WireGuard interfaces (proto wireguard,
// cortex_provider nord|proton) staged as UCI by the page; this only asks
// NordVPN's public API what the page needs:
//   nord_key { token }      -> { ok, key } | { error }
//        the account's NordLynx (WireGuard) private key, from an access
//        token made in the Nord Account. The token is handed to curl in a
//        0600 config file (not on its command line) and never stored.
//   nord_countries          -> { ok, countries: [ { id, name, code } ] }
//   nord_server { country } -> { ok, host, ip, key, load, city, country }
//        the recommended (least loaded) WireGuard server, in a country
//        (its id) or anywhere (0)
// Licensed to the public under the Apache License 2.0.

import { readfile, writefile, unlink, popen, chmod, stat } from 'fs';

const API = 'https://api.nordvpn.com/v1';
const CC = '/tmp/cortex-nord-countries.json';

function curl(args, auth) {
	let cfg = null;

	if (auth) {
		cfg = sprintf('/tmp/cortex-nord.%d', time());
		writefile(cfg, '');
		chmod(cfg, 0600);
		/* curl config syntax: a quoted string, \ and " escaped */
		writefile(cfg, sprintf('user = "token:%s"\n', replace(replace(auth, '\\', '\\\\'), '"', '\\"')));
	}

	const p = popen(`curl -sS -m 15 --retry 1 -H 'Accept: application/json'${cfg ? ` -K '${cfg}'` : ''} ${args} 2>&1`, 'r');
	const out = p ? (p.read('all') ?? '') : '';
	const code = p ? p.close() : -1;

	if (cfg) unlink(cfg);

	let j = null;
	try { j = json(out); } catch (e) {}

	return { code, out, j };
}

const err = (r, what) => ({ error: r.code ? sprintf('%s: %s', what, trim(r.out) || 'no answer') : what });

const methods = {
	nord_key: {
		args: { token: '' },
		call: function(req) {
			const t = trim(req.args?.token ?? '');

			if (!match(t, /^[A-Za-z0-9_-]{16,128}$/))
				return { error: 'This is not a NordVPN access token.' };

			const r = curl(`'${API}/users/services/credentials'`, t);
			const key = r.j?.nordlynx_private_key;

			if (type(key) == 'string' && match(key, /^[A-Za-z0-9+\/]{43}=$/))
				return { ok: true, key };

			if (r.j?.errors || match(r.out, /401|Unauthorized/i))
				return { error: 'NordVPN refused the token: it may be expired or revoked. Make a new one in the Nord Account.' };

			return err(r, 'NordVPN did not return a key');
		}
	},

	nord_countries: {
		call: function() {
			const st = stat(CC);

			if (st && time() - st.mtime < 86400) {
				const c = json(readfile(CC) ?? 'null');
				if (type(c) == 'array' && length(c)) return { ok: true, countries: c };
			}

			const r = curl(`'${API}/servers/countries'`);

			if (type(r.j) != 'array')
				return err(r, 'NordVPN\'s country list could not be loaded');

			const c = map(r.j, (x) => ({ id: x.id, name: x.name, code: x.code }));
			writefile(CC, sprintf('%J', c));

			return { ok: true, countries: c };
		}
	},

	nord_server: {
		args: { country: 0 },
		call: function(req) {
			const id = +(req.args?.country ?? 0);
			let q = 'filters%5Bservers_technologies%5D%5Bidentifier%5D=wireguard_udp&limit=1';

			if (id > 0) q += sprintf('&filters%%5Bcountry_id%%5D=%d', id);

			const r = curl(`'${API}/servers/recommendations?${q}'`);
			const s = type(r.j) == 'array' ? r.j[0] : null;

			if (!s)
				return r.code ? err(r, 'NordVPN could not be reached') : { error: 'NordVPN has no WireGuard server there now.' };

			let key = null;
			for (let t in s.technologies ?? [])
				if (t.identifier == 'wireguard_udp')
					for (let m in t.metadata ?? [])
						if (m.name == 'public_key') key = m.value;

			const loc = s.locations?.[0]?.country;

			if (!key || !s.station)
				return { error: 'NordVPN\'s answer had no WireGuard key for this server.' };

			return { ok: true, host: s.hostname, ip: s.station, key, load: s.load,
				city: loc?.city?.name, country: loc?.name, code: loc?.code };
		}
	}
};

return { 'cortex.vpnpro': methods };
