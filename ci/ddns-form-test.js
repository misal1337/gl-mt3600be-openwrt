// The Dynamic DNS form (cortex/wanform.js: ddns, saveExtras) with a made-up uci:
// what is typed ends as the options ddns-scripts needs, and an entry that is not
// touched stays exactly as it is. Run by lint.sh: node ci/ddns-form-test.js
'use strict';
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../packages/luci-app-cortex/htdocs/luci-static/resources/cortex/wanform.js'), 'utf8');
const names = new Function('baseclass', '_', fs.readFileSync(path.join(__dirname, '../packages/luci-app-cortex/htdocs/luci-static/resources/cortex/ddns.js'), 'utf8'))({ extend: (o) => o }, (s) => s);
let bad = 0;
const eabs = [], calls = [];
let refuse = { ok: true }, google = false;
let commits = 0, fail = false, left = null;
const ok = (name, got, want) => {
	const a = JSON.stringify(got), b = JSON.stringify(want);
	console.log(a === b ? `PASS ddns form: ${name}` : `FAIL ddns form: ${name}: ${a}, not ${b}`);
	if (a !== b) bad = 1;
};
String.prototype.format ??= function (...a) { let i = 0; return this.replace(/%[sd]/g, () => a[i++]); };

function run(entries, act, addr = '198.51.100.7') {
	const db = { ddns: {}, acme: {}, network: { wan: {}, wan6: {} }, 'neophoenix-labels': {} };
	for (const k in entries) db.ddns[k] = Object.assign({ '.name': k, '.type': 'service' }, entries[k]);
	const uci = {
		get: (c, s, o) => o ? db[c]?.[s]?.[o] : db[c]?.[s], sections: (c, t) => Object.values(db[c] || {}).filter((x) => x['.type'] == t),
		add: (c, t, n) => { n ||= `x${Object.keys(db[c]).length}`; db[c][n] = { '.name': n, '.type': t }; return n; }, remove: (c, s) => { delete db[c][s]; } };
	const el = () => ({ classList: { toggle() {} }, closest: () => null, querySelector: () => ({ classList: { toggle() {} } }), appendChild() {}, isConnected: false });
	const E = (tag, attr) => Object.assign(el(), { attr });
	let form = null, table = [], buttons = [], drawn = false;
	class Form {
		constructor() { this.rows = {}; form = this; }
		row(k, val, o) { const r = { val: val ?? '', o: o || {}, ctl: el() }; if (k) this.rows[k] = r; return r; }
		select(k, l, v, c, o) { const r = this.row(k, v, o); r.choices = c.map((x) => x[0]); return r; }
		input(k, l, v, o) { return this.row(k, v, o); } radios(k, l, v, c, o) { return this.row(k, v, o); }
		check(k, l, v, t, o) { return this.row(k, v, o); } text() { return el(); } head() {} refresh() {}
		values() { return Object.fromEntries(Object.entries(this.rows).map(([ k, r ]) => [ k, r.val ])); }
		validate() { const v = this.values(); return !Object.values(this.rows).some((r) => (!r.o.show || r.o.show(v)) && r.o.validate?.(r.val, v)); }
		shown() { const v = this.values(); return [ 'zone', 'url', 'token', 'user', 'pass' ].filter((k) => !this.rows[k].o.show || this.rows[k].o.show(v)); }
	}
	const set = { Form, table: (c, rows, edit) => { drawn = true; table = rows.map((r) => () => edit(r)); return el(); }, links: (l) => { if (!drawn) table = []; drawn = false; set.create = l[0][1]; return el(); }, info: el, commit: () => { commits++; return fail ? Promise.reject(new Error('x')) : Promise.resolve(true); }, IP4: /^\d+\.\d+\.\d+\.\d+$/,
		put: (c, s, o, v) => { if (v == null || v === '') delete db[c][s][o]; else db[c][s][o] = v; } };
	const ui = { showModal: (t, n) => { }, hideModal() {}, addNotification() {} };
	const E2 = (tag, attr, kids) => { if (tag == 'button' && attr?.click) buttons.push([ String(kids), attr.click ]); return E(tag, attr); };
	const M = new Function('baseclass', 'dom', 'fs', 'uci', 'ui', 'data', 'set', 'wan', 'rpc', 'ddns', 'vpnlogos', 'E', '_', 'L', 'window', 'document', src)(
		{ extend: (o) => o }, { content() {} }, {}, uci, ui, {}, set, {}, { declare: (d) => d.method == 'ddns_check' ? (...a) => { calls.push('check'); return Promise.resolve(refuse); } : d.method == 'ddns_state' ? () => Promise.resolve({ states: {}, google }) : d.method == 'acme_eab' ? (...a) => { eabs.push(a); calls.push('google'); return Promise.resolve({ ok: true }); } : () => Promise.resolve([]) }, names, { logo: (n) => n }, E2, (s) => s,
		{ toArray: (x) => x == null ? [] : Array.isArray(x) ? x : [ x ], resolveDefault: (p, d) => Promise.resolve(p).catch(() => d) }, { clearTimeout() {}, setTimeout() {} }, {});
	M.have = { ddns: true, acme: true };
	M.providers = [ 'desec.io', 'duckdns.org', 'dynv6.com', 'he.net', 'no-ip.com', 'cloudflare.com-v4' ];
	M.ifs = [ { interface: 'wan', up: true, 'ipv4-address': addr ? [ { address: addr } ] : [] } ];
	M.certs = []; M.sslLock = M.sslFail = M.sslState = () => null;
	let field = null;
	M.ddns({ add: (o) => { field = o; }, changed() {} }, 'wan');
	const press = async (re) => { await buttons.filter((b) => re.test(b[0])).pop()[1](); };
	const type = (v) => { for (const k in v) form.rows[k].val = v[k]; };
	return (async () => {
		await new Promise((r) => setTimeout(r, 1));	/* the first answers are in */
		const out = await act({ create: () => set.create(), edit: (i) => table[i](), rows: () => table.length, type, press, form: () => form });
		left = field.get().length;
		M.saveExtras('wan', { ddns: field.get() }, {}, '');
		return [ db, out ];
	})();
}
const pick = (o) => o && Object.fromEntries([ 'service_name', 'update_url', 'domain', 'lookup_host', 'username', 'password' ].filter((k) => k in o).map((k) => [ k, o[k] ]));
const make = (v, addr) => run({}, async (p) => { p.create(); p.type(v); const s = [ p.form().shown(), p.form().validate() ]; await p.press(/^(Create|Done)$/); return s; }, addr);

(async () => {
	let db, s;
	[ db, s ] = await make({ service: 'desec.io', host: 'home.dedyn.io', token: 'T1' });
	ok('deSEC asks for a token only', s, [ [ 'token' ], true ]);
	ok('deSEC: the hostname is the user name', pick(db.ddns.wan_ddns), { service_name: 'desec.io', domain: 'home.dedyn.io', lookup_host: 'home.dedyn.io', username: 'home.dedyn.io', password: 'T1' });
	const duck = { service_name: 'duckdns.org', domain: 'myhome', lookup_host: 'myhome.duckdns.org', password: 'T2' };
	for (const h of [ 'myhome', 'myhome.duckdns.org', 'MyHome.DuckDNS.org' ]) {
		[ db ] = await make({ service: 'duckdns.org', host: h, token: 'T2' });
		ok(`Duck DNS typed as ${h}`, pick(db.ddns.wan_ddns), duck);
	}
	[ db ] = await make({ service: 'duckdns.org', host: 'myhome', token: 'T2', ssl: true, email: 'a@example.com' });
	ok('Duck DNS certificate: full name, the token', [ Object.values(db.acme).find((c) => c.domains)?.domains, Object.values(db.acme).find((c) => c.credentials)?.credentials ], [ [ 'myhome.duckdns.org' ], [ 'DuckDNS_Token="T2"' ] ]);
	[ db, s ] = await make({ service: 'custom', host: 'home.example.com', url: 'https://example.com/u?h=[DOMAIN]&t=[PASSWORD]&ip=[IP]', pass: 'T3' });
	ok('custom update URL', [ s, pick(db.ddns.wan_ddns) ], [ [ [ 'url', 'user', 'pass' ], true ], { update_url: 'https://example.com/u?h=[DOMAIN]&t=[PASSWORD]&ip=[IP]', domain: 'home.example.com', lookup_host: 'home.example.com', password: 'T3' } ]);
	[ , s ] = await make({ service: 'custom', host: 'home.example.com', url: 'example.com/u' }); ok('custom: no https:// is refused', s[1], false);
	[ , s ] = await make({ service: 'custom', host: 'home.example.com', url: 'https://[USERNAME]:[PASSWORD]@example.com/u', pass: 'x' }); ok('custom: a user name the URL needs', s[1], false);
	[ , s ] = await make({ service: 'dynv6.com', host: 'a.dynv6.net' }); ok('no token is refused', s, [ [ 'token' ], false ]);
	[ , s ] = await make({ service: 'he.net', host: 'a.example.com', pass: 'k' }); ok('he.net: password only', s, [ [ 'pass' ], true ]);
	[ db, s ] = await make({ service: 'no-ip.com', host: 'a.ddns.net', user: 'u', pass: ' p ' });
	ok('No-IP as before', [ s[0], pick(db.ddns.wan_ddns) ], [ [ 'user', 'pass' ], { service_name: 'no-ip.com', domain: 'a.ddns.net', lookup_host: 'a.ddns.net', username: 'u', password: ' p ' } ]);
	[ db, s ] = await make({ service: 'cloudflare.com-v4', host: 'r.example.com', zone: 'example.com', token: 'C' });
	ok('Cloudflare as before', [ s[0], pick(db.ddns.wan_ddns) ], [ [ 'zone', 'token' ], { service_name: 'cloudflare.com-v4', domain: 'r@example.com', lookup_host: 'r.example.com', username: 'Bearer', password: 'C' } ]);

	/* entries made earlier: opened and closed without a change, and changed */
	const old = {
		d: { interface: 'wan', enabled: '1', service_name: 'duckdns.org', domain: 'old.duckdns.org', lookup_host: 'old.duckdns.org', username: 'x', password: 'P' },
		e: { interface: 'wan', enabled: '1', service_name: 'desec.io', domain: 'b.dedyn.io', lookup_host: 'b.dedyn.io', username: 'mine', password: 'Q' },
		f: { interface: 'wan', enabled: '1', update_url: 'http://example.net/?ip=[IP]', domain: 'c.example.net', lookup_host: 'c.example.net' },
		g: { interface: 'wan', enabled: '1', service_name: 'cloudflare.com-v4', update_url: 'http://sample/', domain: 'r@example.com', lookup_host: 'r.example.com', username: 'Bearer', password: 'C' } };
	const same = (db) => Object.fromEntries(Object.keys(old).map((k) => [ k, Object.fromEntries(Object.keys(old[k]).map((o) => [ o, db.ddns[k][o] ])) ]));
	[ db ] = await run(old, async (p) => { for (const i of [ 0, 1, 2, 3 ]) { p.edit(i); await p.press(/^Done$/); } });
	ok('older entries opened and closed: unchanged', same(db), old);
	[ db ] = await run(old, async (p) => { p.edit(0); p.type({ token: 'NEW' }); await p.press(/^Done$/); p.edit(1); p.type({ token: 'NEW2' }); await p.press(/^Done$/); });
	ok('older Duck DNS entry, new token', pick(db.ddns.d), { service_name: 'duckdns.org', domain: 'old', lookup_host: 'old.duckdns.org', username: 'x', password: 'NEW' });
	ok('older deSEC entry keeps its user name', pick(db.ddns.e), { service_name: 'desec.io', domain: 'b.dedyn.io', lookup_host: 'b.dedyn.io', username: 'mine', password: 'NEW2' });

	/* the example: shown without an entry, never saved as it is, filled in or removed */
	const smp = { s: { interface: 'wan', enabled: '0', service_name: 'dyndns.org', domain: 'yourhost.example.com', lookup_host: 'yourhost.example.com' } };
	for (const [ t, e ] of [ [ 'no entry', {} ], [ "OpenWrt's sample", smp ] ]) {
		[ db, s ] = await run(e, async (p) => p.rows());
		ok(`${t}: one example, nothing saved`, [ s, Object.keys(db.ddns), db['neophoenix-labels'] ], [ 1, Object.keys(e), {} ]);
		[ db, s ] = await run(e, async (p) => { p.edit(0); p.type({ token: 'C' }); const a = p.form().validate(); p.type({ host: 'r.example.net', zone: 'example.net' }); const b = p.form().validate(); await p.press(/^Create$/); return [ a, b, p.rows() ]; });
		ok(`${t}: the example filled in`, [ s, pick(db.ddns.wan_ddns), db.ddns.wan_ddns.enabled ], [ [ false, true, 1 ], { service_name: 'cloudflare.com-v4', domain: 'r@example.net', lookup_host: 'r.example.net', username: 'Bearer', password: 'C' }, '1' ]);
		[ db, s ] = await run(e, async (p) => { p.edit(0); await p.press(/^Remove$/); return p.rows(); });
		ok(`${t}: the example removed`, [ s, Object.keys(db.ddns), db['neophoenix-labels'].ddns_noexample?.wan ], [ 0, Object.keys(e), '1' ]);
	}
	[ , s ] = await run(old, async (p) => p.rows()); ok('no example next to real entries', s, 4);

	/* saved at once, nothing left for Apply Changes; not saved: it is */
	const cfv = { service: 'cloudflare.com-v4', host: 'r.example.net', zone: 'example.net', token: 'C' };
	commits = 0; [ db ] = await make(cfv); ok('Create saves at once', [ commits, left, Object.keys(db.ddns) ], [ 1, 0, [ 'wan_ddns' ] ]);
	commits = 0; [ db ] = await make({ ...cfv, ipv: 'both' }); ok('IPv4 + IPv6: one save', [ commits, left, Object.keys(db.ddns) ], [ 1, 0, [ 'wan_ddns', 'wan_ddns6' ] ]);
	commits = 0; [ db ] = await run(old, async (p) => { p.edit(0); await p.press(/^Done$/); }); ok('Done without a change saves nothing', [ commits, left ], [ 0, 0 ]);
	commits = 0; [ db ] = await run(old, async (p) => { p.edit(0); await p.press(/^Remove$/); }); ok('Remove saves at once', [ commits, left, Object.keys(db.ddns) ], [ 1, 0, [ 'e', 'f', 'g' ] ]);

	/* the token is checked before Google's key is used; refused: nothing is saved */
	const gk = { ...cfv, ssl: true, ca: 'google', email: 'susan@example.com', hmac: 'AbC-dEf_0123456789xyz', kid: '0123456789abcdef' };
	calls.length = 0; commits = 0; [ db ] = await make(gk); ok('token first, then Google', [ calls, commits ], [ [ 'check', 'google' ], 1 ]);
	refuse = { ok: false, error: 'no' }; calls.length = 0; commits = 0; [ db ] = await make(gk); ok('token refused: Google not asked, nothing saved', [ calls, commits, db.ddns ], [ [ 'check' ], 0, {} ]);
	commits = 0; [ db ] = await run({ g: { interface: 'wan', enabled: '1', service_name: 'cloudflare.com-v4', domain: 'r@example.com', lookup_host: 'r.example.com', username: 'Bearer', password: 'C' } }, async (p) => { p.edit(0); p.type({ enabled: false }); await p.press(/^Done$/); });
	ok('an unchanged token is not asked again', [ commits, db.ddns.g.enabled ], [ 1, '0' ]);
	refuse = null; commits = 0; [ db ] = await make(cfv); ok('no answer from Cloudflare: saved all the same', commits, 1); refuse = { ok: true };
	google = true; calls.length = 0; commits = 0; [ db ] = await make({ ...gk, hmac: '', kid: '' }); ok('registered with Google: no key asked', [ calls, commits ], [ [ 'check' ], 1 ]); google = false;

	/* Google's key as its command prints it, brackets and names copied along */
	const g = { service: 'cloudflare.com-v4', host: 'r.example.net', zone: 'example.net', token: 'C', ssl: true, ca: 'google', email: 'susan@example.com' }, H = 'AbC-dEf_0123456789xyz', K = '0123456789abcdef0123456789abcdef';
	for (const [ h, k, want ] of [ [ H, K, true ], [ `[b64MacKey: ${H}`, `${K}]`, true ], [ `${H} `, `keyId: ${K}]`, true ], [ H, 'two words]', false ], [ '', K, false ], [ '', '', false ] ]) {
		eabs.length = 0;
		[ , s ] = await run({}, async (p) => { p.create(); p.type({ ...g, hmac: h, kid: k }); const a = p.form().validate(); await p.press(/^Create$/); return a; });
		ok(`Google key typed as ${h} | ${k}`, [ s, eabs ], want ? [ true, [ [ 'susan@example.com', K, H ] ] ] : [ false, [] ]);
	}

	/* no public address: set up all the same (hotel Wi-Fi, CGNAT), ddns-scripts waits */
	const fam = (db) => Object.values(db.ddns).map((d) => [ d.interface, d.use_ipv6 || '0', d.enabled ]);
	for (const a of [ '192.168.1.5', '100.72.0.9', null ]) {
		const v = { service: 'duckdns.org', host: 'myhome', token: 'T2' };
		[ db ] = await make({ ...v, ipv: '4' }, a); ok(`IPv4 with ${a}`, fam(db), [ [ 'wan', '0', '1' ] ]);
		[ db ] = await make({ ...v, ipv: '6' }, a); ok(`IPv6 with ${a}`, fam(db), [ [ 'wan6', '1', '1' ] ]);
		[ db ] = await make({ ...v, ipv: 'both' }, a); ok(`IPv4 + IPv6 with ${a}`, fam(db), [ [ 'wan', '0', '1' ], [ 'wan6', '1', '1' ] ]);
		[ db ] = await run(old, async (p) => { p.edit(0); await p.press(/^Done$/); }, a); ok(`older entries with ${a}: unchanged`, same(db), old);
	}
	process.exit(bad);
})().catch((e) => { console.log('FAIL ddns form:', e.stack); process.exit(1); });
