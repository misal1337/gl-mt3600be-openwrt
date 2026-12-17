// cortex.pia: Private Internet Access through WireGuard, as PIA's own scripts
// do it (github.com/pia-foss/manual-connections, MIT):
//   account name and password -> a token, good for 24 hours
//   a key made here + the token -> registered at one server of a region,
//   which answers with the tunnel's address, its own key and its DNS
// PIA forgets a key that is not used for a while, or when the server
// restarts: the key is registered again then (neophoenix-pia check), with the
// token (kept in memory) or the account, where the user chose to keep it
// (/etc/neophoenix/pia.auth, for root only). Neither is ever on a command
// line, in a log or in an answer to the page.
// Used by rpcd (cortex.vpnpro) and neophoenix-pia.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { readfile, writefile, unlink, popen, chmod, stat, mkdir } from 'fs';
import { cursor } from 'uci';

const LIST = getenv('PIA_LIST') || 'https://serverlist.piaservers.net/vpninfo/servers/v6';
const TOKEN = getenv('PIA_TOKEN_URL') || 'https://www.privateinternetaccess.com/api/client/v2/token';
const CA = getenv('PIA_CA') || '/usr/share/cortex/pia-ca.crt';
const RUN = '/var/run/neophoenix';
const CACHE = `${RUN}/pia-regions.json`;
const TOK = `${RUN}/pia.token`;
const AUTH = '/etc/neophoenix/pia.auth';

const IP4 = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/;
const KEY = /^[A-Za-z0-9+\/]{43}=$/;
/* compiled once and without {1,100}: in the loop over the servers that took 6 s */
const CN = /^[A-Za-z0-9.-]+$/, CCODE = /^[A-Z][A-Z]$/, RID = /^[A-Za-z0-9_-]+$/;

function run(cmd) {
	const p = popen(cmd, 'r');
	const out = p?.read('all') ?? '';
	return { out, code: p ? p.close() : -1 };
}

function parse(s) {
	try { return json(s); } catch (e) { return null; }
}

/* a file only root reads, from its first byte on */
function secret(path, text) {
	unlink(path);
	writefile(path, '');
	chmod(path, 0600);
	return writefile(path, text) != null;
}

/* conf: lines of a curl config file, for what must not be on a command line */
function curl(args, conf) {
	let cfg = null;

	if (conf) {
		const c = clock();
		mkdir(RUN, 0755);
		cfg = sprintf('%s/pia.%d.%d', RUN, c[0], c[1]);
		secret(cfg, join('', map(conf, (l) => sprintf('%s = "%s"\n', l[0], replace(replace(l[1], /\\/g, '\\\\'), /"/g, '\\"')))));
	}

	const r = run(`curl -s -S ${cfg ? `-K '${cfg}' ` : ''}${args} 2>&1`);
	if (cfg) unlink(cfg);
	r.j = parse(r.out);
	return r;
}

/* the devices of the connections that are up, the preferred one first */
function wans() {
	const c = cursor(), net = {}, out = [];

	c.foreach('firewall', 'zone', (z) => {
		if (z.name == 'wan')
			for (let n in type(z.network) == 'array' ? z.network : split(z.network ?? '', ' ')) net[n] = true;
	});
	for (let i in parse(run('ubus call network.interface dump 2>/dev/null').out)?.interface ?? []) {
		const r = filter(i.route ?? [], (x) => x.target == '0.0.0.0' && x.mask == 0)[0];
		if (net[i.interface] && i.up && r && match(i.l3_device ?? '', /^[A-Za-z0-9_.@-]+$/))
			push(out, { dev: i.l3_device, metric: r.metric ?? i.metric ?? 0 });
	}
	return map(sort(out, (a, b) => a.metric - b.metric), (x) => x.dev);
}

/* a name's address, asked by that connection itself (with a VPN that is
   down, the router's own DNS is inside it) */
function pin(url, dev) {
	const host = match(url, /^https:\/\/([A-Za-z0-9.-]+)\//)?.[1];
	if (!dev || !host) return '';
	const r = curl(`-m 5 --interface '${dev}' -H 'accept: application/dns-json' 'https://1.1.1.1/dns-query?name=${host}&type=A'`);
	const ip = filter(r.j?.Answer ?? [], (a) => a.type == 1 && match(a.data ?? '', IP4))[0]?.data;
	return ip ? `--resolve '${host}:443:${ip}' ` : '';
}

const via = (dev) => dev ? `--interface '${dev}' ` : '';

function servers(dev) {
	const st = stat(CACHE);
	let j = st ? parse(readfile(CACHE)) : null;

	if (length(j) && time() - st.mtime < 21600) return { ok: true, list: j };
	const old = j;

	/* one line of JSON, then a signature */
	j = parse(run(`curl -s -m 12 ${via(dev)}${pin(LIST, dev)}'${LIST}' 2>/dev/null | head -n 1`).out)?.regions;
	if (type(j) != 'array' || !length(j))
		/* an old list is better than none */
		return length(old) ? { ok: true, list: old } : { error: 'The list of Private Internet Access regions could not be loaded.' };

	const list = [];
	for (let g in j) {
		const wg = filter(g.servers?.wg ?? [], (s) => match(s.ip ?? '', IP4) && length(s.cn) <= 100 && match(s.cn ?? '', CN));
		if (g.offline || !length(wg) || length(g.id) > 64 || !match(g.id ?? '', RID)) continue;
		push(list, { id: g.id, name: `${g.name}`, code: match(g.country ?? '', CCODE) ? g.country : '', geo: !!g.geo,
			wg: map(wg, (s) => ({ ip: s.ip, cn: s.cn })) });
	}
	mkdir(RUN, 0755);
	writefile(CACHE, sprintf('%J', list));
	return { ok: true, list };
}

function saved() {
	return parse(readfile(AUTH) ?? '');
}

function token() {
	const t = parse(readfile(TOK) ?? '');
	/* a little less than its 24 hours; a clock set back since counts as old */
	return t?.token && time() - t.at < 82800 && time() >= t.at ? t : null;
}

function signin(user, pass, dev) {
	const r = curl(`-m 12 -X POST -w '\\n%{http_code}' ${via(dev)}${pin(TOKEN, dev)}'${TOKEN}'`,
		[ [ 'form-string', `username=${user}` ], [ 'form-string', `password=${pass}` ] ]);
	const at = rindex(r.out, '\n');
	const code = substr(r.out, at + 1), t = parse(substr(r.out, 0, max(at, 0)))?.token;

	if (type(t) == 'string' && match(t, /^[A-Za-z0-9+\/=._-]{16,}$/) && length(t) <= 1024) {
		mkdir(RUN, 0755);
		secret(TOK, sprintf('%J', { token: t, user, at: time() }));
		return { ok: true, token: t };
	}
	if (code == '401' || code == '403')
		return { error: 'Private Internet Access refused the username or password.', refused: true };
	if (code == '429')
		return { error: 'Private Internet Access asks to wait: too many sign-ins. Try again in a few minutes.' };
	return { error: 'Private Internet Access could not be reached to sign in.' };
}

/* a token: the one in memory, else a new one with the kept account */
function auth(dev) {
	const t = token();
	if (t) return { ok: true, token: t.token };
	const a = saved();
	if (!a?.user || !a?.pass) return { error: 'Sign in to Private Internet Access first.', signin: true };
	return signin(a.user, a.pass, dev);
}

/* a new key, registered at a server of the region (`not`: rather another one) */
function connect(region, dev, not) {
	const s = servers(dev);
	if (!s.ok) return s;
	const g = filter(s.list, (x) => x.id == region)[0];
	if (!g) return { error: 'Private Internet Access does not offer this region now.' };

	let a = auth(dev);
	if (!a.ok) return a;

	const key = trim(run('wg genkey 2>/dev/null').out);
	if (!match(key, KEY)) return { error: 'The router could not make a WireGuard key.' };
	const c = clock(), kf = sprintf('%s/pia.key.%d.%d', RUN, c[0], c[1]);
	mkdir(RUN, 0755);
	secret(kf, key);
	const pub = trim(run(`wg pubkey < '${kf}' 2>/dev/null`).out);
	unlink(kf);

	const l = [ ...filter(g.wg, (x) => x.ip != not), ...filter(g.wg, (x) => x.ip == not) ];
	let again = true, last = null;

	for (let i = 0; i < length(l) && i < 2; i++) {
		const x = l[i];
		const j = curl(`-m 6 --connect-timeout 4 -G ${via(dev)}--connect-to '${x.cn}::${x.ip}:' --cacert '${CA}' 'https://${x.cn}:1337/addKey'`,
			[ [ 'data-urlencode', `pt=${a.token}` ], [ 'data-urlencode', `pubkey=${pub}` ] ]).j;

		if (j?.status == 'OK' && match(j.server_key ?? '', KEY) && match(j.peer_ip ?? '', IP4) && +j.server_port > 0 && +j.server_port < 65536)
			return { ok: true, key, address: j.peer_ip, dns: filter(j.dns_servers ?? [], (d) => match(d ?? '', IP4)),
				server_key: j.server_key, ip: x.ip, port: +j.server_port, host: x.cn, region: g.id, name: g.name, code: g.code };
		if (j?.status) last = `${j.message ?? j.status}`;
		if (j?.status && match(last, /login|token|auth/i)) {
			/* a token that does not hold any more: one new one */
			unlink(TOK);
			if (!again) break;
			again = false;
			a = auth(dev);
			if (!a.ok) return a;
			i--;
		}
	}
	return { error: last ? sprintf('Private Internet Access did not accept the key: %s', substr(last, 0, 120)) :
		'No server of this region answered. Try again, or choose another region.' };
}

function keep(user, pass) {
	mkdir('/etc/neophoenix', 0755);
	return secret(AUTH, sprintf('%J', { user, pass }));
}

function forget() {
	unlink(AUTH);
	unlink(TOK);
}

function status() {
	const a = saved(), t = token();
	return { ok: true, signed_in: !!(a?.user || t), kept: !!a?.user, user: a?.user ?? t?.user ?? null };
}

export { servers, signin, connect, keep, forget, status, saved, token, wans };
