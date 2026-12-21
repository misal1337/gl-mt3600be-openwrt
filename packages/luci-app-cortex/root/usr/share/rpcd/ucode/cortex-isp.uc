// rpcd ucode plugin: object "cortex.isp", the ISP of the Internet
// connection for the dashboard (name, and the AS number whose logo the
// browser loads from static.ui.com).
//
//   status                         -> { enabled, iface, asn, name, country, time, error, pending,
//                                       wans: { iface: { asn, name, country, nat4, error } } }
//                                       (nat4: the IPv4 the Internet sees is not the WAN's own)
//   set_settings { enabled: bool } -> { enabled }
//   server { addr }                -> { addr, asn, name, org, country, pending }: the
//                                     network of a VPN server's address (the dashboard's
//                                     VPN button; cortex-isp server, in the background)
//   logo { asn }                  -> { asn, site, from, name, pending, error }: the website of a
//                                     provider without a logo at ui.com, and who has its icon
//                                     (google, ddg); site null: none, the name's letters are drawn
//   refresh { iface? }             -> { started, pending }: look the connection
//                                     (all of them without iface) up again at the
//                                     next status, without the retry wait; the
//                                     known name stays shown meanwhile
//
// "ISP lookup" (uci cortex.ui.isp_lookup, on unless "0"). Each connection's
// ISP is kept on its own (/tmp/cortex/isp.json, and every good answer also
// in /etc/cortex/isp-known.json, so names survive a restart). status:
//  - shows for every connection up now its last good answer (a failed or
//    running lookup never blanks a known name; a connection plugged in again
//    shows its name at once);
//  - starts /usr/libexec/cortex-isp in the background for the connections
//    that need it (no good answer, another device/gateway, older than a
//    day), one run at a time, retrying failures after 15 s, 30 s, 1, 2, then
//    every 5 minutes; an answer from before the time zone was kept
//    (1.1) is asked again once;
//  - runs /usr/libexec/cortex-tz (the automatic time zone) when a known
//    zone differs from the router's while the zone is automatic.
// Off: nothing is fetched and both files are removed.
//
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, stat, unlink, writefile, mkdir, popen } from 'fs';
import { cursor } from 'uci';

const DIR = '/tmp/cortex', CACHE = `${DIR}/isp.json`, RUN = `${DIR}/isp.running`, TRY = `${DIR}/isp.attempt`;
const KNOWN = '/etc/cortex/isp-known.json';
const SERVERS = `${DIR}/isp-servers.json`, SRUN = `${DIR}/isp-server.running`;
const LOGOS = `${DIR}/isp-logos.json`, LRUN = `${DIR}/isp-logo.running`;
const MAX_AGE = 86400, BACKOFF = [ 15, 30, 60, 120, 300 ];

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
/* a VPN's server as the kernel uses it now: another server is another
   connection, looked up anew ("" for a connection that is no VPN) */
const VPNS = { wireguard: 'wg', amneziawg: 'awg', openvpn: '/usr/sbin/neophoenix-ovpn' };
function vpn_server(iface, proto) {
	if (!(proto in VPNS) || !match(iface, /^[A-Za-z0-9_.-]{1,32}$/)) return '';
	const p = popen(`${VPNS[proto]} show '${iface}' endpoints 2>/dev/null`, 'r');
	const ep = match(p?.read('all') ?? '', /\t\[?([0-9a-fA-F:.]+)\]?:[0-9]+/)?.[1] ?? '';
	p?.close();
	return substr(replace(ep, /:/g, '-'), 0, 32);
}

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
			push(out, [ i.interface, i.l3_device ?? i.device ?? '', i.proto in VPNS ? vpn_server(i.interface, i.proto) : r.nexthop ?? '', +(r.metric ?? i.metric ?? 0), i.proto in VPNS ]);
	}

	/* a Tailscale exit node carries the traffic: its default route is in
	   Tailscale's own table 52, not netifd's. Looked up through tailscale0
	   (the dashboard's VPN button shows where the traffic leaves), listed
	   last so the headline stays the WAN's */
	const ts = popen('ip -4 route show table 52 default 2>/dev/null', 'r');
	const tsd = ts?.read('all') ?? '';
	ts?.close();
	const srt = sort(out, (a, b) => (a[3] - b[3]) || (a[0] < b[0] ? -1 : 1));
	if (match(tsd, /(^|\n)default dev tailscale0/)) {
		/* which exit node: another one is another connection, looked up anew */
		const pp = popen('tailscale debug prefs 2>/dev/null', 'r');
		let pr = null;
		try { pr = json(pp?.read('all') ?? 'null'); } catch (e) { pr = null; }
		pp?.close();
		push(srt, [ 'tailscale', 'tailscale0', match(pr?.ExitNodeID || pr?.ExitNodeIP || '', /^[A-Za-z0-9.]{1,32}$/)?.[0] ?? 'exit', 1e9, true ]);
	}

	return srt;
}

/* the router's zone, and whether it is automatic (cortex-tz: tz_auto "1",
   or not set while the zone is still the default UTC) */
function tz_zone() {
	let z = null;

	cursor().foreach('system', 'system', (s) => { if (z == null) z = s.zonename ?? 'UTC'; });

	return z ?? 'UTC';
}

function tz_auto() {
	const v = cursor().get('cortex', 'ui', 'tz_auto');

	return v == null ? tz_zone() == 'UTC' : v == '1';
}

const safe = (s) => replace(s ?? '', /[^A-Za-z0-9._@\/-]/g, '');

function cached() {
	try { return json(readfile(CACHE) ?? 'null'); }
	catch (e) { return null; }
}

function known() {
	try { return json(readfile(KNOWN) ?? 'null') ?? {}; }
	catch (e) { return {}; }
}

const good = (e) => e != null && +(e.asn ?? 0) > 0 && length(e.name ?? '') > 0;

function running() {
	const s = stat(RUN);

	/* a helper that died leaves the marker; three connections with their
	   fallbacks take well under two minutes */
	return s != null && time() - s.mtime < 120;
}

const methods = {
	status: {
		call: function() {
			if (!enabled())
				return { enabled: false, asn: null, name: null, country: null, time: null, error: null, pending: false };

			const ups = uplinks(), c = cached(), k = known(), now = time();
			const id = (u) => safe(`${u[0]}/${u[1]}/${u[2]}`);
			let pending = running();

			/* the connections that need a lookup: no good answer for this
			   device and gateway, or one older than a day */
			const need = filter(ups, (u) => {
				const e = c?.wans?.[u[0]];
				return !good(e) || e.id != id(u) || now - (e.time ?? 0) > MAX_AGE || !('timezone' in e) || !('nat4' in e) ||
					(u[4] && !e.addr);
			});
			const needKey = join('@', sort(map(need, id)));
			let tries = null;
			try { tries = json(readfile(TRY) ?? 'null'); } catch (e) { tries = null; }
			const same = tries?.key == needKey;
			/* after the n-th failed try for the same connections: 15 s, 30 s, 1, 2, 5 min */
			const n = same ? +(tries.n ?? 1) : 1;
			const wait = BACKOFF[n - 1 < length(BACKOFF) ? n - 1 : length(BACKOFF) - 1];

			if (length(need) && !pending && (!same || now - +(tries.t ?? 0) >= wait)) {
				mkdir(DIR);
				writefile(TRY, sprintf('%J', { key: needKey, n: same ? +(tries.n ?? 0) + 1 : 1, t: now }));
				writefile(RUN, '');
				system(`/usr/libexec/cortex-isp ${length(ups)} ${join(' ', map(need, (x) => `'${safe(x[0])}=${safe(x[1])}=${safe(x[2])}'`))} >/dev/null 2>&1 &`);
				pending = true;
			}

			/* every connection up: its good answer, else the last one remembered,
			   both only for the same device and gateway (a WAN moved from one
			   modem to another must not keep the old ISP while it is looked up) */
			const wans = {};
			for (let u in ups) {
				const e = c?.wans?.[u[0]], m = k[u[0]];
				const r = good(e) && e.id == id(u) ? e : good(m) && m.id == id(u) ? m : (e?.id == id(u) ? e : null);
				if (r) wans[u[0]] = { asn: r.asn ?? null, name: r.name ?? null, org: r.org ?? null, country: r.country ?? null,
					timezone: r.timezone ?? null, source: r.source ?? null, nat4: r.nat4 ?? null, error: good(r) ? null : (r.error ?? null),
					...(u[4] ? { addr: r.addr ?? null, addr6: r.addr6 ?? null } : {}) };
			}

			/* automatic time zone: a known zone that is not the router's (cortex-tz picks the non-VPN one) */
			if (!pending && tz_auto()) {
				const zone = tz_zone();

				if (length(filter(values(wans), (w) => w.timezone && w.timezone != zone)))
					system('/usr/libexec/cortex-tz >/dev/null 2>&1 &');
			}

			/* the headline is the ISP of the connection carrying traffic now (lowest metric) */
			const top = length(ups) ? wans[ups[0][0]] : null;

			return { enabled: true, iface: length(ups) ? ups[0][0] : null, asn: top?.asn ?? null, name: top?.name ?? null, country: top?.country ?? null,
				time: c?.time ?? null, error: top?.error ?? null, pending, wans };
		}
	},

	server: {
		args: { addr: 'addr' },
		call: function(req) {
			const a = req.args?.addr ?? '';

			if (!enabled())
				return { enabled: false, addr: a, asn: null, name: null, pending: false };
			if (!match(a, /^[0-9a-fA-F:.]{2,45}$/) || !(match(a, /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/) || index(a, ':') >= 0))
				return { addr: a, asn: null, name: null, pending: false, error: 'invalid address' };

			let all = null;
			try { all = json(readfile(SERVERS) ?? 'null'); } catch (e) { all = null; }
			const e = all?.[a], now = time();
			/* a good answer lasts a day, a failed one 5 minutes */
			const fresh = e != null && now - (e.time ?? 0) < (good(e) ? MAX_AGE : 300);
			const st = stat(SRUN);
			const busy = st != null && now - st.mtime < 60;

			if (!fresh && !busy) {
				mkdir(DIR);
				writefile(SRUN, '');
				system(`/usr/libexec/cortex-isp server '${a}' >/dev/null 2>&1 &`);
			}

			return { addr: a, asn: e?.asn ?? null, name: e?.name ?? null, org: e?.org ?? null, country: e?.country ?? null,
				error: e?.error ?? null, pending: !fresh };
		}
	},

	logo: {
		args: { asn: 0 },
		call: function(req) {
			const a = int(req.args?.asn ?? 0);

			if (!enabled() || !(a > 0 && a < 4294967295))
				return { asn: a, site: null, pending: false };

			let all = null;
			try { all = json(readfile(LOGOS) ?? 'null'); } catch (e) { all = null; }
			const e = all?.[`${a}`], st = stat(LRUN);
			/* an answer lasts a week, "none" a day, no answer a minute
			   (a site found before is still given meanwhile) */
			if (e != null && time() - (e.time ?? 0) < (e.error ? 60 : e.site ? 604800 : 86400))
				return { asn: a, site: e.site ?? null, from: e.from ?? null, name: e.name ?? null, pending: false, error: !!e.error && !e.site };
			if (st == null || time() - st.mtime >= 120) {
				mkdir(DIR);
				writefile(LRUN, '');
				system(`/usr/libexec/cortex-isp logo ${a} >/dev/null 2>&1 &`);
			}

			return { asn: a, site: null, pending: true };
		}
	},

	refresh: {
		args: { iface: 'iface' },
		call: function(req) {
			if (!enabled())
				return { started: false, pending: false };

			const want = req.args?.iface ? safe(req.args.iface) : null;
			const c = cached();

			/* an answer of time 0 is older than a day: status asks again */
			if (type(c?.wans) == 'object') {
				for (let k in c.wans)
					if (!want || k == want) c.wans[k].time = 0;
				writefile(CACHE, sprintf('%J', c));
			}
			unlink(TRY);

			return running() ? { started: false, pending: true } : { started: true, pending: false };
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
				unlink(KNOWN);
			}

			return { enabled: on };
		}
	}
};

return { 'cortex.isp': methods };
