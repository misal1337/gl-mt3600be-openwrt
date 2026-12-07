// README screenshot of the NeoPhoenix dashboard, taken in the smoke-test VM
// (ci/smoke.sh with SHOT=1). The browser swaps a few router answers so the
// picture shows a Beryl 7 on an example ISP: the model, a WAN on the
// documentation addresses 203.0.113.0/24 and 2001:db8::/32, AT&T as the ISP
// and the LAN at 192.168.8.1. Everything else is the VM's own data.
//
//   node ci/shot.js <luci base url> <root password> <out.png>
'use strict';

const { chromium } = require('playwright');

const [ base, pw, out ] = process.argv.slice(2);
const now = Math.floor(Date.now() / 1000);

const WAN = {
	interface: 'wan', up: true, pending: false, available: true, autostart: true, dynamic: false,
	uptime: 3 * 86400 + 7 * 3600 + 12 * 60, l3_device: 'eth1', proto: 'dhcp', device: 'eth1', metric: 0,
	'ipv4-address': [ { address: '203.0.113.45', mask: 24 } ],
	'ipv6-address': [], 'ipv6-prefix': [], 'ipv6-prefix-assignment': [],
	route: [ { target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1', source: '0.0.0.0/0' } ],
	'dns-server': [ '1.1.1.1', '8.8.8.8' ], 'dns-search': [], neighbors: [], inactive: {}, data: {}
};
const WAN6 = Object.assign({}, WAN, {
	interface: 'wan6', proto: 'dhcpv6', device: '@wan', 'ipv4-address': [], 'dns-server': [],
	'ipv6-address': [ { address: '2001:db8:7018:4a2c:1c3e:5ff:fe21:9b40', mask: 64, preferred: 86400, valid: 172800 } ],
	route: [ { target: '::', mask: 0, nexthop: 'fe80::1', source: '::/0' } ]
});

function rewrite(obj, method, args, res) {
	if (obj == 'system' && method == 'board')
		return Object.assign(res, { model: 'GL.iNet GL-MT3600BE', board_name: 'glinet,gl-mt3600be', hostname: 'Beryl7' });

	if (obj == 'network.interface' && method == 'dump') {
		const ifs = (res.interface || []).filter((i) => !/^(wan|wan6|usb|usb6|trm_wwan6?)$/.test(i.interface));
		ifs.forEach((i) => {
			if (i.interface == 'lan') {
				i['ipv4-address'] = [ { address: '192.168.8.1', mask: 24 } ];
				i.route = [];
				i['dns-server'] = [];
			}
		});
		res.interface = ifs.concat([ WAN, WAN6 ]);
		return res;
	}

	if (obj == 'uci' && method == 'get' && args?.config == 'network' && res.values) {
		res.values.wan = { '.name': 'wan', '.type': 'interface', '.anonymous': false, proto: 'dhcp', device: 'eth1' };
		res.values.wan6 = { '.name': 'wan6', '.type': 'interface', '.anonymous': false, proto: 'dhcpv6', device: '@wan', cortex_v6pass: '1' };
		if (res.values.lan) Object.assign(res.values.lan, { proto: 'static', ipaddr: [ '192.168.8.1/24' ] });
		delete res.values.usb; delete res.values.usb6;
		return res;
	}

	/* a DDNS name with an SSL certificate, so the padlocks show */
	if (obj == 'uci' && method == 'get' && args?.config == 'ddns') {
		const svc = (n, v6) => ({ '.name': n, '.type': 'service', '.anonymous': false, enabled: '1', service_name: 'cloudflare.com-v4',
			lookup_host: 'beryl.example.com', use_ipv6: v6 ? '1' : '0', interface: 'wan' });
		return { values: { np_v4: svc('np_v4', false), np_v6: svc('np_v6', true) } };
	}

	if (obj == 'cortex.extra' && method == 'certs')
		return { certs: [ { section: 'np_beryl', domain: 'beryl.example.com', server: 'letsencrypt', enabled: true, exists: true,
			expires: 'Mar  7 00:00:00 2027 GMT', issuer: "Let's Encrypt", web: true } ], log: [] };

	if (obj == 'cortex.isp' && method == 'status')
		return { enabled: true, asn: 7018, name: 'AT&T', country: 'US', time: now - 600, error: null, pending: false };

	if (obj == 'cortex.update' && method == 'status')
		return Object.assign(res, { installed: Object.assign(res.installed || {}, { release: 'v0.2' }), compare: 'current', latest: { tag: 'v0.2' } });

	return res;
}

(async () => {
	const browser = await chromium.launch();
	const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, colorScheme: 'dark' });
	const page = await ctx.newPage();

	await page.route('**/ubus/**', async (route) => {
		const req = route.request();
		let body;
		try { body = JSON.parse(req.postData() || 'null'); } catch (e) { body = null; }
		const resp = await route.fetch();
		if (!body) return route.fulfill({ response: resp });

		let json = await resp.json();
		const calls = Array.isArray(body) ? body : [ body ];
		const outs = Array.isArray(json) ? json : [ json ];

		calls.forEach((c, n) => {
			const r = outs[n];
			const p = c?.params || [];
			/* the VM has no ddns config: answer for it even when uci says "not found" */
			if (c?.method == 'call' && Array.isArray(r?.result) && (r.result[0] == 0 || (p[1] == 'uci' && p[3]?.config == 'ddns')))
				r.result = [ 0, rewrite(p[1], p[2], p[3], r.result[1] ?? {}) ];
		});

		return route.fulfill({ response: resp, json: Array.isArray(json) ? outs : outs[0] });
	});

	await page.goto(`${base}/`);
	await page.fill('input[name="luci_username"]', 'root').catch(() => {});
	await page.fill('input[name="luci_password"]', pw);
	await Promise.all([ page.waitForNavigation(), page.press('input[name="luci_password"]', 'Enter') ]);
	await page.goto(`${base}/admin/dashboard`);
	await page.waitForSelector('.u-console', { timeout: 30000 });
	await page.waitForTimeout(12000);	/* charts, latency, ISP logo */
	/* the header and the device card: the charts have no history in a fresh VM */
	const box = await page.locator('.u-console').first().boundingBox();
	await page.screenshot({ path: out, clip: { x: 0, y: 0, width: Math.ceil(box.x + box.width + 16), height: Math.ceil(box.y + box.height + 16) } });
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await browser.close();
	console.log(`screenshot: ${out}`);
})().catch((e) => { console.error(e); process.exit(1); });
