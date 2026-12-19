'use strict';
'require view';
'require rpc';
'require dom';
'require uci';
'require poll';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.wg as wg';
'require cortex.tailscale as tailscale';
'require cortex.zerotier as zerotier';
'require cortex.awg as awg';
'require cortex.vpnpro as vpnpro';
'require cortex.ovpn as ovpn';
'require cortex.page.vpnroutes as vpnroutes';
'require cortex.vpnlogos as vpnlogos';

/*
 * Settings > VPN (UniFi Network 11.1): VPN Server (WireGuard servers on
 * this router and their clients), VPN Client and Site-to-Site (WireGuard
 * tunnels this router dials, listed). A server is a network interface with
 * proto wireguard in the LAN zone plus a rule opening its UDP port from the
 * WAN; each client is a wireguard_<iface> peer. Edits are staged as UCI.
 * Licensed to the public under the Apache License 2.0.
 */

/* the VPN services with a tab of their own (cortex.vpnpro) */
const PRO = [ 'proton', 'nord', 'pia' ];
const RULE = (n) => `Allow-WireGuard-${n}`;
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });
const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
const callKeep = rpc.declare({ object: 'cortex.extra', method: 'vpn_keep', params: [ 'on' ] });
const callLights = rpc.declare({ object: 'cortex.extra', method: 'vpn_lights' });
const callWhere = rpc.declare({ object: 'cortex.extra', method: 'vpn_where' });
const callIps = rpc.declare({ object: 'cortex.extra', method: 'vpn_ips' });
const callTest = rpc.declare({ object: 'cortex.extra', method: 'vpn_test', params: [ 'name', 'start', 'node' ] });
const callTs = rpc.declare({ object: 'cortex.tailscale', method: 'status' });
const callPins = rpc.declare({ object: 'cortex.extra', method: 'vpn_pins', expect: { pins: [] } });
const callPinsSet = rpc.declare({ object: 'cortex.extra', method: 'vpn_pins_set', params: [ 'pins' ], expect: { pins: [] } });
/* "AmneziaWG awgin", "Tailscale exit node" */
/* the tunnel's own name when it has one (AmneziaWG: "India · Navi Mumbai") */
let vpnNames = {};
const vpnName = (k, n) => k == 'tailscale' ? _('Tailscale exit node') :
	`${{ proton: 'Proton VPN', nord: 'NordVPN', pia: 'PIA VPN', mullvad: 'Mullvad VPN' }[uci.get('network', n, 'cortex_provider')] || { wireguard: 'WireGuard', amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[k] || k} "${uci.get('network', n, 'cortex_label') || vpnNames[n] || n}"`;
const full = (p) => L.toArray(p.allowed_ips).some((a) => a == '0.0.0.0/0' || a == '::/0');
/*
 * Private IPv6 for a VPN server's clients (as GL.iNet routers do): a ULA
 * /64 of the router's own ULA /48 (network.globals.ula_prefix), the server
 * at ::1 and each client at the host part of its IPv4 address (192.168.7.2
 * -> fd..::2), masqueraded to the Internet by a firewall nat rule. It works
 * with any ISP and does not change when the ISP's prefix does.
 */
const NAT6 = (n) => `WireGuard-IPv6-${n}`;
const ula6 = (s) => L.toArray(s?.addresses).map((a) => /^(f[cd][0-9a-f]{0,2}(?::[0-9a-f]{1,4}){3})::1\/64$/i.exec(a)?.[1]).filter(Boolean)[0] || '';
function newUla(name) {
	const m = /^(f[cd][0-9a-f]{2}):([0-9a-f]{1,4}):([0-9a-f]{1,4})::\/48$/i.exec(uci.get('network', 'globals', 'ula_prefix') || '');
	const used = uci.sections('network', 'interface').map(ula6);
	const base = m ? `${m[1]}:${m[2]}:${m[3]}` : (() => { const h = [ ...crypto.getRandomValues(new Uint8Array(5)) ].map((b) => b.toString(16).padStart(2, '0')).join(''); return `fd${h.slice(0, 2)}:${h.slice(2, 6)}:${h.slice(6, 10)}`; })();
	for (let i = 0; i < 256; i++) {
		const p = `${base}:f0${i.toString(16).padStart(2, '0')}`;
		if (used.indexOf(p) < 0) return p;
	}
	return `${base}:f0ff`;
}
/* a client's private address: the host part of its IPv4 address in the server's subnet */
const peerUla = (srv, ip4) => {
	const p = ula6(srv), r = wg.range(wg.v4(srv)), n = set.ip2n(String(ip4 || '').replace(/\/32$/, ''));
	return p && r && n != null ? `${p}::${(n - r[0]).toString(16)}` : '';
};
const v6mode = (s) => s?.cortex_ip6share == '1' ? 'lan' : ula6(s) ? 'private' : 'off';
const enVal = (s, on) => on ? (s && s.disabled != '1' ? (s.disabled ?? null) : null) : '1';

/* a Dynamic DNS service's name as it is opened, or '' */
const ddnsName = (d) => {
	const dom = String(d.domain || ''), at = dom.indexOf('@');
	const h = d.lookup_host || (d.service_name == 'cloudflare.com-v4' && at >= 0 ? (at > 0 ? `${dom.slice(0, at)}.${dom.slice(at + 1)}` : dom.slice(1)) : dom);

	return /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(h) ? h : '';
};

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall' ]), wg.instances(), set.ifaces(), vpnroutes.load(),
			L.resolveDefault(callVpn(), null), L.resolveDefault(callIsp(), null), L.resolveDefault(uci.load('ddns'), null),
			L.resolveDefault(callLights(), null), L.resolveDefault(callTs(), null),
			/* what the list shows, there with the page (10 to 20 ms each); Tailscale's
			   answer takes 100: asked once drawn, its row starts with the last one known */
			L.resolveDefault(callIps(), null), L.resolveDefault(callWhere(), null), zerotier.status(), awg.tick(),
			L.resolveDefault(callPins(), []).then((p) => { this.pins = p || []; }) ]);
	},

	render([ , , live, ifaces, routes, vpn, isp, , vl, ts, ips, where, zt ]) {
		zerotier.s = zt ?? zerotier.s;
		wg.live = ifaces;
		wg.zt = zerotier.s?.live?.address ? `${String(zerotier.s.live.address).split('/')[0]}/${String(zerotier.s.live.address).split('/')[1] || 24}` : null;
		tailscale.recall();
		this.ips = ips ?? this.ips;
		this.where = where ?? this.where;
		this.hasTs = !!ts?.installed;
		set.vpnNames = vpn?.names;
		/* a switch was saved without a reload: what the page says follows */
		if (!this.follows) {
			this.follows = true;
			document.addEventListener('cortex-switched', () => Promise.all([ L.resolveDefault(callVpn(), this.vpn), set.ifaces(),
				L.resolveDefault(callLights(), this.vl), this.tab == 'info' ? L.resolveDefault(callIps(), this.ips) : this.ips ]).then(([ v, ifs, vl, ips ]) => {
				Object.assign(this, { vpn: v, ifs: ifs || [], vl, ips });
				if (this.tab == 'info' && v) {
					dom.content(this.lineEl, [ this.vpnLine() ]);
					dom.content(this.keepEl, [ this.keepRow(v) ]);
				}
				set.refreshLive(this.root);
				this.lights();
			}));
		}
		this.vl = vl;
		this.routes = routes;
		this.vpn = vpn;
		const wan = ifaces.filter((i) => i.interface == 'wan' && i.up)[0];

		this.live = live || {};
		this.ifs = ifaces;
		this.pfx6 = wg.lanPrefix(ifaces);
		/* behind CGNAT (100.64.0.0/10), a private WAN address, or an address
		   the ISP NATs again (the ISP lookup saw another one: Airtel PPPoE's
		   97.50.x) nobody can reach the IPv4 address: clients connect over IPv6 */
		const v4 = wan?.['ipv4-address']?.[0]?.address || '';
		const n = set.ip2n(v4);
		const unreachable = n != null && ((n >>> 22) == (set.ip2n('100.64.0.0') >>> 22) || (n >>> 24) == 10 ||
			(n >>> 20) == (set.ip2n('172.16.0.0') >>> 20) || (n >>> 16) == (set.ip2n('192.168.0.0') >>> 16) ||
			isp?.wans?.wan?.nat4 === true);
		/* the router's Dynamic DNS name for that address family, if any */
		const ddns = (six) => uci.sections('ddns', 'service').filter((d) => d.enabled == '1' && (d.use_ipv6 == '1') == six &&
			[ 'wan', 'wan6', 'wan_6' ].some((i) => d.interface == i || d.ip_network == i)).map(ddnsName).filter(Boolean)[0] || '';

		this.ddnsName = unreachable ? (this.pfx6 ? ddns(true) : '') : ddns(false) || ddns(true);
		this.wanIp = this.ddnsName || (unreachable && this.pfx6 ? `${this.pfx6}::1` : v4);
		this.cgnat = unreachable;
		/* Last Handshake and Traffic follow the router every 5 seconds */
		if (!this.polling) {
			this.polling = true;
			poll.add(() => Promise.all([ wg.instances(), set.ifaces(),
				this.tab == 'amnezia' || this.tab == 'info' ? awg.tick() : this.tab == 'openvpn' ? ovpn.tick() : null,
				L.resolveDefault(callVpn(), this.vpn), L.resolveDefault(callLights(), this.vl),
				[ 'info', 'wireguard', 'proton', 'nord', 'pia', 'openvpn', 'tailscale' ].indexOf(this.tab) >= 0 ? L.resolveDefault(callWhere(), this.where) : this.where,
				this.tab == 'info' ? L.resolveDefault(callIps(), this.ips) : this.ips, zerotier.status() ]).then(([ l, ifs, , v, vl, w, ips, zt ]) => {
				zerotier.tick(zt);
				this.clashes(v);
				this.ips = ips;
				this.where = w;
				this.vpn = v;
				this.vl = vl;
				this.live = l || {};
				this.ifs = ifs || [];
				this.liveCells();
				set.refreshLive(this.root);
				this.lights();
			}), 5);
		}
		/* Info first: what runs now, and every notice. One tab per VPN; WireGuard holds its servers, clients and tunnels
		   (#server, #client and #s2s were tabs of their own: old links and
		   the Networks page's #wg=<interface> open the WireGuard tab) */
		/* the switches apply at once, and LuCI reloads the page without its
		   #tab: the tab last open in this browser tab comes back. Opened
		   from anywhere else, the page starts with Info */
		let h = location.hash.slice(1);
		const again = () => { try { return new URL(document.referrer).pathname == location.pathname; } catch (e) { return false; } };
		if (!h && again()) try { h = sessionStorage.getItem('cortex-vpn-tab') || ''; } catch (e) {}
		if (!h) h = 'info';
		this.tab = [ 'info', 'proton', 'nord', 'pia', 'tailscale', 'zerotier', 'amnezia', 'openvpn', 'routes' ].indexOf(h) >= 0 ? h : 'wireguard';
		if (this.tab == 'routes' && !this.hasRoutes()) this.tab = 'info';
		/* a provider's tunnel from the Networks page: its own tab */
		const wgn = /^wg=([\w.-]+)$/.exec(h)?.[1], pro = wgn && uci.get('network', wgn, 'cortex_provider');
		if (PRO.indexOf(pro) >= 0) this.tab = pro;
		if (h != this.tab && h || location.hash.slice(1) != this.tab) history.replaceState(null, '', `#${this.tab}`);
		this.keepTab();
		this.root = E('div', { 'class': 'u-set' });
		this.draw();
		/* Create New on the Settings overview */
		if (h == 'new-server') this.editServer(null);

		return this.root;
	},

	hasRoutes() {
		return uci.sections('pbr', 'policy').length > 0;
	},

	keepTab() {
		try { sessionStorage.setItem('cortex-vpn-tab', this.tab); } catch (e) {}
	},

	/*
	 * The light on each VPN's tab: green while one of its tunnels (Tailscale:
	 * its exit node) carries all traffic, else red while one is enabled but
	 * not connected (for 15 seconds, so nothing flashes while it connects),
	 * else blue while one is connected; none without settings or with all
	 * switched off. WireGuard's servers count as connected while they run.
	 */
	light(id) {
		const r = this.vpn?.running;

		if (id == 'tailscale') {
			const st = this.vl?.tailscale || '';

			return st == 'up' ? (r?.kind == 'tailscale' ? 'all' : 'up') : st == 'down' ? this.downFor(id, true) : (this.downFor(id, false), '');
		}

		if (id == 'zerotier') {
			const st = zerotier.light();

			return st == 'down' ? this.downFor(id, true) : (this.downFor(id, false), st);
		}

		const st = uci.sections('network', 'interface').filter((s) => s.disabled != '1' && s.auto != '0' && (
			id == 'amnezia' ? s.proto == 'amneziawg' : id == 'openvpn' ? s.proto == 'openvpn' :
			PRO.indexOf(id) >= 0 ? s.proto == 'wireguard' && s.cortex_provider == id :
			id == 'wireguard' && s.proto == 'wireguard' && PRO.indexOf(s.cortex_provider) < 0)).map((s) => this.tunnelState(s));
		const down = this.downFor(id, st.indexOf('down') >= 0);

		return st.indexOf('all') >= 0 ? 'all' : down || (st.indexOf('up') >= 0 ? 'up' : '');
	},

	/* an enabled tunnel: all (it carries all traffic), up, or down */
	tunnelState(s) {
		const n = s['.name'], v = this.vpn, r = v?.running, dead = this.vl?.dead || [];
		const all = r?.kind == s.proto && r?.name == n;
		const up = (this.ifs || []).filter((i) => i.interface == n)[0]?.up;

		/* a server waits for its clients: no handshake is no fault there */
		return !up || (dead.indexOf(n) >= 0 && !s.listen_port) || (all && (v?.dead || v?.fallback)) ? 'down' : all ? 'all' : 'up';
	},

	/* 'down' once a VPN has been down for 15 seconds (kept over the reload
	   after Save & Apply), '' before */
	downFor(id, down) {
		const k = `cortex-vpn-down-${id}`;

		try {
			if (!down) { sessionStorage.removeItem(k); return ''; }
			const t = +sessionStorage.getItem(k) || Date.now();
			sessionStorage.setItem(k, String(t));
			return Date.now() - t >= 15000 ? 'down' : '';
		} catch (e) { return down ? 'down' : ''; }
	},

	legend() {
		return E('div', { 'class': 'u-vleg' }, [ [ 'up', _('Connected, Route All on') ], [ 'part', _('Connected, Route All off') ],
			[ '', _('Enabled, not connected') ] ].map(([ c, t ]) =>
			E('span', {}, [ E('i', { 'class': `u-dwsw-d ${c}` }), t ])));
	},

	lights() {
		this.root?.querySelectorAll('.u-vlight').forEach((el) => {
			const st = this.light(el.dataset.vpn);

			el.hidden = !st;
			el.classList.toggle('up', st == 'all');
			el.classList.toggle('part', st == 'up');
			el.setAttribute('title', st == 'all' ? _('Connected, Route All on') : st == 'up' ? _('Connected, Route All off') : st ? _('Enabled, not connected') : '');
		});
		/* the dot of each tunnel's row: the same colors */
		this.root?.querySelectorAll('.u-dot[data-tun]').forEach((el) => {
			const n = el.dataset.tun, s = uci.get('network', n);
			const st = !s || s.disabled == '1' || s.auto == '0' ? '' : this.tunnelState(s);
			const down = this.downFor(`row-${n}`, st == 'down');

			[ [ 'ok', st == 'all' ], [ 'info', st == 'up' ], [ 'bad', !!down ] ].forEach(([ c, on ]) => el.classList.toggle(c, on));
		});
		/* the Test buttons: which VPN carries all traffic decides */
		this.root?.querySelectorAll('.u-vtest').forEach((el) => el.cxShow?.());
	},

	draw() {
		/* each VPN's own logo, its light on the corner */
		const lg = (n) => () => E('span', { 'class': 'u-vtab' }, [ vpnlogos.logo(n), E('i', { 'class': 'u-dwsw-d u-vlight', 'data-vpn': n, 'hidden': '' }) ]);
		const tabs = [ { id: 'info', label: _('Summary'), icon: 'info' }, { id: 'wireguard', label: _('WireGuard'), logo: lg('wireguard') },
			{ id: 'tailscale', label: _('Tailscale'), logo: lg('tailscale') }, { id: 'zerotier', label: _('ZeroTier'), logo: lg('zerotier') },
			{ id: 'openvpn', label: _('OpenVPN'), logo: lg('openvpn') },
			{ id: 'proton', label: _('Proton VPN'), logo: lg('proton') }, { id: 'nord', label: _('NordVPN'), logo: lg('nord') },
			{ id: 'pia', label: _('PIA VPN'), logo: lg('pia') },
			{ id: 'amnezia', label: _('AmneziaWG'), logo: lg('amnezia') },
			/* not offered any more: only where routes were set up before, to change or delete them */
			this.hasRoutes() ? { id: 'routes', label: _('VPN Routes'), icon: 'waypoints' } : null ].filter(Boolean);
		if (this.tab != 'tailscale' && this.tab != 'info') tailscale.stop();

		dom.content(this.root, [
			cui.cap(tabs, this.tab, (t) => { this.tab = t; history.replaceState(null, '', `#${t}`); this.keepTab(); this.draw(); }, 'u-stabs u-cap-ol'),
			this.clashEl = E('div', {}, this.clashLines(this.vpn)),
			...(this.tab == 'info' ? this.infoTab() : PRO.indexOf(this.tab) >= 0 ? vpnpro.render(this, this.tab) : this.tab == 'tailscale' ? tailscale.render(this) : this.tab == 'zerotier' ? zerotier.render(this) : this.tab == 'amnezia' ? awg.render(this) : this.tab == 'openvpn' ? ovpn.render(this) :
				this.tab == 'routes' ? [ this.routesNode ??= vpnroutes.render(this.routes) ] :
				/* WireGuard: the server and its clients, then client and Site-to-Site tunnels */
				[ ...this.serverTab(), ...this.tunnelTab(true), ...this.tunnelTab(false) ])
		]);
		this.lights();
		/* the open tab in view where the bar scrolls (phones) */
		window.requestAnimationFrame(() => {
			const bar = this.root.querySelector('.u-stabs'), t = bar?.querySelector('.active');

			if (t && bar.scrollWidth > bar.clientWidth)
				bar.scrollLeft += t.getBoundingClientRect().left - bar.getBoundingClientRect().left - (bar.clientWidth - t.offsetWidth) / 2;
		});
	},

	/*
	 * Remote Access (Settings > Internet) is on: the router opens from the
	 * Internet, also while a VPN carries all traffic (the only time this is
	 * shown). The Dynamic DNS names that lead to it, by the address families
	 * it is open for.
	 */
	remoteLine() {
		const fam = [ 4, 6 ].filter((n) => { const r = uci.get('firewall', `np_wan_web${n}`); return r && r.enabled != '0'; });
		if (!fam.length) return '';
		const names = [ ...new Set(uci.sections('ddns', 'service').filter((d) => d.enabled == '1' && fam.indexOf(d.use_ipv6 == '1' ? 6 : 4) >= 0).map(ddnsName).filter(Boolean)) ];
		const f = fam.map((n) => `IPv${n}`).join(_(' and '));

		return E('div', { 'class': 'u-sinfo warn' }, [ cui.icon('triangle-alert'), E('span', {}, [
			names.length ? _('Remote Access is on (%s): this router opens from the Internet at %s.').format(f, names.join(', ')) :
				_('Remote Access is on (%s): this router opens from the Internet at its own address.').format(f), ' ',
			_('That shows your real Internet address, not the one of the VPN.'), ' ',
			_('To close it, turn off Remote Access in Settings › Internet.') ]) ]);
	},

	/*
	 * Route All is off after a restart, unless it is kept for the VPN that
	 * carries all traffic now. One with the Kill Switch always keeps it: its
	 * devices must not use the plain connection.
	 */
	keepRow(v) {
		const r = v.running, name = r ? vpnName(r.kind, r.name) : '', on = !!(v.keep || v.killswitch);
		const sw = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'checked': on ? '' : null, 'disabled': v.killswitch || !r ? '' : null,
			'aria-label': _('Keep Route All after a restart'), 'change': () => {
				const want = sw.checked;
				const go = () => {
					sw.disabled = true;
					return L.resolveDefault(callKeep(want), {}).then((x) => {
						if (!x?.ok) ui.addNotification(null, E('p', {}, [ _('The router did not save this. Reload the page and try again.') ]), 'danger');
						return L.resolveDefault(callVpn(), this.vpn);
					}).then((n) => { this.vpn = n; this.draw(); });
				};
				if (!want) return go();
				sw.checked = false;
				ui.showModal(_('Keep Route All after a restart?'), [
					E('p', {}, [ _('%s will carry all traffic again after every restart, also after an update or a power cut.').format(name) ]),
					E('p', {}, [ _('Warning: if this VPN stops working (server down, subscription or key expired, exit node offline), a restart no longer brings the Internet back. The devices behind this router can be left without Internet until you turn Route All off here.') ]),
					E('p', {}, [ _('Make sure you can open this router from its LAN before you leave it somewhere.') ]),
					E('div', { 'class': 'right' }, [
						E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
						E('button', { 'class': 'btn cbi-button-negative important', 'click': () => { ui.hideModal(); sw.checked = true; go(); } }, [ _('Keep It On') ])
					])
				]);
			} });

		return E('div', { 'class': `u-sinfo u-vkeep${on ? ' warn' : ''}` }, [ cui.icon(on ? 'triangle-alert' : 'info'), E('span', {}, [
			E('strong', {}, [ _('Keep Route All after a restart') ]), E('br'),
			!r ? _('Turn Route All on for a VPN first. Without this, Route All is off after every restart.') :
			v.killswitch ? _('Always on while the Kill Switch of %s is on: its devices must never use the plain Internet connection.').format(name) :
			v.keep ? _('%s carries all traffic again after a restart. If it stops working, a restart does not bring the Internet back.').format(name) :
				_('Off: after a restart Route All is off, and the devices use the plain Internet connection, with your real address, until you turn it on again.') ]),
			E('label', { 'class': 'u-ks' }, [ sw ]) ]);
	},

	/*
	 * Delay and speed of one VPN, through it whether or not it has Route All.
	 * Tailscale (node: the address of the exit node picked) only with Route All: an exit
	 * node not in use forwards nothing. While it carries all traffic the others cannot be
	 * tested: their own packets go through it too, and the result would be of both.
	 * The result stays until the page is left (in this.tests over redraws).
	 */
	testCell(n, off, node) {
		const t = (this.tests ??= {})[n] ??= {};
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Test') ]);
		/* why it cannot be tested now, or '' */
		const why = () => {
			const ts = this.vpn?.running?.kind == 'tailscale';

			return node ? (ts ? '' : _('Turn on Route All for Tailscale to test its exit node.')) : ts ? _('Turn off Route All for Tailscale to test this VPN.') : '';
		};
		/* two lines beside the button, the delay above the speeds: on one line the
		   table was wider than its box and the result cut off. (data-w: the text
		   that sets its width, the widest there can be) */
		const out = E('span', { 'class': 'u-vres', 'data-w': '↓ 8888 ↑ 8888 Mbps' });
		const two = (a, b) => [ a, E('br'), b ];
		/* the bar stays the same element over a test, so that it glides */
		const bar = E('i', {}), prog = E('span', { 'class': 'u-vprog', 'aria-hidden': 'true' }, [ bar ]);
		const txt = E('span', {});
		out.appendChild(txt);
		const el = E('span', { 'class': 'u-vtest', 'data-vpn': n }, [ btn, out ]);
		const show = () => {
			const any = Object.values(this.tests).some((x) => x.run);
			const mb = (v) => v == null ? '-' : v >= 100 ? String(Math.round(v)) : String(v);
			/* (another exit node was picked: not its result) */
			const r = node && t.res?.node != node() ? null : t.res;

			const no = why();
			btn.disabled = !!off?.() || any || !!no;
			/* (on the cell: a button that is off has no tooltip of its own) */
			el.setAttribute('data-tip', no || (node ? _('Measure the delay and speed through this exit node. Takes about 20 seconds and uses data: more on a fast connection.') :
				_('Measure the delay and speed through this VPN, without turning Route All on. Takes about 20 seconds and uses data: more on a fast connection.')));
			/* the ring takes the label's place: the button keeps its size */
			if (btn.classList.contains('u-busy') != !!t.run) {
				btn.classList.toggle('u-busy', !!t.run);
				/* one ring for the whole test, turned as far as the clock says: it
				   goes on without a jump when the table is drawn again, too */
				dom.content(btn, t.run ? [ E('span', { 'class': 'u-spin', 'aria-hidden': 'true', 'style': `animation-delay:-${Math.round(performance.now())}ms` }), E('span', {}, [ _('Test') ]) ] : [ _('Test') ]);
			}
			/* so far: the delay, then each speed as it is measured */
			const l = t.run ? t.live : null;
			if (t.run) {
				bar.style.width = `${l?.pct ?? 0}%`;
				if (!prog.parentNode) out.appendChild(prog);
			}
			else prog.remove();
			const so = (v) => v == null ? '…' : mb(v);
			dom.content(txt, t.run ? l?.ms == null && l?.down == null ? [ _('Testing…') ] : two(`${l.ms == null ? '-' : l.ms} ms`, `↓ ${so(l.down)} ↑ ${so(l.up)} Mbps`) : !r ? [] : r.error || r.down == null && r.ms == null ?
				[ E('span', { 'class': 'u-bad' }, [ r.error == 'not connected' ? _('Not connected') : r.error == 'busy' ? _('Another test is running') : r.error == 'failed' ? _('Not finished. Try again.') : _('No answer') ]) ] :
				two(r.ms == null ? '-' : `${r.ms} ms`, r.down == null && r.up == null ? _('speed not available') : `↓ ${mb(r.down)} ↑ ${mb(r.up)} Mbps`));
		};
		const all = () => this.root?.querySelectorAll('.u-vtest').forEach((x) => x.cxShow?.());

		el.cxShow = show;
		btn.addEventListener('click', async () => {
			const to = node?.() || '';
			t.run = true;
			t.res = t.live = null;
			all();
			/* (a narrow window: the table scrolls to the result) */
			out.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
			let r = await L.resolveDefault(callTest(n, true, to), null);
			for (let i = 0; i < 55 && r?.state == 'running'; i++) {
				await new Promise((ok) => window.setTimeout(ok, 1000));
				r = await L.resolveDefault(callTest(n, false, ''), r);
				if (r?.live) {
					t.live = r.live;
					all();
				}
			}
			t.run = false;
			t.res = r?.state == 'done' ? r : { error: r?.state == 'busy' ? 'busy' : 'failed' };
			t.res.node = to;
			all();
		});
		show();
		return el;
	},

	/*
	 * Every client VPN set up on this router, one below the other: its
	 * country, the addresses the Internet sees through it, and the switches of its own tab.
	 * Tailscale with its exit node, ZeroTier with its state.
	 */
	vpnList() {
		const rows = uci.sections('network', 'interface').filter((s) => s.proto == 'amneziawg' || s.proto == 'openvpn' || (s.proto == 'wireguard' && !s.listen_port));
		/* in the order of the tabs */
		const order = (s) => s.zt ? 3 : s.ts ? 2 : { mullvad: 1, proton: 5, nord: 6, pia: 7 }[s.cortex_provider] || { wireguard: 1, openvpn: 4, amneziawg: 8 }[s.proto];
		/* a Site-to-Site tunnel takes only its subnets: no Route All */
		const s2s = (s) => !s.ts && s.proto == 'wireguard' && !wg.peers(s['.name']).some(full);
		const mod = (s) => s.proto == 'amneziawg' ? awg : s.proto == 'openvpn' ? ovpn : s.cortex_provider ? vpnpro : null;
		const logo = (s) => set.vpnProvider(s) || { amneziawg: 'amnezia', openvpn: 'openvpn' }[s.proto] || 'wireguard';
		const cc = (s) => s.proto == 'amneziawg' ? awg.where(s['.name'])?.cc : this.where?.[s['.name']] || (s.cortex_provider ? vpnpro.cc(s) : null);
		const name = (s) => E('span', { 'class': 'u-vname' }, [
			set.status(s.disabled != '1' && (this.ifs || []).some((i) => i.interface == s['.name'] && i.up), null, s.route_allowed_ips == '0' || s2s(s), s['.name']) ]);
		/* blank until the router answered */
		const addr = (s, k) => set.live(() => this.ips ? this.ips[s['.name']]?.[k] || '-' : '');

		awg.host = ovpn.host = vpnpro.host = this;
		/* (drawn again later: the poll brings news) */
		if (!this.ips) L.resolveDefault(callIps(), null).then((r) => { this.ips = r || {}; set.refreshLive(this.root); });

		if (this.hasTs) rows.push({ ts: tailscale.renderRow(this) });
		zerotier.host = this;
		if (zerotier.joined()) rows.push({ zt: true, ts: Object.assign({ all: '-' }, zerotier.row()) });
		rows.sort((a, b) => order(a) - order(b));

		return set.table([
			[ _('VPN'), (s) => {
				const el = s.ts ? s.ts.name : name(s);
				if (!s.ts) el.firstChild.lastChild.replaceWith(set.vpnServer(set.netLabel(s['.name'], this.vpn?.names), () => cc(s)));
				return E('span', { 'class': 'u-vcell' }, [ vpnlogos.logo(s.zt ? 'zerotier' : s.ts ? 'tailscale' : logo(s)), el ]);
			}, 'u-vn' ],
			[ _('IPv4'), (s) => s.ts ? s.ts.ip4 : addr(s, 'v4'), 'u-vip4' ],
			[ _('IPv6'), (s) => cui.addr(s.ts ? s.ts.ip6 : addr(s, 'v6')), 'u-vip6' ],
			[ _('Enabled'), (s) => s.ts ? s.ts.on : set.vpnEnabled(s['.name'], s2s(s) ? null : () => this.vpnBusy(s.proto, s['.name'])) ],
			[ _('Route All'), (s) => s.ts ? s.ts.all : s2s(s) ? '-' : s.cortex_provider ? vpnpro.routeAll(s) :
				set.vpnRouteAll(s['.name'], () => mod(s) ? mod(s).switchTo(s) : this.switchTo(s['.name'])) ],
			[ _('Kill Switch'), (s) => s.ts ? '-' : set.killSwitch(s['.name']) ],
			/* its Route All on the Dashboard (the VPN Route All card), up to 6 */
			[ _('Dashboard'), (s) => s.ts || s2s(s) ? '-' : this.pinBtn(s['.name']), 'u-vpin-c' ],
			[ _('Delay and Speed'), (s) => s.zt || s2s(s) ? '-' : s.ts ? this.testCell('tailscale', () => !tailscale.exitAddr(), () => tailscale.exitAddr()) : this.testCell(s['.name'], () => uci.get('network', s['.name'], 'disabled') == '1') ]
		], rows, null, _('No VPN is set up yet. Add one on its own tab above.'));
	},

	/*
	 * The Summary tab (#info), where the page starts: what the VPNs do now, Keep Route
	 * All, and what holds for all of them. The VPNs' own tabs have no notices.
	 */
	infoTab() {
		const v = this.vpn || {};
		vpnNames = v.names || {};
		const note = (t, x) => E('p', { 'class': 'u-vnote' }, [ E('strong', {}, [ t ]), E('br'), x ]);

		return [
			set.box(_('Status'), 'monitor-check', [ this.lineEl = E('div', {}, [ this.vpnLine() || set.info(_('The router did not answer. Reload the page.')) ]) ]),
			set.box(_('Your VPNs'), 'shield', [ this.vpnList() ]),
			set.box(_('After a Restart'), 'power', [ this.keepEl = E('div', {}, [ this.keepRow(v) ]) ]),
			set.box(_('Good to Know'), 'info', [
				note(_('Lights'), this.legend()),
				note(_('Route All'), _('Several VPNs can be connected at the same time, but only one can have Route All on. Turned on for another tunnel on the same tab, it moves there; for another kind of VPN, turn it off first.')),
				note(_('Kill Switch'), _('While a VPN with the Kill Switch is enabled, the devices behind this router never use the plain Internet connection for what it carries: all traffic with Route All on, else only the subnets of the tunnel (OpenVPN: only with Route All on). If the tunnel drops, their Internet stops. The router itself and Tailscale are not blocked.')),
				note(_('Same addresses'), _('Two networks must not use the same address range. If they do, this page says so, and your LAN always keeps its own: you can still open the router.')),
				note(_('WireGuard'), _('Import on the WireGuard tab takes the configuration files of Mullvad VPN and any other provider. Site-to-Site tunnels are created and edited in LuCI, under Network > Interfaces, with the WireGuard protocol (Manage on the WireGuard tab).')),
				note(_('IPv6'), _('A VPN with Route All on carries IPv6 only if its provider does: Proton VPN and Mullvad VPN do, NordVPN and Private Internet Access do not. Otherwise the devices use IPv4 only meanwhile, so that their real IPv6 addresses never show.')),
				note(_('Proton VPN'), _('Proton counts every connected server as a device. If one does not connect, your plan may allow fewer at the same time.'))
			])
		];
	},

	/*
	 * Networks with the same addresses (neophoenix-clash on the router): which
	 * two, who gets the traffic, and what to change. On every tab.
	 */
	clashLines(v) {
		const who = (x) => x.kind == 'lan' ? _('your network %s').format(set.netLabel(x.name)) : x.kind == 'wan' ? _('the Internet connection %s').format(set.netLabel(x.name)) :
			x.kind == 'tailscale' ? 'Tailscale' : x.kind == 'zerotier' ? 'ZeroTier' : vpnName(x.kind, x.name);

		return (v?.clashes || []).map((c) => {
			const own = [ c.a, c.b ].filter((x) => x.kind == 'lan' || x.kind == 'wan')[0], vpn = own == c.a ? c.b : c.a;
			const win = [ c.a, c.b ].filter((x) => x.name == c.wins)[0];
			const then = c.held ? _('ZeroTier does not use that range, so nothing else is disturbed. Change the range of the network on ZeroTier\'s website, or the other one here.') :
				own?.kind == 'lan' ? _('Your network keeps these addresses, so the router and its devices stay reachable; the devices with them behind %s are not. Give your network another range in Settings › Networks, or change it on the other side.').format(who(vpn)) :
				own ? _('The Internet connection keeps working. Other devices at these addresses are looked for behind %s only.').format(win ? who(win) : who(vpn)) :
				win ? _('Traffic to these addresses goes to %s only. Change the range of one of them.').format(who(win)) : _('Change the range of one of them.');

			return E('div', { 'class': 'u-sinfo warn' }, [ cui.icon('triangle-alert'), E('span', {}, [
				E('strong', {}, [ _('%s and %s use the same addresses (%s).').format(who(c.a), who(c.b), c.range).replace(/^./, (x) => x.toUpperCase()) ]), ' ', then ]) ]);
		});
	},

	clashes(v) {
		const k = JSON.stringify(v?.clashes || []);
		if (this.clashEl && k != this.clashKey) dom.content(this.clashEl, this.clashLines(v));
		this.clashKey = k;
	},

	/*
	 * One VPN at a time (neophoenix-vpnguard on the router): which one carries
	 * the traffic now, and the ones turned off because another was running.
	 */
	vpnLine() {
		const v = this.vpn;
		if (!v) return '';
		vpnNames = v.names || {};
		const r = v.running;
		const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const recent = (v.blocked || []).filter((b) => Date.now() / 1000 - b.time < 86400).reverse();

		return E('div', { 'class': 'u-vpnrun' }, [
			r ? this.remoteLine() : '',
			r ? set.info(_('%s carries all traffic. VPNs with Route All off stay connected next to it.').format(vpnName(r.kind, r.name))) : '',
			!r && v.boot_off?.length ? set.info(_('The router restarted, and Route All of %s was turned off for safety. The devices use the plain Internet connection: turn Route All on again if you want it.').format(v.boot_off.map((b) => vpnName(b.kind, b.name)).join(', '))) : '',
			v.fallback ? set.info(_('%s does not answer (its server is down, or the subscription or key is no longer valid). Without the Kill Switch, the traffic uses the plain Internet connection until it answers again.').format(vpnName(r?.kind, r?.name))) : '',
			v.v6_blocked ? set.info(_('While %s carries all traffic, the devices behind this router get no IPv6 to the Internet (they use IPv4, through the VPN): their IPv6 addresses are your provider\'s and would leave without the VPN.').format(vpnName(r?.kind, r?.name))) : '',
			v.v6_tunnel ? set.info(_('%s carries IPv6 too: the devices behind this router use IPv4 and IPv6 through the VPN.').format(vpnName(r?.kind, r?.name))) : '',
			...recent.map((b) => set.info(_('%s: Route All of %s was turned off, because %s already carried all traffic. It stays connected.')
				.format(fmt.format(new Date(b.time * 1000)), vpnName(b.kind, b.name), vpnName(b.by_kind, b.by_name))))
		]);
	},

	/* pin a tunnel's Route All to the Dashboard, or unpin it: at most 3, kept
	   on the router (cortex.extra vpn_pins_set) */
	pinBtn(sid) {
		const draw = (b) => {
			const on = (this.pins || []).indexOf(sid) >= 0, full = !on && (this.pins || []).length >= 6;
			b.classList.toggle('on', on);
			b.setAttribute('aria-pressed', String(on));
			b.disabled = full;
			b.dataset.tip = on ? _('On the Dashboard: click to remove') : full ? _('Up to 6 VPNs can be on the Dashboard') : _('Show its Route All switch on the Dashboard');
		};
		const b = E('button', { 'type': 'button', 'class': 'u-vpin', 'data-pin': sid, 'aria-label': _('Pin to the Dashboard'),
			'click': async (ev) => {
				ev.stopPropagation();
				const cur = (this.pins || []).slice(), i = cur.indexOf(sid);
				if (i >= 0) cur.splice(i, 1); else if (cur.length < 6) cur.push(sid); else return;
				b.disabled = true;
				this.pins = await L.resolveDefault(callPinsSet(cur), this.pins) || this.pins;
				document.querySelectorAll('.u-vpin[data-pin]').forEach((x) => x.cxDraw?.());
				set.toast('ok', i >= 0 ? _('Removed from the Dashboard.') : _('Pinned to the Dashboard.'), 3000);
			} }, [ cui.icon('pin') ]);
		b.cxDraw = () => draw(b);
		draw(b);
		return b;
	},

	/* the error to show when kind/name may not start now (another VPN runs), else null */
	async vpnBusy(kind, name) {
		this.vpn = await L.resolveDefault(callVpn(), this.vpn);
		vpnNames = set.vpnNames = this.vpn?.names || {};
		const r = this.vpn?.running;

		return r && !(r.kind == kind && r.name == name) ?
			_('Only one VPN can carry all traffic at a time, and %s does now. Turn it off first, or keep Route All off for this one.').format(vpnName(r.kind, r.name)) : null;
	},

	/* Route All on while another VPN carries all traffic: it moves to this one */
	async switchTo(sid) {
		await this.vpnBusy('wireguard', sid);
		return set.vpnTake(sid, this.vpn?.running);
	},

	/* a peer as the kernel sees it now (endpoint, handshake, bytes) */
	livePeer(iface, key) {
		const l = this.live[iface]?.peers || [];

		return l.filter((x) => x.public_key == key)[0] || (key ? null : l[0]);
	},

	hsText(p) {
		const t = +(p?.latest_handshake || 0);

		return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Never');
	},

	trText(p) {
		const b = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;

		return p ? `↓ ${b(+p.transfer_rx || 0)} ↑ ${b(+p.transfer_tx || 0)}` : '-';
	},

	/* a cell the 5-second poll keeps up to date: what = hs (Last Handshake,
	   endpoint in the tooltip) or tr (Traffic) */
	liveCell(what, iface, key) {
		const el = E('span', { 'class': 'u-wglive', 'data-what': what, 'data-if': iface, 'data-key': key || '' });

		this.fillCell(el);
		return el;
	},

	fillCell(el) {
		const p = this.livePeer(el.dataset.if, el.dataset.key);
		const ep = p?.endpoint && p.endpoint != '(none)' ? p.endpoint : '';

		el.textContent = el.dataset.what == 'tr' ? this.trText(p) : this.hsText(p);
		if (el.dataset.what == 'hs') el.setAttribute('data-tip', ep ? _('From %s').format(ep) : null);
	},

	liveCells() {
		this.root?.querySelectorAll('.u-wglive').forEach((el) => this.fillCell(el));
	},

	handshake(iface, key) {
		return this.liveCell('hs', iface, key);
	},

	serverTab() {
		const servers = wg.servers();
		const peers = [].concat(...servers.map((s) => wg.peers(s['.name']).map((p) => ({ p, srv: s['.name'] }))));

		return [
			set.box(_('VPN Server'), 'monitor-check', [
				E('p', { 'class': 'u-muted' }, [ _('Accept connections from remote clients.') ]),
				set.table([
					[ _('Name'), (s) => set.status(s.disabled != '1' && !!this.live[s['.name']], s['.name']) ],
					[ _('Subnet'), (s) => wg.net(wg.v4(s)) || '-' ],
					[ _('IPv6 Subnet'), (s) => s.cortex_ip6share == '1' ? (this.pfx6 ? `${this.pfx6}::/64 (${_('LAN')})` : _('LAN /64 (no prefix now)')) :
						ula6(s) ? `${ula6(s)}::/64 (${_('Private')})` : (wg.v6(s) || '-') ],
					[ _('Port'), (s) => s.listen_port ],
					[ _('Clients'), (s) => String(wg.peers(s['.name']).length) ]
				], servers, (s) => this.editServer(s), _('No VPN servers yet.'))
			], [ [ _('Create New'), () => this.editServer(null) ] ]),
			servers.length ? set.box(_('Clients'), 'users', [
				set.table([
					[ _('Name'), (r) => set.status(r.p.disabled != '1', r.p.description || _('Unnamed')) ],
					[ _('VPN Server'), (r) => r.srv ],
					[ _('Address'), (r) => L.toArray(r.p.allowed_ips).join(', ') || '-' ],
					[ _('Access'), (r) => r.p.cortex_access == 'internet' ? _('Internet Only') : _('All Access') ],
					[ _('Preshared Key'), (r) => r.p.preshared_key ? _('On') : _('Off') ],
					[ _('Last Handshake'), (r) => this.handshake(r.srv, r.p.public_key) ],
					[ _('Traffic'), (r) => this.liveCell('tr', r.srv, r.p.public_key) ],
					/* pause a client: its peer is left out of the interface (netifd skips
					   disabled peers) until turned on again; its keys stay */
					[ _('Active'), (r) => set.vpnSwitch(_('Active'), _('Turn off to pause this client: it cannot connect until you turn it on again. Its configuration stays valid.'),
						() => uci.get('network', r.p['.name'], 'disabled') != '1', (v) => set.put('network', r.p['.name'], 'disabled', v ? null : '1')) ]
				], peers, (r) => this.editPeer(r.srv, r.p), _('No clients yet. Add one to get its configuration.'))
			], [ [ _('Create New'), () => this.editPeer(servers[0]['.name'], null) ] ]) : ''
		];
	},

	/* VPN Client: a tunnel whose peer takes all traffic; Site-to-Site: one routing remote subnets */
	tunnelTab(client) {
		/* the providers' tunnels are on their own tabs */
		const rows = wg.tunnels().filter((s) => PRO.indexOf(s.cortex_provider) < 0 && wg.peers(s['.name']).some(full) == client);
		const peer = (s) => wg.peers(s['.name'])[0] || {};
		/* live: the peer as the kernel sees it (endpoint, handshake, bytes) */
		const lp = (s) => (this.live[s['.name']]?.peers || []).filter((x) => x.public_key == peer(s).public_key)[0] || (this.live[s['.name']]?.peers || [])[0];

		return [ set.box(client ? _('VPN Client') : _('Site-to-Site VPN'), client ? 'globe' : 'waypoints', [
			E('p', { 'class': 'u-muted' }, [ client ? _('Route traffic through an external provider, such as Mullvad VPN: import its WireGuard configuration files.') : _('Exchange network access with a 3rd party gateway.') ]),
			set.table([
				/* the same columns as AmneziaWG */
				[ _('Name'), (s) => {
					const st = set.status(s.disabled != '1' && !!this.live[s['.name']], s.cortex_label || s['.name'], client && s.route_allowed_ips == '0', s['.name']), pro = set.vpnProvider(s);
					return pro ? E('span', { 'class': 'u-vcell', 'data-tip': set.netLabel(s['.name'], this.vpn?.names) }, [ vpnlogos.logo(pro), st ]) : st;
				} ],
				[ _('Server'), (s) => set.vpnServer((lp(s)?.endpoint && lp(s).endpoint != '(none)' ? lp(s).endpoint : null) ||
					(peer(s).endpoint_host ? `${peer(s).endpoint_host}:${peer(s).endpoint_port || 51820}` : '-'), () => this.where?.[s['.name']] || (s.cortex_provider ? vpnpro.cc(s) : null), () => s.cortex_server) ],
				[ client ? _('Address') : _('Remote Subnets'), (s) => (client ? L.toArray(s.addresses) : L.toArray(peer(s).allowed_ips)).join(', ') || '-' ],
				[ _('Last Handshake'), (s) => this.liveCell('hs', s['.name'], peer(s).public_key) ],
				[ _('Traffic'), (s) => this.liveCell('tr', s['.name'], peer(s).public_key) ],
				[ _('Enabled'), (s) => set.vpnEnabled(s['.name'], client ? () => this.vpnBusy('wireguard', s['.name']) : null) ],
				/* a Site-to-Site tunnel routes only its subnets: no Route All */
				client ? [ _('Route All'), (s) => set.vpnRouteAll(s['.name'], () => this.switchTo(s['.name'])) ] : null,
				[ _('Kill Switch'), (s) => set.killSwitch(s['.name']) ],
				client && rows.some((s) => vpnpro.imported(s)) ? [ '', (s) => vpnpro.imported(s) ? E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Remove %s').format(s.cortex_label || s['.name']),
					'data-tip': _('Remove'), 'click': (ev) => { ev.stopPropagation(); vpnpro.removeFile(this, s); } }, [ cui.icon('trash-2') ]) : '' ] : null
			], rows, (s) => location.href = L.url('admin/network/network'), client ? _('None yet. Import a configuration file to add one.') : _('None configured.'))
		], [ ...(client ? [ [ _('Import'), () => vpnpro.importFiles(this) ] ] : []), [ _('Manage'), L.url('admin/network/network') ] ]) ];
	},

	rule: (n) => uci.sections('firewall', 'rule').filter((r) => r.name == RULE(n))[0],

	editServer(s) {
		const name = s?.['.name'];
		const f = new set.Form();
		const ports = (v) => wg.servers().some((x) => x['.name'] != name && x.listen_port == v);

		if (!s)
			f.input('name', _('Name'), wg.freeName(), { help: _('Also the name of the network interface.'),
				validate: (v) => set.vName(v) || (uci.get('network', v) ? _('This name is already in use.') : null) });
		f.check('enabled', _('Enabled'), s ? s.disabled != '1' : true);
		f.input('port', _('Port'), s?.listen_port || '51820', { help: _('UDP port opened on the WAN for this server.'),
			validate: (v) => set.vPort(v, true) || (v.indexOf('-') >= 0 ? _('Enter one port.') : null) || (ports(v) ? _('Another VPN server uses this port.') : null) });
		f.input('addr', _('Gateway IP/Subnet'), s ? wg.v4(s) : wg.freeSubnet(), { placeholder: '192.168.7.1/24',
			help: _('The router\'s address inside the VPN; clients get addresses from this subnet.'),
			validate: (v) => set.vCidr(v) || wg.clash(v, name) });
		f.radios('v6', _('IPv6'), s ? v6mode(s) : 'private', [ [ 'private', _('Private') ] ].concat(
			/* no longer offered; a server that has it keeps it until it is changed */
			s && v6mode(s) == 'lan' ? [ [ 'lan', _('From the LAN\'s /64') ] ] : [], [ [ 'off', _('Off') ] ]), {
			help: _('Private: each client gets its own private IPv6 address (fd…, from this router\'s ULA prefix) and reaches the IPv6 Internet through the router\'s address (NAT), as on GL.iNet routers. Works with every ISP, and the addresses never change. Off: IPv4 only.') });
		f.input('dns', _('DNS Server'), s?.cortex_dns || '', { placeholder: _('The router'),
			help: _('Given to clients in their configuration.'),
			validate: (v) => !v || v.split(/[\s,]+/).every((x) => set.IP4.test(x) || /^[0-9a-fA-F:]+$/.test(x)) ? null : _('Enter IP addresses.') });
		f.input('endpoint', _('Public Address'), s?.cortex_endpoint || '', { placeholder: this.wanIp || 'vpn.example.com',
			help: (this.ddnsName ? _('Empty: the Dynamic DNS name %s. ').format(this.ddnsName) : '') + (this.cgnat ? _('The WAN\'s IPv4 address is behind the ISP\'s NAT (CGNAT) and cannot be reached from the Internet, so clients connect over IPv6 to the router\'s address. That address changes if the ISP changes the prefix: a Dynamic DNS name is better.')
				: _('The address or host name clients connect to. Empty: the current WAN address.')),
			validate: (v) => !v || /^[A-Za-z0-9.:-]+$/.test(v) ? null : _('Enter an address or host name.') });

		const done = (close) => () => { close(); this.draw(); };

		cui.drawer(s ? name : _('Create New VPN Server'), (close) => set.editor({
			title: s ? name : _('Create New VPN Server'),
			creating: !s,
			applyLabel: s ? null : _('Create'),
			form: f,
			back: done(close),
			saved: done(close),
			save: async (v) => {
				let sid = name;

				if (!s) {
					const k = await wg.keys();
					const lan = uci.sections('firewall', 'zone').filter((z) => z.name == 'lan')[0];

					sid = uci.add('network', 'interface', v.name);
					uci.set('network', sid, 'proto', 'wireguard');
					uci.set('network', sid, 'private_key', k.priv);
					/* clients reach the LAN and, through lan->wan, the Internet */
					if (lan)
						uci.set('firewall', lan['.name'], 'network', L.toArray(lan.network).concat(sid));

					const r = uci.add('firewall', 'rule');
					[ [ 'name', RULE(sid) ], [ 'src', 'wan' ], [ 'proto', 'udp' ], [ 'dest_port', v.port ], [ 'target', 'ACCEPT' ] ]
						.forEach(([ k, val ]) => uci.set('firewall', r, k, val));
				}
				else if (this.rule(sid))
					set.put('firewall', this.rule(sid)['.name'], 'dest_port', v.port);

				set.put('network', sid, 'listen_port', v.port);
				/* IPv6: the private /64 kept while Private stays on (clients keep their addresses) */
				const p6 = v.v6 == 'private' ? (ula6(s) || newUla(sid)) : '';
				const six = p6 ? [ `${p6}::1/64` ] : L.toArray(s?.addresses).filter((a) => a.indexOf(':') >= 0 && !/^f[cd]/i.test(a));
				const addrs = [ v.addr ].concat(six);
				if (JSON.stringify(addrs) != JSON.stringify(L.toArray(s?.addresses)))
					set.put('network', sid, 'addresses', addrs);
				set.put('network', sid, 'cortex_ip6share', v.v6 == 'lan' ? '1' : null);
				/* the clients' private addresses masqueraded out of the WAN (IPv6 NAT) */
				const nat = uci.sections('firewall', 'nat').filter((x) => x.name == NAT6(sid))[0];
				if (p6) {
					const n = nat?.['.name'] || uci.add('firewall', 'nat');
					[ [ 'name', NAT6(sid) ], [ 'family', 'ipv6' ], [ 'src', 'wan' ], [ 'src_ip', `${p6}::/64` ], [ 'target', 'MASQUERADE' ], [ 'proto', 'all' ] ]
						.forEach(([ k, val ]) => set.put('firewall', n, k, val));
				}
				else if (nat)
					uci.remove('firewall', nat['.name']);
				/* the clients' addresses: private ones now; LAN ones from the prefix on Apply (cortex-ip6share) */
				const srvNow = { '.name': sid, addresses: addrs };
				wg.peers(sid).forEach((p) => {
					const four = L.toArray(p.allowed_ips).filter((a) => a.indexOf(':') < 0);
					const keep6 = v.v6 == 'lan' ? L.toArray(p.allowed_ips).filter((a) => a.indexOf(':') >= 0 && !/^f[cd]/i.test(a)) : [];
					const a6 = p6 ? peerUla(srvNow, four[0]) : '';
					const ips = four.concat(keep6, a6 ? [ `${a6}/128` ] : []);
					if (JSON.stringify(ips) != JSON.stringify(L.toArray(p.allowed_ips)))
						set.put('network', p['.name'], 'allowed_ips', ips);
				});
				/* clients created before IPv6 was on get their id now; addresses follow on Apply */
				if (v.v6 == 'lan')
					wg.peers(sid).filter((p) => !p.cortex_v6_id).forEach((p) => {
						const id = wg.nextV6Id(uci.get('network', sid) || { '.name': sid });

						if (id) set.put('network', p['.name'], 'cortex_v6_id', String(id));
					});
				set.put('network', sid, 'cortex_dns', v.dns);
				set.put('network', sid, 'cortex_endpoint', v.endpoint);
				set.put('network', sid, 'disabled', enVal(s, v.enabled));
			},
			remove: s ? () => {
				wg.peers(name).forEach((p) => uci.remove('network', p['.name']));
				uci.remove('network', name);
				if (this.rule(name)) uci.remove('firewall', this.rule(name)['.name']);
				uci.sections('firewall', 'nat').filter((x) => x.name == NAT6(name)).forEach((x) => uci.remove('firewall', x['.name']));
				uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(name) >= 0)
					.forEach((z) => set.put('firewall', z['.name'], 'network', L.toArray(z.network).filter((n) => n != name)));
			} : null,
			removeLabel: _('Remove VPN Server'),
			removeText: _('Remove this VPN server and all of its clients?')
		}));
	},

	editPeer(srvName, p) {
		const f = new set.Form();
		const servers = wg.servers();
		const srvOf = (n) => servers.filter((s) => s['.name'] == n)[0];
		const inNet = (ip, n) => { const r = wg.range(wg.v4(srvOf(n))), x = set.ip2n(ip); return r && x > r[0] && x < r[0] + r[1] - 1; };
		const cur = L.toArray(p?.allowed_ips)[0] || '';

		f.input('name', _('Name'), p?.description || '', { validate: (v) => v ? null : _('Enter a name.') });
		if (!p)
			f.select('server', _('VPN Server'), srvName, servers.map((s) => [ s['.name'], s['.name'] ]));
		f.check('enabled', _('Enabled'), p ? p.disabled != '1' : true);
		/* Internet Only: neophoenix-vpnaccess rejects the client's addresses towards
		   the LAN, other networks, other clients, the tailnet and the router (DNS aside) */
		f.radios('access', _('Access'), p?.cortex_access == 'internet' ? 'internet' : 'all',
			[ [ 'all', _('All Access') ], [ 'internet', _('Internet Only') ] ], {
				help: _('All Access: the client reaches the Internet, the LAN, the other networks and this router, as if at home. Internet Only: the client uses this connection for the Internet (and the router for DNS) but cannot reach any device at home, the other VPN clients or the settings of this router.') });
		f.input('addr', _('Address'), cur.replace(/\/32$/, ''), { placeholder: _('Automatic'),
			help: _('The client\'s address in the VPN subnet.'),
			validate: (v, all) => {
				const n = p ? srvName : all.server;

				if (!v || (p && v == cur.replace(/\/32$/, ''))) return null;
				if (!set.IP4.test(v) || !inNet(v, n)) return _('Enter a free address in the server\'s subnet.');

				return wg.used(srvOf(n)).indexOf(set.ip2n(v)) >= 0 ? _('This address is already in use.') : null;
			} });
		const psk = f.input('psk', _('Preshared Key'), p?.preshared_key || '', { password: true,
			help: _('Optional. A second, symmetric key mixed into the handshake: it adds post-quantum protection against traffic recorded now and decrypted later.'),
			validate: (v) => !v || wg.KEY.test(v) ? null : _('Enter a WireGuard key (44 characters).') });
		const gen = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			gen.disabled = true;
			wg.psk().then((k) => { psk.set(k); f.changed(); }, (e) => dom.content(psk.err, e.message))
				.finally(() => gen.disabled = false);
		} }, [ _('Generate Preshared Key') ]);
		f.text('', gen);
		if (p?.private_key)
			f.text('', E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.showConf(srvName, {
				priv: p.private_key, address: cur, id6: p.cortex_v6_id, psk: p.preshared_key, name: p.description }) }, [ _('Show Configuration') ]));

		let made = null;
		const title = p ? (p.description || _('Client')) : _('Create New Client');

		cui.drawer(title, (close) => set.editor({
			title, form: f, creating: !p,
			applyLabel: p ? null : _('Create'),
			back: () => { close(); this.draw(); },
			saved: () => { this.draw(); made ? this.showConf(made.srv, made) : close(); },
			save: async (v) => {
				const srv = p ? srvName : v.server;
				let sid = p?.['.name'];

				if (!p) {
					const k = await wg.keys();
					const ip = v.addr || wg.nextIp(srvOf(srv));

					if (!ip)
						throw new Error(_('The server\'s subnet has no free address.'));

					const s6 = srvOf(srv)?.cortex_ip6share == '1';
					const id6 = s6 ? wg.nextV6Id(srvOf(srv)) : null;
					const a6 = wg.v6addr(this.pfx6, id6) || peerUla(srvOf(srv), ip);

					sid = uci.add('network', `wireguard_${srv}`);
					uci.set('network', sid, 'public_key', k.pub);
					/* kept so the configuration can be shown again, as LuCI does */
					uci.set('network', sid, 'private_key', k.priv);
					uci.set('network', sid, 'allowed_ips', [ `${ip}/32` ].concat(a6 ? [ `${a6}/128` ] : []));
					if (id6)
						uci.set('network', sid, 'cortex_v6_id', String(id6));
					made = { srv, priv: k.priv, address: `${ip}/32`, id6, psk: v.psk, name: v.name };
				}
				else if (v.addr && v.addr != cur.replace(/\/32$/, ''))
					set.put('network', sid, 'allowed_ips', [ `${v.addr}/32` ].concat(ula6(srvOf(srv)) ? [ `${peerUla(srvOf(srv), v.addr)}/128` ] :
						L.toArray(p.allowed_ips).filter((a) => a.indexOf(':') >= 0)));

				set.put('network', sid, 'description', v.name);
				set.put('network', sid, 'preshared_key', v.psk);
				set.put('network', sid, 'disabled', enVal(p, v.enabled));
				set.put('network', sid, 'cortex_access', v.access == 'internet' ? 'internet' : null);
			},
			remove: p ? () => uci.remove('network', p['.name']) : null,
			removeLabel: _('Remove Client')
		}));
	},

	/* the client's configuration, in the drawer */
	async showConf(srvName, c) {
		const s = uci.get('network', srvName) || {};
		const pub = await wg.pub(s.private_key || '');
		const host = s.cortex_endpoint || this.wanIp;
		const gw = wg.v4(s).split('/')[0];
		const a6 = s.cortex_ip6share == '1' ? wg.v6addr(this.pfx6, c.id6) : peerUla(s, c.address);
		const gw6 = !a6 ? '' : ula6(s) ? `${ula6(s)}::1` : `${this.pfx6}::f:0:0`;
		const node = !pub ? set.info(_('The server\'s public key is not available yet. Apply the changes and open this client again.')) :
			!host ? set.info(_('Enter the server\'s Public Address first: the WAN has no address now.')) :
			wg.confNode(wg.conf({ priv: c.priv, address: [ c.address ].concat(a6 ? [ `${a6}/128` ] : []).join(', '),
				dns: s.cortex_dns || [ gw ].concat(gw6 ? [ gw6 ] : []).join(', '), pub, psk: c.psk, host, port: s.listen_port }),
				`${(c.name || 'client').replace(/[^\w.-]+/g, '_').slice(0, 32)}.conf`);

		/* the router picked a bare address (no Public Address typed, no Dynamic
		   DNS name): it changes when the connection comes back (Airtel PPPoE
		   hands out a new IPv6 address) and the client stops connecting */
		const bare = pub && host && !s.cortex_endpoint && !this.ddnsName && (set.IP4.test(host) || host.indexOf(':') >= 0);
		const warn = bare ? E('div', {}, [
			set.info(_('This configuration connects to %s, the address the router has now. It can change when the Internet connection reconnects or your provider changes it, and the client then stops connecting until you send it a new configuration. A Dynamic DNS name follows the address: set one up for the WAN, then open this client again (if your provider gives you a fixed address, you can ignore this).').format(host)),
			set.links([ [ _('Set Up Dynamic DNS'), L.url('admin/settings/internet') + '#ddns=wan' ] ])
		]) : '';

		cui.drawer(_('Configuration of %s').format(c.name || _('Client')), () => warn ? E('div', {}, [ warn, node ]) : node);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
