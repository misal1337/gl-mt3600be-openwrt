// rpcd ucode plugin: object "cortex.isp", the ISP of the Internet
// connection for the dashboard (name, and the AS number whose logo the
// browser loads from static.ui.com).
//
//   status                         -> { enabled, asn, name, country, time, error, pending,
//                                       wans: { iface: { asn, name, country, error } } }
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

import { readfile, stat, unlink, writefile, mkdir, popen } from 'fs';
import { cursor } from 'uci';

const DIR = '/tmp/cortex', CACHE = `${DIR}/isp.json`, RUN = `${DIR}/isp.running`, TRY = `${DIR}/isp.attempt`;
const MAX_AGE = 86400, RETRY = 600;

function enabled() {
	const c = cursor();
	const v = c.get('cortex', 'ui', 'isp_lookup');

	return v == null || !(v == '0' || v == 'false' || v == 'off');
}

/*
 * The Internet connections up now: interfaces with an IPv4 address and an
 * IPv4 default route, as [ iface, device, gateway, metric ], the one with
 * the lowest-metric default route (it carries the traffic) first.
 */
function uplinks() {
	const p = popen('ubus call network.interface dump 2>/dev/null', 'r');
	let d = null;

	try { d = json(p?.read('all') ?? 'null'); } catch (e) { d = null; }
	p?.close();

	const out = [];
	for (let i in d?.interface ?? []) {
		if (!i.up || !length(i['ipv4-address'] ?? []))
			continue;
		const r = filter(i.route ?? [], (x) => x.target == '0.0.0.0' && x.mask == 0)[0];
		if (r)
			/* a route without its own metric (ubus leaves 0 out) has the interface's */
			push(out, [ i.interface, i.l3_device ?? i.device ?? '', r.nexthop ?? '', +(r.metric ?? i.metric ?? 0) ]);
	}

	return sort(out, (a, b) => (a[3] - b[3]) || (a[0] < b[0] ? -1 : 1));
}

/* what the cached answer belongs to: every connection's interface, device and gateway */
function uplink_key(l) {
	return length(l) ? join(' ', map(l, (x) => `${x[0]}/${x[1]}/${x[2]}`)) : null;
}

const safe = (s) => replace(s ?? '', /[^A-Za-z0-9._@\/-]/g, '');
const uplinks_key_safe = (l) => length(l) ? safe(uplink_key(l)) : null;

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

			/* the helper gets (and stores) the key through safe(), which drops the
			   spaces: compare it the same way, or two connections never match */
			const ups = uplinks(), key = uplinks_key_safe(ups), c = cached();
			let pending = running();
			const stale = !c || c.key != key || time() - (c.time ?? 0) > MAX_AGE || (c.asn == null && time() - (c.time ?? 0) > RETRY);
			const tried = stat(TRY);

			if (key && stale && !pending && (!tried || time() - tried.mtime > RETRY)) {
				mkdir(DIR);
				writefile(TRY, '');
				writefile(RUN, '');
				system(`/usr/libexec/cortex-isp '${key}' ${join(' ', map(ups, (x) => `'${safe(x[0])}=${safe(x[1])}'`))} >/dev/null 2>&1 &`);
				pending = true;
			}

			const ok = c && c.key == key;

			return { enabled: true, asn: ok ? c.asn : null, name: ok ? c.name : null, country: ok ? c.country : null,
				time: ok ? c.time : null, error: ok ? c.error : null, pending,
				/* per connection (UniFi shows each WAN's ISP): { iface: { asn, name, country, error } } */
				wans: ok ? (c.wans ?? {}) : {} };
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
