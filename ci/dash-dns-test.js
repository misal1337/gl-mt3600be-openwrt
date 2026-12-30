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
let bad = 0;
const ok = (name, servers, iface, vpn, want, up, from) => {
	v.dnsSt = servers && { servers, from: from ?? null }; v.snap = { uplink: up ?? { kind: 'wan' } };
	const got = v.dnsRows(iface && { interface: iface }, vpn).map(([ k, c ]) => `${k}=${text(c)}`).join('; ');
	console.log(got === want ? `PASS dns rows: ${name}` : `FAIL dns rows: ${name}:\n  ${got}\n  not ${want}`);
	if (got !== want) bad = 1;
};
const P = (addr, iface, o) => ({ addr, port: 53, iface: iface ?? null, proto: 'plain', up: true, ...o });
const H = (port, url, proto, o) => ({ addr: '127.0.0.1', port, iface: null, proto, url, up: true, ...o });
const CF = 'https://cloudflare-dns.com/dns-query', Q9 = 'https://dns.quad9.net/dns-query';
const two = [ P('9.9.9.9', 'wan'), P('8.8.4.4', 'wan'), P('2001:db8::1', 'wan6'), P('192.168.1.1', 'trm_wwan'), P('2001:db8::9', 'trm_wwan6') ];
ok('the connection shown, plain: no padlock', two, 'wan', false, 'Primary DNS=9.9.9.9; Secondary DNS=8.8.4.4; Primary IPv6 DNS=2001:db8::1');
ok('the other connection', two, 'trm_wwan', false, 'Primary DNS=192.168.1.1; Primary IPv6 DNS=2001:db8::9');
ok('each connection its own, whichever is asked most', two, 'wan', false, 'Primary DNS=9.9.9.9; Secondary DNS=8.8.4.4; Primary IPv6 DNS=2001:db8::1', null, 'trm_wwan');
ok('Encrypted DNS, for every connection', [ H(5053, CF, 'doh3'), H(5054, Q9, 'doh') ], 'wan', false, 'Primary DNS=[lock] DoH3 Cloudflare; Secondary DNS=[lock] DoH Quad9');
ok('a server of one\'s own', [ H(5053, 'https://dns.example.net/q', 'doh') ], 'wan', false, 'Primary DNS=[lock] DoH dns.example.net');
ok('its proxy is not running', [ H(5053, null, 'local', { up: false }) ], 'wan', false, 'Primary DNS=Not running');
ok('fallback: plain servers, no padlock', [ P('1.1.1.1', null, { fallback: true }), P('9.9.9.9', null, { fallback: true }), H(5053, CF, 'doh') ], 'wan', false, 'Primary DNS=1.1.1.1; Secondary DNS=9.9.9.9');
ok('through a VPN', [ P('10.0.0.243', null, { proto: 'vpn', dev: 'pia0' }) ], 'pia0', true, 'Primary DNS=[lock] VPN 10.0.0.243');
ok('DNS over TLS, DNSCrypt', [ P('127.0.0.1', null, { port: 5453, proto: 'dot', name: 'stubby' }), P('127.0.0.1', null, { port: 5454, proto: 'dnscrypt', name: 'dnscrypt-proxy' }) ], 'wan', false, 'Primary DNS=[lock] DoT stubby; Secondary DNS=[lock] DNSCrypt dnscrypt-proxy');
ok('four servers', [ P('1.1.1.1', 'wan'), P('1.0.0.1', 'wan'), P('8.8.8.8', 'wan'), P('9.9.9.9', 'wan') ], 'wan', false, 'Primary DNS=1.1.1.1; Secondary DNS=1.0.0.1 +2');
ok('no connection', [], null, false, 'Primary DNS=-');
ok('Access Point mode', [ P('192.168.1.1', 'lan') ], null, false, 'Primary DNS=192.168.1.1', { kind: 'lan' });
ok('the router gives no answer: no rows', null, 'wan', false, '');
{
	const l = fs.readFileSync(`${R}/../../../root/usr/share/neophoenix/dot-servers`, 'utf8').split('\n').filter((x) => x && x[0] != '#').map((x) => x.split(' '));
	const miss = doh.PROVIDERS.filter((p) => !l.some((x) => x[0] == p[2] && /^[a-z0-9.-]+$/.test(x[1]))).map((p) => p[0]);
	const same = !miss.length && l.length == doh.PROVIDERS.length;
	console.log(same ? 'PASS dns servers: each has its DNS over TLS line' : `FAIL dns servers: no DNS over TLS line (dot-servers): ${miss.join(', ') || 'a line too many'}`);
	if (!same) bad = 1;
}
process.exit(bad);
