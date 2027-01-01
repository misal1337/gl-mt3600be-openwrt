// rpcd ucode plugin: object "cortex.tailscale" for the Cortex VPN page.
//
//   status   -> { installed, version, latest, running, enabled, job, api_key,
//                 backend: <tailscale status --json, trimmed>, prefs }
//   check    -> { installed, latest }          asks pkgs.tailscale.com
//   job      { action: install|remove }         background installer
//   login    { authkey?, hostname? }            "Bind": the page polls status
//                                               for AuthURL / Running
//   logout                                      "Unbind"
//   connect  { up: bool }                       tailscale up / down
//   exit     { node, on }                       the exit node (a device's ID) and its
//                                               Route All switch; the choice is kept
//                                               while off (status.exit_node)
//   set      { advertise_exit_node,
//              advertise_routes: [], accept_routes, accept_dns, hostname,
//              shields_up, ssh, auto_update }   tailscale set (only the
//                                               keys given)
//   set_ip   { ipv4 }                           Tailscale API (needs the key)
//   api_key  { key }                            stored in UCI, never returned
//   service  { enabled }
//   via_wan  { on }                             NeoPhoenix: Tailscale always via
//                                               the WAN while a VPN carries all
//                                               traffic (neophoenix.tailscale.via_wan;
//                                               status.via_wan: null without it)
//   keep     { on }                             keep the login through factory
//                                               resets and flashes (a copy in
//                                               the "log" flash partition)
//   netcheck { fresh } -> { udp, ipv4, ipv6, captive, public_v4, public_v6,
//                 home: { code, name, ms }, time,
//                 relays: [ { id, code, name, ms, v4, v6 } ] (fastest 4) }
//                 tailscale netcheck (~5 s) + the DERP map (cached a day);
//                 the last result is kept 10 min unless fresh is true
//   check    the newest version on pkgs.tailscale.com
//   netcheck and check measure in the background and answer { busy: true }
//   until they are done (ask again without fresh): waiting here would stop
//   rpcd, and with it every page of the web interface, for that long
'use strict';

import { readfile, writefile, popen, access, unlink, stat } from 'fs';
import { cursor } from 'uci';

const TS = '/usr/sbin/tailscale';
const INST = '/usr/libexec/cortex-tailscale';
const JOB = '/var/run/cortex-tailscale.job';
const LATEST = '/var/run/cortex-tailscale.latest';
const LOGIN_LOG = '/var/run/cortex-tailscale.login';
const NETCHECK = '/var/run/cortex-tailscale.netcheck';
const NETRAW = '/var/run/cortex-tailscale.netraw';
const CHECKRAW = '/var/run/cortex-tailscale.checkraw';
const IP4 = /^(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])){3}$/;
const CIDR = /^[0-9a-fA-F:.]+\/[0-9]{1,3}$/;
const HOST = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function q(s) { return "'" + replace(`${s}`, "'", "'\\''") + "'"; }

function sh(cmd) {
	const p = popen(`${cmd} 2>&1`, 'r');
	if (!p) return { code: -1, out: '' };
	const out = p.read('all') ?? '';
	const code = p.close();
	return { code, out };
}

function bg(cmd) {
	/* detached: rpcd must not wait for it */
	system(`( ${cmd} ) </dev/null >/dev/null 2>&1 &`);
}

function kv(path) {
	const o = {};
	for (let l in split(readfile(path) ?? '', '\n')) {
		const m = match(l, /^([a-z]+)=(.*)$/);
		if (m) o[m[1]] = m[1] == 'time' ? +m[2] : m[2];
	}
	return length(o) ? o : null;
}

function version() {
	if (!access(TS)) return null;
	return trim(split(sh(`${TS} version`).out, '\n')[0]) || null;
}

function running() {
	return !!length(trim(sh('pidof tailscaled').out));
}

/* name: the machine name the admin console shows (the first label of the
   MagicDNS name); host: the OS hostname, which iOS always gives as
   "localhost" */
function peer(p) {
	return p ? {
		id: p.ID, name: split(rtrim(p.DNSName ?? '', '.'), '.')[0] || p.HostName, host: p.HostName,
		dns: rtrim(p.DNSName ?? '', '.'), ips: p.TailscaleIPs ?? [],
		os: p.OS, online: !!p.Online, exit_node: !!p.ExitNode, exit_node_option: !!p.ExitNodeOption,
		/* (Mullvad's exit nodes say where they are) */
		country: p.Location?.CountryCode || null,
		last_seen: p.LastSeen, rx: p.RxBytes, tx: p.TxBytes, relay: p.Relay, direct: p.CurAddr || null
	} : null;
}

function backend() {
	const r = sh(`${TS} status --json`);
	let j;
	try { j = json(r.out); } catch (e) { return { error: trim(r.out) || 'tailscaled is not running' }; }

	const peers = [];
	for (let k, p in j.Peer ?? {}) push(peers, peer(p));

	/* the login link: tailscaled's, else the one `tailscale login` printed */
	const log = trim(readfile(LOGIN_LOG) ?? '') || null;
	const m = log ? match(log, /https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+/) : null;

	return {
		state: j.BackendState, auth_url: j.AuthURL || (j.BackendState != 'Running' && m ? m[0] : null), self: peer(j.Self),
		tailnet: j.CurrentTailnet?.Name ?? null, magic_dns: j.CurrentTailnet?.MagicDNSSuffix ?? null,
		health: j.Health ?? [], peers: sort(peers, (a, b) => a.name > b.name ? 1 : -1),
		login_log: log
	};
}

function prefs() {
	const r = sh(`${TS} debug prefs`);
	let p;
	try { p = json(r.out); } catch (e) { return null; }

	return {
		want_running: !!p.WantRunning, hostname: p.Hostname || '', exit_node_id: p.ExitNodeID || '',
		exit_node_ip: p.ExitNodeIP || '',
		advertise_routes: filter(p.AdvertiseRoutes ?? [], (r) => r != '0.0.0.0/0' && r != '::/0'),
		advertise_exit_node: length(filter(p.AdvertiseRoutes ?? [], (r) => r == '0.0.0.0/0')) > 0,
		accept_routes: !!p.RouteAll, accept_dns: !!p.CorpDNS, shields_up: !!p.ShieldsUp, ssh: !!p.RunSSH,
		auto_update: !!p.AutoUpdate?.Apply
	};
}

const B = (v) => v ? 'true' : 'false';

const KEEP = '/usr/libexec/cortex-tailscale-keep';

/* "saved <time>" | "none" | "unsupported" -> { saved, time } | null */
const KEEP_JOB = '/tmp/cortex-tailscale-keep.job';

function keep_state() {
	const p = popen(`${KEEP} status 2>/dev/null`);
	const o = trim(p?.read('all') ?? '');
	p?.close();
	if (o == 'unsupported' || !length(o)) return null;
	const m = match(o, /^saved ?([0-9]*)/);
	return { saved: !!m, time: m && length(m[1]) ? +m[1] : null };
}

const DERPMAP = '/tmp/cortex-tailscale.derpmap';

/* relay (DERP) region names, from tailscaled's own map; kept a day in RAM */
function derp_regions() {
	let t = null;
	try { t = json(readfile(DERPMAP) ?? ''); } catch (e) {}
	if (!t || time() - (t.time ?? 0) > 86400) {
		let m = null;
		try { m = json(sh(`${TS} debug derp-map`).out); } catch (e) {}
		if (m?.Regions) {
			t = { time: time(), regions: {} };
			for (let id, r in m.Regions)
				t.regions[id] = { code: r.RegionCode, name: r.RegionName };
			writefile(DERPMAP, sprintf('%J', t));
		}
	}
	return t?.regions ?? {};
}

/* a slow command in the background, its output in OUT when it is done.
 * poll(): { busy } while it runs, { out } once when it is done, null when
 * there is none (or it died: older than its time limit) */
function slow_start(out, limit, cmd) {
	unlink(out);
	writefile(`${out}.tmp`, '');
	/* (the router's busybox has no timeout) */
	bg(`${cmd} >${out}.tmp 2>&1 & p=$!; (sleep ${limit}; kill $p) >/dev/null 2>&1 & k=$!; wait $p; kill $k; mv ${out}.tmp ${out}`);
	return { busy: true };
}

function slow_poll(out, limit) {
	const o = stat(out), t = stat(`${out}.tmp`);
	if (o) {
		const r = readfile(out) ?? '';
		unlink(out);
		/* left over from a page that was closed: too old to count */
		if (time() - o.mtime < 60) return { out: r };
	}
	else if (t && time() - t.mtime < limit + 10) return { busy: true };
	return null;
}

const ms = (ns) => ns ? int(ns / 100000 + 0.5) / 10 : null;

const methods = {
	netcheck: {
		args: { fresh: false },
		call: function(req) {
			if (!access(TS) || !running()) return { error: 'tailscaled is not running' };

			const p = slow_poll(NETRAW, 30);
			if (p?.busy) return p;

			/* the last result, if under 10 minutes old: the box fills in at once */
			if (!p && !req.args?.fresh) {
				let c = null;
				try { c = json(readfile(NETCHECK) ?? ''); } catch (e) {}
				if (c?.time && time() - c.time < 600) return c;
			}

			if (!p) return slow_start(NETRAW, 30, `${TS} netcheck --format=json`);

			const r = p;
			let j = null;
			/* a warning line comes before the JSON */
			const at = index(r.out, '{');
			try { j = at >= 0 ? json(substr(r.out, at)) : null; } catch (e) {}
			if (!j) return { error: trim(r.out) || 'netcheck failed' };

			const names = derp_regions(), relays = [];
			for (let id, ns in j.RegionLatency ?? {})
				push(relays, { id: +id, code: names[id]?.code ?? id, name: names[id]?.name ?? id, ms: ms(ns),
					v4: ms(j.RegionV4Latency?.[id]), v6: ms(j.RegionV6Latency?.[id]) });
			sort(relays, (a, b) => a.ms - b.ms);

			const pref = j.PreferredDERP ? `${j.PreferredDERP}` : null;
			const out = {
				udp: !!j.UDP, ipv4: !!j.IPv4, ipv6: !!j.IPv6, captive: j.CaptivePortal ?? null,
				public_v4: j.GlobalV4 || null, public_v6: j.GlobalV6 || null,
				home: pref ? { code: names[pref]?.code ?? pref, name: names[pref]?.name ?? pref, ms: ms(j.RegionLatency?.[pref]) } : null,
				relays: slice(relays, 0, 4), time: time()
			};
			writefile(NETCHECK, sprintf('%J', out));
			return out;
		}
	},

	status: {
		call: function() {
			const c = cursor();
			c.load('cortex-tailscale');
			const inst = !!access(TS) && !!access('/usr/sbin/tailscaled');
			const run = inst && running();
			const lt = kv(LATEST);

			return {
				installed: inst, version: inst ? version() : null, latest: lt?.version ?? null,
				enabled: c.get('cortex-tailscale', 'main', 'enabled') != '0', running: run,
				job: kv(JOB), api_key: !!c.get('cortex-tailscale', 'main', 'api_key'),
				exit_node: c.get('cortex-tailscale', 'main', 'exit_node') ?? null,
				keep: c.get('cortex-tailscale', 'main', 'keep') == '1', keep_state: keep_state(),
				via_wan: access('/usr/sbin/neophoenix-vpnguard') ? cursor().get('neophoenix', 'tailscale', 'via_wan') == '1' : null,
				keep_job: trim(readfile(KEEP_JOB) ?? '') || null,
				backend: run ? backend() : null, prefs: run ? prefs() : null,
				/* bytes through tailscale0 (the Traffic column, as for the other VPNs) */
				traffic: run && access('/sys/class/net/tailscale0') ? {
					rx: +trim(readfile('/sys/class/net/tailscale0/statistics/rx_bytes') ?? '0'),
					tx: +trim(readfile('/sys/class/net/tailscale0/statistics/tx_bytes') ?? '0') } : null,
				/* Taildrop only onto a USB drive (NeoPhoenix): { drive, folder, receiving, files } */
				taildrop: access('/usr/sbin/neophoenix-taildrop') ? (() => {
					try { return json(sh('/usr/sbin/neophoenix-taildrop status').out); } catch (e) { return null; }
				})() : null
			};
		}
	},

	check: {
		call: function() {
			const p = slow_poll(CHECKRAW, 25);
			if (p?.busy) return p;
			if (!p) return slow_start(CHECKRAW, 25, `curl -fsS --max-time 20 'https://pkgs.tailscale.com/stable/?mode=json'`);

			let v = '';
			try { v = json(p.out)?.TarballsVersion ?? ''; } catch (e) {}
			if (match(v, /^[0-9]+\.[0-9]+\.[0-9]+$/))
				writefile(LATEST, `version=${v}\ntime=${time()}\n`);
			return { installed: version(), latest: match(v, /^[0-9.]+$/) ? v : null };
		}
	},

	job: {
		args: { action: '' },
		call: function(req) {
			const a = req.args?.action;
			if (a != 'install' && a != 'remove') return { ok: false, error: 'Unknown action.' };
			writefile(JOB, `state=running\nmessage=Starting\ntime=${time()}\n`);
			bg(`${INST} ${a}`);
			return { ok: true };
		}
	},

	login: {
		args: { authkey: '', hostname: '' },
		call: function(req) {
			const key = req.args?.authkey ?? '', host = req.args?.hostname ?? '';
			if (length(key) && !match(key, /^tskey-[A-Za-z0-9-]+$/)) return { ok: false, error: 'That does not look like a Tailscale auth key (tskey-...).' };
			if (length(host) && !match(host, HOST)) return { ok: false, error: 'Use letters, digits and hyphens for the name.' };
			unlink(LOGIN_LOG);
			/* the key goes through a file, not the command line */
			let keyarg = '';
			if (length(key)) {
				writefile('/var/run/cortex-tailscale.key', key);
				system('chmod 600 /var/run/cortex-tailscale.key');
				keyarg = ' --auth-key=file:/var/run/cortex-tailscale.key';
			}
			bg(`${TS} login --timeout=600s${keyarg}${length(host) ? ` --hostname=${q(host)}` : ''} >${LOGIN_LOG} 2>&1; rm -f /var/run/cortex-tailscale.key`);
			return { ok: true };
		}
	},

	logout: {
		call: function() {
			const r = sh(`${TS} logout`);
			return { ok: r.code == 0, error: r.code ? trim(r.out) : null };
		}
	},

	connect: {
		args: { up: true },
		call: function(req) {
			/* up without any option, its --timeout too: with one, Tailscale wants every
			   setting that is not its default (the router's name) said again, and refuses */
			const r = sh(req.args?.up
				? `( ${TS} up </dev/null & p=$!; n=0; while kill -0 $p 2>/dev/null; do [ $n -ge 30 ] && { kill $p; echo 'Tailscale did not connect within 30 seconds.'; exit 1; }; n=$((n + 1)); sleep 1; done; wait $p )`
				: `${TS} down`);
			return { ok: r.code == 0, error: r.code ? trim(r.out) : null };
		}
	},

	exit: {
		args: { node: '', on: false },
		call: function(req) {
			const id = req.args?.node ?? '', on = !!req.args?.on, guard = !!access('/usr/sbin/neophoenix-vpnguard');
			const p = filter(backend()?.peers ?? [], (x) => x.id == id && x.exit_node_option)[0];

			if (on) {
				if (!p) return { ok: false, error: 'Pick an exit node from the list.' };
				if (!p.online) return { ok: false, error: `${p.name} is offline: pick another exit node.` };
				/* one VPN at a time (neophoenix-vpnguard): an exit node carries all traffic */
				const b = guard ? split(trim(sh('/usr/sbin/neophoenix-vpnguard busy tailscale exit-node').out ?? ''), ' ') : [ '' ];
				const kinds = { wireguard: 'WireGuard', amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' };
				if (length(b[0]))
					return { ok: false, error: `Only one VPN can carry all traffic at a time, and ${kinds[b[0]] ?? b[0]} "${b[1]}" does now. Turn its Route All off first.` };
			}
			/* always with LAN access: without it Tailscale routes the router's own networks
			   into the tunnel too, and every device behind it is cut off */
			const r = sh(`${TS} set --exit-node=${on ? q(p.ips[0]) + ' --exit-node-allow-lan-access=true' : ''}`);
			if (r.code) return { ok: false, error: trim(r.out) };

			if (p) {
				const c = cursor();
				c.load('cortex-tailscale');
				c.set('cortex-tailscale', 'main', 'exit_node', p.id);
				c.commit('cortex-tailscale');
			}
			/* DNS and routes follow now, not at the guard's next round */
			if (guard) bg('/usr/sbin/neophoenix-vpnguard');
			return { ok: true };
		}
	},

	set: {
		args: { advertise_exit_node: false, advertise_routes: [],
			accept_routes: false, accept_dns: false, hostname: '', shields_up: false, ssh: false, auto_update: false },
		call: function(req) {
			const a = req.args ?? {};
			const f = [];

			if (exists(a, 'advertise_exit_node')) push(f, `--advertise-exit-node=${B(a.advertise_exit_node)}`);
			if (exists(a, 'advertise_routes')) {
				for (let r in a.advertise_routes ?? [])
					if (!match(r, CIDR)) return { ok: false, error: `"${r}" is not a subnet like 192.168.8.0/24.` };
				push(f, `--advertise-routes=${q(join(',', a.advertise_routes ?? []))}`);
			}
			if (exists(a, 'accept_routes')) push(f, `--accept-routes=${B(a.accept_routes)}`);
			if (exists(a, 'accept_dns')) push(f, `--accept-dns=${B(a.accept_dns)}`);
			if (exists(a, 'shields_up')) push(f, `--shields-up=${B(a.shields_up)}`);
			if (exists(a, 'ssh')) push(f, `--ssh=${B(a.ssh)}`);
			if (exists(a, 'auto_update')) push(f, `--auto-update=${B(a.auto_update)}`);
			if (exists(a, 'hostname')) {
				if (length(a.hostname) && !match(a.hostname, HOST)) return { ok: false, error: 'Use letters, digits and hyphens for the name.' };
				push(f, `--hostname=${q(a.hostname ?? '')}`);
			}

			if (!length(f)) return { ok: true };

			const r = sh(`${TS} set ${join(' ', f)}`);
			return { ok: r.code == 0, error: r.code ? trim(r.out) : null };
		}
	},

	api_key: {
		args: { key: '' },
		call: function(req) {
			const k = req.args?.key ?? '';
			if (length(k) && !match(k, /^tskey-api-[A-Za-z0-9-]+$/)) return { ok: false, error: 'An API access token starts with tskey-api-.' };
			const c = cursor();
			c.load('cortex-tailscale');
			if (length(k)) c.set('cortex-tailscale', 'main', 'api_key', k);
			else c.delete('cortex-tailscale', 'main', 'api_key');
			c.commit('cortex-tailscale');
			return { ok: true };
		}
	},

	set_ip: {
		args: { ipv4: '' },
		call: function(req) {
			const ip = req.args?.ipv4 ?? '';
			const n = map(split(ip, '.'), (x) => +x);
			/* the tailnet range is 100.64.0.0/10 */
			if (!match(ip, IP4) || n[0] != 100 || n[1] < 64 || n[1] > 127)
				return { ok: false, error: 'Pick an address from 100.64.0.0 to 100.127.255.255.' };

			const c = cursor();
			c.load('cortex-tailscale');
			const key = c.get('cortex-tailscale', 'main', 'api_key');
			if (!key) return { ok: false, error: 'Add a Tailscale API access token first.' };

			const id = backend()?.self?.id;
			if (!id) return { ok: false, error: 'This router is not logged in to Tailscale.' };

			/* the token goes to curl on stdin (-K -), not on its command line */
			const out = '/var/run/cortex-tailscale.api';
			const p = popen(`curl -sS --max-time 20 -o ${out} -w '%{http_code}' -K - 'https://api.tailscale.com/api/v2/device/${replace(id, /[^A-Za-z0-9]/g, '')}/ip' -X POST -H 'Content-Type: application/json' --data ${q(sprintf('{"ipv4":"%s"}', ip))} >${out}.code 2>&1`, 'w');
			if (!p) return { ok: false, error: 'curl is missing.' };
			p.write(`header = "Authorization: Bearer ${key}"\n`);
			p.close();

			const code = trim(readfile(`${out}.code`) ?? '');
			const body = trim(readfile(out) ?? '');
			unlink(out);
			unlink(`${out}.code`);
			let msg = null;
			try { msg = json(body)?.message; } catch (e) {}

			if (code != '200')
				return { ok: false, error: msg || (code == '401' || code == '403' ? 'The API access token was refused.' : `Tailscale API error (${code || 'no answer'}).`) };

			/* the new address reaches this router with its next netmap */
			return { ok: true };
		}
	},

	via_wan: {
		args: { on: false },
		call: function(req) {
			if (!access('/usr/sbin/neophoenix-vpnguard'))
				return { ok: false };
			const c = cursor();
			if (!c.get('neophoenix', 'tailscale'))
				c.set('neophoenix', 'tailscale', 'tailscale');
			c.set('neophoenix', 'tailscale', 'via_wan', req.args?.on ? '1' : '0');
			c.commit('neophoenix');
			system('/usr/sbin/neophoenix-vpnguard tswan >/dev/null 2>&1');
			return { ok: true };
		}
	},

	keep: {
		args: { on: false },
		call: function(req) {
			const on = !!req.args?.on;
			const c = cursor();
			c.load('cortex-tailscale');
			c.set('cortex-tailscale', 'main', 'keep', on ? '1' : '0');
			c.commit('cortex-tailscale');
			/* writing the flash area can take a minute, longer than the page
			   waits for an answer: run it in the background, the page polls
			   status.keep_job (running, ok, failed) */
			const act = on ? 'save' : 'erase';
			writefile(KEEP_JOB, 'running');
			bg(`${KEEP} ${act} && echo ok > ${KEEP_JOB} || echo failed > ${KEEP_JOB}`);
			return { ok: true, pending: true };
		}
	},

	service: {
		args: { enabled: true },
		call: function(req) {
			const on = !!req.args?.enabled;
			const c = cursor();
			c.load('cortex-tailscale');
			c.set('cortex-tailscale', 'main', 'enabled', on ? '1' : '0');
			c.commit('cortex-tailscale');
			system(on ? '/etc/init.d/tailscale enable; /etc/init.d/tailscale restart' : '/etc/init.d/tailscale stop; /etc/init.d/tailscale disable');
			return { ok: true };
		}
	}
};

return { 'cortex.tailscale': methods };
