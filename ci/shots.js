// README screenshots of NeoPhoenix, taken in the smoke-test VM (ci/smoke.sh
// with SHOT=1): 1920 x 1080 at 100 % scale, the whole window, one set per
// router. The browser swaps the router's answers for an example home: AT&T
// on the WAN port, a Verizon Wi-Fi network through the repeater, a tailnet
// with US relays and an AmneziaWG tunnel. Every address is from the
// documentation ranges (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24,
// 2001:db8::/32) or private; every MAC is locally administered (02:...);
// names, keys and the e-mail address are made up. Nothing comes from a
// real router or account.
//
//   node ci/shots.js <luci base url> <root password> <out dir> <beryl7|berylax>
'use strict';

const fs = require('fs');
const { chromium } = require('playwright');

const [ base, pw, outDir, device = 'beryl7' ] = process.argv.slice(2);
const now = Math.floor(Date.now() / 1000);
const AX = device == 'berylax';
/* US Eastern, as the browser below: the clock and the chart agree */
const TZOFF = (() => {
	const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
		year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(now * 1000)).map((x) => [ x.type, +x.value ]));
	return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000) - now;
})();

/* the two routers: what differs on screen */
const D = AX ? {
	model: 'GL.iNet GL-MT3000', board: 'glinet,gl-mt3000', host: 'BerylAX', mem: 512,
	lanSpeed: '1000F', lanModes: [ '10baseT-Full', '100baseT-Full', '1000baseT-Full' ],
	wanChip: 'MaxLinear GPY211', lanChip: 'MediaTek MT7981',
	/* Wi-Fi 6 (AX3000): 2x2 HE80 on 2.4 GHz is not offered, HE40 574 Mbit/s; 5 GHz HE160 2402 Mbit/s */
	ht2: 'HE40', ht5: 'HE160', hw: 'ac/ax/b/g/n', mode: 'ax', staRate: 2401900, staHt: 'HE160', repRate: 2401.9
} : {
	model: 'GL.iNet GL-MT3600BE', board: 'glinet,gl-mt3600be', host: 'Beryl7', mem: 1024,
	lanSpeed: '2500F', lanModes: [ '10baseT-Full', '100baseT-Full', '1000baseT-Full', '2500baseT-Full' ],
	wanChip: 'Realtek RTL8221B-VB-CG', lanChip: 'MediaTek MT7987',
	/* Wi-Fi 7 (BE3600): 2.4 GHz EHT40 688 Mbit/s; 5 GHz EHT160 2882 Mbit/s */
	ht2: 'EHT40', ht5: 'EHT160', hw: 'ac/ax/b/be/g/n', mode: 'be', staRate: 2882400, staHt: 'EHT160', repRate: 2882.4
};

const SSID = 'Beryl Home', UPLINK = 'Verizon_7QK4DX';
const mac = (n) => `02:00:5e:10:00:${n.toString(16).padStart(2, '0')}`;

/* ---- interfaces ------------------------------------------------------- */

const iface = (o) => Object.assign({
	up: true, pending: false, available: true, autostart: true, dynamic: false, metric: 0,
	'ipv4-address': [], 'ipv6-address': [], 'ipv6-prefix': [], 'ipv6-prefix-assignment': [],
	route: [], 'dns-server': [], 'dns-search': [], neighbors: [], inactive: {}, data: {}
}, o);

const WAN = iface({ interface: 'wan', proto: 'dhcp', device: 'eth0', l3_device: 'eth0', metric: 1,
	uptime: 12 * 86400 + 4 * 3600 + 37 * 60,
	'ipv4-address': [ { address: '203.0.113.45', mask: 24 } ],
	route: [ { target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1', source: '0.0.0.0/0' } ],
	'dns-server': [ '1.1.1.1', '8.8.8.8' ] });
const WAN6 = iface({ interface: 'wan6', proto: 'dhcpv6', device: '@wan', l3_device: 'eth0', uptime: WAN.uptime,
	'ipv6-address': [ { address: '2001:db8:7018:4a2c::1', mask: 64, preferred: 86400, valid: 172800 } ],
	'ipv6-prefix': [ { address: '2001:db8:7018:4a00::', mask: 56, preferred: 86400, valid: 172800 } ],
	route: [ { target: '::', mask: 0, nexthop: 'fe80::1', source: '::/0' } ] });
const WWAN = iface({ interface: 'trm_wwan', proto: 'dhcp', device: 'phy0.1-sta0', l3_device: 'phy0.1-sta0', metric: 2,
	uptime: 3 * 86400 + 7 * 3600 + 12 * 60,
	'ipv4-address': [ { address: '192.168.1.157', mask: 24 } ],
	route: [ { target: '0.0.0.0', mask: 0, nexthop: '192.168.1.1', source: '0.0.0.0/0' } ],
	'dns-server': [ '192.168.1.1' ] });
const TS = iface({ interface: 'tailscale', proto: 'none', device: 'tailscale0', l3_device: 'tailscale0', uptime: WAN.uptime });
const AWG = iface({ interface: 'awgin', proto: 'amneziawg', device: 'awgin', l3_device: 'awgin', uptime: 2 * 3600 + 14 * 60,
	'ipv4-address': [ { address: '10.8.0.2', mask: 32 } ] });

/* ---- uci -------------------------------------------------------------- */

function sections(list) {
	const out = {};
	list.forEach(([ name, type, opts ], i) => {
		out[name] = Object.assign({ '.anonymous': /^cfg/.test(name), '.type': type, '.name': name, '.index': i }, opts);
	});
	return out;
}

const UCI = {
	network: (vm) => {
		const keep = Object.values(vm || {}).filter((s) => s['.type'] == 'globals' || s['.name'] == 'loopback');
		return sections(keep.map((s) => [ s['.name'], s['.type'], Object.fromEntries(Object.entries(s).filter(([ k ]) => k[0] != '.')) ]).concat([
			[ 'cfg030f15', 'device', { name: 'br-lan', type: 'bridge', ports: [ 'eth1' ] } ],
			[ 'lan', 'interface', { device: 'br-lan', proto: 'static', ipaddr: [ '192.168.8.1/24' ], ip6assign: '60' } ],
			[ 'wan', 'interface', { device: 'eth0', proto: 'dhcp', metric: '1' } ],
			[ 'wan6', 'interface', { device: 'eth0', proto: 'dhcpv6', cortex_v6pass: '1' } ],
			[ 'trm_wwan', 'interface', { proto: 'dhcp', metric: '2' } ],
			[ 'trm_wwan6', 'interface', { proto: 'dhcpv6', device: '@trm_wwan' } ],
			[ 'tailscale', 'interface', { proto: 'none', device: 'tailscale0' } ],
			[ 'awgin', 'interface', { proto: 'amneziawg', addresses: [ '10.8.0.2/32' ], cortex_label: 'United States',
				private_key: 'cGxhY2Vob2xkZXIta2V5LWZvci1zY3JlZW5zaG90cz0=' } ],
			[ 'cfg0b0f15', 'device', { name: 'eth1' } ],
			[ 'cfg0c0f15', 'device', { name: 'br-guest', type: 'bridge' } ],
			[ 'Guest', 'interface', { device: 'br-guest', proto: 'static', ipaddr: [ '192.168.9.1/24' ] } ]
		]));
	},
	wireless: () => sections([
		[ 'trm_uplink1', 'wifi-iface', { mode: 'sta', network: 'trm_wwan', device: 'radio1', ssid: UPLINK, encryption: 'sae', key: 'example-passphrase', disabled: '0' } ],
		[ 'radio0', 'wifi-device', { type: 'mac80211', path: 'platform/soc/18000000.wifi', band: '2g', channel: '6', htmode: D.ht2, country: 'US', cell_density: '0' } ],
		[ 'default_radio0', 'wifi-iface', { device: 'radio0', network: 'lan', mode: 'ap', ssid: SSID, encryption: 'sae-mixed', ieee80211w: '1', key: 'example-passphrase' } ],
		[ 'radio1', 'wifi-device', { type: 'mac80211', path: 'platform/soc/18000000.wifi+1', band: '5g', channel: '36', htmode: D.ht5, country: 'US', cell_density: '0' } ],
		[ 'default_radio1', 'wifi-iface', { device: 'radio1', network: 'lan', mode: 'ap', ssid: SSID, encryption: 'sae-mixed', ieee80211w: '1', key: 'example-passphrase' } ]
	]),
	mwan3: () => {
		const track = { enabled: '1', family: 'ipv4', initial_state: 'online', track_method: 'ping', track_ip: [ '1.1.1.1', '8.8.8.8', '9.9.9.9' ],
			reliability: '1', count: '1', timeout: '2', interval: '5', failure_interval: '5', recovery_interval: '5', down: '3', up: '3' };
		return sections([
			[ 'globals', 'globals', { mmx_mask: '0x0F00' } ],
			[ 'wan', 'interface', track ], [ 'wan_m', 'member', { interface: 'wan', metric: '1', weight: '1' } ],
			[ 'trm_wwan', 'interface', track ], [ 'trm_wwan_m', 'member', { interface: 'trm_wwan', metric: '2', weight: '1' } ],
			[ 'np_policy', 'policy', { use_member: [ 'wan_m', 'trm_wwan_m' ], last_resort: 'default' } ],
			[ 'np_default', 'rule', { dest_ip: '0.0.0.0/0', family: 'ipv4', use_policy: 'np_policy' } ]
		]);
	},
	neophoenix: (vm) => Object.assign({}, vm, { multiwan: { '.anonymous': false, '.type': 'multiwan', '.name': 'multiwan', '.index': 90,
		enabled: '1', mode: 'failover', track_ip: [ '1.1.1.1', '8.8.8.8', '9.9.9.9' ], order: [ 'wan', 'trm_wwan' ] } }),
	system: (vm) => {
		const out = Object.assign({}, vm);
		const sid = Object.keys(out).find((k) => out[k]['.type'] == 'system') || 'cfg01e48a';
		out[sid] = Object.assign({ '.anonymous': true, '.type': 'system', '.name': sid, '.index': 0 }, out[sid] || {},
			{ hostname: D.host, timezone: 'EST5EDT,M3.2.0,M11.1.0', zonename: 'America/New York' });
		return out;
	},
	dhcp: (vm) => {
		const pools = sections([
			[ 'lan', 'dhcp', { interface: 'lan', start: '100', limit: '150', leasetime: '12h', dhcpv6: 'server', ra: 'server' } ],
			[ 'guest', 'dhcp', { interface: 'Guest', start: '100', limit: '150', leasetime: '2h' } ]
		]);
		pools.lan['.index'] = 80;
		pools.guest['.index'] = 81;
		return Object.assign({}, vm, pools);
	},
	cortex: (vm) => Object.assign({}, vm, sections([
		[ 'setup', 'setup', { done: '1', reason: 'customised' } ],
		[ 'doh', 'doh', { dns_defaults: '1' } ],
		[ 'ui', 'ui', { tz_auto: '1', clock_24h: '0' } ]
	])),
	ddns: () => {
		const svc = (v6) => ({ enabled: '1', service_name: 'cloudflare.com-v4', lookup_host: 'beryl.example.com', use_ipv6: v6 ? '1' : '0', interface: 'wan' });
		return sections([ [ 'np_v4', 'service', svc(false) ], [ 'np_v6', 'service', svc(true) ] ]);
	}
};

/* ---- Wi-Fi ------------------------------------------------------------ */

const hardware = { id: [ 5315, AX ? 31105 : 31123, 5315 ], name: AX ? 'MediaTek MT7981' : 'MediaTek MT7990' };

function iw(dev) {
	const sta = dev == 'phy0.1-sta0', g5 = dev != 'phy0.0-ap0';
	return {
		phy: 'phy0', ssid: sta ? UPLINK : SSID, bssid: sta ? '02:00:5e:20:00:01' : mac(g5 ? 0xa5 : 0xa2), country: 'US',
		mode: sta ? 'Client' : 'Master', channel: g5 ? 36 : 6, center_chan1: g5 ? 50 : 6, frequency: g5 ? 5180 : 2437,
		txpower: g5 ? 27 : 26, quality: sta ? 68 : undefined, quality_max: 70, signal: sta ? -38 : undefined, noise: g5 ? -92 : -88,
		bitrate: sta ? D.staRate : undefined,
		encryption: { enabled: true, wpa: sta ? [ 3 ] : [ 2, 3 ], authentication: sta ? [ 'sae' ] : [ 'psk', 'sae' ], ciphers: [ 'ccmp' ] },
		htmodes: [ 'HT20', 'HT40', 'VHT20', 'VHT40', 'VHT80', 'VHT160', 'HE20', 'HE40', 'HE80', 'HE160' ].concat(AX ? [] : [ 'EHT20', 'EHT40', 'EHT80', 'EHT160' ]),
		hwmodes: AX ? [ 'ac', 'ax', 'b', 'g', 'n' ] : [ 'ac', 'ax', 'b', 'be', 'g', 'n' ], hwmodes_text: D.hw, hwmode: D.mode,
		htmode: sta ? D.staHt : (g5 ? D.ht5 : D.ht2), hardware
	};
}

function wifiStatus(withIw) {
	const w = UCI.wireless();
	const out = {};
	[ 'radio0', 'radio1' ].forEach((r, n) => {
		const c = w[r];
		const devs = { default_radio0: 'phy0.0-ap0', default_radio1: 'phy0.1-ap0', trm_uplink1: 'phy0.1-sta0' };
		const ifs = Object.values(w).filter((s) => s['.type'] == 'wifi-iface' && s.device == r).map((s) => Object.assign({
			section: s['.name'],
			config: { network: [ s.network ], device: [ r ], mode: s.mode, disabled: false, encryption: s.encryption, key: s.key, ssid: s.ssid, radios: [ n ] },
			ifname: devs[s['.name']], vlans: [], stations: []
		}, withIw ? { iwinfo: iw(devs[s['.name']]) } : {}));
		out[r] = Object.assign({ up: true, pending: false, autostart: true, disabled: false, retry_setup_failed: false,
			config: { type: 'mac80211', band: c.band, channel: c.channel, country: 'US', htmode: c.htmode, path: c.path, radio: n },
			interfaces: ifs }, withIw ? { iwinfo: iw(n ? 'phy0.1-ap0' : 'phy0.0-ap0') } : {});
	});
	return out;
}

/* the clients: made-up names, locally administered MACs */
const CLIENTS = [
	[ 'MacBook-Pro', 5, 'phy0.1-ap0', -41, 1729 ], [ 'iPhone', 6, 'phy0.1-ap0', -48, 1201 ], [ 'Pixel-9', 7, 'phy0.1-ap0', -55, 960 ],
	[ 'iPad', 8, 'phy0.1-ap0', -59, 864 ], [ 'Living-Room-TV', 9, 'phy0.1-ap0', -52, 1201 ], [ 'Echo-Dot', 10, 'phy0.0-ap0', -61, 72 ],
	[ 'Thermostat', 11, 'phy0.0-ap0', -66, 65 ], [ 'HP-Printer', 12, 'phy0.0-ap0', -58, 144 ], [ 'Desktop-PC', 13, null ],
	[ 'NAS', 14, null ], [ 'Nintendo-Switch', 15, 'phy0.1-ap0', -63, 433 ]
];
const leases = () => ({
	dhcp_leases: CLIENTS.map(([ name, n ]) => ({ hostname: name, ipaddr: `192.168.8.${100 + n}`, macaddr: mac(n), expires: 36000 + n * 97 })),
	dhcp6_leases: []
});
const assoc = (dev) => ({ results: CLIENTS.filter((c) => c[2] == dev).map(([ , n, , sig, rate ]) => ({
	mac: mac(n).toUpperCase(), signal: sig, signal_avg: sig, noise: -92, inactive: 120, connected_time: 3600 * (n % 7 + 1), authorized: true,
	rx: { rate: rate * 1000, mhz: 80, packets: 100000 * n, ht: false, vht: false, he: true }, tx: { rate: rate * 1000, mhz: 80, packets: 90000 * n, he: true },
	rx_bytes: 2e8 * n, tx_bytes: 9e8 * n
})) });

const FREQS = [ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11 ].map((c) => ({ band: 2, channel: c, mhz: 2407 + 5 * c, restricted: false, flags: [], active: c == 6 }))
	.concat([ 36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165 ]
		.map((c) => ({ band: 5, channel: c, mhz: 5000 + 5 * c, restricted: false, flags: c >= 52 && c <= 144 ? [ 'dfs' ] : [], active: c == 36 })));
const POWERS = Array.from({ length: 28 }, (_, d) => ({ dbm: d, mw: Math.round(10 ** (d / 10)), active: d == 27 }));
const COUNTRIES = [ [ '00', 'World' ], [ 'AU', 'Australia' ], [ 'CA', 'Canada' ], [ 'DE', 'Germany' ], [ 'FR', 'France' ], [ 'GB', 'United Kingdom' ],
	[ 'IN', 'India' ], [ 'JP', 'Japan' ], [ 'MX', 'Mexico' ], [ 'US', 'United States' ] ].map(([ c, n ]) => ({ code: c, country: n, iso3166: c, active: c == 'US' }));

/* ---- history: traffic (rrdtool fetch), latency, health ---------------- */

const wave = (t, seed) => {
	const h = new Date(t * 1000).getUTCHours() - 5;	/* US Eastern */
	const day = 0.35 + 0.65 * Math.max(0, Math.sin(((h + 24) % 24 - 7) / 17 * Math.PI));
	const n = Math.sin(t / 1700 + seed) * 0.5 + Math.sin(t / 530 + seed * 3) * 0.3 + Math.sin(t / 97 + seed * 7) * 0.2;
	return Math.max(0.02, day * (0.75 + 0.35 * n));
};

function rrdFetch(params) {
	const file = String(params[1] || ''), flag = (k) => { const i = params.indexOf(k); return i >= 0 ? String(params[i + 1]) : null; };
	const res = +flag('-r') || 300, start = flag('-s') || '-1d', end = flag('-e');
	const span = { '-1h': 3600, '-1d': 86400, '-1w': 604800, '-30d': 2592000 }[start];
	const t1 = Math.floor((end && /^\d+$/.test(end) ? +end : now) / res) * res;
	const t0 = span ? t1 - span : /^\d+$/.test(start) ? Math.floor(+start / res) * res : t1 - 86400;
	const ct = /conntrack/.test(file), wifi = /phy|wlan/.test(file);
	const scale = /eth0/.test(file) ? 0.42 : /phy0\.1-sta0/.test(file) ? 0.18 : wifi ? 0.6 : 0.8;
	let out = ct ? '                 value\n\n' : '                 rx tx\n\n';
	for (let t = t0 + res; t <= t1; t += res) {
		if (ct) out += `${t}: ${(180 + 420 * wave(t, 4)).toFixed(4)}e+00\n`;
		else out += `${t}: ${(scale * 5.2e6 * wave(t, 1)).toExponential(10)} ${(scale * 6.1e5 * wave(t, 2)).toExponential(10)}\n`;
	}
	return { code: 0, stdout: out, stderr: '' };
}

function latHistory(target, range) {
	const span = range == '1h' ? 3600 : 86400, step = 60, base = { google: 14, microsoft: 19, cloudflare: 9 }[target] ?? 15;
	const points = [];
	for (let t = now - span; t <= now; t += step) {
		const avg = base + 3 * wave(t, base) + (Math.sin(t / 2900) > 0.97 ? 9 : 0);
		points.push([ t, +avg.toFixed(1), +(avg - 1.6).toFixed(1), +(avg + 4.1).toFixed(1), 0 ]);
	}
	return { target, range, points };
}

function health() {
	const wans = { wan: [], trm_wwan: [] };
	for (let t = Math.floor(now / 3600) * 3600 - 30 * 86400; t < now - 3600; t += 3600) {
		const k = t / 3600;
		wans.wan.push([ t, k % 97 == 5 ? null : k % 41 == 3 ? 48.2 : +(11 + 6 * wave(t, 1)).toFixed(1) ]);
		wans.trm_wwan.push([ t, k % 53 == 11 ? 41.7 : +(16 + 8 * wave(t, 3)).toFixed(1) ]);
	}
	return { wans, now, boot: now - 12 * 86400 - 4 * 3600, down: {} };
}

/* the latency tiles: Google, Microsoft, Cloudflare */
function LATENCY(vm) {
	const T = [ [ 'google', 'Google', 'google.com', 14 ], [ 'microsoft', 'Microsoft', 'microsoft.com', 19 ], [ 'cloudflare', 'Cloudflare', 'cloudflare.com', 9 ] ];
	const t = T.map(([ id, name, host, ms ]) => ({ id, name, host, enabled: true, method: 'auto', probe: 'icmp', error: null,
		current: ms + 1.3, avg: ms, min: ms - 2, max: ms + 7, jitter: 1, loss: 0, samples: 60, last: now,
		spark: latHistory(id, '1h').points.slice(-60).map(([ ts, a ]) => [ ts, a, 0 ]),
		icon: (vm?.targets || []).find((x) => x.id == id)?.icon ?? null }));
	return Object.assign({}, vm, { running: true, enabled: true, interval: 60, updated: now, max: 6, shown: 3, targets: t });
}

/* what the client identifier found, for the device pictures */
const KIND = { 'MacBook-Pro': [ 'laptop', 'Apple', 'macOS' ], iPhone: [ 'phone', 'Apple', 'iOS' ], 'Pixel-9': [ 'phone', 'Google', 'Android' ],
	iPad: [ 'tablet', 'Apple', 'iPadOS' ], 'Living-Room-TV': [ 'tv', 'Samsung', 'Tizen' ], 'Echo-Dot': [ 'speaker', 'Amazon', null ],
	Thermostat: [ 'iot', 'Google', null ], 'HP-Printer': [ 'printer', 'HP', null ], 'Desktop-PC': [ 'desktop', 'Micro-Star', 'Windows' ],
	NAS: [ 'server', 'Synology', 'Linux' ], 'Nintendo-Switch': [ 'console', 'Nintendo', null ] };
const IDENT = () => ({ updated: now, running: true, rates: { conns: 412, rx: 3400000, tx: 410000, down: 61, up: 74 },
	clients: Object.fromEntries(CLIENTS.map(([ name, n ]) => { const [ cls, vendor, os ] = KIND[name];
		return [ mac(n).toUpperCase(), { name, name_source: 'dhcp', fqdn: name, vendor, vendor_source: 'oui', private_mac: false, brand: null,
			class: cls, os, model: null, icon: cls, confidence: 80, services: [], evidence: [ 'dhcp' ], dev_id: null, dev_name: null,
			ipaddr: `192.168.8.${100 + n}`, first_seen: now - 30 * 86400, last_seen: now, alias: null, note: null } ]; })) });

/* Channel AI: a US radio with radar detection and 160 MHz */
function CHANAI(vm) {
	const ch5 = FREQS.filter((f) => f.band == 5).map((f) => ({ channel: f.channel, freq: f.mhz, dfs: f.flags.indexOf('dfs') >= 0, block_dfs: false,
		in_plan: true, usable: true, reason: null }));
	const ch2 = FREQS.filter((f) => f.band == 2).map((f) => ({ channel: f.channel, freq: f.mhz, dfs: false, block_dfs: false, in_plan: true, usable: true, reason: null }));
	const samples = Array.from({ length: 60 }, (_, i) => [ now - (60 - i) * 60, 0.03 + 0.02 * wave(now - i * 60, 5), -92, 4 ]);
	const radio = (name, band, ch, freq, cf, width, htmode, phy, chans, w160) => ({
		name, band, up: true, enabled_ai: true, state: 'idle', reason: null, ifname: phy + '-ap0', phy, channel: ch, freq, center_freq1: cf, width, htmode,
		uci_channel: String(ch), country: 'US', phy_name: 'phy0', dfs: { available: band == '5g', capable: band == '5g', reason: null },
		band_default: band == '2g', scan: { supported: false, reason: 'no_ap_scan', detail: null }, dfs_region: 'fcc',
		radar_widths: band == '5g' ? [ 20, 40, 80, 160 ] : [], width160: w160, score: 0.04, score_basis: 'sample', ext_busy: 0.03,
		noise: band == '5g' ? -92 : -88, stations: band == '5g' ? 6 : 3, last_sample: now, last_scan: null, plan: null, job: null,
		last_run: now - 20 * 3600, last_request: null, channels: chans, plan_channels: [], samples, last_move: null, next_auto_move: null });
	return Object.assign({}, vm, { updated: now, enabled: true, nightly: true, nightly_apply: true, remember_channel: false, overlap_2g: false,
		busy_bytes: 1000000, max_stations: 16, tz_offset: TZOFF, window: { start: '03:00', end: '05:00', slot: '03:24' }, call: null, last_flash: null, running: true,
		radios: [
			radio('radio0', '2g', 6, 2437, AX ? 2447 : 2447, 40, D.ht2, 'phy0.0', ch2, { available: false, reason: 'band', reasons: [ 'band' ], blocks: [] }),
			radio('radio1', '5g', 36, 5180, 5250, 160, D.ht5, 'phy0.1', ch5, { available: true, reason: null, reasons: [], blocks: [ '36-64', '100-128' ] })
		] });
}

/* ---- Tailscale and AmneziaWG ------------------------------------------ */

const peer = (name, os, ip, v6, online, relay, seen) => ({
	id: `n${ip.split('.').join('')}CNTRL`, name, host: name, dns: `${name}.tail4a7c2e.ts.net.`, ips: [ ip, v6 ], os, online,
	exit_node: false, exit_node_option: name == 'home-server', last_seen: online ? '0001-01-01T00:00:00Z' : new Date((now - seen) * 1000).toISOString(),
	rx: online ? 48213345 : 0, tx: online ? 9134877 : 0, relay, direct: online && relay == 'nyc' ? '198.51.100.23:41641' : null
});

const TAILSCALE = () => ({
	installed: true, version: '1.106.5', latest: null, enabled: true, running: true,
	job: { state: 'done', message: 'Tailscale 1.106.5 is installed', time: now - 86400 }, api_key: false, keep: true,
	keep_state: { saved: true, time: now - 3600 }, keep_job: null,
	backend: {
		state: 'Running', auth_url: null,
		self: { id: 'nSelfCNTRL', name: D.host.toLowerCase(), host: D.host.toLowerCase(), dns: `${D.host.toLowerCase()}.tail4a7c2e.ts.net.`,
			ips: [ '100.101.12.34', 'fd7a:115c:a1e0::6c01:c22' ], os: 'linux', online: true, exit_node: false, exit_node_option: true,
			last_seen: '0001-01-01T00:00:00Z', rx: 0, tx: 0, relay: 'nyc', direct: null },
		tailnet: 'alex@example.com', magic_dns: 'tail4a7c2e.ts.net', health: [],
		peers: [
			peer('macbook-pro', 'macOS', '100.88.41.7', 'fd7a:115c:a1e0::5a01:2907', true, 'nyc', 0),
			peer('iphone-16', 'iOS', '100.92.115.64', 'fd7a:115c:a1e0::9e01:7340', true, 'ord', 0),
			peer('home-server', 'linux', '100.71.3.200', 'fd7a:115c:a1e0::4701:3c8', true, 'nyc', 0),
			peer('office-pc', 'windows', '100.104.77.19', 'fd7a:115c:a1e0::b601:4d13', false, 'dfw', 7200),
			peer('pixel-9', 'android', '100.66.200.5', 'fd7a:115c:a1e0::4201:c805', false, 'lax', 26 * 3600)
		],
		login_log: null
	},
	prefs: { want_running: true, hostname: D.host.toLowerCase(), exit_node_id: '', exit_node_ip: '', exit_node_allow_lan: false,
		advertise_routes: [ '192.168.8.0/24' ], advertise_exit_node: true, accept_routes: false, accept_dns: true, shields_up: false, ssh: false, auto_update: true },
	traffic: { rx: 1893351222, tx: 574112908 }, taildrop: null
});

const NETCHECK = () => ({
	udp: true, ipv4: true, ipv6: true, varies: false, upnp: false, pmp: false, pcp: false, captive: false,
	public_v4: '203.0.113.45:41641', public_v6: '[2001:db8:7018:4a2c::1]:41641',
	home: { code: 'nyc', name: 'New York City', ms: 9 },
	relays: [ [ 1, 'nyc', 'New York City', 9 ], [ 7, 'ord', 'Chicago', 24 ], [ 9, 'dfw', 'Dallas', 38 ], [ 11, 'mia', 'Miami', 33 ],
		[ 17, 'den', 'Denver', 52 ], [ 13, 'sea', 'Seattle', 71 ], [ 12, 'lax', 'Los Angeles', 66 ], [ 2, 'sfo', 'San Francisco', 69 ] ]
		.map(([ id, code, name, ms ]) => ({ id, code, name, ms, v4: ms, v6: ms + 1 })),
	endpoints: [ '203.0.113.45:41641', '192.168.8.1:41641' ]
});

const AMNEZIA = () => ({
	installed: true, version: 'amneziawg-tools v3.1.20260812 - https://amnezia.org',
	tunnels: { awgin: {
		public_key: 'ZXhhbXBsZS1wdWJsaWMta2V5LWZvci10aGUtcm91dGVyPQ==', listen_port: 51820,
		peers: [ { public_key: 'ZXhhbXBsZS1wdWJsaWMta2V5LWZvci10aGUtc2VydmVyPQ==', endpoint: '198.51.100.77:51820',
			allowed_ips: [ '0.0.0.0/0', '::/0' ], latest_handshake: now - 42, rx: 1873442118, tx: 241066930 } ],
		where: { country: 'United States', cc: 'US', city: 'Ashburn, Virginia', isp: 'Example Cloud' }
	} }
});

/* ---- the rest --------------------------------------------------------- */

const REPEATER = () => ({
	enabled: true, running: true, state: 'connected, net ok/100', portal: null, internet: true,
	station: { radio: 'radio1', ssid: UPLINK, bssid: null }, mac: null,
	wwan: { up: true, ipv4: '192.168.1.157/24', gateway: '192.168.1.1', device: 'phy0.1-sta0' },
	quality: 97, rates: { rx: D.repRate, tx: D.repRate }, lan: '192.168.8.1/24', clash: false,
	uplinks: [
		{ id: 'trm_uplink1', radio: 'radio1', ssid: UPLINK, bssid: null, encryption: 'sae', has_key: true, macaddr: null, enabled: true, active: true, open_added: false, uplink: 'cfg0254f8' },
		{ id: 'trm_uplink2', radio: 'radio1', ssid: 'Coffee-Shop-Guest', bssid: null, encryption: 'none', has_key: false, macaddr: null, enabled: true, active: false, open_added: true, uplink: 'cfg0354f8' }
	],
	radios: [ { name: 'radio0', band: '2g', disabled: false }, { name: 'radio1', band: '5g', disabled: false } ]
});

const ISP = () => ({
	enabled: true, iface: 'wan', asn: 7018, name: 'AT&T', country: 'US', time: now - 600, error: null, pending: false,
	wans: {
		wan: { asn: 7018, name: 'AT&T', org: 'AT&T Enterprises, LLC', country: 'US', timezone: 'America/Chicago', source: 'ui', error: null },
		trm_wwan: { asn: 701, name: 'Verizon', org: 'Verizon Business', country: 'US', timezone: 'America/New_York', source: 'ui', error: null }
	}
});

/* a byte counter at about rate per second, swinging +-40 % over ~30 s */
const grow = (base, rate) => { const t = Date.now() / 1000 - now; return Math.round(base + rate * (t - 2 * Math.cos(t / 5) - 1.5 * Math.sin(t / 3.1))); };
const devStatus = (name) => ({
	eth0: { up: true, carrier: true, speed: '2500F', duplex: 'full', 'link-supported': [ '10baseT-Full', '100baseT-Full', '1000baseT-Full', '2500baseT-Full' ],
		'link-advertising': [ '10baseT-Full', '100baseT-Full', '1000baseT-Full', '2500baseT-Full' ], macaddr: mac(0x01), mtu: 1500, type: 'Network device',
		statistics: { rx_bytes: grow(914e9, 3.4e6), tx_bytes: grow(88e9, 4.1e5), rx_packets: 702_113_400, tx_packets: 210_337_112 } },
	eth1: { up: true, carrier: true, speed: D.lanSpeed, duplex: 'full', 'link-supported': D.lanModes, 'link-advertising': D.lanModes,
		macaddr: mac(0x02), mtu: 1500, type: 'Network device',
		statistics: { rx_bytes: grow(61e9, 3.9e5), tx_bytes: grow(503e9, 3.2e6), rx_packets: 151_004_211, tx_packets: 402_557_031 } }
})[name];

/* an answer for (object, method, args), or undefined to keep the VM's */
function fake(obj, method, args, vm) {
	const k = `${obj}.${method}`;

	if (k == 'uci.get') {
		const f = UCI[args?.config];
		if (!f) return undefined;
		const all = f(vm?.values && !args.section ? vm.values : null);
		return args.section ? (all[args.section] ? { values: all[args.section] } : undefined) : { values: all };
	}

	switch (k) {
	case 'system.board':
		return Object.assign({}, vm, { model: D.model, board_name: D.board, hostname: D.host });
	case 'system.info':
		return Object.assign({}, vm, { localtime: now + TZOFF, uptime: 12 * 86400 + 4 * 3600 + 41 * 60, load: [ 9830, 7208, 6553 ],
			memory: Object.assign({}, vm?.memory, { total: D.mem * 1024 * 1024 * 0.94, free: D.mem * 1024 * 1024 * 0.55, available: D.mem * 1024 * 1024 * 0.61 }) });
	case 'network.interface.dump': {
		const ifs = (vm?.interface || []).filter((i) => /^(lan|loopback)$/.test(i.interface));
		ifs.forEach((i) => { if (i.interface == 'lan') { i['ipv4-address'] = [ { address: '192.168.8.1', mask: 24 } ]; i.device = 'br-lan'; i.l3_device = 'br-lan'; i.uptime = WAN.uptime; i.neighbors = []; } });
		const GUEST = iface({ interface: 'Guest', proto: 'static', device: 'br-guest', l3_device: 'br-guest', uptime: WAN.uptime,
			'ipv4-address': [ { address: '192.168.9.1', mask: 24 } ] });
		return { interface: ifs.concat([ GUEST, WAN, WAN6, WWAN, TS, AWG ]) };
	}
	case 'network.device.status':
		if (args?.name) return devStatus(args.name) ?? undefined;
		return Object.assign({}, vm, { eth0: devStatus('eth0'), eth1: devStatus('eth1') });
	case 'luci-rpc.getNetworkDevices': {
		/* the router's ports and radios, linked: the port tiles read these */
		const nd = (name, n, speed, wl, st) => ({ name, wireless: wl, up: true, mtu: 1500, qlen: 1000, devtype: wl ? 'wlan' : 'ethernet',
			ipaddrs: [], ip6addrs: [], mac: mac(n), type: 1, ifindex: n, flags: { up: true, broadcast: true, multicast: true },
			stats: st ? { rx_bytes: st.rx_bytes, tx_bytes: st.tx_bytes, rx_packets: st.rx_packets, tx_packets: st.tx_packets } : { rx_bytes: grow(4e10, 2e5), tx_bytes: grow(9e10, 1.4e6) },
			link: wl ? undefined : { speed, duplex: 'full', carrier: true, changes: 1, up_count: 1, down_count: 0 } });
		const out = Object.assign({}, vm);
		[ 'eth0', 'eth1', 'eth2', 'eth3' ].forEach((k) => delete out[k]);
		return Object.assign(out, {
			eth0: nd('eth0', 1, 2500, false, devStatus('eth0').statistics),
			eth1: nd('eth1', 2, AX ? 1000 : 2500, false, devStatus('eth1').statistics),
			'phy0.0-ap0': nd('phy0.0-ap0', 0xa2, 0, true), 'phy0.1-ap0': nd('phy0.1-ap0', 0xa5, 0, true), 'phy0.1-sta0': nd('phy0.1-sta0', 0xa6, 0, true)
		});
	}
	case 'luci.getBuiltinEthernetPorts':
		return { result: [ { role: 'lan', device: 'eth1' }, { role: 'wan', device: 'eth0' } ] };
	case 'cortex.extra.portchips':
		return { ports: { eth0: { chip: D.wanChip, driver: 'phy' }, eth1: { chip: D.lanChip, driver: 'mtk_soc_eth' } } };
	case 'cortex.extra.usbports':
		return { ports: [] };
	case 'network.wireless.status':
		return wifiStatus(false);
	case 'luci-rpc.getWirelessDevices':
		return wifiStatus(true);
	case 'iwinfo.info':
		return iw(args?.device);
	case 'iwinfo.assoclist':
		return assoc(args?.device);
	case 'iwinfo.freqlist': {
		const g5 = args?.device != 'phy0.0-ap0' && args?.device != 'radio0';
		return { results: FREQS.filter((f) => f.band == (g5 ? 5 : 2)) };
	}
	case 'iwinfo.txpowerlist':
		return { results: POWERS };
	case 'iwinfo.countrylist':
		return { results: COUNTRIES };
	case 'luci-rpc.getDHCPLeases':
		return leases();
	case 'cortex.extra.hints':
	case 'luci-rpc.getHostHints':
		return Object.fromEntries(CLIENTS.map(([ name, n ]) => [ mac(n).toUpperCase(), { name, ipaddrs: [ `192.168.8.${100 + n}` ], ip6addrs: [] } ]));
	case 'cortex.isp.status':
		return ISP();
	case 'cortex.repeater.status':
		return REPEATER();
	case 'cortex.tailscale.status':
		return TAILSCALE();
	case 'cortex.tailscale.netcheck':
		return NETCHECK();
	case 'cortex.awg.status':
		return AMNEZIA();
	case 'cortex.latency.status':
		return LATENCY(vm);
	case 'cortex.latency.measure':
		return { iface: args?.iface, error: null, targets: LATENCY(null).targets.map((t) => ({ id: t.id, current: t.current })) };
	case 'cortex.clientid.list':
		return IDENT();
	case 'cortex.extra.vpn':
		return { running: { kind: 'amneziawg', name: 'awgin' }, ddns_paused: false, fallback: false, v6_blocked: false, blocked: [] };
	case 'cortex.chanai.status':
		return CHANAI(vm);
	case 'cortex.extra.health':
		return health();
	case 'cortex.latency.history':
		return latHistory(args?.target, args?.range);
	case 'file.exec':
		if (args?.command == '/usr/bin/rrdtool' && args.params?.[0] == 'fetch') return rrdFetch(args.params);
		return undefined;
	case 'cortex.extra.certs':
		return { certs: [ { section: 'np_beryl', domain: 'beryl.example.com', server: 'letsencrypt', enabled: true, exists: true,
			expires: 'Mar  7 00:00:00 2027 GMT', issuer: "Let's Encrypt", web: true } ], log: [] };
	case 'cortex.update.check':
	case 'cortex.update.status':
		return Object.assign({}, vm, { installed: Object.assign({}, vm?.installed, { release: 'v1.4' }), compare: 'current', available: false, latest: { tag: 'v1.4' } });
	}
	return undefined;
}

const PAGES = [
	[ '01-dashboard', 'admin/dashboard', '.u-console', 14000 ],
	[ '02-internet', 'admin/settings/internet', '.u-sbox, .u-box', 7000 ],
	[ '03-repeater', 'admin/settings/repeater', '.u-sbox, .u-box', 6000 ],
	[ '04-tailscale', 'admin/settings/vpn#tailscale', '.u-sbox, .u-box', 7000 ],
	[ '05-amneziawg', 'admin/settings/vpn#amnezia', '.u-sbox, .u-box', 6000 ],
	[ '06-networks', 'admin/settings/networks', '.u-sbox, .u-box', 6000 ],
	[ '07-wifi', 'admin/settings/wifi', '.u-sbox, .u-box', 6000 ],
	[ '08-management', 'admin/settings/management', '.u-sbox, .u-box', 6000 ],
	/* review only (x-: not in the README): the route editor's Interface list open */
	[ 'x1-route-editor', 'admin/settings/policy/routing#new', '.u-pick', 4000, (p) => p.click('.u-pick') ]
];

(async () => {
	fs.mkdirSync(outDir, { recursive: true });
	const browser = await chromium.launch();
	const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: 'dark',
		locale: 'en-US', timezoneId: 'America/New_York' });
	const page = await ctx.newPage();
	const seen = new Set();

	await page.route('**/ubus/**', async (route) => {
		const req = route.request();
		if (req.method() != 'POST') return route.abort();
		let body;
		try { body = JSON.parse(req.postData() || 'null'); } catch (e) { body = null; }
		const resp = await route.fetch();
		if (!body) return route.fulfill({ response: resp });

		let json;
		try { json = await resp.json(); } catch (e) { return route.fulfill({ response: resp }); }
		const calls = Array.isArray(body) ? body : [ body ];
		const outs = Array.isArray(json) ? json : [ json ];

		calls.forEach((c, n) => {
			const p = c?.params || [];
			if (c?.method != 'call') return;
			seen.add(`${p[1]}.${p[2]}`);
			const r = outs[n] ??= { jsonrpc: '2.0', id: c.id };
			const vm = Array.isArray(r.result) && r.result[0] == 0 ? r.result[1] ?? {} : null;
			const f = fake(p[1], p[2], p[3], vm);
			if (f !== undefined) { r.result = [ 0, f ]; delete r.error; }
		});

		return route.fulfill({ response: resp, json: Array.isArray(json) ? outs : outs[0] });
	});

	await page.goto(`${base}/`);
	await page.fill('input[name="luci_username"]', 'root').catch(() => {});
	await page.fill('input[name="luci_password"]', pw);
	await Promise.all([ page.waitForNavigation(), page.press('input[name="luci_password"]', 'Enter') ]);

	for (const [ name, path, sel, wait, act ] of PAGES) {
		await page.goto(`${base}/${path}`);
		/* a tab (#...) of the page just shown: only the hash changed, so load it again */
		if (path.includes('#')) await page.reload();
		await page.waitForSelector(sel, { timeout: 30000 }).catch(() => console.log(`shot ${name}: ${sel} not found`));
		await page.waitForTimeout(wait);
		if (act) await act(page).catch((e) => console.log(`shot ${name}: ${e.message}`));
		else await page.mouse.move(1919, 1079);
		await page.waitForTimeout(act ? 1500 : 400);
		await page.screenshot({ path: `${outDir}/${name}.png` });
		console.log(`screenshot: ${outDir}/${name}.png`);
	}
	/* the login page too, after logging out */
	await ctx.clearCookies();
	await page.goto(`${base}/`);
	await page.waitForTimeout(2500);
	await page.screenshot({ path: `${outDir}/00-login.png` });

	console.log(`ubus calls seen: ${[ ...seen ].sort().join(' ')}`);
	await page.unrouteAll({ behavior: 'ignoreErrors' });
	await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
