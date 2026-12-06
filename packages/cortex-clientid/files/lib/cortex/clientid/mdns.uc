// Turn a parsed mDNS response into identity facts: host names, addresses,
// DNS-SD service instances with the TXT keys that describe a device.
'use strict';

import { T_A, T_PTR, T_SRV, T_TXT, T_HINFO, T_ANY, key, reverse_addr, query } from 'cortex.clientid.dns';
import { clean } from 'cortex.clientid.wire';

// Service types that are browsed actively and kept when seen passively.
export const SERVICES = [
	'_airplay._tcp', '_raop._tcp', '_googlecast._tcp', '_companion-link._tcp',
	'_ipp._tcp', '_ipps._tcp', '_printer._tcp', '_pdl-datastream._tcp', '_scanner._tcp', '_uscan._tcp',
	'_hap._tcp', '_hap._udp', '_spotify-connect._tcp', '_sleep-proxy._udp', '_smb._tcp',
	'_device-info._tcp', '_workstation._tcp', '_ssh._tcp', '_sftp-ssh._tcp', '_rfb._tcp', '_adisk._tcp',
	'_afpovertcp._tcp', '_amzn-wplay._tcp', '_amzn-alexa._tcp', '_androidtvremote2._tcp',
	'_googlezone._tcp', '_sonos._tcp', '_hue._tcp', '_matter._tcp', '_matterc._udp', '_meshcop._udp',
	'_homekit._tcp', '_apple-mobdev2._tcp', '_rdlink._tcp', '_touch-able._tcp', '_airport._tcp',
	'_esphomelib._tcp', '_shelly._tcp', '_wled._tcp', '_nanoleafapi._tcp', '_elg._tcp', '_miio._udp',
	'_viziocast._tcp', '_nvstream._tcp', '_octoprint._tcp', '_home-assistant._tcp', '_plexmediasvr._tcp',
	'_rtsp._tcp', '_daap._tcp', '_dacp._tcp', '_xbox._tcp', '_psia._tcp', '_axis-video._tcp'
];

const SERVICE_SET = {};

for (let s in SERVICES)
	SERVICE_SET[s] = true;

// TXT keys worth keeping (lower case). Everything else is dropped to keep
// the per-client state small.
const TXT_KEYS = {
	model: true, md: true, fn: true, am: true, ty: true, ci: true, rpmd: true, product: true,
	usb_mfg: true, usb_mdl: true, osxvers: true, mf: true, manufacturer: true, vendor: true,
	ve: true, mn: true, srcvers: true
};

function txt_map(strs) {
	const out = {};

	for (let s in strs) {
		const i = index(s, '=');
		const k = lc(i < 0 ? s : substr(s, 0, i));

		if (TXT_KEYS[k] && i > 0) {
			const v = clean(substr(s, i + 1), 64);

			if (v)
				out[k] = v;
		}
	}

	return out;
}

// "_airplay._tcp.local" -> "_airplay._tcp"; null for non DNS-SD names.
function service_type(labels) {
	const n = length(labels);

	if (n < 3 || lc(labels[n - 1]) != 'local')
		return null;

	const proto = lc(labels[n - 2]);

	if ((proto != '_tcp' && proto != '_udp') || substr(labels[n - 3], 0, 1) != '_')
		return null;

	return lc(labels[n - 3]) + '.' + proto;
}

// Host label without ".local", or null.
export function host_label(labels) {
	if (length(labels) == 2 && lc(labels[1]) == 'local')
		return clean(labels[0], 63);

	return null;
};

// Facts from one message:
// {
//   hosts:    { "name.local": [ "a.b.c.d", ... ] },        A records
//   rev:      { "a.b.c.d": "name.local" },                reverse PTRs
//   services: { "<instance key>": { type, instance, target, port, txt } },
//   types:    [ "_x._tcp", ... ],                          DNS-SD enumeration
//   hinfo:    [ cpu, os ] or null
// }
export function extract(msg) {
	const f = { hosts: {}, rev: {}, services: {}, types: [], hinfo: null };

	if (!msg?.qr)
		return f;

	const svc = (labels) => {
		const t = service_type(slice(labels, 1));

		if (!t || length(labels) < 4)
			return null;

		const k = key(labels);

		f.services[k] ??= { type: t, instance: clean(labels[0], 63), labels: labels, target: null, port: null, txt: {} };

		return f.services[k];
	};

	for (let rr in msg.records) {
		const labels = rr.labels;
		const n = length(labels);

		if (rr.type == T_A) {
			const h = key(labels);

			if (n == 2 && lc(labels[1]) == 'local') {
				f.hosts[h] ??= [];

				if (index(f.hosts[h], rr.data) < 0)
					push(f.hosts[h], rr.data);
			}
		}
		else if (rr.type == T_PTR) {
			const addr = reverse_addr(labels);

			if (addr) {
				if (length(rr.data) == 2 && lc(rr.data[1]) == 'local')
					f.rev[addr] = key(rr.data);

				continue;
			}

			const owner = lc(join('.', labels));

			if (owner == '_services._dns-sd._udp.local') {
				const t = service_type(rr.data);

				if (t && index(f.types, t) < 0)
					push(f.types, t);

				continue;
			}

			// "_airplay._tcp.local PTR Instance._airplay._tcp.local"
			if (service_type(labels) && length(labels) == 3)
				svc(rr.data);
		}
		else if (rr.type == T_SRV) {
			const s = svc(labels);

			if (s) {
				s.target = key(rr.data.target);
				s.port = rr.data.port;
			}
		}
		else if (rr.type == T_TXT) {
			const s = svc(labels);

			if (s) {
				const t = txt_map(rr.data);

				for (let k in t)
					s.txt[k] = t[k];
			}
		}
		else if (rr.type == T_HINFO && length(rr.data) >= 2) {
			f.hinfo = [ clean(rr.data[0], 32), clean(rr.data[1], 32) ];
		}
	}

	return f;
};

export function wanted_service(t) {
	return !!SERVICE_SET[t];
};

// The browse query: service enumeration plus every interesting type. Split
// into packets of at most `per` questions.
export function browse_queries(id, per) {
	const qs = [ [ '_services._dns-sd._udp.local', T_PTR, false ] ];
	const out = [];

	for (let s in SERVICES)
		push(qs, [ s + '.local', T_PTR, false ]);

	per ??= 16;

	for (let i = 0; i < length(qs); i += per)
		push(out, query(id, slice(qs, i, i + per)));

	return out;
};

// Reverse lookups for addresses whose .local name is not known yet.
export function reverse_queries(id, addrs, per) {
	const out = [];

	per ??= 16;

	for (let i = 0; i < length(addrs); i += per) {
		const qs = map(slice(addrs, i, i + per), (a) => {
			const p = split(a, '.');

			return [ sprintf('%s.%s.%s.%s.in-addr.arpa', p[3], p[2], p[1], p[0]), T_PTR, false ];
		});

		push(out, query(id, qs));
	}

	return out;
};

// Ask for the SRV/TXT/A records of instances (label arrays) whose browse
// answer only carried the PTR.
export function resolve_query(id, instances) {
	const qs = map(slice(instances, 0, 16), (l) => [ l, T_ANY, false ]);

	return length(qs) ? query(id, qs) : null;
};
