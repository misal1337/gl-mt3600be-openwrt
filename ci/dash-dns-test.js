// The Dashboard's DNS rows (dnsRows), and the list of DoH servers it shares with
// CyberSecure: node ci/dash-dns-test.js <.../luci-static/resources>
'use strict';
String.prototype.format = function (...a) { return this.replace(/%([sd%])/g, (m, c) => c == '%' ? '%' : a.shift()); };
const fs = require('fs'), R = process.argv[2];
const E = (t, a, k) => ({ t, a: a || {}, k: [].concat(k ?? []) });
const text = (n) => n == null ? '' : typeof n == 'object' ? n.k.map(text).join(' ').replace(/\s+/g, ' ').trim() : String(n);
const doh = new Function('baseclass', '_', fs.readFileSync(`${R}/cortex/doh.js`, 'utf8'))({ extend: (x) => x }, (x) => x);
const m = /\n\tdnsRows\(ui, onVpn\) \{\n[\s\S]*?\n\t\}/.exec(fs.readFileSync(`${R}/view/cortex/dashboard.js`, 'utf8'));
if (!m) { console.log('FAIL dns rows: dnsRows() is not where it was'); process.exit(1); }
const v = new Function('E', '_', 'cui', 'doh', 'data', `return {${m[0]} };`)(E, (x) => x, { icon: () => '[lock]', addr: (a) => E('span', {}, [ a ]) }, doh, { wanLabel: () => '', connName: (n) => n });
const tips = {};
v.ipHold = (slot, key, tip, make) => { tips[slot] = tip; return make(); };
let bad = 0;
const ok = (name, servers, iface, vpn, want, up, from, connecting) => {
	v.dnsSt = servers && { servers, from: from ?? null, connecting }; v.snap = { uplink: up ?? { kind: 'wan' } };
	const got = v.dnsRows(iface && { interface: iface }, vpn).map(([ k, c ]) => `${k}=${text(c)}`).join('; ');
	console.log(got === want ? `PASS dns rows: ${name}` : `FAIL dns rows: ${name}:\n  ${got}\n  not ${want}`);
	if (got !== want) bad = 1;
};
const P = (addr, iface, o) => ({ addr, port: 53, iface: iface ?? null, proto: 'plain', up: true, ...o });
const H = (port, url, proto, o) => ({ addr: '127.0.0.1', port, iface: null, proto, url, up: true, ...o });
const CF = 'https://cloudflare-dns.com/dns-query', Q9 = 'https://dns.quad9.net/dns-query';
const two = [ P('9.9.9.9', 'wan'), P('8.8.4.4', 'wan'), P('2001:db8::1', 'wan6'), P('192.168.1.1', 'trm_wwan'), P('2001:db8::9', 'trm_wwan6') ];
ok('the connection shown, plain: no padlock', two, 'wan', false, '1st DNS=9.9.9.9; 2nd DNS=8.8.4.4; 1st IPv6 DNS=2001:db8::1');
ok('the other connection', two, 'trm_wwan', false, '1st DNS=192.168.1.1; 1st IPv6 DNS=2001:db8::9');
ok('each connection its own, whichever is asked most', two, 'wan', false, '1st DNS=9.9.9.9; 2nd DNS=8.8.4.4; 1st IPv6 DNS=2001:db8::1', null, 'trm_wwan');
ok('Encrypted DNS, for every connection', [ H(5053, CF, 'doh3'), H(5054, Q9, 'doh') ], 'wan', false, '1st DNS=Cloudflare DoH3 [lock]; 2nd DNS=Quad9 DoH [lock]');
const A4 = [ '1.1.1.1', '1.0.0.1' ], A6 = [ '2606:4700:4700::1111', '2606:4700:4700::1001' ];
ok('one server, its addresses', [ H(5053, CF, 'doh3', { addrs: [ ...A4, ...A6 ], peer: A6[0] }) ], 'wan', false, '1st DNS=1.1.1.1 DoH3 [lock]; 2nd DNS=1.0.0.1 DoH3 [lock]; 1st IPv6 DNS=2606:4700:4700::1111 DoH3 [lock]; 2nd IPv6 DNS=2606:4700:4700::1001 DoH3 [lock]');
{
	const got = tips['1st IPv6 DNS'], want = 'Cloudflare · 2606:4700:4700::1111';
	console.log(got === want ? 'PASS dns rows: one tip, provider and whole address' : `FAIL dns rows: tip ${got}, not ${want}`);
	if (got !== want) bad = 1;
}
ok('no IPv6 on the router: IPv4 rows only', [ H(5053, CF, 'dot', { addrs: A4 }) ], 'wan', false, '1st DNS=1.1.1.1 DoT [lock]; 2nd DNS=1.0.0.1 DoT [lock]');
ok('two servers: the first address of each first', [ H(5053, CF, 'doh', { addrs: [ ...A4, ...A6 ] }), H(5054, Q9, 'doh', { addrs: [ '9.9.9.9', '149.112.112.112', '2620:fe::fe' ] }) ], 'wan', false, '1st DNS=1.1.1.1 DoH [lock]; 2nd DNS=9.9.9.9 +2 DoH [lock]; 1st IPv6 DNS=2606:4700:4700::1111 DoH [lock]; 2nd IPv6 DNS=2620:fe::fe +1 DoH [lock]');
ok('a server of one\'s own', [ H(5053, 'https://dns.example.net/q', 'doh') ], 'wan', false, '1st DNS=dns.example.net DoH [lock]');
ok('its proxy is not running', [ H(5053, null, 'local', { up: false }) ], 'wan', false, '1st DNS=Not running');
ok('fallback: plain servers, no padlock', [ P('1.1.1.1', null, { fallback: true }), P('9.9.9.9', null, { fallback: true }), H(5053, CF, 'doh') ], 'wan', false, '1st DNS=1.1.1.1; 2nd DNS=9.9.9.9');
ok('connecting again: the rows stay, no padlock', [ H(5053, CF, 'doh3', { addrs: [ ...A4, ...A6 ] }) ], 'wan', false, '1st DNS=1.1.1.1 Connecting…; 2nd DNS=1.0.0.1 Connecting…; 1st IPv6 DNS=2606:4700:4700::1111 Connecting…; 2nd IPv6 DNS=2606:4700:4700::1001 Connecting…', null, null, true);
ok('connecting, its proxy just starts', [ H(5053, null, 'local', { up: false }) ], 'wan', false, '1st DNS=Connecting…', null, null, true);
ok('through a VPN', [ P('10.0.0.243', null, { proto: 'vpn', dev: 'pia0' }) ], 'pia0', true, '1st DNS=10.0.0.243 VPN [lock]');
ok('DNS over TLS, DNSCrypt', [ P('127.0.0.1', null, { port: 5453, proto: 'dot', name: 'stubby' }), P('127.0.0.1', null, { port: 5454, proto: 'dnscrypt', name: 'dnscrypt-proxy' }) ], 'wan', false, '1st DNS=stubby DoT [lock]; 2nd DNS=dnscrypt-proxy DNSCrypt [lock]');
ok('four servers', [ P('1.1.1.1', 'wan'), P('1.0.0.1', 'wan'), P('8.8.8.8', 'wan'), P('9.9.9.9', 'wan') ], 'wan', false, '1st DNS=1.1.1.1; 2nd DNS=1.0.0.1 +2');
ok('no connection', [], null, false, '1st DNS=-');
ok('Access Point mode', [ P('192.168.1.1', 'lan') ], null, false, '1st DNS=192.168.1.1', { kind: 'lan' });
ok('the router gives no answer: no rows', null, 'wan', false, '');
/* what the page takes over from a reading (dnsRead) */
const reads = (async () => {
	const r = /\n\tdnsRead\(\) \{\n[\s\S]*?\n\t\}/.exec(fs.readFileSync(`${R}/view/cortex/dashboard.js`, 'utf8'));
	if (!r) { console.log('FAIL dns reading: dnsRead() is not where it was'); bad = 1; return; }
	let next;
	const p = new Function('L', 'callDns', `return {${r[0]} };`)({ resolveDefault: (x) => x }, () => Promise.resolve(next));
	const enc = { servers: [ H(5053, CF, 'doh3', { addrs: [ ...A4, ...A6 ] }) ], fallback: false, connecting: false };
	const fall = { servers: [ P('1.1.1.1', null, { fallback: true }), P('8.8.8.8', null, { fallback: true }), P('9.9.9.9', null, { fallback: true }), P('4.4.4.4', null, { fallback: true }), P('4.4.4.5', null, { fallback: true }), P('4.4.4.6', null, { fallback: true }), H(5053, CF, 'doh3', { addrs: A4 }) ], fallback: true, connecting: false };
	const step = async (name, d, want) => { next = d; await p.dnsRead(); const g = want(p); console.log(`${g ? 'PASS' : 'FAIL'} dns reading: ${name}`); if (!g) bad = 1; };
	await step('encrypted', enc, (x) => x.dnsSt == enc && x.dnsNew); p.dnsNew = false;
	await step('the same again: no news', { ...enc }, (x) => !x.dnsNew);
	await step('connecting: the rows stay', { servers: [ H(5053, null, 'local', { up: false }) ], fallback: false, connecting: true }, (x) => x.dnsNew && x.dnsSt.connecting && x.dnsSt.servers == enc.servers);
	await step('plain DNS stands in', fall, (x) => x.dnsSt.fallback); p.dnsNew = false;
	await step('encrypted again: shown at the first reading', enc, (x) => x.dnsSt == enc && x.dnsNew);
	await step('news stays until it is drawn', enc, (x) => x.dnsNew);
	p.dnsNew = false;
	await step('a server less for one reading: not shown', { servers: [], fallback: false }, (x) => x.dnsSt == enc && !x.dnsNew);
})();
{
	const l = fs.readFileSync(`${R}/../../../root/usr/share/neophoenix/dot-servers`, 'utf8').split('\n').filter((x) => x && x[0] != '#').map((x) => x.split(' '));
	const miss = doh.PROVIDERS.filter((p) => !l.some((x) => x[0] == p[2] && /^[a-z0-9.-]+$/.test(x[1]))).map((p) => p[0]);
	const same = !miss.length && l.length == doh.PROVIDERS.length;
	console.log(same ? 'PASS dns servers: each has its DNS over TLS line' : `FAIL dns servers: no DNS over TLS line (dot-servers): ${miss.join(', ') || 'a line too many'}`);
	if (!same) bad = 1;
}
{
	/* the addresses the router uses over HTTPS are the ones the page shows */
	const l = fs.readFileSync(`${R}/../../../root/usr/share/neophoenix/doh-servers`, 'utf8').split('\n').filter((x) => x && x[0] != '#').map((x) => x.split(' '));
	const miss = doh.PROVIDERS.map((p) => [ p[2], doh.addrs({ resolver_url: p[2] }, 'doh').join(), p[4]?.h3 == 'v4' ]).concat([ [ doh.OWN.url('*'), doh.OWN.addrs, false ] ])
		.filter(([ u, a, h ]) => !l.some((x) => x[0] == u && x[1] == a && (x[2] == 'h3v4') == h)).map((x) => x[0]);
	const dl = fs.readFileSync(`${R}/../../../root/usr/share/neophoenix/dot-servers`, 'utf8').split('\n').map((x) => x.split(' '));
	doh.PROVIDERS.forEach((p) => { const x = dl.find((y) => y[0] == p[2]); if ((x?.[2] || p[3]) != doh.addrs({ resolver_url: p[2] }, 'dot').join()) miss.push(`DoT ${p[2]}`); });
	const same = !miss.length && l.length == doh.PROVIDERS.length + 1;
	console.log(same ? 'PASS dns servers: the page shows the addresses the router uses' : `FAIL dns servers: other addresses than doh-servers/dot-servers: ${miss.join(', ') || 'a line too many'}`);
	if (!same) bad = 1;
	const x = (s, p) => doh.addrs(s, p, s.force_ip_family).join(), q = { resolver_url: Q9 };
	const fam = x(q, 'doh3') == '9.9.9.9,149.112.112.112' && x({ ...q, force_ip_family: 'ipv6' }, 'doh3') == '2620:fe::fe,2620:fe::9' && doh.nameOf(doh.OWN.url('abc123')).startsWith('Control D');
	console.log(fam ? 'PASS dns servers: IP version, HTTP/3 over IPv4 only, own profile' : 'FAIL dns servers: IP version'); if (!fam) bad = 1;
}
/* the address padlock's tip: DDNS name, its service, the SSL provider */
{
	const names = new Function('baseclass', '_', fs.readFileSync(`${R}/cortex/ddns.js`, 'utf8'))({ extend: (x) => x }, (x) => x);
	const f = /\n\tsslNames\(fam, iface\) \{\n[\s\S]*?\n\t\}/.exec(fs.readFileSync(`${R}/view/cortex/dashboard.js`, 'utf8'));
	const S = (host, service, o) => ({ enabled: '1', interface: 'wan6', use_ipv6: '1', lookup_host: host, service_name: service, ...o });
	const C = (domain, issuer, o) => ({ domain, issuer, server: 'letsencrypt', exists: true, enabled: true, ...o });
	const tip = (name, svcs, certs, fam, want) => {
		const d = new Function('_', 'uci', 'ddns', `return {${f[0]} };`)((x) => x, { sections: () => svcs }, names); d.certs = certs;
		const got = d.sslNames(fam, 'wan').map((x) => `${x.logo ?? 'lock'}: ${x.tip}`).join('|');
		console.log(got === want ? `PASS padlock tip: ${name}` : `FAIL padlock tip: ${name}: ${JSON.stringify(got)}`); if (got !== want) bad = 1;
	};
	const cf = 'cloudflare.com-v4';
	tip('name, service, issuer', [ S('a.example.com', cf) ], [ C('a.example.com', 'ZeroSSL GmbH') ], 6, 'zerossl: a.example.com\nDDNS: Cloudflare\nSSL: ZeroSSL');
	tip('the file\'s issuer before the one set', [ S('a.example.com', 'duckdns.org') ], [ C('a.example.com', "Let's Encrypt", { server: 'zerossl' }) ], 6, "letsencrypt: a.example.com\nDDNS: Duck DNS\nSSL: Let's Encrypt");
	tip('Google', [ S('a.example.com', 'afraid.org-v2-token') ], [ C('a.example.com', 'Google Trust Services') ], 6, 'google: a.example.com\nDDNS: FreeDNS (afraid.org)\nSSL: Google Trust Services');
	tip('uploaded, own update URL', [ S('a.example.com', undefined) ], [ C('a.example.com', 'DigiCert Inc', { enabled: false, manual: true }) ], 6, 'lock: a.example.com\nDDNS: Custom update URL\nSSL: DigiCert Inc');
	tip('two names, one twice', [ S('a.example.com', cf), S('a.example.com', cf), S('b.example.com', 'he.net') ], [ C('a.example.com', 'ZeroSSL'), C('b.example.com', null) ], 6, "zerossl: a.example.com\nDDNS: Cloudflare\nSSL: ZeroSSL|letsencrypt: b.example.com\nDDNS: he.net\nSSL: Let's Encrypt");
	tip('no certificate, other family, off', [ S('a.example.com', cf), S('b.example.com', cf, { use_ipv6: '0' }), S('c.example.com', cf, { enabled: '0' }) ], [ C('b.example.com', 'x'), C('c.example.com', 'x') ], 6, '');
}
reads.then(() => process.exit(bad));
