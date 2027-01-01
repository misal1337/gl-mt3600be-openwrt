'use strict';
'require view';
'require poll';
'require rpc';
'require dom';
'require fs';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.slot as slot';
'require cortex.chart as chart';
'require cortex.speedtest as speedtest';
'require cortex.latency as latency';
'require cortex.dashw as dashw';
'require cortex.hw as hw';
'require cortex.update as update';
'require cortex.vpnlogos as vpnlogos';
'require cortex.doh as doh';
'require cortex.ddns as ddns';

/*
 * Cortex dashboard (UniFi Network 11.1 layout): the console column (this
 * router, device chain, gateway, uptime, firmware state, the uplink with
 * its 24 h reachability, IPv4 address, period usage, live throughput with
 * a scrolling sparkline, internet latency and the speed test), Default
 * WiFi Speeds, the chart card (collectd history, the newest point kept
 * live, latency overlay and the health bar) and the widget cards
 * (cortex/dashw.js). Styles: cortex/dash.css.
 *
 * Live throughput: the cortex.live server-sent event stream (every 250 ms),
 * or a network.device status read every 500 ms if it is unavailable; only
 * while the tab is visible. The
 * source is the uplink's own device: the WAN device, or on a router that
 * reaches the Internet through its LAN, the one LAN port that is up.
 * Those counters come from the hardware (switch MIB, frame-engine GDM),
 * so flows the PPE forwards are included; the bridge (br-lan) only counts
 * what reaches the CPU. Licensed to the public under the Apache License 2.0.
 */

const callChanai = rpc.declare({ object: 'cortex.chanai', method: 'status', expect: { '': {} } });
/* the hourly Cloudflare latency per WAN (/usr/libexec/cortex-health) */
const callApps = rpc.declare({ object: 'cortex.apps', method: 'status', expect: { '': {} } });
const callHealth = rpc.declare({ object: 'cortex.extra', method: 'health', expect: { '': {} } });
const callLatHist = rpc.declare({ object: 'cortex.latency', method: 'history', params: [ 'target', 'range' ], expect: { '': {} } });
const callDev = rpc.declare({ object: 'network.device', method: 'status', params: [ 'name' ], expect: { '': {} } });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });
/* the VPN carrying all traffic (neophoenix-vpnguard), and the dashboard's switch to turn it off */
const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn', expect: { '': {} } });
const callIspServer = rpc.declare({ object: 'cortex.isp', method: 'server', params: [ 'addr' ], expect: { '': {} } });
/* the DNS servers really in use, and how they are asked */
const callDns = rpc.declare({ object: 'cortex.dns', method: 'status', expect: { '': {} } });
/* the pace of the connection row's animation (strip): times the durations there */
const SLOW = 1.9;
/* a VPN switch is being applied (cortex.set vpnSwitch) */
const switching = () => document.documentElement.classList.contains('u-switching');
const callIfs = rpc.declare({ object: 'network.interface', method: 'dump', expect: { interface: [] } });
const callVpnOff = rpc.declare({ object: 'cortex.extra', method: 'vpn_off', params: [ 'kind', 'name' ], expect: { '': {} } });
const callIspRefresh = rpc.declare({ object: 'cortex.isp', method: 'refresh', params: [ 'iface' ], expect: { '': {} } });
/* Zapret Unblocking (/usr/sbin/neophoenix-zapret): the button in the router card */
/* the chart list's "All ISPs": every Internet connection's download, a line each */
const ALL = '__all';
const callZapret = rpc.declare({ object: 'cortex.tools', method: 'zapret', expect: { '': {} } });
/* Wake on LAN (rpcd cortex.wol): the wired LAN devices it remembers, and the magic packet */
const callWolList = rpc.declare({ object: 'cortex.wol', method: 'list', expect: { devices: [] } });
const callWolWake = rpc.declare({ object: 'cortex.wol', method: 'wake', params: [ 'mac' ], expect: { '': {} } });
const callZapretSet = rpc.declare({ object: 'cortex.tools', method: 'zapret_set', params: [ 'on', 'force' ], expect: { '': {} } });
/* the repeater's Wi-Fi link (its station interface) */
const callWifiInfo = rpc.declare({ object: 'iwinfo', method: 'info', params: [ 'device' ], expect: { '': {} } });
const callWifiAssoc = rpc.declare({ object: 'iwinfo', method: 'assoclist', params: [ 'device' ], expect: { results: [] } });
/* the repeater: a hotel's login page still to be passed */
const callRepeater = rpc.declare({ object: 'cortex.repeater', method: 'status', expect: { '': {} } });
const PORTAL_URL = 'http://detectportal.firefox.com/canonical.html';
const callSla = rpc.declare({ object: 'cortex.tools', method: 'sla', params: [ 'iface' ] });
const callCerts = rpc.declare({ object: 'cortex.extra', method: 'certs', expect: { certs: [] } });
const callVpnPins = rpc.declare({ object: 'cortex.extra', method: 'vpn_pins', expect: { pins: [] } });
const callLights = rpc.declare({ object: 'cortex.extra', method: 'vpn_lights', expect: { dead: [] } });
const PROTO = { ICMP: 1, IGMP: 2, TCP: 6, UDP: 17, GRE: 47, ESP: 50, ICMPV6: 58, SCTP: 132 };
const LIVE = 500, STREAM = 250, SPAN = 20000;
/* the dashboard chart: smallest and largest height, and the room left under the cards */
/* the chart card's outer height, UniFi 11.1's at 1080 p (its card measured
   from a screenshot: 1557 x 447 px beside a 280 px column) */
const CARD_H = 447;

/* a rate scale as UniFi labels it: bare numbers, the unit (of its top) on
   the top line */
const rateAxis = (top) => {
	const u = [ 'bps', 'Kbps', 'Mbps', 'Gbps' ];
	let i = 0, d = 1;

	while (top / d >= 1000 && i < u.length - 1) { d *= 1000; i++; }

	return { unit: u[i], fmt: (v) => { v /= d; return !v ? '0' : v >= 10 ? v.toFixed(0) : v.toFixed(1); } };
};

/* "no data yet": chart c's own grid at its size (the old CSS-grid lines
   fell between pixels at 125 % scaling), the message on top */
function chartEmpty(c, title, text) {
	return E('div', { 'class': `u-cgrid u-chart-wrap u-cx${c.dual ? ' u-cx-dual' : ''}`, 'style': `height:${c.fitH || c.H}px` }, [
		c.blank(),
		E('div', { 'class': 'u-cgrid-m' }, [ cui.icon('chart-column'), E('div', {}, [ E('strong', {}, [ title ]), text ? E('span', {}, [ text ]) : '' ]) ])
	]);
}

function chainItem(icon, n, label) {
	return E('span', { 'class': 'u-chain-i', 'data-tip': label }, [ cui.icon(icon), String(n) ]);
}

function upLong(s) {
	s = Math.max(0, Math.floor(+s || 0));
	const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;

	return `${d ? `${d}d ` : ''}${d || h ? `${h}h ` : ''}${m}m ${s % 60}s`;
}

/*
 * The Internet connections the dashboard can switch between (UniFi's
 * "Internet 1 | Internet 2"): the WAN interfaces without their IPv6
 * companions (wan6, wan_6), in WAN Priority's order (Settings › Internet;
 * neophoenix.multiwan.order), so Internet 1 is the Primary. Connections
 * the order does not list follow it: the WAN port's first, the repeater's last.
 */
function wanList(s) {
	const order = L.toArray(uci.get('neophoenix', 'multiwan', 'order'));
	const pos = (n) => order.indexOf(n) < 0 ? order.length : order.indexOf(n);
	const rank = (n) => pos(n) * 10 + (n == 'wan' ? 0 : /^wan\d+$/.test(n) ? 1 : /^trm_/.test(n) ? 3 : 2);
	/* a VPN tunnel that routes everything has a default route too: never an "Internet N" */
	const all = (s.wans || []).filter((i) => i.interface && !/_6$/.test(i.interface) && i.proto != 'dhcpv6' &&
		i.proto != 'wireguard' && i.proto != 'amneziawg' && i.proto != 'openvpn' &&
		!(/^(.+)6$/.test(i.interface) && (s.wans || []).some((x) => `${x.interface}6` == i.interface)));

	return all.sort((a, b) => rank(a.interface) - rank(b.interface) || a.interface.localeCompare(b.interface, undefined, { numeric: true }));
}

/* the health line as one bar: each hour's colour fills its stretch of the
   chart's time axis with hard edges (no blending, no cuts between hours);
   an hour with no check (router off) is grey. segs: [ state, from, to ],
   from and to as fractions of the axis */
function healthGradient(segs) {
	/* off: no check (router off), grey like a disconnected port */
	const C = { ok: 'var(--u-green)', warn: '#e5b400', bad: 'var(--u-red)', off: '#4b5058' };
	const at = (x) => `${(x * 100).toFixed(3)}%`;
	const stops = [];

	segs.forEach(([ s, a, b ]) => {
		const c = C[s || 'off'];
		stops.push(`${c} ${at(a)}`, `${c} ${at(b)}`);
	});

	return stops.length ? `linear-gradient(to right, ${stops.join(', ')})` : 'none';
}

/* a connection with nothing behind it now: its device gone (a phone, a USB
   modem) or no cable on its port (the Ethernet WAN, which netifd still
   calls "available"). Up wins: a link that carries traffic is there. */
function unplugged(s, w) {
	if (w.up) return false;
	/* a repeater (travelmate trm_*) down: not joined to a Wi-Fi network */
	if (w.available === false || /^trm_/.test(w.interface)) return true;
	const dn = w.l3_device || w.device || s.netcfg?.[w.interface]?.device;
	const dev = dn ? s.devices?.[dn] : null;
	return !!dn && (!dev || dev.link?.carrier === false);
}

/* connections left off the Internet 1 | 2 | 3 switch: disabled, or down for
   over an hour (set by the dashboard from cortex.extra health). The others
   keep their numbers: with Internet 1 hidden, "Internet 2" stays. */
let hiddenWans = new Set();
/* while a VPN carries all traffic: the device the throughput follows (the
   VPN, or the WAN under it when that button is picked), set by draw() */
let vpnPick = null;

/* the dashboard opens on Internet 1 (the first in wanList), every time */
const FIRST = '__first';

/* the Internet connection carrying traffic. A reading taken just before a VPN
   went off still has the default route on its tunnel: then the Primary that is
   up, never the tunnel (the card showed the VPN's address and ISP, no tile lit) */
function wanNow(s) {
	const i = s?.uplink?.iface;

	if (!i || !/^(wireguard|amneziawg|openvpn|tailscale)$/.test(i.proto || '')) return i;
	const l = wanList(s).filter((x) => !hiddenWans.has(x.interface));
	return l.filter((x) => x.up)[0] || l[0] || null;
}

/* the connection picked on the dashboard (null: the one carrying traffic
   now; FIRST: Internet 1) */
function wanPicked(s, sel) {
	const l = wanList(s);

	if (l.length < 2 || !sel) return null;
	const shown = l.filter((i) => !hiddenWans.has(i.interface));
	return sel == FIRST ? shown[0] || l[0] : shown.filter((i) => i.interface == sel)[0] || null;
}

/* Access Point mode: no Internet connection of our own, the default route is
   the LAN's. The port the router in front is plugged into, whichever it is
   (the bridge's own counters miss what it passes on to Wi-Fi). The last one
   found is kept while its cable is in: the bridge forgets a quiet device. */
let apPort = null;
function apUplink(s) {
	if (s?.uplink?.kind != 'lan' || wanList(s).length) return null;
	const up = s.ports.filter((p) => p.up).map((p) => p.device);
	const gw = s.clients.filter((c) => c.gateway && up.includes(c.port))[0]?.port;
	apPort = gw || (up.includes(apPort) ? apPort : up.length == 1 ? up[0] : null);
	return apPort ? { name: apPort, label: _('LAN uplink'), facing: false } : null;
}

/* the device whose counters stand for Internet traffic (see the header);
   sel: a connection picked on the dashboard */
function uplinkDev(s, sel) {
	if (vpnPick) return vpnPick;
	const ap = apUplink(s);
	if (ap) return ap;
	const u = s.uplink;
	const p = wanPicked(s, sel);
	const w = p || (u && u.kind != 'lan' ? wanNow(s) : s.wans.filter((i) => i.up)[0]);
	const up = s.ports.filter((p) => p.up);

	if (!p && u?.kind == 'fibre')
		return { name: u.device, label: _('Fibre (GPON)'), facing: false };
	if (w)
		return { name: w.device || w.l3_device, label: data.connName(w.interface), facing: false };
	if (s.lan && up.length == 1)
		return { name: up[0].device, label: _('LAN uplink'), facing: false };
	if (s.lan)
		return { name: s.lan.l3_device || s.lan.device, label: _('LAN'), facing: true };

	return null;
}

return view.extend({
	load() {
		const css = document.querySelector('link[data-cortex-dash]') || document.head.appendChild(
			E('link', { 'rel': 'stylesheet', 'href': `${L.resource('cortex/dash.css')}?v=${L.env.resource_version}`, 'data-cortex-dash': '' }));

		return Promise.all([ data.useStyles(), data.load(), slot.status(),
			L.resolveDefault(fs.exec_direct('/usr/libexec/nlbwmon-action', [ 'periods' ], 'json'), null),
			L.resolveDefault(uci.load('nlbwmon').then(() => uci.get_first('nlbwmon', 'nlbwmon', 'database_interval')), null),
			L.resolveDefault(callChanai(), null), update.status(), latency.status(),
			L.resolveDefault(fs.read('/usr/share/nlbwmon/protocols'), ''),
			/* and WAN Priority's order (neophoenix), for the rows under the chart:
			   loaded in the same slot, as render() reads these by position */
			L.resolveDefault(uci.load('sqm'), null).then((r) => L.resolveDefault(uci.load('neophoenix'), null).then(() => r)),
			L.resolveDefault(callIsp(), null), L.resolveDefault(data.deviceIcons(), false),
			L.resolveDefault(uci.load('ddns'), null),
			Promise.all([ L.resolveDefault(callVpn(), null).then((v) => { this.vpnSt = v; }), this.dnsRead() ]),
			/* VPN Route All card: pinned tunnels; the VPN switches (cortex.set) only then */
			this.pinsNow(),
			css.sheet ? null : new Promise((r) => { css.addEventListener('load', r); css.addEventListener('error', r); }) ]);
	},

	/* the DNS servers in use; true when something shown has changed */
	dnsRead() {
		return L.resolveDefault(callDns(), null).then((d) => {
			const key = (x) => JSON.stringify([ x?.fallback, x?.connecting, x?.from, (x?.servers || []).map((s) => [ s.addr, s.port, s.iface, s.proto, s.url, s.up, s.fallback, s.addrs ]) ]);
			/* less than before (a proxy starting again, IPv6 away for a moment): shown
			   only when the next reading says so too, or the rows came and went */
			const full = (x) => (x?.servers || []).reduce((n, s) => n + (s.up === false ? 0 : 1 + (s.addrs?.length || 0)), 0);
			/* connecting again: its proxy is started anew, the rows stay */
			if (d?.connecting && this.dnsSt && !this.dnsSt.fallback && full(d) < full(this.dnsSt)) d = { ...d, servers: this.dnsSt.servers };
			/* (not after the fallback: its plain servers going is the news) */
			const less = !!this.dnsSt && !this.dnsSt.fallback && !!d?.servers && !d.fallback && full(d) < full(this.dnsSt);
			if (less && !this.dnsLess) { this.dnsLess = true; return false; }
			this.dnsLess = false;
			const news = key(d) != key(this.dnsSt);
			if (d?.servers && news) this.dnsNew = true;
			/* (a reading that failed: what was known stays) */
			if (d?.servers) this.dnsSt = d;
			return !!d?.servers && news;
		});
	},

	/* 1st and 2nd DNS of the connection shown: its own servers (how
	   many of the lookups each gets: its tooltip, the router stays with the
	   fastest), or the ones for every connection (Encrypted DNS, a VPN's, set
	   by hand).
	   An encrypted one has a padlock with its protocol, plain DNS has nothing,
	   and a row for each address it is reached at (whose it is: the tooltip): with several servers the
	   first of each, then the second of each. */
	dnsRows(ui, onVpn) {
		if (!this.dnsSt?.servers) return [];
		const base = (n) => String(n || '').replace(/_?6$/, '');
		const all = this.dnsSt.servers;
		const fb = all.filter((x) => x.fallback), any = all.filter((x) => !x.iface);
		const own = all.filter((x) => x.iface && (ui && !onVpn ? base(x.iface) == base(ui.interface) : onVpn || this.snap.uplink?.kind == 'lan'));
		const l = fb.length ? fb : any.length ? any.concat(own) : own;
		const one = l.filter((x, i) => l.findIndex((y) => y.addr == x.addr && y.port == x.port) == i);
		/* each address of an encrypted server; per server and IP version numbered, so
		   that the second of each comes after the first of all */
		const uniq = one.flatMap((x, i) => {
			const n = [ 0, 0 ];
			return x.addrs?.length && x.up !== false ? x.addrs.map((ip) => [ n[+(ip.indexOf(':') >= 0)]++, i, { ...x, ip } ]) : [ [ 0, i, x ] ];
		}).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
		const HOW = {
			doh: [ 'DoH', _('DNS over HTTPS') ], doh3: [ 'DoH3', _('DNS over HTTPS (HTTP/3)') ], dot: [ 'DoT', _('DNS over TLS') ],
			dnscrypt: [ 'DNSCrypt', 'DNSCrypt' ], vpn: [ 'VPN', _('Encrypted as far as the VPN server') ]
		};
		const text = (x) => x.url ? doh.nameOf(x.url).replace(/ \(.*\)$/, '') : HOW[x.proto] && x.proto != 'vpn' ? x.name : x.proto == 'local' ? x.name || _('This router') : x.addr;
		/* whose it is and the whole address, in one tip (the row may cut it off) */
		const tip = (x) => (x.ip ? [ x.url ? doh.nameOf(x.url) : text(x), x.ip ] :
			!HOW[x.proto] && x.iface && x.use != null ? [ _('From %s').format(data.wanLabel(base(x.iface)) || data.connName(base(x.iface))),
				_('%d %% of the router\'s lookups in the last minute').format(x.use), x.addr ] :
				[ HOW[x.proto]?.[1], x.url ? doh.nameOf(x.url) : null, x.url ? doh.hostOf(x.url) : x.proto == 'vpn' ? x.addr : null, x.peer ])
			.filter((v, i, l) => v && l.indexOf(v) == i).join(' · ');
		const cell = (slot, x, more) => {
			if (!x) return '-';
			/* Encrypted DNS on its way: the row stays, the padlock comes with the first answer */
			const wait = this.dnsSt.connecting && (x.url || x.proto == 'local' || HOW[x.proto]);
			const how = !wait && x.up !== false && HOW[x.proto];
			const key = JSON.stringify([ !!wait, how?.[0], text(x), x.ip, x.up, more.map((y) => [ y.proto, text(y), y.ip ]) ]);
			return this.ipHold(slot, key, tip(x), () => E('span', { 'class': 'u-addr' }, [
				wait && x.up === false ? '' : x.up === false ? E('span', { 'class': 'u-bad' }, [ _('Not running') ]) :
					x.ip ? E('span', { 'class': 'u-dnsa' }, [ cui.addr(x.ip, true) ]) :
						E('span', { 'class': 'u-dnsn' }, [ x.addr == text(x) ? cui.addr(x.addr, true) : text(x) ]),
				more.length ? E('span', { 'class': 'u-muted', 'data-tip': more.map((y) => [ HOW[y.proto]?.[0], text(y), y.ip ].filter(Boolean).join(' ')).join(', ') }, [ `+${more.length}` ]) : '',
				/* (last: the padlocks of all rows in one column) */
				wait ? E('span', { 'class': 'u-dnsp wait' }, [ _('Connecting…') ]) :
					how ? E('span', { 'class': 'u-dnsp' }, [ how[0], cui.icon('lock') ]) : '' ]), 'dns');
		};
		const pair = (a, b, x) => !x.length ? [] : [ [ a, cell(a, x[0], []) ] ].concat(x[1] ? [ [ b, cell(b, x[1], x.slice(2)) ] ] : []);
		const six = (x) => (x.ip || (x.url ? '' : x.addr)).indexOf(':') >= 0;
		if (!uniq.length) return [ [ _('1st DNS'), '-' ] ];
		return pair(_('1st DNS'), _('2nd DNS'), uniq.filter((x) => !six(x)))
			.concat(pair(_('1st IPv6 DNS'), _('2nd IPv6 DNS'), uniq.filter(six)));
	},

	/* a value of the connection's rows that holds an address: one element for as
	   long as it says the same, so no redraw replaces it (it flickered: cui.addr
	   marks its element a moment later, and it never looked the same as a new
	   one). Another value fades in over the old one; not where the whole block
	   fades itself (another connection chosen), nor on the first drawing. */
	ipHold(slot, key, tip, make, cls) {
		const all = this.held ??= {}, prev = all[slot];
		if (prev?.key != key) {
			const el = make(), box = E('span', { 'class': `u-hold${/:.*:/.test(el.textContent) ? ' six' : ''}${cls ? ` ${cls}` : ''}` }, [ el ]);
			all[slot] = { key, el, box };
			if (this.heldShown && !this.holdQuiet && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
				if (prev) {
					const old = prev.el.cloneNode(true);
					old.classList.add('u-hold-out');
					old.setAttribute('aria-hidden', 'true');
					old.animate([ { opacity: 1 }, { opacity: 0 } ], { duration: 220, easing: 'ease-out', fill: 'forwards' }).onfinish = () => old.remove();
					box.appendChild(old);
				}
				el.animate([ { opacity: 0 }, { opacity: 1 } ], { duration: 320, easing: 'ease-in-out' });
			}
		}
		const box = all[slot].box;
		if (tip) box.setAttribute('data-tip', tip); else box.removeAttribute('data-tip');
		return box;
	},

	/* per DDNS name with an issued SSL certificate the logo of who issued it, and
	   its tip: the name, its Dynamic DNS service, the issuer (Settings › Internet ›
	   Dynamic DNS), per address family (v4 = A records, v6 = AAAA), of the
	   connection shown only (its IPv6 half included: wan and wan6) */
	sslNames(fam, iface) {
		const base = (n) => String(n || '').replace(/_?6$/, '');
		const b = base(iface);
		if (!b)
			return [];
		const have = new Map(this.certs.filter((c) => c.exists && (c.enabled || c.manual)).map((c) => [ c.domain, c ]));
		return uci.sections('ddns', 'service').filter((d) => d.enabled == '1' && (fam == 6) == (d.use_ipv6 == '1') && base(d.ip_network || d.interface) == b)
			.filter((d, i, a) => have.has(d.lookup_host) && a.findIndex((x) => x.lookup_host == d.lookup_host) == i)
			.map((d) => {
				const c = have.get(d.lookup_host), ca = ddns.ca(c);
				return { logo: ddns.caLogo(c), tip: [ d.lookup_host, _('DDNS: %s').format(ddns.service(d.service_name)), ca ? _('SSL: %s').format(ca) : '' ].filter(Boolean).join('\n') };
			});
	},

	/* an address with the logo of the certificate's issuer after it when one covers
	   it (a padlock for an issuer without a logo) */
	addr(text, fam, iface, slot) {
		const names = text ? this.sslNames(fam, iface) : [];
		if (!text) return '-';
		if (slot) return this.ipHold(slot, `${text} ${names.map((x) => x.tip).join()}`, null, () => this.addr(text, fam, iface));
		const t = cui.addr(text, true);
		if (!names.length) return t;
		/* (at the end, under those of the DNS rows) */
		return E('span', { 'class': 'u-addr' }, [ t,
			E('a', { 'class': 'u-ssl', 'href': L.url('admin/settings/internet'), 'data-tip': names.map((x) => x.tip).join('\n\n') },
				Array.from(new Set(names.map((x) => x.logo))).map((l) => l ? vpnlogos.logo(l, 'u-calogo') : cui.icon('lock'))) ]);
	},

	render([ , snap, st, periods, interval, chanai, upd, lat, protos, sqm, isp, devIcons ]) {
		this.snap = snap;
		this.isp = isp;
		this.certs = [];
		this.devIcons = devIcons;
		this.haveSqm = sqm != null;
		this.snapAt = Date.now();
		this.chanai = chanai;
		this.upd = upd;
		this.latSt = lat;
		this.monthly = /^\d+$/.test(String(interval || '')) && +interval > 0;
		this.periodStart = dashw.period(periods, interval);
		this.wanSel = FIRST;
		this.dev = uplinkDev(snap, this.wanSel);
		this.names = {};
		String(protos || '').split('\n').forEach((l) => { const m = l.match(/^(\d+)\s+(\d+)\s+(.+)$/); if (m) this.names[`${m[1]} ${m[2]}`] = m[3].trim(); });
		/* 24 hours by default, as UniFi: the activity and the downtime rows
		   under the chart cover the day (a new key: the old default was 1h) */
		const savedRange = cui.store('cortex.dash.range-24h');
		this.range = Object.hasOwn(chart.RANGES, savedRange) ? savedRange : '1d';
		this.chartView = cui.store('cortex.dash.source-view') == 'wifi' ? 'wifi' : 'internet';
		this.historyRequest = 0;
		this.historyTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		this.live = null;
		this.last = {};
		this.samples = [];
		this.tail = [];
		this.hist = null;
		this.sparkEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		[ [ 'class', 'u-dspark' ], [ 'viewBox', '0 0 100 48' ], [ 'preserveAspectRatio', 'none' ], [ 'aria-hidden', 'true' ] ].forEach(([ k, v ]) => this.sparkEl.setAttribute(k, v));
		this.liveEl = E('span', { 'class': 'u-live' }, [ '-' ]);
		this.uptimeEl = E('span', {}, [ upLong(snap.info?.uptime) ]);
		this.ispEl = E('span', {}, [ '' ]);
		this.console = E('div', { 'class': 'u-dcol' });

		/* a speed test borrows the throughput row and its sparkline */
		/* the speed test runs on the connection shown ("Internet 1 | Internet 2":
		   the one picked, else the one carrying traffic), always named: the
		   router's own default route may leave by another connection (with two
		   uplinks up, Internet 1 was measured through the repeater) */
		this.speed = speedtest.widget({ onMode: (on) => this.testMode(on), onLive: (st) => { this.testSt = st; },
			iface: () => this.testIface() });
		this.speed.load();
		this.chartBody = E('div', { 'class': 'u-chart-box' });
		/* the rows under the chart come a little later: their room (as high as
		   last time in this browser) is kept, so the chart does not shrink then */
		const roomH = +cui.store('cortex.dash.health-h') || 0;
		this.healthEl = E('div', { 'class': 'u-dhealth-box', 'hidden': roomH ? null : '', 'style': roomH ? `min-height:${Math.min(roomH, 200)}px` : null });
		this.sourceMenu = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Traffic source'), 'change': () => {
			cui.store(`cortex.dash.src2.${this.chartView}`, this.sourceMenu.value);
			this.tail = [];
			this.drawPick();
			this.history();
		} });
		/* what people see in its place (UniFi style): each connection as its
		   ISP's logo and name in a drop-down list */
		this.pickBtn = E('button', { 'type': 'button', 'class': 'u-dpick-b', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
			'click': (ev) => { ev.stopPropagation(); this.pickOpen(this.pickList.hidden); } });
		this.pickList = E('div', { 'class': 'u-dpick-l', 'role': 'listbox', 'hidden': '' });
		this.sourcePick = E('div', { 'class': 'u-dpick' }, [ this.pickBtn, this.pickList ]);
		document.addEventListener('click', (ev) => { if (!this.sourcePick.contains(ev.target)) this.pickOpen(false); });
		document.addEventListener('keydown', (ev) => { if (ev.key == 'Escape') this.pickOpen(false); });
		/* Active only (default): the source menu and the health rows list only
		   the connections that are up now, not every one that has history */
		this.activeOnly = cui.store('cortex.dash.activeOnly') !== false;
		this.activeBtn = E('button', { 'type': 'button', 'class': `u-dact${this.activeOnly ? ' on' : ''}`, 'aria-pressed': String(this.activeOnly),
			'data-tip': _('Only the connections whose port or device is there now, with or without Internet (off: also unplugged ones such as a disconnected phone)'), 'click': () => {
				this.activeOnly = !this.activeOnly;
				cui.store('cortex.dash.activeOnly', this.activeOnly);
				this.activeBtn.classList.toggle('on', this.activeOnly);
				this.activeBtn.setAttribute('aria-pressed', String(this.activeOnly));
				this.sourceCatalog = null;
				this.updateSources();
				this.history();
				/* the Internet 1 | 2 | 3 switch follows (unplugged ones in or out) */
				if (this.snap) this.draw();
			} }, [ E('i', { 'class': 'u-dact-d' }), _('Active only') ]);
		this.metricMenu = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Chart metric'), 'change': () => this.history() }, [
			E('option', { 'value': 'avg' }, [ _('Average throughput') ]),
			E('option', { 'value': 'peak' }, [ _('Peak throughput') ])
		]);
		this.updateSources();
		this.latency = latency.widget({ st: lat, open: () => {
			this.wpanel?.close();
			this.wolpanel?.close();
			this.lpanel ??= new cui.Panel({});
			this.lpanel.open(_('Internet Latency'), [ { id: 'lat', icon: 'globe', label: _('Internet Latency'), render: () => this.latency.node } ], 'lat');
		},
		/* the console row's pings go through the connection shown (Internet 1 | 2 | 3) */
		iface: () => this.testIface(),
		/* the SLA Monitor lists those services too: repainted with new values */
		measured: (ifc) => this.slaRepaint?.(ifc) });
		this.latency.load();
		this.widgets = E('div', { 'class': 'u-dgrid' });

		this.chart = chart.create({
			title: _('Throughput'),
			height: 430,
			/* an even grid, close to UniFi's Internet chart (its is about
			   23 x 10) without copying it */
			grid: { cols: 20, rows: 8 },
			/* download and upload always (the metric menu), then UniFi's
			   check boxes: Avg. Latency, Packet Loss and Connections */
			series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' },
				{ label: _('Avg. Latency'), cls: 'lat', axis: 'y2' },
				{ label: _('Packet Loss'), cls: 'loss', axis: 'own', floor: 10 },
				{ label: _('Connections'), cls: 'conn', axis: 'own', floor: 10 } ],
			fmt: (v) => data.fmtRate(v),
			y2fmt: (v) => `${Math.round(v)} ms`,
			yaxis: rateAxis,
			y2axis: () => ({ unit: 'ms', fmt: (v) => String(Math.round(v)) }),
			tooltip: (d, i, hidden) => dashw.tooltip(this.historyTime, d, i, hidden),
			hidden: (cui.store('cortex.dash.hidden-ui') || [ 4 ]).filter((k) => k > 1),
			onToggle: (h) => cui.store('cortex.dash.hidden-ui', h)
		});
		this.chart.tip.classList.add('u-dash-tip');
		this.chart.legend.classList.add('u-dchecks');

		/* a 4G/5G modem on USB (the theme's bell found it): a small line on top;
		   its power note is in the bell */
		const usbm = document.getElementById('u-bell')?.getAttribute('data-name');
		const usbNote = usbm ? E('div', { 'class': 'u-dusb', 'role': 'status' }, [
			E('i', { 'class': 'u-dusb-dot', 'aria-hidden': 'true' }),
			_('USB modem connected'), E('span', {}, [ ' \u00b7 ' + usbm ])
		]) : '';

		const root = this.root = E('div', { 'class': 'u-dash' }, [
			this.console,
			E('div', { 'class': 'u-dmain' }, [
				usbNote,
				this.loginEl = E('div', { 'class': 'u-dusb', 'role': 'status', 'hidden': '' }),
				dashw.box(null, [
					E('div', { 'class': 'u-chart-bar' }, [
						cui.cap([ { id: 'internet', label: _('Internet') }, { id: 'wifi', label: _('WiFi') } ], this.chartView, (view) => {
							this.chartView = view;
							cui.store('cortex.dash.source-view', view);
							this.tail = [];
							this.updateSources();
							this.history();
						}, 'u-cap-sm u-cap-ol'),
						this.sourcePick,
						this.activeBtn,
						E('span', { 'class': 'u-dmetric' }, [ E('i', { 'class': 'u-dmetric-sw', 'aria-hidden': 'true' }), this.metricMenu ]),
						this.legendBox = E('span', { 'class': 'u-dlegend' }, [ this.chart.legend ]),
						cui.cap(Object.entries(chart.RANGES).map(([ id, range ]) => ({ id, label: range.label })), this.range, (r) => {
							this.range = r;
							cui.store('cortex.dash.range-24h', r);
							this.history();
						}, 'u-cap-sm u-cap-ol')
					]),
					this.chartBody,
					this.healthEl
				], null, 'u-chart-card'),
				this.widgets
			])
		]);

		/* the chart takes the height that makes its card CARD_H tall: kept
		   so when the window or any card changes size */
		const main = root.lastElementChild;
		let fitRaf = 0;
		const fit = () => { window.cancelAnimationFrame(fitRaf); fitRaf = window.requestAnimationFrame(() => this.fitChart(main)); };
		window.addEventListener('resize', fit);
		if (window.ResizeObserver)
			/* at once, before the frame is painted: a frame later the cards below jump */
			new ResizeObserver(() => this.fitChart(main)).observe(main);

		this.slotBox = E('div', {});
		const slotDraw = (s) => dom.content(this.slotBox, slot.banner(s, slotDraw));

		slotDraw(st);
		if (st)
			poll.add(() => slot.status().then(slotDraw), 60);

		/* not in load(): render() reads its values by position */
		const zap = () => L.resolveDefault(callZapret(), null).then((z) => {
			const was = JSON.stringify(this.zap);
			this.zap = z;
			if (JSON.stringify(z) != was) this.draw();
		});
		zap();
		poll.add(zap, 30);
		/* asked only on a router that has a repeater network saved */
		if (uci.sections('wireless', 'wifi-iface').some((w) => w.mode == 'sta' && L.toArray(w.network).some((n) => /^trm_/.test(n)))) {
			const login = () => L.resolveDefault(callRepeater(), null).then((r) => this.loginNote(r));
			login();
			poll.add(login, 30);
		}
		/* the padlocks: asking openssl takes the router longer than the rest */
		if (uci.sections('ddns', 'service').some((d) => d.enabled == '1'))
			L.resolveDefault(callCerts(), []).then((c) => { if ((this.certs = c || []).length) this.draw(); });

		this.draw();
		this.history();
		this.uptime();
		this.loadApps().then(() => dashw.draw(this));
		this.startLive();

		data.poll(() => this.pinsNow().then(() => Promise.all([ data.load(true), this.chanai && dashw.layout().includes('channels') ? L.resolveDefault(callChanai(), this.chanai) : this.chanai ])).then(([ s, c ]) => {
			/* a VPN is starting: the row waits for it (vpnRead) */
			if (this.vpnWait) return;
			this.snap = s;
			this.snapAt = Date.now();
			this.chanai = c;
			const dev = uplinkDev(s, this.wanSel);
			if (dev?.name != this.dev?.name) { this.dev = dev; this.samples = []; }
			if (this.updateSources())
				this.history();
			this.draw();
		}), 30);
		poll.add(() => this.history(), 60);
		/* a VPN turned on or off (here, on the VPN page or by the guard): the switch follows */
		this.vpnKey = JSON.stringify([ this.vpnSt?.running ?? null, !!this.vpnSt?.fallback, !!this.vpnSt?.dead ]);
		/* the running VPN's connection is in the snapshot (it has none yet
		   while the tunnel starts: the router names the VPN a second or more
		   before its interface is up) */
		const there = (v, n) => !v?.running || v.running.kind == 'tailscale' || (n?.wans || []).some((i) => i.interface == v.running.name);
		this.vpnMiss = !there(this.vpnSt, this.snap);
		this.vpnSeq = 0;
		const vpnRead = async () => {
			const seq = this.vpnSeq;
			const v = await L.resolveDefault(callVpn(), this.vpnSt);
			/* turned off in the Internet card meanwhile: this answer is old */
			const old = () => seq != this.vpnSeq || this.vpnBusy;
			if (old()) return;
			const k = JSON.stringify([ v?.running ?? null, !!v?.fallback, !!v?.dead ]);
			/* from one VPN to another: the moment without any is not shown */
			if (switching() && this.vpnSt?.running && !v?.running && !this.pinOff) return;
			if (k == this.vpnKey && !this.vpnMiss) {
				const v6 = this.vpnSt?.v6_addr;
				this.vpnSt = v;
				this.vpnWait = null;
				if (v6 != v?.v6_addr) this.draw();
				return;
			}
			/* the tunnel's route is new too: without it the Internet card
			   waited for the next 30 s reading to show the VPN */
			const [ n ] = await Promise.all([ L.resolveDefault(data.load(true), null), this.pinLoad() ]);
			if (old()) return;
			const miss = !there(v, n || this.snap);
			if (miss && k != this.vpnKey) {
				/* the row stays as it is until the tunnel is up (15 s at most) */
				if (this.vpnWait?.k != k) this.vpnWait = { k, till: Date.now() + 15000 };
				this.vpnWait.st = v;
				this.vpnLock();
				if (Date.now() < this.vpnWait.till) {
					window.clearTimeout(this.vpnTimer);
					this.vpnTimer = window.setTimeout(vpnNow, 1000);
					return;
				}
			}
			const news = k != this.vpnKey || !miss;
			this.vpnWait = null;
			this.vpnMiss = miss;
			this.vpnSt = v;
			this.vpnKey = k;
			if (n) { this.snap = n; this.snapAt = Date.now(); }
			if (!news) return;
			this.vswEl = null;
			/* another VPN or server: its address and ISP are asked anew */
			const name = v?.running?.kind == 'tailscale' ? 'tailscale' : v?.running?.name;
			if (name && this.isp?.wans) delete this.isp.wans[name];
			this.ispAsked = 0;
			this.draw();
		};
		/* one reading at a time; asked for during one: once more after it */
		let reading = null, again = false;
		const vpnNow = () => {
			if (reading) { again = true; return reading; }
			reading = (async () => {
				do { again = false; await vpnRead(); } while (again);
			})().finally(() => { reading = null; });
			return reading;
		};
		poll.add(vpnNow, 10);
		/* (a connection came or went: its addresses change together with its servers) */
		/* (news that could not be drawn, a VPN was starting, is drawn next time) */
		this.dnsNew = false;
		const dnsNow = () => this.dnsRead().then(() => this.dnsNew && !this.vpnWait ? L.resolveDefault(data.load(true), null).then((n) => {
			if (this.vpnWait) return;
			this.dnsNew = false;
			if (n) { this.snap = n; this.snapAt = Date.now(); }
			this.draw();
		}) : null).then(() => {
			/* Encrypted DNS connects, or plain DNS stands in: soon over */
			window.clearTimeout(this.dnsTimer);
			if ((this.dnsSt?.connecting || this.dnsSt?.fallback) && !document.hidden) this.dnsTimer = window.setTimeout(dnsNow, 3000);
		});
		poll.add(dnsNow, 10);
		/* back on this page: at once (nothing is asked while it is hidden) */
		document.addEventListener('visibilitychange', () => { if (!document.hidden) dnsNow(); });
		/* the browser's Back brings the page back as it was left, from memory: what it
		   was asking then is never answered, and it stayed as it was (phones) */
		window.addEventListener('pageshow', (ev) => { if (ev.persisted) window.location.reload(); });
		poll.add(() => this.vpnPins?.length ? this.pinLights() : null, 10);
		/* a switch of the VPN Route All card was applied: the Internet card
		   follows now, not at the next poll */
		document.addEventListener('cortex-switched', vpnNow);
		/* a switch of that card was just clicked: the Internet card's own
		   switch goes off with it, and the row changes as soon as the router
		   has done it, not only after the settings are confirmed (from one VPN
		   to another: after that, the moment without any is not shown) */
		this.pinSettle = async (sid) => {
			do { await new Promise((ok) => window.setTimeout(ok, 200)); } while (switching());
			if (uci.get('network', sid, 'route_allowed_ips') == '0') this.vpnSettled(sid);
		};
		this.pinClicked = async (sid, on) => {
			const run = this.vpnSt?.running;
			this.pinOff = !on;
			if (!on) this.pinSettle(sid);
			if (on ? run : run?.name != sid) return;
			const t = on ? null : this.vswEl?.querySelector('.u-toggle');
			if (t) { t.checked = false; t.disabled = true; }
			await new Promise((ok) => window.setTimeout(ok, 600));
			while (switching()) {
				await vpnNow();
				await new Promise((ok) => window.setTimeout(ok, 500));
			}
			/* not saved after all: both switches as they were */
			this.draw();
		};
		poll.add(() => this.loadApps().then(() => dashw.draw(this)), 120);
		poll.add(() => Promise.all([ update.status().then((u) => u || this.upd), latency.status(), L.resolveDefault(callIsp(), this.isp) ]).then(([ u, l, isp ]) => {
			this.upd = u;
			this.isp = isp;
			this.updateSources();
			this.latSt = l || this.latSt;
			this.uptime();
			this.draw();
		}), 300);
		this.ispWait();

		return E('div', {}, [ this.slotBox, root ]);
	},

	/* the Wi-Fi the repeater joined shows a login page: a line on top until it is
	   passed. The page opens by the Primary, so with another connection in that
	   place the link goes to the Repeater page instead */
	loginNote(r) {
		const portal = !!(r?.enabled && r.portal), own = /^trm_/.test(wanNow(this.snap)?.interface || '');
		const shows = portal ? `${r.station?.ssid || ''}/${own}` : '';
		if (shows === (this.loginShows || '')) return;
		this.loginShows = shows;
		this.loginEl.hidden = !portal;
		dom.content(this.loginEl, !portal ? '' : [
			E('i', { 'class': 'u-dusb-dot warn', 'aria-hidden': 'true' }),
			_('%s needs a login').format(r.station?.ssid || _('The repeater\'s WiFi')),
			own ? E('a', { 'class': 'u-link', 'href': PORTAL_URL, 'target': '_blank', 'rel': 'noopener' }, [ _('Open Login Page') ])
				: E('a', { 'class': 'u-link', 'href': L.url('admin/settings/repeater') }, [ _('Open Repeater') ])
		]);
	},

	/*
	 * Live counters: the cortex.live event stream (uhttpd server-sent events,
	 * pushed by the router every STREAM ms with its own timestamps), or a LIVE
	 * ms poll of network.device status when the stream is unavailable (then
	 * the stream is tried again every 30 s). Neither runs while the tab is
	 * hidden; a poll never has two reads in flight.
	 */
	startLive() {
		this.runPoll = () => {
			window.clearTimeout(this.liveTimer);
			if (this.stream || this.busy || document.hidden || (this.root.isConnected === false && this.shown))
				return;
			this.shown ||= this.root.isConnected;
			this.busy = true;
			const t0 = Date.now();
			this.tick().catch(() => {}).finally(() => {
				this.busy = false;
				if (!document.hidden && !this.stream)
					this.liveTimer = window.setTimeout(this.runPoll, Math.max(200, LIVE - (Date.now() - t0)));
			});
		};

		document.addEventListener('visibilitychange', () => {
			window.clearTimeout(this.liveTimer);
			/* the gap is not one sample: start the rates again */
			this.last = {};
			if (document.hidden)
				this.stopStream();
			else {
				this.openStream();
				this.glide();
			}
		});
		this.openStream();
		this.glide();
	},

	stopStream() {
		const s = this.stream;

		this.stream = null;
		s?.abort();
	},

	openStream() {
		this.stopStream();
		window.clearTimeout(this.streamTimer);
		this.last = {};
		this.tOff = null;

		if (!window.ReadableStream || !window.AbortController || !L.env.sessionid || Date.now() < (this.streamRetry || 0))
			return this.runPoll();

		const ctl = this.stream = new AbortController();

		fetch(`${L.env.ubuspath || '/ubus/'}subscribe/cortex.live`, {
			headers: { 'Authorization': `Bearer ${L.env.sessionid}` }, cache: 'no-store', signal: ctl.signal
		}).then((res) => {
			if (!res.ok || !/event-stream/.test(res.headers.get('Content-Type') || ''))
				throw new Error('no event stream');

			const reader = res.body.getReader(), dec = new TextDecoder();
			let buf = '';
			const pump = () => reader.read().then(({ done, value }) => {
				if (done)
					throw new Error('event stream ended');

				buf += dec.decode(value, { stream: true });

				for (let k; (k = buf.indexOf('\n\n')) >= 0; ) {
					const ev = buf.slice(0, k);
					const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');

					buf = buf.slice(k + 2);
					if (data && this.stream === ctl) {
						try { this.feed(JSON.parse(data)); }
						catch (e) {}
					}
				}

				return pump();
			});

			return pump();
		}).catch(() => {
			if (this.stream !== ctl)
				return;	/* stopped on purpose */

			this.stream = null;
			this.streamRetry = Date.now() + 30000;
			this.last = {};
			this.runPoll();
			this.streamTimer = window.setTimeout(() => {
				if (!document.hidden && !this.stream)
					this.openStream();
			}, 30000);
		});
	},

	/* one pushed sample: { t: router ms, d: { netdev: [ rx_bytes, tx_bytes ] } } */
	feed(msg) {
		const cd = this.chartDev(), now = Date.now();

		/* place samples on the browser clock by the router's own spacing:
		   router time plus the smallest delay seen, so jitter in delivery
		   does not show as jitter in the chart */
		if (this.tOff == null || now - msg.t < this.tOff)
			this.tOff = now - msg.t;

		dom.content(this.uptimeEl, upLong((this.snap.info?.uptime || 0) + (now - this.snapAt) / 1000));

		for (const n of new Set([ this.dev?.name, cd?.name ].filter(Boolean))) {
			const c = msg?.d?.[n];

			if (Array.isArray(c))
				this.count(n, +msg.t, c[0], c[1], +msg.t + this.tOff, cd);
		}
	},

	chartDev() {
		return this.sources.get(this.sourceMenu.value);
	},

	tick() {
		const cd = this.chartDev();
		const names = [ ...new Set([ this.dev?.name, cd?.name ].filter(Boolean)) ];

		dom.content(this.uptimeEl, upLong((this.snap.info?.uptime || 0) + (Date.now() - this.snapAt) / 1000));

		if (!names.length)
			return Promise.resolve();

		return Promise.all(names.map((n) => L.resolveDefault(callDev(n), null))).then((res) => {
			const now = Date.now();

			names.forEach((n, i) => {
				const s = res[i]?.statistics;

				if (s)
					this.count(n, now, s.rx_bytes, s.tx_bytes, now, cd);
			});
		});
	},

	/* rates from two counter readings `t` ms apart, drawn at browser time `now` */
	count(n, t, rxb, txb, now, cd) {
		const l = this.last[n];

		this.last[n] = { t, rx: rxb, tx: txb };

		if (!l || t <= l.t || rxb < l.rx || txb < l.tx)
			return;

		const dt = (t - l.t) / 1000, rx = (rxb - l.rx) * 8 / dt, tx = (txb - l.tx) * 8 / dt;

		if (n == this.dev?.name) {
			this.live = this.dev.facing ? [ tx, rx ] : [ rx, tx ];
			this.samples = this.samples.filter((p) => p[0] > now - SPAN - LIVE).concat([ [ now, ...this.live ] ]);
			if (!this.testing)
				this.spark();
			dom.content(this.liveEl, this.rate2(this.live));
		}

		if (n == cd?.name) {
			const row = [ now, ...(cd.facing ? [ tx, rx ] : [ rx, tx ]) ];

			this.tail.push(row);
			this.drawChart();
		}
	},

	/* the sparkline: the live samples of the last SPAN, entering on the right */
	spark() {
		chart.spark(this.sparkEl, this.samples, SPAN, Date.now(), this.delay());
	},

	/*
	 * A speed test in the sparkline, as UniFi draws it: its download and
	 * upload figures (the average so far, then the result) every 300 ms on
	 * the same scrolling time line as live throughput. Upload appears when
	 * its phase starts.
	 */
	testMode(on) {
		this.testing = on;
		this.testRows = [];
		window.clearInterval(this.testTimer);
		if (on)
			this.testTimer = window.setInterval(() => this.testFeed(), 300);
		this.draw();
		if (!on)
			this.spark();
	},

	testFeed() {
		const st = this.testSt || {}, now = Date.now();
		const avg = (a) => { const x = (a || []).filter((v) => v != null); return x.length ? x.reduce((m, v) => m + v, 0) / x.length : 0; };
		const down = st.down ?? (st.phase == 'download' || st.phase == 'upload' ? avg(st.live?.down) : 0);
		const up = st.up ?? (st.phase == 'upload' ? avg(st.live?.up) : null);

		this.testRows = this.testRows.filter((r) => r[0] > now - SPAN - 1000).concat([ [ now, down * 1e6, up == null ? null : up * 1e6 ] ]);
		chart.spark(this.sparkEl, this.testRows, SPAN, now, this.delay());
	},

	/* how far the sparkline trails real time: one sample and a margin, so
	   the newest point is already there when it scrolls into view */
	delay() {
		return (this.stream ? STREAM : LIVE) + 150;
	},

	/* every frame while visible: slide the sparkline */
	glide() {
		if (this.glideOn || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
			return;

		this.glideOn = true;

		const frame = () => {
			if (document.hidden || (this.root.isConnected === false && this.shown)) {
				this.glideOn = false;
				return;
			}

			chart.sparkScroll(this.sparkEl, Date.now());
			window.requestAnimationFrame(frame);
		};

		window.requestAnimationFrame(frame);
	},

	rate2(r) {
		return [
			E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(r[0]) ]), ' ',
			E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(r[1]) ])
		];
	},

	updateSources() {
		/* there: its device exists (netifd "available"), Internet or not; gone:
		   unplugged (USB tethering, a USB modem) or never brought up */
		const there = (w) => (w.up || w.available === true) && !unplugged(this.snap, w);
		const on = (w) => w.up && (w['ipv4-address'] || []).length + (w['ipv6-address'] || []).length > 0;
		const isUp = (dev) => this.snap.wans.some((w) => (w.device == dev || w.l3_device == dev) && there(w));
		/* a VPN carrying the traffic is no source: it goes out over an ISP's
		   line, which has its traffic already, and most tunnels (AmneziaWG,
		   OpenVPN, ...) have no history, so the chart stayed empty while one
		   Internet connection's own was there to show */
		const up = this.dev && !this.dev.facing && !this.dev.vpn && (!this.activeOnly || isUp(this.dev.name) || apUplink(this.snap)?.name == this.dev.name) ? [ this.dev ] : [];
		/* the IPv6 companions (wan6, usb6) share their device: listed once */
		const wired = wanList(this.snap).filter((w) => !this.activeOnly || there(w)).map((w) => ({ name: w.device || w.l3_device || w.interface,
			label: on(w) ? data.connName(w.interface) : `${data.connName(w.interface)} (${there(w) ? _('not connected') : _('gone')})`, facing: false,
			iface: w.interface, isp: this.connIsp(w.interface) }));
		if (this.activeBtn) this.activeBtn.hidden = this.chartView == 'wifi';
		const sources = this.chartView == 'wifi' ? this.snap.wifaces.filter((w) => w.up).map((w) => ({
			name: w.ifname, label: w.ssid || w.ifname, facing: w.mode != 'sta'
		/* Internet connections only (no LAN bridge); in Access Point mode the
		   LAN uplink comes in as the connection carrying the traffic (up) */
		})) : up.concat(wired);
		this.sources = new Map();
		/* the connection carrying traffic comes first, without its WAN: it gets
		   its ISP from the same device's entry in the WAN list */
		sources.forEach((s) => {
			if (!s.name || this.sources.has(s.name)) return;
			const w = !s.iface && s.facing === false ? wired.find((x) => x.name == s.name) : null;
			this.sources.set(s.name, w ? Object.assign({}, s, { iface: w.iface, isp: w.isp }) : s);
		});
		const preferred = cui.store(`cortex.dash.src2.${this.chartView}`);
		const catalog = JSON.stringify(Array.from(this.sources.values()));
		if (catalog === this.sourceCatalog)
			return false;
		this.sourceCatalog = catalog;
		/* "WAN · eth0"; the repeater's radio device (phy0.1-sta0) means nothing to people */
		const options = Array.from(this.sources.values(), ({ name, label }) => E('option', { 'value': name }, [ /-sta\d*$/.test(name) ? `${label} · ${_('Wi-Fi')}` : `${label} · ${name}` ]));
		/* All ISPs (UniFi): first, and the default, when there is more than one */
		const many = this.allSources().length > 1;
		if (many) options.unshift(E('option', { 'value': ALL }, [ _('All ISPs') ]));
		this.sourceMenu.disabled = !options.length;
		dom.content(this.sourceMenu, options.length ? options : E('option', { 'value': '' }, [ _('No source available') ]));
		if (this.sources.has(preferred) || (many && (preferred == ALL || preferred == null)))
			this.sourceMenu.value = preferred ?? ALL;
		this.drawPick();
		/* the chart is read again only when it shows something else now */
		const v = this.sourceMenu.value, one = this.sources.get(v);
		const shows = JSON.stringify([ this.chartView, v, v == ALL ? this.allSources().map((x) => [ x.name, x.isp?.name || x.label ]) : one && [ one.name, one.facing ] ]);
		if (shows === this.chartShows) return false;
		this.chartShows = shows;
		return true;
	},

	/* the headline ISP, only for the connection it was looked up on: right
	   after a WAN change it still names the old one (the repeater's ISP on
	   Internet 1); the shown connection's own answer then follows within
	   seconds (ispNeed) */
	ispTop(iface) {
		const i = this.isp;
		return i?.enabled && i.name && i.iface && i.iface == iface ? i : null;
	},

	/* the shown connection has no ISP yet (it just came up, or changed):
	   ask the router now (it starts the lookup) and again until it answers,
	   instead of waiting for the five-minute poll or a page refresh */
	ispNeed(iface, vpn) {
		const w = this.isp?.wans?.[iface];
		if (!this.isp?.enabled || !iface || (w?.name && (!vpn || w.addr)) || this.ispBusy)
			return;
		if (Date.now() - (this.ispAsked || 0) < 20000)
			return;
		this.ispAsked = Date.now();
		this.ispBusy = true;
		L.resolveDefault(callIsp(), this.isp).then((r) => {
			this.isp = r;
			this.ispBusy = false;
			this.updateSources();
			r?.pending ? this.ispWait() : this.draw();
		});
	},

	/* a connection's ISP ({ name, asn }) when the provider lookup knows it */
	connIsp(iface) {
		if (!this.isp?.enabled || !iface) return null;
		const own = this.isp.wans?.[iface];
		if (own?.name) return { name: own.name, asn: +own.asn || 0 };
		const cur = wanNow(this.snap)?.interface?.replace(/_?6$/, '');
		return iface == cur && this.ispTop(iface) ? { name: this.isp.name, asn: +this.isp.asn || 0 } : null;
	},

	/* one entry of the source list: ISP logo and name, else the connection's name */
	/* the Internet connections the All ISPs chart draws. Not the VPN: its
	   traffic is in its ISP's line already, and the chart was made anew, with
	   other colours, each time one went on or off (updateSources leaves it out) */
	allSources() {
		return this.chartView == 'wifi' ? [] : Array.from(this.sources?.values() || []).filter((x) => x.facing === false && !x.vpn);
	},

	pickItem(src) {
		if (src?.name == ALL) return [ E('span', { 'class': 'u-dpick-n' }, [ _('All ISPs') ]) ];
		if (!src) return [ _('No source available') ];
		const logo = data.asnImg(src.isp?.asn, { 'class': 'u-dpick-logo', 'width': 20, 'height': 20 }, () => E('span', { 'class': 'u-dpick-logo' }));
		const name = src.isp?.name || src.label;
		const sub = src.isp?.name ? src.label : /-sta\d*$/.test(src.name) ? _('Wi-Fi') : src.facing === false && src.iface ? src.name : '';
		return [ logo, E('span', { 'class': 'u-dpick-n' }, [ name ]), sub ? E('span', { 'class': 'u-dpick-s' }, [ sub ]) : '' ];
	},

	drawPick() {
		if (!this.pickBtn) return;
		const cur = this.sourceMenu.value == ALL ? { name: ALL } : this.sources?.get(this.sourceMenu.value);
		this.pickBtn.disabled = this.sourceMenu.disabled;
		const item = this.pickItem(cur), was = this.pickShown;
		dom.content(this.pickBtn, [ ...item, cui.icon('chevron-down') ]);
		/* another connection or ISP: logo and name come in from the left, too */
		this.pickShown = `${cur?.name}/${cur?.isp?.name || ''}`;
		if (was != this.pickShown && cur && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && this.pickBtn.isConnected)
			item.forEach((n) => n.nodeType == 1 && this.fromLeft(n, 10, { duration: 440, easing: 'cubic-bezier(.3, .3, .6, 1)' }));
		const list = Array.from(this.sources?.values() || []);
		if (this.allSources().length > 1) list.unshift({ name: ALL });
		dom.content(this.pickList, list.map((src) => E('button', {
			'type': 'button', 'role': 'option', 'aria-selected': String(src.name == this.sourceMenu.value),
			'class': `u-dpick-o${src.name == this.sourceMenu.value ? ' on' : ''}`,
			'click': () => {
				this.pickOpen(false);
				if (src.name == this.sourceMenu.value) return;
				this.sourceMenu.value = src.name;
				this.sourceMenu.dispatchEvent(new Event('change'));
			} }, [ E('span', { 'class': 'u-dpick-ck' }, [ src.name == this.sourceMenu.value ? cui.icon('check') : '' ]), ...this.pickItem(src) ])));
	},

	pickOpen(open) {
		if (!this.pickList || this.pickList.hidden == !open) return;
		this.pickList.hidden = !open;
		this.pickBtn.setAttribute('aria-expanded', String(!!open));
		this.sourcePick.classList.toggle('open', !!open);
	},

	/* latency history of the enabled targets (cortex-latency keeps 24 h) */
	latHist(range) {
		const ts = (this.latSt?.targets || []).filter((t) => t.enabled).slice(0, 3);

		return Promise.all(ts.map((t) => L.resolveDefault(callLatHist(t.id, range), null)));
	},

	/* latency points into the chart's buckets: [avg, min, max, loss%] or null */
	alignLat(times, lists) {
		const out = times.map(() => null), step = times.length > 1 ? times[1] - times[0] : 60000;

		(lists || []).forEach((r) => (r?.points || []).forEach(([ t, avg, min, max, loss ]) => {
			const i = Math.ceil((t * 1000 - times[0]) / step);

			if (i < 0 || i >= times.length)
				return;

			const o = out[i] ??= { n: 0, na: 0, avg: 0, min: Infinity, max: 0, loss: 0 };

			o.n++;
			o.loss += +loss || 0;
			if (avg != null) { o.na++; o.avg += avg; o.min = Math.min(o.min, min ?? avg); o.max = Math.max(o.max, max ?? avg); }
		}));

		return out.map((o) => o && [ o.na ? o.avg / o.na : null, o.na ? o.min : null, o.na ? o.max : null, o.loss / o.n ]);
	},

	/* the ISP tag of the shown connection. A new one comes in from the left
	   once its logo is there (0.7 s at most), the old one fades out under it
	   (cross: only when the block around it does not fade itself). Kept as one
	   element between redraws, with script animations: a redraw in the middle
	   moves it, which would start a CSS animation again. */
	tagSwap(key, make, cross) {
		const prev = this.tagNow;
		this.tagLeave?.cancel?.();
		this.tagLeave = null;
		if (prev?.key == key) return prev.box;
		const el = make(), box = E('span', { 'class': 'u-tagx' }, [ el ]);
		this.tagNow = { key, el, box };
		if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return box;

		if (cross && prev) {
			const old = prev.el.cloneNode(true);
			old.classList.add('u-tagx-out');
			old.setAttribute('aria-hidden', 'true');
			old.animate([ { opacity: 1 }, { opacity: 0 } ], { duration: 200, easing: 'ease-in', fill: 'forwards' }).onfinish = () => old.remove();
			box.appendChild(old);
		}
		const till = Date.now() + 700, logo = !!el.querySelector('img');
		const show = () => {
			/* (first once it is on the page: off it nothing moves) */
			if (!el.isConnected && Date.now() < till + 2000) return window.setTimeout(show, 16);
			const img = el.querySelector('img');
			if (logo && !(img?.complete && img.naturalWidth) && Date.now() < till) return window.setTimeout(show, 30);
			el.style.opacity = '';
			this.fromLeft(el, 10, { duration: 440, easing: 'cubic-bezier(.3, .3, .6, 1)' });
		};
		el.style.opacity = '0';
		show();
		return box;
	},

	/* a name and its logo come in from the left. Moved by transform: a moved
	   "left" goes in whole pixels, and the logo jerked. While a transform runs
	   the browser smooths letters more weakly and they turn brighter in one step
	   when it ends: so it ends while the fade, by colour, still goes on */
	fromLeft(el, px, timing) {
		el.animate([ { transform: `translateX(-${px}px)` }, { transform: 'none' } ], { ...timing, duration: timing.duration * .68, easing: 'cubic-bezier(.2, .6, .35, 1)' });
		[ el, ...el.querySelectorAll('*') ].forEach((n) => {
			if (n.ownerSVGElement) return;
			if (n.matches('img, svg') || !n.textContent.trim() && !n.children.length) n.animate([ { opacity: 0 }, {} ], timing);
			else if (n == el || window.getComputedStyle(n).color != window.getComputedStyle(n.parentElement).color) n.animate([ { color: 'transparent' }, {} ], timing);
		});
	},

	/* a connection just shown whose ISP is still being asked: its place stays
	   empty (4 s at most), then comes the ISP, or the globe and the name. The
	   globe first and the ISP a moment later read as a glitch. */
	tagWait(iface) {
		if (!this.tagIf || this.tagIf.name != iface) {
			/* (not on the first drawing: the page opens with what is known) */
			this.tagIf = { name: iface, till: this.tagIf ? Date.now() + 4000 : 0 };
			if (this.tagIf.till) window.setTimeout(() => { if (this.tagIf.name == iface) this.draw(); }, 4050);
		}
		return !!this.isp?.enabled && Date.now() < this.tagIf.till;
	},

	/* the ISP of the uplink: its logo (by AS number, from static.ui.com) and name */
	/* the provider, and a refresh button: a new lookup through this connection
	   now, without the retry wait (after a modem or SIM change) */
	ispCell(isp, iface) {
		const busy = !!this.ispChecking?.[iface];

		const tip = busy ? _('Checking…') : _('Look up this connection\'s provider again now');

		return E('span', { 'class': 'u-ispc' }, [ isp ? this.ispTag(isp, true) : '-',
			this.isp?.enabled ? E('button', { 'type': 'button', 'class': `u-sqbtn${busy ? ' busy' : ''}`, 'disabled': busy ? '' : null,
				'aria-label': tip, 'data-tip': tip, 'click': () => this.ispRecheck(iface) }, [ cui.icon('refresh-cw') ]) : '' ]);
	},

	async ispRecheck(iface) {
		(this.ispChecking ??= {})[iface] = true;
		this.slaRepaint?.(iface);
		await L.resolveDefault(callIspRefresh(iface), null);
		/* status starts the lookup; three connections take well under a minute */
		for (let i = 0; i < 15; i++) {
			await new Promise((r) => window.setTimeout(r, i ? 4000 : 500));
			const r = await L.resolveDefault(callIsp(), null);
			if (r) this.isp = r;
			if (i && r && !r.pending) break;
		}
		delete this.ispChecking[iface];
		this.slaRepaint?.(iface);
	},

	ispTag(isp, fresh) {
		/* kept between redraws so the logo does not reload; fresh: a copy of
		   its own (the side panel: one element cannot be in two places) */
		const key = `${isp.asn}/${isp.name}`;

		if (!fresh && this.ispNode?.key == key)
			return this.ispNode.el;

		/* no logo for this AS (often a VPN server's hosting company): a globe */
		const el = E('span', { 'class': 'u-disp-n' }, [ data.asnImg(isp.asn, { 'class': 'u-disp-logo' }, () => cui.icon('globe')), isp.name ]);

		if (fresh)
			return el;
		this.ispNode = { key, el };
		return el;
	},

	/* the router looks the ISP up in the background on first use: ask
	   again shortly instead of waiting for the next five-minute poll */
	ispWait(n = 0) {
		if (!this.isp?.pending || n >= 20)
			return;

		window.setTimeout(() => L.resolveDefault(callIsp(), this.isp).then((r) => {
			this.isp = r;
			r?.pending ? this.ispWait(n + 1) : this.draw();
		}), 3000);
	},

	/*
	 * Reachability of the uplink from the latency probes, over the history
	 * there is (at most 24 h; it is kept in RAM, so it starts again at each
	 * boot): for each 5-minute point the best target's loss, averaged.
	 * -> { pct, span (seconds covered) } or null; also fills the console row
	 */
	/*
	 * Data usage of the connection shown, since the period start (the 1st
	 * of the month by default): its interface counters from the statistics
	 * RRD, so it counts what goes through hardware NAT offloading too
	 * (nlbwmon's per-client counters miss offloaded traffic and are lost at
	 * each restart). Fetched again every 5 minutes and when the connection
	 * changes; until then the last value, or nlbwmon's total.
	 */
	usageEl() {
		const dev = this.dev?.name, host = this.snap?.board?.hostname;
		const d = new Date();
		const since = (this.periodStart || new Date(d.getFullYear(), d.getMonth(), 1).getTime()) / 1000;
		const key = `${host}/${dev}/${since}`;
		const el = this.usageNode ??= E('span', {}, [ '-' ]);

		if (dev && host && (this.usageKey != key || Date.now() - (this.usageAt || 0) > 300000)) {
			const known = (this.usageOf ??= {})[key];
			if (this.usageKey != key) dom.content(el, [].concat(known ?? '…'));
			this.usageKey = key;
			this.usageAt = Date.now();
			chart.rrdBytes(`/tmp/rrd/${host}/interface-${dev}/if_octets.rrd`, since).then((b) => {
				if (this.usageKey != key) return;
				const s = this.snap, nl = s.clients.some((c) => c.rx_bytes != null);
				const t = b != null ? data.fmtBytes(b) : nl ? data.fmtBytes(s.clients.reduce((n, c) => n + (c.rx_bytes || 0) + (c.tx_bytes || 0), 0)) : '-';
				this.usageOf[key] = t;
				if (el.textContent != t) dom.content(el, [].concat(t));
			});
		}
		return el;
	},

	uptime() {
		return this.latHist('24h').then((lists) => {
			const best = {};

			lists.forEach((r) => (r?.points || []).forEach((p) => { best[p[0]] = Math.min(best[p[0]] ?? 100, +p[4] || 0); }));

			const ts = Object.keys(best).map(Number);
			const v = Object.values(best);
			const pct = v.length ? 100 - v.reduce((a, b) => a + b, 0) / v.length : null;
			const span = ts.length ? Math.max(...ts) - Math.min(...ts) + 300 : 0;
			const full = span >= 86400 - 600;
			const range = full ? _('24 h') : '%t'.format(span).replace(/ ?\d+s$/, '') || _('5 min');

			this.ispEl.className = pct == null ? '' : pct >= 99 ? 'u-dok' : 'u-dwarn';
			this.ispEl.dataset.tip = pct == null ? '' : full ? _('Share of latency probes answered in the last 24 hours') :
				_('Share of latency probes answered in the last %s (the history starts again after each reboot)').format(range);
			dom.content(this.ispEl, pct == null ? '' : full ? `${pct.toFixed(2)}%` : [ `${pct.toFixed(2)}%`, E('span', { 'class': 'u-muted' }, [ ` · ${range}` ]) ]);

			return pct == null ? null : { pct, span, full, range };
		});
	},

	/* a protocol and port, by the name the bandwidth monitor has for it */
	portName(proto, port) {
		return this.names[`${PROTO[String(proto).toUpperCase()] ?? proto} ${port}`] || [ proto, port || null ].filter(Boolean).join('/');
	},

	/* Top Apps and the Application card: the last 24 hours per app from the
	   app counter (cortex-apps), devices only; without it the bandwidth
	   monitor's totals per protocol and port */
	loadApps() {
		return L.resolveDefault(callApps(), null).then((r) => {
			if (!r || !('apps' in r))
				return this.loadPorts();

			const by = {};

			r.apps.forEach((a) => {
				/* "#6/443": no app known */
				const [ proto, port ] = a.id[0] == '#' ? a.id.slice(1).split('/') : [];
				const num = { 6: 'TCP', 17: 'UDP', 1: 'ICMP', 58: 'ICMPv6', 47: 'GRE', 50: 'ESP', 2: 'IGMP' }[proto] || proto;
				const name = a.name || (this.names[`${proto} ${port}`] ? this.portName(num, port) : `${_('Other')} ${num}`);
				const e = by[name] ||= { name, id: a.name ? a.id : null, rx: 0, tx: 0 };

				e.rx += a.rx;
				e.tx += a.tx;
			});
			this.apps = this.appList(by);
			this.apps.span = r.updated ? [ r.since * 1000, r.updated * 1000 ] : null;
		});
	},

	appList(by) {
		return Object.values(by).map((a) => Object.assign(a, { bytes: a.rx + a.tx })).filter((a) => a.bytes > 0).sort((a, b) => b.bytes - a.bytes);
	},

	/* download (rx of the local hosts) and upload */
	loadPorts() {
		return L.resolveDefault(fs.exec_direct('/usr/libexec/nlbwmon-action', [ 'download', '-g', 'proto,port', '-o', '-rx_bytes' ], 'json'), null).then((j) => {
			if (!j || !Array.isArray(j.columns)) {
				this.apps = null;
				return;
			}

			const col = {}, by = {};

			j.columns.forEach((c, i) => col[c] = i);
			(j.data || []).forEach((r) => {
				const name = this.portName(r[col.proto], r[col.port]);
				const a = by[name] ||= { name, rx: 0, tx: 0 };

				a.rx += r[col.rx_bytes] || 0;
				a.tx += r[col.tx_bytes] || 0;
			});
			this.apps = this.appList(by);
		});
	},

	/* Throughput history from collectd (RAM-backed, empty after a reboot).
	   short: a day has a value every 5 minutes; a connection that is new
	   (after a restart or a change of the WAN) shows its minutes meanwhile */
	history(short) {
		const allMode = this.sourceMenu.value == ALL && this.chartView != 'wifi';
		this.showLegend(allMode);
		/* the rows under the chart follow its grid (All ISPs has no second scale) */
		this.healthEl.classList.toggle('all', allMode);
		if (allMode) return this.historyAll();
		const host = this.snap.board?.hostname;
		const range = short === true && this.range == '1d' ? '1h' : this.range, R = chart.RANGES[range] ?? {};
		const source = this.chartDev();
		const metric = this.metricMenu.value;
		const request = ++this.historyRequest;

		const lr = this.chartView == 'internet' && { '1h': '1h', '1d': '24h' }[range];

		if (!source || !host) {
			this.hist = null;
			this.chart.hide();
			this.healthEl.hidden = true;
			dom.content(this.chartBody, this.chartView == 'wifi' ? chartEmpty(this.chart, _('No WiFi Clients Found'), _('Turn on a WiFi radio and add WiFi clients to see performance data.')) :
				chartEmpty(this.chart, _('Needs More Data'), _('The router has no interface with traffic counters.')));
			return Promise.resolve();
		}

		const file = `/tmp/rrd/${host}/interface-${source.name}/if_octets.rrd`;
		return Promise.all([ chart.rrd(file, range), chart.rrd(file, range, 'MAX'), lr ? this.latHist(lr) : null,
			this.chartView == 'internet' ? L.resolveDefault(chart.rrd(`/tmp/rrd/${host}/conntrack/conntrack.rrd`, range), null) : null ]).then(([ average, maximum, lat, ct ]) => {
			if (request !== this.historyRequest)
				return;
			const current = metric == 'peak' ? maximum : average;

			if (short !== true && range == '1d' && !((current?.cols[0] || []).filter((v) => v != null).length >= 5))
				return this.history(true);

			const times = current?.times || [];
			const valuesFor = (sample) => {
				const indices = new Map(sample?.times.map((time, i) => [ time, i ]));
				return (source.facing ? [ 1, 0 ] : [ 0, 1 ]).map((k) => times.map((time) => {
					const value = sample?.cols[k]?.[indices.get(time)];
					return value == null ? null : value * 8;
				}));
			};
			const avg = valuesFor(average), peak = valuesFor(maximum);
			const values = metric == 'peak' ? peak : avg;
			const latv = this.alignLat(times, lat);
			/* tracked connections (collectd conntrack), on the chart's times */
			const ctAt = new Map((ct?.times || []).map((t, i) => [ t, i ]));
			const conn = times.map((t) => { const v = ct?.cols[0]?.[ctAt.get(t)]; return v == null ? null : Math.round(v); });

			L.resolveDefault(callHealth(), null).then((h) => {
				this.healthInfo = h || this.healthInfo;
				/* a connection just past its hour down: off the switch now */
				if (this.snap && [ ...this.deadWans(this.snap, wanList(this.snap)) ].join() != [ ...hiddenWans ].join()) this.draw();
				if (request === this.historyRequest)
					this.drawHealth(times, h);
			});

			if (values[0].filter((v) => v != null).length < 2) {
				this.hist = null;
				this.chart.hide();
				dom.content(this.chartBody, chartEmpty(this.chart, _('Needs More Data'),
					metric == 'peak' && !maximum ? _('This interface does not have a peak-rate archive.') :
						_('The statistics service keeps available history in RAM and starts again after each reboot.')));
				return;
			}

			this.hist = { times, values: values.concat([ latv.map((l) => l?.[0] ?? null), latv.map((l) => l?.[3] ?? null), conn ]), detail: { avg, peak, lat: latv, conn },
				labels: chart.labels(times, R.every, new Intl.DateTimeFormat(undefined, R.axis)) };
			/* fade in only a different chart (range, source, metric), not the minute refresh */
			const key = `${range}/${source.name}/${metric}`;

			this.drawChart(key != this.histKey);
			this.histKey = key;

			if (this.chartBody.firstChild !== this.chart.node) {
				if (this.chart.fitH)
					this.chart.node.style.height = `${this.chart.fitH}px`;
				dom.content(this.chartBody, this.chart.node);
				this.fitChart();
			}
		});
	},

	/* the legend in the chart bar: the single chart's, or All ISPs' */
	showLegend(all) {
		if (!this.legendBox) return;
		const want = all ? this.allChart?.legend : this.chart.legend;
		if (want && this.legendBox.firstChild !== want) dom.content(this.legendBox, [ want ]);
	},

	/*
	 * All ISPs: each Internet connection's download (average or peak), a
	 * line per ISP in its own colour; the chart is made again when the set of
	 * connections changes. No live point (the stream follows one device).
	 */
	historyAll() {
		const host = this.snap.board?.hostname;
		const range = this.range, R = chart.RANGES[range] ?? {};
		const metric = this.metricMenu.value;
		const request = ++this.historyRequest;
		const srcs = this.allSources();

		this.hist = null;
		if (!host || !srcs.length) return Promise.resolve();

		const key = srcs.map((x) => `${x.name}=${x.isp?.name || x.label}`).join(',');
		if (this.allKey != key) {
			this.allKey = key;
			this.allChart = chart.create({
				title: _('Throughput'),
				height: 430,
				grid: { cols: 20, rows: 8 },
				series: srcs.map((x, k) => ({ label: x.isp?.name || x.label, cls: `isp${k % 4}`, arrow: '↓' })),
				fmt: (v) => data.fmtRate(v),
				yaxis: rateAxis
			});
			this.allChart.tip.classList.add('u-dash-tip');
			this.showLegend(true);
		}
		const c = this.allChart;

		return Promise.all(srcs.map((x) => chart.rrd(`/tmp/rrd/${host}/interface-${x.name}/if_octets.rrd`, range, metric == 'peak' ? 'MAX' : undefined))).then((rs) => {
			if (request !== this.historyRequest)
				return;
			/* the longest history sets the times; the others are matched to it */
			const base = rs.reduce((a, r) => (r?.times?.length || 0) > (a?.times?.length || 0) ? r : a, null);
			const times = base?.times || [];
			const values = rs.map((r) => {
				const at = new Map((r?.times || []).map((t, i) => [ t, i ]));
				return times.map((t) => { const v = r?.cols[0]?.[at.get(t)]; return v == null ? null : v * 8; });
			});

			L.resolveDefault(callHealth(), null).then((h) => {
				this.healthInfo = h || this.healthInfo;
				/* a connection just past its hour down: off the switch now */
				if (this.snap && [ ...this.deadWans(this.snap, wanList(this.snap)) ].join() != [ ...hiddenWans ].join()) this.draw();
				if (request === this.historyRequest)
					this.drawHealth(times, h);
			});

			if (!values.some((v) => v.filter((x) => x != null).length >= 2)) {
				c.hide();
				dom.content(this.chartBody, chartEmpty(c, _('Needs More Data'),
					_('The statistics service keeps available history in RAM and starts again after each reboot.')));
				return;
			}

			const fkey = `${range}/${ALL}/${metric}/${key}`;
			c.update({ fade: fkey != this.histKey, times, values, labels: chart.labels(times, R.every, new Intl.DateTimeFormat(undefined, R.axis)) });
			this.histKey = fkey;

			if (this.chartBody.firstChild !== c.node) {
				if (this.chart.fitH)
					c.node.style.height = `${this.chart.fitH}px`;
				dom.content(this.chartBody, c.node);
				this.fitChart();
			}
		});
	},

	/*
	 * The chart's height: what the right column needs less than the
	 * window's height goes to the chart (or comes from it), between
	 * CHART_MIN and CHART_MAX. In the one-column layout (narrow windows) the
	 * page scrolls anyway: a fixed middle height.
	 */
	fitChart(main = this.root?.lastElementChild) {
		const el = this.chartBody.firstElementChild;

		if (!el || !main?.isConnected)
			return;

		const cur = el.getBoundingClientRect().height;
		let h;

		if (window.matchMedia('(max-width: 860px)').matches)
			h = 260;
		else {
			const card = el.closest('.u-chart-card');

			/* without the reserved height (dash.css), which hides what is missing */
			if (card) card.style.minHeight = '0';
			h = Math.max(120, Math.round(cur + CARD_H - (card ? card.getBoundingClientRect().height : CARD_H)));
			if (card) card.style.minHeight = '';
		}

		this.chart.fitH = h;
		if (Math.abs(h - cur) >= 2)
			el.style.height = `${h}px`;
	},

	/* the history plus one live point: the 500 ms samples since its last row */
	drawChart(fade) {
		const h = this.hist;

		if (!h)
			return;

		const end = h.times[h.times.length - 1] || 0;

		this.tail = this.tail.filter((p) => p[0] > end);

		if (!this.tail.length)
			return this.chart.update(fade ? Object.assign({ fade }, h) : h);

		const n = this.tail.length, now = this.tail[n - 1][0];
		const avg = [ 1, 2 ].map((k) => this.tail.reduce((a, p) => a + p[k], 0) / n);
		const max = [ 1, 2 ].map((k) => Math.max(...this.tail.map((p) => p[k])));
		const pick = this.metricMenu.value == 'peak' ? max : avg;

		this.chart.update({ fade, times: h.times.concat([ now ]), labels: h.labels,
			values: [ h.values[0].concat([ pick[0] ]), h.values[1].concat([ pick[1] ]), ...h.values.slice(2).map((v) => v.concat([ null ])) ],
			detail: { avg: h.detail.avg.map((a, k) => a.concat([ avg[k] ])), peak: h.detail.peak.map((a, k) => a.concat([ max[k] ])), lat: h.detail.lat.concat([ null ]), conn: h.detail.conn.concat([ null ]) } });
	},

	/*
	 * The health line under the chart: one row per WAN, one cell per hour
	 * of the chart's span, from the hourly Cloudflare check (1.1.1.1, five
	 * pings through that WAN): green up to 35 ms, yellow above, red when
	 * the WAN was down or nothing answered, blank for the hours the router
	 * was off (no check ran). Kept on flash for 31 days.
	 */
	drawHealth(times, h) {
		/* Active only: the bars of unplugged connections go, as on the switch */
		const live = new Set((this.snap?.wans || []).filter((w) => (w.up || w.available === true) && !unplugged(this.snap, w)).map((w) => w.interface.replace(/_?6$/, '')));
		const wans = Object.entries(h?.wans || {}).filter(([ w, l ]) => l.length && (!this.activeOnly || (live.has(w) && !hiddenWans.has(w))));

		if (!times.length || !wans.length) {
			this.healthEl.hidden = true;
			return;
		}

		/* the chart's time axis: its first sample to its last (now); the hours
		   are cut to it, so the bar starts and ends where the chart does */
		const T0 = times[0] / 1000, T1 = times[times.length - 1] / 1000, span = Math.max(1, T1 - T0);
		const t0 = Math.floor(T0 / 3600) * 3600, t1 = Math.floor(T1 / 3600) * 3600;
		const hours = [];
		for (let t = t0; t <= t1; t += 3600) if (Math.min(t + 3600, T1) > Math.max(t, T0)) hours.push(t);
		const upNow = (w) => (this.snap?.wans || []).some((x) => x.interface.replace(/_?6$/, '') == w && x.up);
		const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const cur = wanNow(this.snap)?.interface?.replace(/_?6$/, '');
		const isp = this.ispTop(cur) ? this.isp.name : null;

		this.healthEl.hidden = false;
		/* by WAN Priority: the Primary on top (the default order as Settings ›
		   Internet: Ethernet WANs, USB tethering, mobile, others, the repeater last) */
		const order = L.toArray(uci.get('neophoenix', 'multiwan', 'order'));
		const rank = (n) => order.indexOf(n) >= 0 ? order.indexOf(n) :
			100 + (/^wan\d*$/.test(n) ? 0 : n == 'usb' ? 1 : n == 'mobile' ? 2 : /^trm_/.test(n) ? 4 : 3);

		this.drawHealthRows(wans.sort(([ x ], [ y ]) => rank(x) - rank(y) || x.localeCompare(y)).map(([ wan, list ]) => {
			/* each hour: the first service picked on the dashboard (after the two
			   verification servers in the log's SLA set), else Cloudflare (older
			   hours); its latency colours the hour and names the tooltip */
			const by = {}, to = {};
			list.forEach(([ t, ms, d ]) => {
				const s = d?.[2];
				by[t] = s ? s[1] : ms;
				to[t] = s ? s[0] : 'Cloudflare';
			});
			/* the hours after the last check (the check runs at the end of
			   each hour): this connection's state now, its last check's colour
			   while it is up, red while it is down */
			const lastT = Math.max(...list.map(([ t ]) => t));
			const lastMs = by[lastT];
			const cells = hours.map((t) => {
				const has = t in by, ms = by[t];
				const st = has ? (ms == null ? 'bad' : ms > 35 ? 'warn' : 'ok')
					: t > lastT ? (upNow(wan) ? (lastMs != null && lastMs > 35 ? 'warn' : 'ok') : 'bad') : null;
				const what = has ? (ms == null ? _('Down or no Internet') : _('%d ms to %s').format(Math.round(ms), to[t]))
					: t > lastT ? (st == 'bad' ? _('Down now (checked at the end of the hour)') : _('Up now (checked at the end of the hour)'))
					: _('No check (router off)');
				return { t, a: Math.max(t, T0), b: Math.min(t + 3600, T1), st, what };
			});
			const own = this.isp?.enabled ? this.isp.wans?.[wan] : null;
			const ownName = own?.name;
			const asn = +(own?.asn || (wan == cur && isp ? this.isp.asn : 0));
			const label = data.connName(wan);
			const name = ownName ? `${ownName} (${label})` : wan == cur && isp ? `${isp} (${label})` : label;
			/* the ISP's logo before the connection's name (no logo: the name alone) */
			/* UniFi style: the ISP's logo only (its name in the tip), a globe without one */
			const logo = data.asnImg(asn, { 'class': 'u-dhlogo', 'alt': name, 'width': 20, 'height': 20 }, () => cui.icon('globe'));

			return E('div', { 'class': 'u-dhrow' }, [
				E('span', { 'class': 'u-dhlbl', 'data-tip': name, 'aria-label': name }, [ logo ]),
				E('div', { 'class': 'u-dhealth', 'style': `background-image: ${healthGradient(cells.map((c) => [ c.st, (c.a - T0) / span, (c.b - T0) / span ]))}` },
					/* a hover target per hour, as wide as its stretch; the colour is the bar's */
					cells.map((c) => E('i', { 'style': `flex-grow:${c.b - c.a}`, 'data-tip': `${name} · ${fmt.format(new Date(c.t * 1000))} · ${c.what}` })))
			]);
		}));
	},

	/* the card keeps its height: what the rows need is taken from the chart
	   before anything is painted (a frame later the cards below jumped) */
	drawHealthRows(rows) {
		this.healthEl.style.minHeight = '';
		cui.patch(this.healthEl, rows);
		const h = Math.round(this.healthEl.getBoundingClientRect().height);
		if (h && h != cui.store('cortex.dash.health-h')) cui.store('cortex.dash.health-h', h);
		this.fitChart();
	},

	/* Internet 1 | 2 | 3: kept between redraws (only their state changes),
	   so a click shows no flash of a rebuilt button */
	/* the connections to leave off the switch: disabled, or down for over an
	   hour (router clock: hotplug 65-cortex-down, else down since boot) */
	deadWans(s, wl) {
		const h = this.healthInfo, cfg = s.netcfg || {};

		return new Set(wl.filter((i) => {
			if (i.up) return false;
			if (cfg[i.interface]?.disabled == '1') return true;
			/* Active only (default): unplugged ones at once (no cable on the
			   port, the phone or modem gone), not after the hour */
			if (this.activeOnly && unplugged(s, i)) return true;
			if (!h?.now) return false;
			return h.now - (h.down?.[i.interface] ?? h.boot ?? h.now) > 3600;
		}).map((i) => i.interface));
	},

	/*
	 * The row of connections above the details: the Internet 1 | 2 switch
	 * (mode wan), the WAN and the VPN that carries all traffic with its off
	 * switch (vpn), or only a line with one connection (one).
	 *
	 * Between vpn and the others it changes with a short animation, in two
	 * halves: stripLeave on the old row (its labels and a third and further
	 * tiles go; the old row stays in place meanwhile), then stripEnter on the
	 * new one (both tiles make way for the switch, and the labels come in
	 * when the tiles have their size). With one connection there is no tile to
	 * start from: the two drop down out of the line, the switch follows half a
	 * second later, and going off they slide back up into it.
	 */
	strip(mode, tiles, make) {
		const el = this.stripEl, old = this.stripMode;

		/* half way: the row stays as it is, a draw() follows at the end */
		if (this.stripOut || (this.stripIn && mode == old)) return el;

		const moves = old && old != mode && (old == 'vpn' || mode == 'vpn') && el?.isConnected && !document.hidden &&
			!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
		if (moves && !this.stripFrom) {
			const from = { mode: old, tiles: old == 'one' ? 1 : el.querySelectorAll('.u-dwsw-b').length };
			if (old == 'one') {
				const c = getComputedStyle(el);
				from.line = { height: `${el.getBoundingClientRect().height}px`, marginTop: c.marginTop, marginBottom: c.marginBottom };
				this.stripLine = from.line;
				this.stripFrom = from;
			}
			else {
				/* (kept here: a row that is off the page does not list its own) */
				const held = [], ms = this.stripLeave(el, old, mode, tiles, held);
				this.stripOut = true;
				this.vpnLock();
				window.setTimeout(() => {
					this.stripOut = false;
					this.stripFrom = from;
					this.draw();
					this.stripFrom = null;
					/* kept rows are shown again later */
					el.classList.remove('anim');
					held.forEach((a) => a.cancel());
				}, ms);
				return el;
			}
		}

		const from = this.stripFrom;
		const next = mode == 'one' ? (old == 'one' && el) || E('div', { 'class': 'u-dsep' }) : make();
		this.stripFrom = null;
		this.stripMode = mode;
		this.stripEl = next;
		if (from && from.mode != mode) this.kvIn = true;
		/* out of the line: the details did not fade out before */
		this.tagCross = !!from?.line;
		/* another VPN in its tile: its label fades in */
		if (mode == 'vpn' && old == 'vpn' && el && next != el && next.dataset.vpn != el.dataset.vpn && !document.hidden) {
			this.kvIn = true;
			const kids = [ ...next.querySelectorAll('.u-dwsw-b')[1].children ];
			kids.forEach((c) => { c.style.visibility = 'hidden'; });
			window.requestAnimationFrame(() => kids.forEach((c) => { c.style.visibility = ''; this.fromLeft(c, 10, { duration: 360 * SLOW, easing: 'cubic-bezier(.3, .3, .6, 1)' }); }));
		}
		if (from && from.mode != mode && mode != 'one') {
			this.stripIn = true;
			this.vpnLock();
			/* measured once it is on the page, before it is painted */
			window.requestAnimationFrame(() => {
				const ms = next.isConnected ? this.stripEnter(next, from, mode) : 0;
				window.setTimeout(() => {
					this.stripIn = false;
					next.classList.remove('anim');
					this.draw();
				}, ms);
			});
		}
		return next;
	},

	/* the details under the row: they fade out with the old row and come in
	   with the new one */
	kvHold(make) {
		if (this.stripOut && this.kvEl) {
			const el = this.kvEl, tag = this.tagNow?.el;
			if (this.tagLeave) return el;
			/* a VPN goes off: its ISP, name and logo, leaves to the right */
			const right = this.stripMode == 'vpn' && tag;
			this.tagLeave = right ? tag.animate([ {}, { opacity: 0, transform: 'translateX(10px)' } ], { duration: 260, easing: 'cubic-bezier(.4, 0, .8, 1)', fill: 'forwards' }) : true;
			window.requestAnimationFrame(() => el.classList.add('out', ...(right ? [ 'slide' ] : [])));
			return el;
		}
		this.kvEl = make();
		this.kvIn = false;
		return this.kvEl;
	},

	stripLeave(el, old, mode, tiles, held) {
		const ease = 'cubic-bezier(.4, 0, .2, 1)';
		const go = (n, to, duration, delay) => held.push(n.animate([ {}, to ], { duration: duration * SLOW, delay: (delay || 0) * SLOW, easing: ease, fill: 'forwards' }));
		const gone = { flexGrow: .001, paddingLeft: '0px', paddingRight: '0px', opacity: 0 };
		const b = [ ...el.querySelectorAll('.u-dwsw-b') ];
		/* (the VPN's row: to the right, as they came in from the left) */
		const labels = (l, delay) => l.forEach((x) => [ ...x.children ].forEach((c) => go(c, old == 'vpn' ? { opacity: 0, transform: 'translateX(8px)' } : { opacity: 0 }, 130, delay)));

		el.classList.add('anim');
		if (old == 'wan') {
			const more = b.slice(2);
			labels(b.slice(0, 2));
			more.forEach((x) => go(x, gone, 200));
			return (more.length ? 210 : 140) * SLOW;
		}
		go(el.querySelector('.u-toggle'), { opacity: 0, transform: 'translateX(12px)' }, 140);
		/* the labels first, then the empty tiles take the room back */
		labels(b);
		const sw = el.querySelector('.u-dvpn-sw');
		go(sw, { flex: `0 0 ${el.getBoundingClientRect().width}px` }, mode == 'one' ? 210 : 260, 110);
		if (mode == 'wan') {
			if (tiles < 2) go(b[1], gone, 260, 110);
			return 370 * SLOW;
		}
		/* back up into the line */
		const line = this.stripRule(el);
		held.push(line.animate([ { opacity: 0 }, { opacity: 1 } ], { duration: 100 * SLOW, delay: 320 * SLOW, fill: 'both' }), { cancel: () => line.remove() });
		go(sw, { transform: 'translateY(-34px)' }, 240, 320);
		/* (in pixels: a height of "auto" does not slide, it jumps half way) */
		held.push(el.animate([ { height: `${el.getBoundingClientRect().height}px` }, this.stripLine || { height: '1px', marginTop: '6px', marginBottom: '6px' } ],
			{ duration: 240 * SLOW, delay: 320 * SLOW, easing: ease, fill: 'both' }));
		return 560 * SLOW;
	},

	/* the line itself, at the top of the row while the tiles come out of it */
	stripRule(el) {
		return el.appendChild(E('i', { 'class': 'u-dvpn-line', 'aria-hidden': 'true' }));
	},

	stripEnter(el, from, mode) {
		const ease = 'cubic-bezier(.4, 0, .2, 1)';
		const come = (n, at, duration, delay) => n.animate([ at, {} ], { duration: duration * SLOW, delay: (delay || 0) * SLOW, easing: ease, fill: 'backwards' });
		const gone = { flexGrow: .001, paddingLeft: '0px', paddingRight: '0px', opacity: 0 };
		const b = [ ...el.querySelectorAll('.u-dwsw-b') ];
		const labels = (l, delay) => l.forEach((x) => [ ...x.children ].forEach((c) => this.fromLeft(c, 10, { duration: 300 * SLOW, delay: (delay || 0) * SLOW, easing: ease, fill: 'backwards' })));

		el.classList.add('anim');
		if (mode == 'wan') {
			const more = b.slice(from.tiles);
			more.forEach((x) => come(x, gone, 260));
			labels(b, more.length ? 250 : 0);
			return (more.length ? 460 : 210) * SLOW;
		}
		const sw = el.querySelector('.u-dvpn-sw'), wide = `0 0 ${el.getBoundingClientRect().width}px`;
		const tgl = el.querySelector('.u-toggle'), away = { opacity: 0, transform: 'translateX(12px)' };
		if (from.line) {
			/* both tiles drop down out of the line; the switch half a second later */
			const late = 500 / SLOW, line = this.stripRule(el);
			line.animate([ { opacity: 1 }, { opacity: 0 } ], { duration: 240 * SLOW, easing: 'ease-in', fill: 'forwards' }).onfinish = () => line.remove();
			/* what is below slides down with them (in pixels: "auto" would jump) */
			el.animate([ from.line, { height: `${el.getBoundingClientRect().height}px` } ], { duration: 240 * SLOW, easing: ease });
			come(sw, { transform: 'translateY(-34px)' }, 240);
			come(sw, { flex: wide }, 210, late);
			come(tgl, away, 210, late);
			labels(b, late + 200);
			return (late + 410) * SLOW;
		}
		come(sw, { flex: wide }, 320);
		if (from.tiles < 2) come(b[1], gone, 320);
		come(tgl, away, 220, 110);
		/* ISP and VPN: once the tiles have their size */
		labels(b, 310);
		return 520 * SLOW;
	},

	wanSwitch(wlAll, ui, act) {
		this.wswAct = act?.interface;
		/* numbered in the full list, so a hidden Internet 1 leaves "Internet 2" */
		const num = new Map(wlAll.map((i, k) => [ i.interface, k + 1 ]));
		const wl = wlAll.filter((i) => !hiddenWans.has(i.interface));
		const key = wl.map((i) => i.interface).join(' ');
		if (this.wswEl?.dataset.key != key) {
			this.wswEl = E('div', { 'class': 'u-dwsw', 'role': 'group', 'aria-label': _('Internet connection'), 'data-key': key }, wl.map((i) =>
				/* UniFi: no box, the chosen one only turns blue */
				E('button', { 'type': 'button', 'class': 'u-dwsw-b', 'data-iface': i.interface, 'click': (ev) => this.wanPick(i.interface, ev.currentTarget) },
					[ E('i', { 'class': 'u-dwsw-d' }), E('span', { 'class': 'u-dvpn-n' }, [ data.wanLabel(i.interface) || _('Internet %d').format(num.get(i.interface)) ]) ])));
		}
		wl.forEach((i) => {
			const btn = this.wswEl.querySelector(`[data-iface="${CSS.escape(i.interface)}"]`);
			const on = i.interface == ui?.interface;
			btn.classList.toggle('on', on);
			btn.setAttribute('aria-pressed', String(on));
			btn.firstElementChild.classList.toggle('up', !!i.up);
		});
		return this.wswEl;
	},

	/* the VPN's name as the VPN page shows it (it cannot be renamed here) */
	vpnTitle(vr) {
		if (vr.kind == 'tailscale') return _('Tailscale Exit Node');
		const p = { proton: 'Proton VPN', nord: 'NordVPN', pia: 'PIA VPN', mullvad: 'Mullvad VPN' }[vr.provider];
		const k = { wireguard: 'WireGuard', amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[vr.kind] || vr.kind;
		const n = vr.label || vr.name;

		return p ? (vr.label ? `${p} · ${vr.label}` : p) : `${k} · ${n}`;
	},

	/*
	 * The VPN with Route All has stopped answering (neophoenix-vpnguard: three
	 * checks, a minute apart): what the devices use meanwhile.
	 */
	vpnAlert() {
		const v = this.vpnSt, r = v?.running;

		if (!r || !(v.fallback || (v.dead && v.killswitch))) return '';

		return E('div', { 'class': 'u-dvalert', 'role': 'alert' }, [ cui.icon('triangle-alert'), E('div', {}, [
			E('strong', {}, [ _('%s has stopped answering').format(this.vpnTitle(r)) ]),
			E('div', {}, [ !v.killswitch ? _('Your devices now use the normal Internet connection, with your real address, until the VPN answers again.') :
				_('The Kill Switch is blocking the Internet for your devices until the VPN answers again. To get online now, turn Route All and the Kill Switch off.') ]),
			E('a', { 'href': `${L.url('admin/settings/vpn')}#info` }, [ _('Open VPN Settings') ]) ]) ]);
	},

	/*
	 * While a VPN carries all traffic, in place of the Internet 1 | 2 switch:
	 * the WAN it goes over (its ISP's logo), the VPN (its logo and name),
	 * and the switch that turns it off (after a warning). Picking a button
	 * shows that one's addresses and the ISP it resolves to below.
	 */
	vpnSwitch(vr, vpnIf, via, title) {
		const sel = this.vpnSel;
		const viaIsp = via && this.isp?.enabled ? this.isp.wans?.[via.interface] : null;
		const viaName = via ? (data.wanLabel(via.interface) || data.connName(via.interface)) : _('Internet');
		const fb = !!this.vpnSt?.fallback, dead = fb || !!this.vpnSt?.dead;
		const key = [ vr.kind, vr.name, title, via?.interface, viaIsp?.asn, viaIsp?.name, sel, !!via?.up, fb, dead ].join('|');

		if (this.vswEl?.dataset.key == key) {
			/* still on (a change that was not saved): its switch too */
			const t = this.vswEl.querySelector('.u-toggle');
			if (!this.vpnBusy && !switching()) { t.checked = true; t.disabled = this.vpnLocked(); }
			return this.vswEl;
		}

		const logoKey = this.vpnLogo(vr);
		const img = data.asnImg(viaIsp?.asn, { 'class': 'u-dvpn-logo', 'width': 18, 'height': 18 }, () => cui.icon('globe'));
		const b = (id, kids, tip) => E('button', { 'type': 'button', 'class': `u-dwsw-b${sel == id ? ' on' : ''}`, 'aria-pressed': String(sel == id),
			'data-tip': tip, 'click': (ev) => this.vpnPickSel(id, ev.currentTarget) }, kids);
		const tgl = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'checked': this.vpnBusy ? null : '', 'disabled': this.vpnLocked() ? '' : null,
			'aria-label': _('Turn %s off').format(title), 'data-tip': _('Turn Route All off'),
			'change': () => this.vpnOff(vr, title) });

		this.vswEl = E('div', { 'class': 'u-dvpn', 'data-key': key, 'data-vpn': `${vr.kind}/${vr.name}` }, [
			E('div', { 'class': 'u-dwsw u-dvpn-sw', 'role': 'group', 'aria-label': _('Internet connection') }, [
				b('wan', [ E('i', { 'class': `u-dwsw-d${via?.up ? ' up' : ''}` }), img, E('span', { 'class': 'u-dvpn-n' }, [ viaIsp?.name || viaName ]) ],
					viaIsp?.name ? `${viaName} · ${viaIsp.name}` : viaName),
				b('vpn', [ E('i', { 'class': `u-dwsw-d${vpnIf.up && !dead ? ' up' : ''}` }), vpnlogos.logo(logoKey, 'u-dvpn-logo'), E('span', { 'class': 'u-dvpn-n' }, [ title ]) ],
					fb ? _('%s does not answer: the traffic uses %s until it does.').format(title, viaName) : title)
			]),
			tgl
		]);
		return this.vswEl;
	},

	vpnLogo(vr) {
		return vr.kind == 'tailscale' ? 'tailscale' : [ 'proton', 'nord', 'pia', 'mullvad' ].indexOf(vr.provider) >= 0 ? vr.provider :
			({ amneziawg: 'amnezia', openvpn: 'openvpn' })[vr.kind] || 'wireguard';
	},

	/* the connection the speed test and the console row's pings go through */
	testIface() {
		if (this.testVia !== undefined)
			return this.testVia;
		return (wanPicked(this.snap, this.wanSel) || wanNow(this.snap))?.interface || null;
	},

	vpnPickSel(id, btn) {
		if (id == this.vpnSel || this.wanFading) return;
		this.vswEl.querySelectorAll('.u-dwsw-b').forEach((b) => { b.classList.toggle('on', b == btn); b.setAttribute('aria-pressed', String(b == btn)); });
		const kv = btn.closest('.u-console')?.querySelector('.u-dwan-kv');
		const swap = () => {
			this.wanFading = false;
			this.vpnSel = id;
			this.vswEl = null;
			this.samples = [];
			this.last = {};
			this.wanFadeIn = true;
			this.draw();
			this.latency?.pick();
		};
		if (!kv || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return swap();
		this.wanFading = true;
		kv.classList.add('out');
		window.setTimeout(swap, 120);
	},

	/* the VPN server's network (cortex.isp server): asked again while the
	   router looks it up, at most every 3 s and 10 times per address */
	serverIsp(addr) {
		const v = this.vpnIsp;
		if (this.vpnIspBusy || (v?.addr == addr && (!v.pending || (v.tries ?? 0) >= 10))) return;
		this.vpnIspBusy = true;
		const tries = v?.addr == addr ? (v.tries ?? 0) + 1 : 1;
		window.setTimeout(() => L.resolveDefault(callIspServer(addr), null).then((r) => {
			this.vpnIspBusy = false;
			const old = this.vpnIsp;
			this.vpnIsp = { ...(r || { addr, pending: false }), addr, tries };
			if (r && (r.name != old?.name || r.asn != old?.asn || addr != old?.addr)) this.draw();
			else if (r?.pending) this.serverIsp(addr);
		}), tries > 1 ? 3000 : 0);
	},

	/*
	 * The VPN switches of the Dashboard wait while one change is on its way:
	 * until it is applied, the row above has changed and the tunnel is up
	 * again (it restarts when Route All goes off too). Each wait ends by itself.
	 */
	vpnLocked() {
		return switching() || !!(this.vpnBusy || this.vpnWait || this.stripOut || this.stripIn || this.vpnSettle);
	},

	vpnLock() {
		const show = () => {
			const on = this.vpnLocked();
			[ ...(this.vpinEl?.querySelectorAll('input.u-toggle') || []), this.vswEl?.querySelector('.u-toggle') ].forEach((t) => { if (t) t.disabled = on || !!t.closest('.u-dvpin-r.off'); });
			return on;
		};
		if (!show() || this.lockTimer) return;
		this.lockTimer = window.setInterval(() => {
			if (show()) return;
			window.clearInterval(this.lockTimer);
			this.lockTimer = null;
		}, 200);
	},

	/* sid's Route All went off: wait for its tunnel, 10 seconds at most (a
	   server that does not answer does not keep the switches) */
	async vpnSettled(sid) {
		if (!uci.get('network', sid)) return;
		const me = this.vpnSettle = {}, till = Date.now() + 10000;
		this.vpnLock();
		do {
			await new Promise((ok) => window.setTimeout(ok, 1000));
		} while (this.vpnSettle == me && Date.now() < till &&
			!(await L.resolveDefault(callIfs(), [])).some((i) => i.interface == sid && i.up));
		if (this.vpnSettle == me) this.vpnSettle = null;
	},

	vpnOff(vr, title) {
		this.vpnBusy = true;
		this.vpnLock();
		this.vpnSeq++;
		this.vpnWait = null;
		this.vpnMiss = false;
		/* off at once; the row changes when the router has done it */
		const t = this.vswEl?.querySelector('.u-toggle');
		if (t) { t.checked = false; t.disabled = true; }
		const pin = this.vpinEl?.querySelector(`[data-sid="${CSS.escape(vr.name)}"] input.u-toggle`);
		if (pin) pin.checked = false;

		return L.resolveDefault(callVpnOff(vr.kind, vr.name), null).then((r) => {
			if (!r?.ok)
				ui.addNotification(null, E('p', {}, [ _('%s could not be turned off. Try again on the VPN page.').format(title) ]), 'danger');
			return Promise.all([ L.resolveDefault(callVpn(), this.vpnSt), L.resolveDefault(data.load(true), null), this.pinLoad() ]);
		}).then(([ v, n ]) => {
			if (n) { this.snap = n; this.snapAt = Date.now(); }
			this.vpnSt = v;
			this.vpnKey = JSON.stringify([ v?.running ?? null, !!v?.fallback, !!v?.dead ]);
			this.vpnBusy = false;
			if (vr.kind != 'tailscale') this.vpnSettled(vr.name);
			this.vpnSel = 'vpn';
			this.vswEl = null;
			this.samples = [];
			this.last = {};
			this.draw();
		});
	},

	wanPick(iface, btn) {
		/* the active one means "follow the traffic" (after a failover too) */
		const sel = iface == this.wswAct ? null : iface;
		if (sel == this.wanSel || this.wanFading) return;
		/* the pressed button lights at once; the details fade out, then in */
		this.wswEl.querySelectorAll('.u-dwsw-b').forEach((b) => { b.classList.toggle('on', b == btn); b.setAttribute('aria-pressed', String(b == btn)); });
		const kv = btn.closest('.u-console')?.querySelector('.u-dwan-kv');
		const swap = () => {
			this.wanFading = false;
			this.wanSel = sel;
			this.dev = uplinkDev(this.snap, this.wanSel);
			this.samples = [];
			this.last = {};
			this.wanFadeIn = true;
			this.draw();
			this.latency?.pick();
			/* the side panel, when open, follows to this connection (its contents fade) */
			if (this.ipanel?.isOpen)
				this.ispPanel(wanPicked(this.snap, this.wanSel) || wanNow(this.snap));
		};
		if (!kv || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return swap();
		this.wanFading = true;
		kv.classList.add('out');
		window.setTimeout(swap, 120);
	},

	/* Wake on LAN: a square button beside Zapret's; it opens the right-hand
	   pane with the wired LAN devices */
	wolBtn() {
		return E('button', { 'type': 'button', 'class': 'u-dzap u-dwol', 'aria-label': _('Wake on LAN'),
			'data-tip': _('Wake on LAN: wake a device plugged into a LAN port'), 'click': () => this.wolPanel() }, [ data.icon('d-monitor-power') ]);
	},

	/*
	 * The Wake on LAN pane: every wired LAN device the router has seen (it
	 * remembers them: a sleeping PC drops out of the client list), a green
	 * dot when its port's link is above 10 Mbps (awake: a shut-down PC keeps
	 * 10 Mbps for Wake on LAN), and a power button that wakes it whatever
	 * the dot says. Refreshed every 5 s while open.
	 */
	wolPanel() {
		const body = E('div', { 'class': 'u-wol' }, [ E('p', { 'class': 'u-muted' }, [ _('Loading…') ]) ]);
		const sent = {};
		let list = [];
		const nameOf = (d) => {
			const c = (this.snap?.clients || []).filter((x) => String(x.mac).toUpperCase() == d.mac)[0];

			return c?.display && c.display != c.mac ? c.display : d.name || d.hostname || d.ip || d.mac;
		};
		const paint = () => {
			if (!this.wolOpen()) return;
			if (!list.length)
				return dom.content(body, E('p', { 'class': 'u-muted' }, [ _('No wired LAN device seen yet. A device shows here once it has been on while plugged into a LAN port.') ]));
			dom.content(body, E('div', { 'class': 'u-wol-l', 'role': 'list' }, list.map((d) => {
				const tip = d.awake ? _('Awake: link %d Mbps').format(d.speed) : d.link ? _('Asleep or off: link %d Mbps').format(d.speed || 10) : _('No link on its port');
				const recent = sent[d.mac] && Date.now() - sent[d.mac] < 60000;
				const sub = [ d.ip, d.mac ].filter(Boolean).join(' · ') + (recent ? ' · ' + _('wake-up sent') : '');

				return E('div', { 'class': 'u-wol-r', 'role': 'listitem' }, [
					E('i', { 'class': 'u-wol-dot' + (d.awake ? ' on' : ''), 'data-tip': tip, 'aria-label': tip, 'role': 'img' }),
					/* pinned on Client Devices: first, with a pin */
					E('span', { 'class': 'u-wol-n' }, [ E('strong', {}, [ d.pinned ? data.icon('pin', 'cx-icon u-wol-pin') : '', nameOf(d) ]), E('span', { 'class': 'u-muted' }, [ sub ]) ]),
					E('button', { 'type': 'button', 'class': 'u-wol-b', 'aria-label': _('Wake %s').format(nameOf(d)), 'data-tip': _('Wake'),
						'click': (ev) => wake(d, ev.currentTarget) }, [ data.icon('power') ])
				]);
			})));
		};
		const wake = (d, btn) => {
			btn.disabled = true;
			btn.classList.add('busy');
			callWolWake(d.mac).then((r) => {
				if (!r?.ok) throw new Error(r?.error || 'wake failed');
				sent[d.mac] = Date.now();
			}).catch((e) => {
				ui.addNotification(null, E('p', {}, [ _('Could not send the wake-up: %s').format(e.message) ]), 'warning');
			}).finally(() => paint());
		};
		const load = () => L.resolveDefault(callWolList(), null).then((l) => {
			if (!this.wolOpen()) return;
			if (l == null) return dom.content(body, E('p', { 'class': 'u-muted' }, [ _('Wake on LAN is not available on this router.') ]));
			list = l;
			paint();
		});

		this.ipanel?.close();
		this.wpanel?.close();
		this.lpanel?.close();
		this.wolpanel ??= new cui.Panel({});
		this.wolpanel.open(_('Wake on LAN'), [ { id: 'wol', icon: 'power', label: _('Devices'), render: () => body } ], 'wol');
		window.clearInterval(this.wolTimer);
		load();
		this.wolTimer = window.setInterval(() => this.wolOpen() ? load() : window.clearInterval(this.wolTimer), 5000);
	},

	wolOpen() {
		return !!this.wolpanel?.isOpen && this.wolpanel.key === _('Wake on LAN');
	},

	/* Zapret Unblocking: a square button in the router card's corner, a
	   small green dot while on */
	zapBtn() {
		const z = this.zap;
		if (!z?.have) return '';
		const on = !!z.enabled, busy = this.zapBusy;
		const tip = busy ? _('Zapret Unblocking: switching…')
			: on ? _('Zapret Unblocking is on: sites your provider blocks by name open. Click to turn it off.')
			: _('Zapret Unblocking: opens sites your provider blocks by name (DPI). Click to turn it on.');

		return E('button', { 'type': 'button', 'class': `u-dzap${on ? ' on' : ''}${busy ? ' busy' : ''}`,
			'aria-pressed': String(on), 'aria-label': _('Zapret Unblocking'), 'data-tip': tip, 'disabled': busy ? '' : null,
			'click': () => this.zapSet(!on, false) }, [ data.icon('shield'), E('i', { 'class': 'u-dzap-dot' }) ]);
	},

	zapSet(on, force) {
		this.zapBusy = true;
		this.draw();
		return callZapretSet(on, force).then((r) => {
			if (r?.vpn && !r.ok) {
				const [ kind, name ] = r.vpn.split(' ');
				const what = kind == 'tailscale' ? _('the Tailscale exit node')
					: `${{ amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[kind] || 'WireGuard'} (${name})`;
				this.zapBusy = false;
				this.draw();
				return ui.showModal(_('Turn on Zapret Unblocking?'), [
					E('p', {}, [ _('All your traffic goes through %s now. Zapret works on traffic that leaves through your provider, so %s will be turned off.').format(what, what) ]),
					kind == 'tailscale' ? E('p', { 'class': 'u-muted' }, [ _('Tailscale itself stays connected.') ]) : '',
					E('div', { 'class': 'right' }, [
						E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
						E('button', { 'class': 'btn cbi-button-action important', 'click': () => { ui.hideModal(); this.zapSet(true, true); } }, [ _('Turn Off and Continue') ])
					])
				]);
			}
			if (!r?.ok) throw new Error(r?.error || 'zapret_set failed');
			/* nfqws starts a moment after the answer */
			return new Promise((res) => window.setTimeout(res, 1500)).then(() => L.resolveDefault(callZapret(), this.zap)).then((z) => {
				this.zap = z;
				this.zapBusy = false;
				this.draw();
			});
		}).catch((e) => {
			console.warn('zapret', e);
			this.zapBusy = false;
			this.draw();
			ui.addNotification(null, E('p', {}, [ _('The router did not switch Zapret Unblocking. Reload this page to try again.') ]), 'warning');
		});
	},

	/* the 11.1 console: identity, gateway, uptime, firmware, uplink, usage, throughput */
	draw() {
		const s = this.snap;
		const b = s.board || {};
		const online = s.clients.filter((c) => c.online);
		const aps = s.radios.filter((r) => !r.disabled).length;
		/* the connection shown: the one picked with the Internet 1 | 2 switch, else the one carrying traffic */
		const wl = wanList(s);
		hiddenWans = this.deadWans(s, wl);
		const act = wanNow(s);
		/* a VPN carrying all traffic: two buttons (the WAN under it, the VPN) and its off switch */
		const vr = this.vpnSt?.running;
		const vpnIf = !vr ? null : vr.kind == 'tailscale'
			? { interface: 'tailscale', up: true, device: 'tailscale0', l3_device: 'tailscale0', proto: 'tailscale' }
			: (s.wans || []).filter((i) => i.interface == vr.name)[0] || null;
		const vpnTitle = vr ? this.vpnTitle(vr) : '';
		const inWl = (i) => !!i && wl.some((x) => x.interface == i.interface);
		/* the WAN the VPN goes over: the one carrying traffic, else the next one up */
		const via = !vpnIf ? null : (inWl(act) ? act : null) ||
			(s.uplink?.fallback || []).map((n) => wl.filter((i) => i.interface == n)[0]).filter((i) => i?.up)[0] || wl.filter((i) => i.up)[0] || null;
		this.vpnSel ??= 'vpn';
		const ui = vpnIf ? (this.vpnSel == 'wan' && via ? via : vpnIf) : wanPicked(s, this.wanSel) || act;
		const onVpn = !!vpnIf && ui == vpnIf;
		const isAct = !vpnIf && !!ui && ui.interface == act?.interface;
		/* a VPN carrying all traffic: its button tests through it (no connection
		   named: the router's default route is the tunnel), the ISP's button the
		   ISP itself; without one the connection shown, as before */
		this.testVia = !vpnIf ? undefined : onVpn ? null : ui?.interface || null;
		vpnPick = vpnIf && ui ? { name: ui.l3_device || ui.device, label: onVpn ? vpnTitle : data.connName(ui.interface), facing: false, vpn: onVpn } : null;
		{
			const nd = uplinkDev(s, this.wanSel);
			if (nd?.name != this.dev?.name) { this.dev = nd; this.samples = []; this.last = {}; }
		}
		const wname = (i) => i == vpnIf ? vpnTitle : data.connName(i.interface);
		/* on the VPN's button: the server's address (the VPN page's Server), not
		   the tunnel's own; its network as the ISP below */
		const srv = onVpn ? vr.server || null : null;
		/* through the VPN (or exit node): the address the Internet sees and its
		   ISP, else the server's; an exit node nothing gets out through says so */
		const seen = onVpn ? this.isp?.wans?.[ui.interface] || null : null;
		const noNet = onVpn && vr.kind == 'tailscale' && !seen?.name && seen?.error == 'no answer';
		const ip4 = seen?.addr ? seen.addr : srv ? (srv.indexOf(':') < 0 ? srv : null) : (ui?.['ipv4-address'] || [])[0]?.address;
		/* a tunnel's own IPv6 only (not the router's from the LAN prefix) */
		/* (through the tunnel when it carries IPv6: the one the Internet sees) */
		const ip6 = onVpn && this.vpnSt?.v6_tunnel && this.vpnSt.v6_addr ? this.vpnSt.v6_addr : seen?.addr6 ? seen.addr6 : srv ? (srv.indexOf(':') >= 0 ? srv : null) : onVpn ? (ui['ipv6-address'] || [])[0]?.address || null : this.uplinkIp6(s, ui);
		const since = this.periodStart ? new Date(this.periodStart).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : null;
		const u = this.upd;
		/* NeoPhoenix (this firmware's release), the OpenWrt it is built on and its Linux kernel */
		const fwNew = u?.compare == 'upgrade' || (u?.available && u?.compare == 'unknown' && u?.latest?.tag);
		/* "Update Available" only once a newer release has been fetched; a
		   check that failed or has not run yet offers nothing to install
		   (the reason stays in the tooltip and on Settings › Updates) */
		const fwState = fwNew ? _('Update Available') :
			{ current: _('Up to date'), newer: _('WTF?'), unknown: _('Development build') }[u?.compare] ||
			(!u?.latest && u?.last_check && !u?.error ? _('Up to date') : _('No update available'));
		const fwTip = u?.error ? _('The last check did not reach GitHub: %s. It is tried again by itself.').format(u.error) :
			u?.compare == 'newer' ? _('You are using a build newer than what is available!') :
			u?.latest?.tag ? _('Latest release: %s').format(u.latest.tag) :
			u?.last_check ? _('No newer release is published.') : _('Not checked yet.');
		const rel = b.release || {};
		const owRev = (/^r\d+(?:\+\d+)?/.exec(rel.revision || '') || [])[0];
		const isp = this.ispTop(ui?.interface);
		/* the shown connection's own ISP (each WAN is looked up through itself) */
		const sIsp = srv && this.vpnIsp?.addr == srv && this.vpnIsp.name ? this.vpnIsp : null;
		const own = seen?.name && seen.addr ? seen : srv ? sIsp : this.isp?.enabled ? this.isp.wans?.[ui?.interface] : null;
		const wIsp = own?.name ? own : isAct ? isp : null;
		if (srv && own != seen) this.serverIsp(srv);
		if (onVpn ? !(seen?.name && seen.addr) : !own?.name) this.ispNeed(ui?.interface, onVpn);
		const ai = (name) => (this.chanai?.radios || []).filter((x) => x.name == name)[0];
		const widths = (r) => {
			const cur = (/(\d+)$/.exec(r.htmode || '') || [])[1];
			const five = !/^2/.test(r.band);
			const w160 = ai(r.name)?.width160?.available === true;
			const dfs = ai(r.name)?.dfs?.available === true;

			return E('div', { 'class': 'u-wspeed' }, [ E('span', { 'class': 'u-wspeed-b' }, [ r.band.replace(/\s*GHz/, ' GHz') ]),
				...(five ? [ '20', '40', '80', '160' ] : [ '20', '40' ]).map((w) => E('span', {
					'class': `u-wspeed-w${w == cur ? ' on' : ''}${r.disabled ? ' off' : ''}${w == '160' && !w160 ? ' na' : ''}`,
					'data-tip': w == '160' && !w160 ? _('160 MHz is not available on this radio') : null }, [ w ])),
				five ? E('span', { 'class': `u-wspeed-w dfs${dfs ? '' : ' na'}`, 'data-tip': dfs ? _('DFS channels in use') : _('DFS channels are not available on this radio') }, [ 'DFS' ]) : '' ]);
		};

		const fadeIn = this.wanFadeIn;
		this.wanFadeIn = false;
		const tagWait = this.tagWait(ui?.interface);
		/* a VPN: its own logo, then the provider its traffic comes out at */
		const vLogo = onVpn && vr ? this.vpnLogo(vr) : null;
		/* (the class stays for the whole fade: a redraw meanwhile cut it short) */
		if (fadeIn || this.kvIn) this.kvInTill = Date.now() + 250;
		this.holdQuiet = fadeIn || this.kvIn;
		this.uiNow = ui;
		this.mainCard ??= E('section', { 'class': 'u-box u-console' });
		const tall = (/MT6000|BE10000/).test(b.model || '');
		/* only what changed is replaced (cui.patch) */
		cui.patch(this.mainCard, [
				E('div', { 'class': 'u-dident' }, [ /MT3600BE|MT3000|MT6000|BE10000/.test(b.model || '')
					/* the Beryl 7 seen from the front, as UniFi shows its gateways (the login page keeps its own picture);
					   the Flint 2 and the Slate 7 Pro with their antennas: taller */
					? E('img', { 'class': tall ? 'u-dphoto tall' : 'u-dphoto', 'src': `${L.resource('cortex/router-front.png')}?v=${L.env.resource_version}`, 'alt': '', 'width': tall ? 58 : 62, 'height': tall ? 48 : 18 })
					: cui.glyph('gateway'), E('strong', {}, [ b.label || b.hostname || '?' ]), this.wolBtn(), this.zapBtn() ]),
				E('div', { 'class': 'u-chain' }, [
					chainItem('router', 1, _('Gateway')),
					E('i', { 'class': 'u-chain-l' }),
					chainItem('ethernet-port', s.ports.filter((p) => p.up).length, _('Ports in use')),
					E('i', { 'class': 'u-chain-l dot' }),
					chainItem('wifi', aps, _('Radios on')),
					E('i', { 'class': 'u-chain-l dot' }),
					chainItem('monitor-smartphone', online.length, _('Clients online'))
				]),
				E('div', {}, cui.kv([
					[ _('Gateway IP'), (s.lan?.['ipv4-address'] || [])[0]?.address || '-' ],
					[ _('System Uptime'), this.uptimeEl ],
					[ `NeoPhoenix ${u?.installed?.release || ''}`.trim(),
						E('a', { 'class': `u-dfw${fwNew ? ' new' : ''}`, 'href': L.url('admin/settings/updates'), 'data-tip': fwTip }, [ fwState ]) ],
					/* (the exact build, a SNAPSHOT of the branch: at the end of Management) */
					[ `${rel.distribution || 'OpenWrt'} ${(rel.version || '').replace(/-SNAPSHOT$/, '')}`.trim(), E('span', { 'data-tip': rel.revision || null }, [ owRev || '-' ]) ],
					[ _('Linux kernel'), b.kernel || '-' ]
				])),
				this.strip(vpnIf ? 'vpn' : wl.length > 1 && wl.some((i) => !hiddenWans.has(i.interface)) ? 'wan' : 'one',
					wl.filter((i) => !hiddenWans.has(i.interface)).length,
					() => vpnIf ? this.vpnSwitch(vr, vpnIf, via, vpnTitle) : this.wanSwitch(wl, ui, act)),
				this.kvHold(() => E('div', { 'class': `u-dwan-kv${Date.now() < (this.kvInTill || 0) ? ' in' : ''}` }, cui.kv([
					/* the ISP (logo and name) in place of the globe and interface, once known */
					/* the provider lookup and the availability are for the connection carrying the traffic */
					/* not a link: the tip is the AS number only (the name is already shown) */
					[ E('span', { 'class': 'u-dwan', 'role': 'button', 'tabindex': '0', 'style': 'cursor:pointer',
						'data-tip': +wIsp?.asn ? `ASN: ${+wIsp.asn}` : null,
						/* the connection's side panel, as UniFi opens it from the ISP */
						'click': () => this.ispPanel(this.uiNow),
						'keydown': (ev) => { if (ev.key == 'Enter' || ev.key == ' ') { ev.preventDefault(); this.ispPanel(this.uiNow); } } },
						[ this.tagSwap(wIsp ? `isp:${wIsp.asn}/${wIsp.name}/${vLogo || ''}` : tagWait ? 'wait' : `globe:${ui?.interface}`,
							() => wIsp ? (vLogo ? E('span', { 'class': 'u-dvisp' }, [ vpnlogos.logo(vLogo, 'u-dvpn-logo'), this.ispTag(wIsp) ]) : this.ispTag(wIsp)) : tagWait ? E('span', { 'class': 'u-disp-n' }, [ '\u00a0' ]) : E('span', { 'class': 'u-dglobe' }, [ cui.icon('globe'), ui ? (isAct && s.uplink.kind == 'fibre' ? _('Fibre') : wname(ui)) : _('Internet') ]),
							!fadeIn && (!this.kvIn || this.tagCross)) ]),
						/* the connection carrying the traffic: how long it is up (the share of
						   latency probes answered is no longer shown here) */
						!isAct && onVpn && this.vpnSt?.dead ? E('span', { 'class': 'u-bad' }, [ _('No answer') ]) : isAct || ui?.up ?
							/* (never empty: a row without a value is left out, and the page moved while a tunnel was 0 s old) */
							E('span', ui?.uptime != null ? { 'data-tip': _('Connected for') } : {}, [ ui?.uptime != null ? data.fmtDuration(ui.uptime) || '0s' : '' ]) :
							E('span', { 'class': 'u-bad' }, [ _('Offline') ]) ],
					[ _('IPv4 Address'), noNet ? E('span', { 'class': 'u-bad', 'data-tip': _('The exit node is connected, but no Internet traffic gets through it. Check that it may forward traffic to its own Internet connection, or pick another one in Settings › VPN › Tailscale.') }, [ _('No Internet through it') ]) : this.addr(ip4, 4, ui?.interface, 'ip4') ],
					[ _('IPv6 Address'), this.addr(ip6, 6, ui?.interface, 'ip6') ],
					...this.dnsRows(ui, onVpn),
					[ this.monthly ? _('Monthly Data Usage') : since ? _('Data Usage since %s').format(since) : _('Data Usage'),
						this.usageEl() ],
					this.testing ? [ _('Speed Test'), this.speed.values ] :
						[ _('Throughput'), this.liveEl ]
				]))),
				this.dev || this.testing ? this.sparkEl : '',
				this.testing ? this.speed.info : '',
				this.latency.bar,
				this.speed.node
		]);
		this.kvEl = this.mainCard.querySelector('.u-dwan-kv');
		this.heldShown = true;
		cui.patch(this.console, [
			this.vpnAlert(),
			this.mainCard,
			s.radios.length ? E('section', { 'class': 'u-box u-console' }, [
				E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/wifi') }, [ E('span', {}, [ _('Default WiFi Speeds') ]),
					E('span', {}, [ _('Per Radio'), cui.icon('chevron-right') ]) ]),
				E('div', { 'class': 'u-wspeed-l' }, [ _('Channel Widths (MHz)') ]),
				...s.radios.map(widths)
			]) : '',
			this.vpinCard(),
			this.qosCard(),
			E('button', { 'type': 'button', 'class': 'u-link u-dlink', 'click': () => dashw.customize(this) }, [ _('Dashboard Widgets') ])
		]);

		dashw.draw(this);
	},

	/* the uplink's global IPv6: its own address, else its dynamic _6 companion, else the router's
	   address from the delegated prefix (ISPs that only delegate put none on the WAN) */
	uplinkIp6(s, ui) {
		const name = ui?.interface;
		const g = (i) => (i?.['ipv6-address'] || []).map((a) => a.address).filter((a) => !/^(fe80|fd|fc)/i.test(a))[0];
		const all = s.ifaces || [];
		const six = all.filter((i) => i.interface == `${name}_6` || i.interface == `${name}6`);

		return g(ui) || six.map(g).filter(Boolean)[0] ||
			all.filter((i) => i.interface != name).map((i) => (i['ipv6-prefix-assignment'] || []).map((p) => p['local-address']?.address).filter((a) => a && !/^(fd|fc)/i.test(a))[0]).filter(Boolean)[0];
	},

	/*
	 * The uplink's side panel, as UniFi opens it from the ISP on the
	 * dashboard: Wired Connectivity Details (status, provider, interface,
	 * port, addresses), Connection (throughput, latency, loss, uptime),
	 * Physical & Link Details (fibre optics, or the Ethernet link), SLA
	 * Monitor (the latency targets: latency and availability over 24 h) and
	 * Capacity (Smart Queues' rates). Everything comes from what the
	 * router measures; nothing is estimated.
	 */
	ispPanel(ui) {
		const s = this.snap;
		const act = wanNow(s);

		ui ||= act;
		if (!ui)
			return;

		const isAct = ui.interface == act?.interface;
		const fibre = isAct && s.uplink.kind == 'fibre';
		const rep = /^trm_/.test(ui.interface);
		/* the connection's own ISP (each WAN is looked up through itself) */
		const own = this.isp?.enabled ? this.isp.wans?.[ui.interface] : null;
		const isp = own?.name ? own : isAct ? this.ispTop(ui?.interface) : null;
		/* the answer now (the refresh button repaints with the new one) */
		const ispNow = () => {
			const o = this.isp?.enabled ? this.isp.wans?.[ui.interface] : null;

			return o?.name ? o : isAct ? this.ispTop(ui?.interface) : null;
		};
		const title = `${isp?.name || _('Internet')} (${fibre ? _('Fibre') : data.connName(ui.interface)})`;
		const body = E('div');
		const dev = s.devices?.[ui.l3_device || ui.device] || {};
		const lower = s.devices?.[ui.device] || {};
		const ok = (t) => E('span', { 'class': 'u-dok' }, [ t ]);
		const warn = (t) => E('span', { 'class': 'u-dwarn' }, [ t ]);
		const ip6 = this.uplinkIp6(s, ui);
		const ms = (v) => v == null ? '-' : `${Math.round(v)} ms`;

		this.wpanel?.close();
		this.lpanel?.close();
		this.wolpanel?.close();
		this.ipanel ??= new cui.Panel({});
		this.ipanel.open(title, [ { id: 'isp', icon: 'binoculars', label: _('Overview'), render: () => body } ], 'isp');

		/* SLA Monitor: Cloudflare 1.1.1.1 and Google 8.8.8.8, pinged through
		   this connection itself (cortex.tools sla), so each WAN has its own */
		const sta = rep ? (ui.l3_device || ui.device) : null;
		/* drawn at once from what the dashboard already has (the last SLA
		   result of this connection, if under a minute old), then again
		   when the measurements are in */
		this.slaLast ??= {};
		const prev = this.slaLast[ui.interface];
		const fresh = prev && Date.now() - prev.t < 60000 ? prev : null;
		const paint = (g, sla, wi, wa, pending) => {
			if (!this.ipanel?.isOpen || this.ipanel.key !== title) return;
			this.slaRepaint = (ifc) => ifc == ui.interface && paint(g, sla, wi, wa, pending);
			/* the verification server: the first of the services shown above the
			   speed test (Settings › Internet Latency), through this connection;
			   Cloudflare and Google (cortex.tools sla) only without services */
			const svc = (this.latency?.services(ui.interface) || []).map((t) => ({ name: t.name, ip: t.host,
				latency: t.current, loss: t.loss, up: t.current != null, wait: t.wait })).slice(0, 1);
			const srv = svc.length ? svc : sla?.ok ? sla.servers || [] : [];
			const cur = srv.map((t) => t.latency).filter((v) => v != null);
			const loss = srv.map((t) => t.loss).filter((v) => v != null);
			const lat = cur.length ? Math.min(...cur) : null;
			const lossNow = loss.length ? Math.min(...loss) : null;
			const passing = srv.length && srv.every((t) => t.wait || (t.up && (t.loss ?? 100) < 10));
			const wait = (v) => pending && v == null ? E('span', { 'class': 'u-muted' }, [ '…' ]) : v;
			const level = lat == null ? null : lat <= 50 && (lossNow ?? 0) < 2 ? 'good' : lat <= 150 && (lossNow ?? 0) < 10 ? 'fair' : 'poor';
			const gt = fibre && g ? hw.gponText(g) : null;
			const q = (uci.sections('sqm', 'queue') || []).filter((x) => x.enabled == '1' && (x.interface == ui.l3_device || x.interface == ui.device || x.interface == ui.interface))[0];
			const mbit = (k) => `${Math.round(+k / 1000)} Mbps`;

			dom.content(body, [
				cui.section(rep ? _('Wireless Connectivity Details') : _('Wired Connectivity Details'), cui.kv([
					[ _('Connection Status'), ui.up ? ok(_('Online')) : E('span', { 'class': 'u-bad' }, [ _('Offline') ]) ],
					[ _('Service Provider'), this.ispCell(ispNow(), ui.interface) ],
					[ _('ASN'), +ispNow()?.asn ? E('span', { 'data-tip': ispNow().org || null }, [ `AS${+ispNow().asn}` ]) : '-' ],
					[ _('Interface'), data.connName(ui.interface) ],
					[ _('Port'), E('a', { 'href': L.url('admin/settings/internet') }, [ fibre ? _('Fibre (GPON)') : (lower.name || ui.device || '-') ]) ],
					[ _('Protocol'), (ui.proto || '-').toUpperCase() ],
					[ _('IPv4 Address'), this.addr((ui['ipv4-address'] || [])[0]?.address, 4, ui.interface) ],
					[ _('IPv6 Address'), this.addr(ip6, 6, ui.interface) ]
				])),
				cui.section(_('Connection'), cui.kv([
					[ _('Throughput'), this.live ? E('span', {}, [ E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(this.live[0]) ]), '  ', E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(this.live[1]) ]) ]) : '-' ],
					[ _('Latency'), wait(lat == null ? null : ms(lat)) ?? '-' ],
					[ _('Packet Loss'), wait(lossNow == null ? null : `${+lossNow.toFixed(1)}%`) ?? '-' ],
					[ _('Connected For'), ui.uptime ? data.fmtDuration(ui.uptime) : '-' ]
				]), { extra: level ? E('span', { 'class': level == 'good' ? 'u-dok' : 'u-dwarn' }, [ { good: _('Excellent'), fair: _('Fair'), poor: _('Poor') }[level] ]) : null }),
				fibre && !gt ? '' : fibre ? cui.section(_('Physical & Link Details'), cui.kv([
					[ _('Registration'), gt.registered ? ok(gt.short) : warn(gt.short || '-') ],
					[ _('Received Power'), gt.rx ],
					[ _('Transmit Power'), gt.txpower ],
					[ _('Optics Temperature'), gt.temp ],
					[ _('ONU-ID'), gt.onuId ]
				])) : rep ? (wi || wa ? this.wifiLink(wi, (wa || [])[0]) : '') : cui.section(_('Physical & Link Details'), cui.kv([
					/* the port's negotiated link (netifd: link.speed in Mbit/s, link.duplex) */
					[ _('Speed'), +lower.link?.speed > 0 ? ok(+lower.link.speed >= 1000 ? `${+lower.link.speed / 1000} GbE` : `${+lower.link.speed} Mbps`) : '-' ],
					[ _('Duplex'), { full: _('Full Duplex'), half: _('Half Duplex') }[lower.link?.duplex] || '-' ]
				])),
				srv.length ? cui.section(_('SLA Monitor'), srv.map((t, i) => E('div', { 'class': 'u-sla' }, cui.kv([
					[ _('Verification Server %d').format(i + 1), E('span', {}, [ E('i', { 'class': `u-sla-dot${t.up || t.wait ? '' : ' off'}` }), ' ', `${t.name} (${t.ip})` ]) ],
					[ _('Latency'), t.wait ? E('span', { 'class': 'u-muted' }, [ '…' ]) : ms(t.latency) ],
					[ _('Packet Loss'), t.wait ? E('span', { 'class': 'u-muted' }, [ '…' ]) : t.loss == null ? '-' : `${+(+t.loss).toFixed(1)}%` ]
				]))), { extra: passing ? ok(_('Passing')) : warn(_('Degraded')) }) : cui.section(_('SLA Monitor'), [ E('span', { 'class': 'u-muted' }, [ pending ? _('Measuring…') : _('No answer from the verification servers.') ]) ]),
				q ? cui.section(_('Capacity'), cui.kv([
					[ _('ISP Download Capacity'), +q.download ? mbit(q.download) : '-' ],
					[ _('ISP Upload Capacity'), +q.upload ? mbit(q.upload) : '-' ]
				])) : ''
			]);
		};

		paint(null, fresh?.r, null, null, !fresh);
		Promise.all([ fibre ? hw.gponStatus() : null, L.resolveDefault(callSla(ui.interface), null),
			sta ? L.resolveDefault(callWifiInfo(sta), null) : null, sta ? L.resolveDefault(callWifiAssoc(sta), []) : null ]).then(([ g, sla, wi, wa ]) => {
			if (sla?.ok) this.slaLast[ui.interface] = { t: Date.now(), r: sla };
			paint(g, sla, wi, wa, false);
		});
	},

	/*
	 * The repeater's Wi-Fi link (iwinfo of its station interface): the
	 * network joined, band and channel, signal, and the rates of the last
	 * frames each way (receive: from the upstream router; transmit: often a
	 * low basic rate while the link is idle).
	 */
	wifiLink(wi, peer) {
		if (!wi?.ssid && !peer)
			return cui.section(_('WiFi Link Details'), [ E('span', { 'class': 'u-muted' }, [ _('Not connected.') ]) ]);

		const band = wi?.frequency >= 5925 ? '6 GHz' : wi?.frequency >= 4900 ? '5 GHz' : wi?.frequency ? '2.4 GHz' : null;
		const gen = (r) => r?.eht ? 'Wi-Fi 7' : r?.he ? 'Wi-Fi 6' : r?.vht ? 'Wi-Fi 5' : r?.ht ? 'Wi-Fi 4' : null;
		const rate = (r) => {
			if (!r?.rate) return '-';
			const mbps = r.rate / 1000;
			const v = mbps >= 1000 ? `${+(mbps / 1000).toFixed(2)} Gbps` : `${+mbps.toFixed(1)} Mbps`;
			const det = [ gen(r), r.mhz ? `${r.mhz} MHz` : null, r.mcs != null ? `MCS ${r.mcs}` : null, r.nss ? `${r.nss}×${r.nss}` : null ].filter(Boolean);
			return E('span', { 'data-tip': det.join(' · ') || null }, [ v, det.length ? E('span', { 'class': 'u-muted' }, [ ` (${det.slice(0, 2).join(', ')})` ]) : '' ]);
		};
		const sig = wi?.signal ?? peer?.signal;
		const q = sig == null ? null : sig >= -55 ? 'good' : sig >= -70 ? 'fair' : 'poor';

		return cui.section(_('WiFi Link Details'), cui.kv([
			[ _('Network'), wi?.ssid || '-' ],
			[ _('Band'), band ? (wi.channel ? _('%s · Channel %d').format(band, wi.channel) : band) : '-' ],
			[ _('Signal'), sig == null ? '-' : E('span', { 'class': q == 'good' ? 'u-dok' : 'u-dwarn' }, [ `${sig} dBm` ]) ],
			[ _('Receive Rate'), rate(peer?.rx) ],
			[ _('Transmit Rate'), rate(peer?.tx) ],
			[ _('Connected For'), peer?.connected_time ? data.fmtDuration(peer.connected_time) : '-' ]
		]), { extra: q ? E('span', { 'class': q == 'good' ? 'u-dok' : 'u-dwarn' }, [ { good: _('Excellent'), fair: _('Fair'), poor: _('Poor') }[q] ]) : null });
	},

	/* which VPNs are pinned (the VPN page, maybe in another tab); their
	   settings are read anew when that changed */
	pinsNow() {
		return L.resolveDefault(callVpnPins(), null).then((p) => {
			if (!Array.isArray(p) || switching() || this.vpnBusy || p.join() == (this.vpnPins || []).join()) return;
			const first = !this.vpnPins;
			const mod = p.length && !this.setMod ? L.require('cortex.set').then((m) => { this.setMod = m; }) : null;
			return Promise.resolve(mod).then(() => !p.length ? null : first ? Promise.all([ uci.load('network'), this.pinLights() ]) : this.pinLoad()).then(() => { this.vpnPins = p; });
		}).catch(() => null);
	},

	/* the pinned tunnels whose server does not answer: a WireGuard interface
	   is up all the same (the VPN page's lights use the same list) */
	pinLights() {
		return L.resolveDefault(callLights(), null).then((d) => {
			if (Array.isArray(d)) this.vpnDead = d;
			this.vpinSync?.();
		});
	},

	/* the pinned VPNs' settings as the router has them now (turned off in the
	   Internet card, on the VPN page or by the guard); not while a switch is
	   being applied, its change would be dropped (it loads them itself) */
	pinLoad() {
		if (!this.setMod || switching()) return Promise.resolve();
		uci.unload('network');
		return uci.load('network').catch(() => null);
	},

	/*
	 * VPN Route All: the Route All switches of up to 6 tunnels pinned on the
	 * VPN page (cortex.extra vpn_pins), between Default WiFi Speeds and
	 * Traffic Prioritization; shown or hidden in Dashboard Widgets. The same
	 * switch and rules as the VPN page: one VPN carries all traffic; on for
	 * another tunnel moves it there, whatever its kind (the other one stays
	 * connected).
	 */
	vpinCard() {
		const set = this.setMod, pins = (this.vpnPins || []).filter((sid) => uci.get('network', sid));

		if (!set || !pins.length || cui.store('cortex.dash.vpncard') === false)
			return '';

		const names = this.vpnSt?.names || {};
		const on = (sid) => (this.snap?.ifaces || []).some((i) => i.interface == sid && i.up);
		const up = (sid) => on(sid) && (this.vpnDead || []).indexOf(sid) < 0;
		/* as on the VPN page: green carries all traffic, blue connected, red not */
		const all = (sid) => uci.get('network', sid, 'route_allowed_ips') != '0' || (this.vpnWait?.st || this.vpnSt)?.running?.name == sid;
		const dot = (sid) => `u-dwsw-d${up(sid) ? all(sid) ? ' up' : ' part' : ''}`;
		/* a disabled VPN (Enabled off on the VPN page) carries nothing: its
		   switch is grey and off until it is enabled there */
		const off = (sid) => uci.get('network', sid, 'disabled') == '1' && !on(sid);
		/* the VPN that carries all traffic is on here whatever waits in this
		   browser's unsaved changes */
		const sync = (el) => el.querySelectorAll('.u-dvpin-r').forEach((r) => {
			r.querySelector('.u-dwsw-d').className = dot(r.dataset.sid);
			if (switching() || this.vpnBusy) return;
			const t = r.querySelector('input.u-toggle'), no = off(r.dataset.sid);
			r.classList.toggle('off', no);
			t.checked = !no && all(r.dataset.sid);
			t.disabled = no || this.vpnLocked();
			r.querySelector('.u-dvpin-o').hidden = !no;
			[ r.querySelector('.u-dvpin-n'), t.closest('.u-ks') ].forEach((e) => {
				e.cxTip ??= e.dataset.tip || '';
				const tip = no ? _('This VPN is disabled. Enable it on the VPN page first.') : e.cxTip;
				if (tip) e.dataset.tip = tip;
				else delete e.dataset.tip;
			});
		});
		const key = pins.map((sid) => [ sid, uci.get('network', sid, 'disabled'), names[sid] ].join(':')).join('|');

		/* kept, with its dots and switches brought up to date: a rebuilt row
		   lost the ring and the tick of a switch being applied */
		if (this.vpinEl?.dataset.key == key || (this.vpinEl?.isConnected && switching())) {
			sync(this.vpinEl);
			return this.vpinEl;
		}
		set.vpnNames = names;

		const logo = (s) => set.vpnProvider(s) || ({ amneziawg: 'amnezia', openvpn: 'openvpn' })[s.proto] || 'wireguard';
		const guard = async (sid) => {
			/* another VPN carries all traffic: it hands it over */
			const v = await L.resolveDefault(callVpn(), null);
			return set.vpnTake(sid, v?.running);
		};

		this.vpinEl = E('section', { 'class': 'u-box u-console u-dvpin', 'data-key': key }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/vpn') }, [ E('span', {}, [ _('VPN Route All') ]),
				E('span', {}, [ _('VPN'), cui.icon('chevron-right') ]) ]),
			...pins.map((sid) => {
				const s = uci.get('network', sid);
				const sw = set.vpnRouteAll(sid, () => guard(sid)), box = sw.querySelector('input.u-toggle'), was = box.cxSync;
				const row = E('div', { 'class': 'u-dvpin-r', 'data-sid': sid }, [
					E('i', { 'class': dot(sid), 'aria-hidden': 'true' }),
					vpnlogos.logo(logo(s), 'u-dvpn-logo'),
					E('span', { 'class': 'u-dvpin-n' }, [ set.netLabel(sid, names) ]),
					E('span', { 'class': 'u-dvpin-o u-muted', 'hidden': '' }, [ _('Disabled') ]),
					sw
				]);
				/* after another switch was applied every switch is set from the settings */
				box.cxSync = () => { if (row.classList.contains('off')) box.checked = false; else was(); };
				return row;
			})
		]);
		this.vpinEl.addEventListener('change', (ev) => {
			const sid = ev.target.closest('.u-dvpin-r')?.dataset.sid;
			if (!sid) return;
			this.vpnLock();
			this.pinClicked?.(sid, ev.target.checked);
		});
		this.vpinSync = () => sync(this.vpinEl);
		sync(this.vpinEl);
		if (this.vpnLocked()) this.vpnLock();
		return this.vpinEl;
	},

	/* Smart Queues (sqm-scripts, cake): cake serves sparse, latency-sensitive
	   flows (calls, games, DNS) ahead of bulk transfers, so the card shows
	   those kinds of traffic. Hidden when sqm-scripts is not installed. */
	qosCard() {
		const qs = uci.sections('sqm', 'queue');

		if (!this.haveSqm)
			return '';

		const q = qs.filter((x) => x.enabled == '1')[0];
		const mbit = (k) => (+k > 0 ? String(Math.round(+k / 100) / 10) : '-');
		const kinds = [ [ 'phone-call', _('Voice calls') ], [ 'video', _('Video calls') ], [ 'gamepad-2', _('Gaming') ], [ 'globe', _('DNS and browsing') ] ];

		return E('section', { 'class': 'u-box u-console' }, [
			E('a', { 'class': 'u-kv u-wspeed-h', 'href': L.url('admin/settings/internet') }, [ E('span', {}, [ _('Traffic Prioritization') ]),
				E('span', {}, [ q ? _('Active') : _('Off'), cui.icon('chevron-right') ]) ]),
			E('div', { 'class': 'u-dqos' }, kinds.map(([ i, t ]) => E('span', { 'class': `u-dqos-i${q ? '' : ' off'}`, 'data-tip': t, 'aria-label': t }, [ cui.icon(i) ]))),
			E('div', { 'class': 'u-wspeed-l' }, [ q
				? _('Smart Queues on %s: ↓ %s, ↑ %s Mbit/s. Calls and games go first when the line is busy.').format(q.interface || '?', mbit(q.download), mbit(q.upload))
				: _('Turn on Smart Queues so calls and games stay smooth when the line is busy.') ])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
