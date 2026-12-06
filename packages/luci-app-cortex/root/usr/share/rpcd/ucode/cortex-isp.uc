// rpcd ucode plugin: object "cortex.isp", the ISP of the Internet
// connection for the dashboard (name, and the AS number whose logo the
// browser loads from static.ui.com).
//
//   status                         -> { enabled, asn, name, country, time, error, pending }
//   set_settings { enabled: bool } -> { enabled }
//
// "ISP lookup" (uci cortex.ui.isp_lookup, on unless "0"): when the cached
// answer in /tmp/cortex/isp.json is missing, older than a day or belongs to
// another uplink (default gateway and device), status starts
// /usr/libexec/cortex-isp in the background (one at a time, at most one
// attempt per 10 minutes) and returns what it has; the dashboard asks again
// later. That asks Cloudflare once, from the router; see cortex-isp. Off:
// nothing is fetched and the cache is removed.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, stat, unlink, writefile, mkdir } from 'fs';
import { cursor } from 'uci';

const DIR = '/tmp/cortex', CACHE = `${DIR}/isp.json`, RUN = `${DIR}/isp.running`, TRY = `${DIR}/isp.attempt`;
const MAX_AGE = 86400, RETRY = 600;

function enabled() {
	const c = cursor();
	const v = c.get('cortex', 'ui', 'isp_lookup');

	return v == null || !(v == '0' || v == 'false' || v == 'off');
}

/* what the cached answer belongs to: the IPv4 default route's gateway and device */
function uplink_key() {
	for (let l in split(readfile('/proc/net/route') ?? '', '\n')) {
		const f = split(trim(l), /\s+/);

		if (length(f) > 3 && f[1] == '00000000' && f[7] == '00000000')
			return `${f[0]}/${f[2]}`;
	}

	return null;
}

function cached() {
	try { return json(readfile(CACHE) ?? 'null'); }
	catch (e) { return null; }
}

function running() {
	const s = stat(RUN);

	/* a helper that died leaves the marker; it gives up after 10 s anyway */
	return s != null && time() - s.mtime < 60;
}

const methods = {
	status: {
		call: function() {
			if (!enabled())
				return { enabled: false, asn: null, name: null, country: null, time: null, error: null, pending: false };

			const key = uplink_key(), c = cached();
			let pending = running();
			const stale = !c || c.key != key || time() - (c.time ?? 0) > MAX_AGE || (c.asn == null && time() - (c.time ?? 0) > RETRY);
			const tried = stat(TRY);

			if (key && stale && !pending && (!tried || time() - tried.mtime > RETRY)) {
				mkdir(DIR);
				writefile(TRY, '');
				writefile(RUN, '');
				system(`/usr/libexec/cortex-isp '${replace(key, /[^A-Za-z0-9._\/-]/g, '')}' >/dev/null 2>&1 &`);
				pending = true;
			}

			const ok = c && c.key == key;

			return { enabled: true, asn: ok ? c.asn : null, name: ok ? c.name : null, country: ok ? c.country : null,
				time: ok ? c.time : null, error: ok ? c.error : null, pending };
		}
	},

	set_settings: {
		args: { enabled: true },
		call: function(req) {
			const on = !!req.args?.enabled;
			const c = cursor();

			if (!c.get('cortex', 'ui'))
				c.set('cortex', 'ui', 'ui');
			c.set('cortex', 'ui', 'isp_lookup', on ? '1' : '0');
			c.commit('cortex');

			if (!on) {
				unlink(CACHE);
				unlink(TRY);
			}

			return { enabled: on };
		}
	}
};

return { 'cortex.isp': methods };
