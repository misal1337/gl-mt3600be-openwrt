// rpcd ucode plugin: object "cortex.awg", AmneziaWG tunnels for the Cortex
// VPN page. The page stages the network/firewall UCI itself (so LuCI's
// apply-with-rollback covers it); this object only keeps the tunnel's
// "awg setconf" file and reports live state.
//
//   status          -> { installed, version, tunnels: { name: { public_key,
//                        listen_port, peers: [ { public_key, endpoint,
//                        allowed_ips, latest_handshake, rx, tx } ],
//                        where: { country, cc, city, isp } | null } } }
//                        where: the exit location, asked through the tunnel
//                        itself (curl --interface), cached per server for an
//                        hour, looked up in the background
//   parse  { text } -> { ok, error?, name?, addresses, dns, mtu, setconf,
//                        endpoint, allowed_ips, obfuscation: [keys] }
//   save   { name, text } -> { ok, error? }   writes /etc/amneziawg/<name>.conf
//   get    { name } -> { text }               the stored setconf file
//   remove { name } -> { ok }   marks it; the file goes once the removal is applied
'use strict';

import { readfile, writefile, unlink, mkdir, chmod, popen, access, rename } from 'fs';
import { cursor } from 'uci';

const DIR = '/etc/amneziawg';
const AWG = '/usr/bin/awg';
const MAX = 5;
const NAME = /^[a-z][a-z0-9_]{0,14}$/;
/* wg-quick fields: they become UCI options, awg setconf rejects them */
const QUICK = { address: 'addresses', dns: 'dns', mtu: 'mtu', table: null, preup: null, postup: null,
	predown: null, postdown: null, saveconfig: null };
const OBFS = /^(jc|jmin|jmax|s[1-4]|h[1-4]|i[1-5]|advancedsecurity|headerprotectionkey|contentpaddingaddition|randomtrailers)$/;

function sh(cmd) {
	const p = popen(cmd, 'r');
	if (!p) return '';
	const out = p.read('all');
	p.close();
	return out ?? '';
}

function words(v) {
	/* not map(..., trim): map passes the index too, which trim takes as the
	   characters to strip, and every address came back empty */
	return filter(map(split(v ?? '', /[ \t]*,[ \t]*|[ \t]+/), (x) => trim(x)), (x) => length(x));
}

function parse(text) {
	if (type(text) != 'string' || length(text) > 65536)
		return { ok: false, error: 'The configuration is empty or too large.' };

	const out = { ok: true, addresses: [], dns: [], mtu: null, endpoint: null, allowed_ips: [], obfuscation: [] };
	let lines = [], section = null, peers = 0, haveKey = false, keepalive = true;

	/* a peer without PersistentKeepalive gets 25 s: mobile carriers and
	   hotel networks drop an idle UDP mapping within a minute or two, and
	   the tunnel goes quiet until the router sends again */
	const endPeer = () => {
		if (section == 'peer' && !keepalive) push(lines, 'PersistentKeepalive = 25');
	};

	for (let raw in split(replace(text, /\r/g, ''), '\n')) {
		const l = trim(replace(raw, /#.*$/, ''));

		if (!length(l)) continue;

		const sec = match(l, /^\[([A-Za-z]+)\]$/);

		if (sec) {
			endPeer();
			section = lc(sec[1]);
			if (section != 'interface' && section != 'peer')
				return { ok: false, error: `Unknown section [${sec[1]}].` };
			if (section == 'peer') { peers++; keepalive = false; }
			push(lines, `[${section == 'peer' ? 'Peer' : 'Interface'}]`);
			continue;
		}

		const kv = match(l, /^([A-Za-z0-9]+)[ \t]*=[ \t]*(.*)$/);

		if (!kv || !section)
			return { ok: false, error: `Cannot read the line "${substr(l, 0, 40)}".` };

		const k = lc(kv[1]), v = kv[2];

		if (section == 'interface' && exists(QUICK, k)) {
			if (k == 'address') out.addresses = [ ...out.addresses, ...words(v) ];
			else if (k == 'dns') out.dns = [ ...out.dns, ...words(v) ];
			else if (k == 'mtu') out.mtu = +v || null;
			continue;
		}

		if (section == 'interface' && k == 'privatekey') haveKey = true;
		if (section == 'interface' && match(k, OBFS)) push(out.obfuscation, kv[1]);
		if (section == 'peer' && k == 'endpoint' && !out.endpoint) out.endpoint = v;
		if (section == 'peer' && k == 'allowedips') out.allowed_ips = [ ...out.allowed_ips, ...words(v) ];
		if (section == 'peer' && k == 'persistentkeepalive') keepalive = true;

		push(lines, `${kv[1]} = ${v}`);
	}

	endPeer();

	if (!haveKey) return { ok: false, error: 'The [Interface] section has no PrivateKey.' };
	if (!peers) return { ok: false, error: 'The configuration has no [Peer].' };
	if (!length(out.addresses)) return { ok: false, error: 'The [Interface] section has no Address.' };

	out.setconf = join('\n', lines) + '\n';
	return out;
}

/* "awg show all dump": each interface's first line is the interface
   (5 fields in AWG 1.x, 30 with the AWG 2.0 obfuscation settings), the
   lines after it its peers (9 fields): go by order, not by field count */
function live() {
	const t = {};

	for (let l in split(sh(`${AWG} show all dump 2>/dev/null`), '\n')) {
		const f = split(l, '\t');

		if (length(f) < 5)
			continue;
		if (!t[f[0]])
			t[f[0]] = { public_key: f[2], listen_port: +f[3] || null, peers: [] };
		else if (length(f) >= 9)
			push(t[f[0]].peers, { public_key: f[1], endpoint: f[3] == '(none)' ? null : f[3],
				allowed_ips: f[4] == '(none)' ? [] : split(f[4], ','), latest_handshake: +f[5],
				rx: +f[6], tx: +f[7] });
	}

	return t;
}

/* the exit location of each tunnel: the same lookup as the WAN's ISP name
   (geo.svc.ui.com), but through the tunnel, so it names the VPN's exit.
   One file per tunnel, refreshed in the background when older than an
   hour or when the server changed */
const GEO = '/tmp/cortex-awg-geo';

/* the last country found for each tunnel, kept over a restart (written only
   when one changes): the page and the dashboard name tunnels by it */
const NAMES = `${DIR}/.countries`;

function countries() {
	try { return json(readfile(NAMES) ?? '{}') ?? {}; } catch (e) { return {}; }
}

function where(name, endpoint) {
	const f = `${GEO}/${name}.json`;
	let c = null;
	try { c = json(readfile(f) ?? ''); } catch (e) {}
	const now = time();
	const fresh = c && c.endpoint == endpoint && now - (c.time ?? 0) < (c.geo?.country_name ? 3600 : 120);
	if (!fresh && endpoint && !access(`${f}.busy`)) {
		mkdir(GEO);
		writefile(`${f}.busy`, '');
		system(`(r=$(curl -s -m 8 --interface '${name}' https://geo.svc.ui.com/geo 2>/dev/null); ` +
			`case "$r" in {*}) ;; *) r=null ;; esac; ` +
			`printf '{"endpoint":"%s","time":%s,"geo":%s}' '${endpoint}' "$(date +%s)" "$r" > '${f}.n' && ` +
			`mv '${f}.n' '${f}'; rm -f '${f}.busy') >/dev/null 2>&1 &`);
	}
	const g = c?.geo, known = countries(), k = known[name];

	if (g?.country_name && (k?.country != g.country_name || k?.cc != g.country_code)) {
		known[name] = { country: g.country_name, cc: g.country_code ?? null };
		writefile(NAMES, sprintf('%J', known));
	}
	if (!g?.country_name && k) return k;

	return g?.country_name ? { country: g.country_name, cc: g.country_code, city: g.city || null, isp: g.isp || g.organization || null } : null;
}

/* Removing a tunnel is staged (Save & Apply). Its configuration file goes
   only once the removal is applied: remove marks it, and a marked file
   whose interface is gone from the committed network config is deleted
   here. Discarded changes keep the tunnel working; a new import under the
   same name clears the mark. */
const MARKS = `${DIR}/.removed`;

function marks() {
	return filter(split(trim(readfile(MARKS) ?? ''), '\n'), (x) => match(x, NAME));
}

function set_marks(list) {
	if (length(list)) writefile(MARKS, join('\n', list) + '\n');
	else unlink(MARKS);
}

function prune() {
	const m = marks();
	if (!length(m)) return;
	const c = cursor();
	c.load('network');
	const keep = filter(m, (n) => c.get('network', n, 'proto') == 'amneziawg');
	for (let n in m)
		if (index(keep, n) < 0) unlink(`${DIR}/${n}.conf`);
	const known = countries();
	for (let n in m) if (index(keep, n) < 0) delete known[n];
	writefile(NAMES, sprintf('%J', known));
	set_marks(keep);
}

const methods = {
	status: {
		call: function() {
			prune();
			const t = live();
			for (let n, v in t)
				if (match(n, NAME))
					v.where = where(n, v.peers?.[0]?.endpoint ?? '');
			return {
				installed: !!access(AWG) && !!access('/lib/netifd/proto/amneziawg.sh'),
				version: trim(sh(`${AWG} --version 2>/dev/null`)) || null,
				places: countries(),
				tunnels: t
			};
		}
	},

	parse: {
		args: { text: '' },
		call: function(req) {
			const r = parse(req.args?.text);
			delete r.setconf;	/* the page never needs the keys back */
			return r;
		}
	},

	save: {
		args: { name: '', text: '' },
		call: function(req) {
			const name = req.args?.name;

			if (!match(name ?? '', NAME))
				return { ok: false, error: 'Invalid interface name.' };

			const r = parse(req.args?.text);

			if (!r.ok)
				return r;

			/* the same server slot twice: both tunnels would take the server's
			   answers from each other. (One key for several servers is fine.) */
			const slot = (t) => join(' ', sort(map(filter(split(t ?? '', '\n'), (l) => match(l, /^(PrivateKey|Endpoint)[ \t]*=/i)),
				(l) => replace(l, /[ \t]+/g, ''))));
			const c = cursor();
			c.load('network');
			let n = 0, same = null;
			c.foreach('network', 'interface', (s) => {
				if (s.proto != 'amneziawg' || s['.name'] == name || index(marks(), s['.name']) >= 0) return;
				n++;
				if (slot(readfile(`${DIR}/${s['.name']}.conf`)) == slot(r.setconf)) same = s.cortex_label ?? s['.name'];
			});
			if (same) return { ok: false, error: `This configuration is already imported (${same}).` };
			if (n >= MAX) return { ok: false, error: `${MAX} tunnels are the most: remove one first.` };

			mkdir(DIR, 0o700);
			chmod(DIR, 0o700);

			const tmp = `${DIR}/.${name}.conf.new`;

			if (!writefile(tmp, r.setconf) || !chmod(tmp, 0o600) || !rename(tmp, `${DIR}/${name}.conf`)) {
				unlink(tmp);
				return { ok: false, error: 'Could not store the configuration.' };
			}
			set_marks(filter(marks(), (x) => x != name));
			/* another server: its country is looked up anew */
			const known = countries();
			if (known[name]) { delete known[name]; writefile(NAMES, sprintf('%J', known)); }
			unlink(`${GEO}/${name}.json`);

			return { ok: true };
		}
	},

	get: {
		args: { name: '' },
		call: function(req) {
			const name = req.args?.name;

			return { text: match(name ?? '', NAME) ? readfile(`${DIR}/${name}.conf`) : null };
		}
	},

	remove: {
		args: { name: '' },
		call: function(req) {
			const name = req.args?.name;

			if (!match(name ?? '', NAME))
				return { ok: false };

			/* only marked: deleted once the removal is applied (prune) */
			const m = marks();
			if (index(m, name) < 0) push(m, name);
			set_marks(m);
			return { ok: true };
		}
	}
};

return { 'cortex.awg': methods };
