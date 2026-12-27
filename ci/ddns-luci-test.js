// Advanced (LuCI) > Dynamic DNS as files/etc/uci-defaults/36-neophoenix-ddns-token
// leaves it: node ci/ddns-luci-test.js PATCHED-overview.js. Which fields its form
// has for an update address: a user name only where the address or a script takes one.
'use strict';
const src = require('fs').readFileSync(process.argv[2], 'utf8');
let bad = 0;
const ok = (name, got, want) => {
	console.log(got === want ? `PASS ddns page: ${name}` : `FAIL ddns page: ${name}: ${got}, not ${want}`);
	if (got !== want) bad = 1;
};
new Function(src);
const a = src.indexOf("o=s.taboption('basic',form.Value,'domain'"), b = src.indexOf("o=s.taboption('basic',form.Value,'param_enc'");
if (a < 0 || b < a) { console.log('FAIL ddns page: its fields are not where they were'); process.exit(1); }
const form = new Function('s', 'form', '_', 'service', `let o;${src.slice(a, b)}`);
const fields = (service, url) => {
	const f = [];
	form({ url, taboption: (t, c, name, title) => { const o = { name, title }; f.push(o); return o; } }, {}, (x) => x, service);
	return f.map((o) => `${o.title}${o.rmempty === false && o.modalonly ? '*' : ''}`).join(' ');
};
ok('Duck DNS: a token, no user name', fields('duckdns.org', 'https://www.duckdns.org/update?domains=[DOMAIN]&token=[PASSWORD]&ip=[IP]'), 'Domain* Token*');
ok('a user name and a password', fields('no-ip.com', 'http://[USERNAME]:[PASSWORD]@dynupdate.no-ip.com/nic/update?hostname=[DOMAIN]&myip=[IP]'), 'Domain* Username* Password*');
ok('a password alone', fields('he.net', 'http://[DOMAIN]:[PASSWORD]@dyn.dns.he.net/nic/update?hostname=[DOMAIN]&myip=[IP]'), 'Domain* Password*');
ok('a script (Cloudflare)', fields('cloudflare.com-v4', 'update_cloudflare_com_v4.sh'), 'Domain* Username* Password*');
ok('an address of one\'s own', fields('-', null), 'Domain* Username* Password*');
process.exit(bad);
