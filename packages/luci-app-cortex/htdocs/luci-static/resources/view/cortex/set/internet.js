'use strict';
'require view';
'require dom';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vui';
'require cortex.wan as wan';
'require cortex.wanform as wanform';
'require cortex.hw as hw';
'require cortex.speedtest as speedtest';
'require cortex.latency as latency';
'require cortex.page.mode as mode';
'require cortex.onu as onu';
'require cortex.chart as chart';
'require cortex.modem as modem';
'require cortex.ui as cui';
'require ui';
'require rpc';

/*
 * Settings > Internet: WAN connections (DHCP, static, PPPoE) on a port of
 * this router, optionally VLAN-tagged, in the "wan" firewall zone, and the
 * fibre (GPON) port: its status, the ONT identity from flash and the
 * bring-up progress (read-only), an owner-typed ONU identity override
 * (/etc/config/g2425g-gpon, staged; never prefilled from the unit's own
 * identity), the fibre port as a WAN port choice (it stays down while
 * the GPON stack is receive-only), flow offloading (fw4 flow_offloading and
 * flow_offloading_hw) and the speed test schedule and history
 * (cortex/speedtest.js). Edits are staged as UCI changes. Licensed to the
 * public under the Apache License 2.0.
 */

const TYPE = { dhcp: 'DHCP', static: _('Static IP'), pppoe: 'PPPoE', dhcpv6: 'DHCPv6', modemmanager: _('Mobile (4G/5G modem)'),
	qmi: _('Mobile (QMI)'), mbim: _('Mobile (MBIM)'), ncm: _('Mobile (NCM)'), '3g': _('Mobile (3G)') };
const EDITABLE = [ 'dhcp', 'static', 'pppoe', 'dslite', 'map' ];
/* IPv4 over IPv6 shows its method */
const typeOf = (s) => s.proto == 'dslite' ? _('IPv4 over IPv6 (DS-Lite)') : s.proto == 'map' ? _('IPv4 over IPv6 (%s)').format(s.type == 'map-t' ? 'MAP-T' : 'MAP-E') : TYPE[s.proto] || s.proto;
const callDevStatus = rpc.declare({ object: 'network.device', method: 'status', params: [ 'name' ], expect: { '': {} } });
/* when each connection went down (hotplug 65-cortex-down), for the hour rule */
const callHealth = rpc.declare({ object: 'cortex.extra', method: 'health', expect: { '': {} } });
/* the repeater on/off (travelmate), as the Repeater page's Turn On / Turn Off */
const callRepEnable = rpc.declare({ object: 'cortex.repeater', method: 'enable', params: [ 'on' ] });
const callChips = rpc.declare({ object: 'cortex.extra', method: 'portchips', expect: { 'ports': {} } });
const callTether = rpc.declare({ object: 'cortex.extra', method: 'usbtether', expect: { 'ports': [] } });
const callWanPing = rpc.declare({ object: 'cortex.extra', method: 'wanping', expect: { 'ms': {} } });
/* why a PPPoE connection is not up; the VLAN ID its provider answers on */
const callPppoe = rpc.declare({ object: 'cortex.extra', method: 'pppoe', expect: { 'wans': {} } });
const callVlanScan = rpc.declare({ object: 'cortex.extra', method: 'vlan_scan', params: [ 'iface', 'start' ], expect: { '': {} } });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });
const callZapret = rpc.declare({ object: 'cortex.tools', method: 'zapret', expect: { '': {} } });
const callZapretFind = rpc.declare({ object: 'cortex.tools', method: 'zapret_find', params: [ 'hosts' ], expect: { '': {} } });
const callModemModel = rpc.declare({ object: 'cortex.extra', method: 'modem_model', params: [ 'iface', 'password' ] });
const callUpstream6 = rpc.declare({ object: 'cortex.extra', method: 'upstream6', params: [ 'action', 'host', 'user', 'password' ] });

/* the USB trident, upright, for a USB tile in Gateway Ports */
function usbGlyph() {
	const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');

	svg.setAttribute('class', 'u-gp-usb');
	svg.setAttribute('viewBox', '0 0 10 20');
	svg.setAttribute('aria-hidden', 'true');
	svg.innerHTML = '<path d="M5 2.2v14.3M5 13.2 1.8 10.2V7.6M5 11.2l3.2-2.4V6.4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>'
		+ '<path d="M5 0 3.3 2.6h3.4z"/><circle cx="1.8" cy="6.6" r="1.25"/><rect x="7" y="4.4" width="2.4" height="2.2"/><circle cx="5" cy="17.6" r="1.8"/>';
	svg.setAttribute('fill', 'currentColor');
	return svg;
}

return view.extend({
	load() {
		/* all at once: each .then() step would be another round trip, and the
		   router answers the calls of each in turn */
		return Promise.all([ set.useStyles(), Promise.all([ uci.load([ 'network', 'firewall', 'system', 'dhcp' ]), set.quiet(uci.load('wireless'), null), set.quiet(uci.load('neophoenix'), null), wanform.load() ]),
			set.ifaces(), set.ports(), data.load(), hw.gpon(), hw.gponStatus(),
			speedtest.schedule(), speedtest.history(100), hw.offload(), latency.status(), Promise.all([ set.quiet(uci.load('g2425g-gpon'), null), set.quiet(uci.load('sqm'), null) ]).then(([ g ]) => g),
			L.resolveDefault(callIsp(), null), mode.load(),
			/* Multi-WAN (WAN Priority) by its own config: in Router mode the
			   tools status is no longer asked for, which hid the list */
			L.resolveDefault(uci.load('mwan3'), null).then((r) => !!r) ]);
	},

	render([ , , ifaces, ports, snap, gpon, gst, sched, hist, off, lat, gid, isp, md, mw ]) {
		this.md = md;
		this.mw = mw;
		this.isp = isp;
		const fibre = location.hash == '#fibre';
		const speed = location.hash == '#speedtest';
		const accel = location.hash == '#offload';
		const latHash = location.hash == '#latency';

		this.off = off;
		this.lat = lat;
		this.sched = sched;
		this.hist = hist || [];
		this.gpon = gpon;
		this.gst = gst;
		this.gidConf = !!gid;
		this.live = {};
		/* "Show Pre-configured WANs": disconnected ones listed too (off by default) */
		this.hashed = fibre || speed || accel || latHash;
		this.showAll = cui.store('cortex.internet.showAll') === true;
		ifaces.forEach((i) => this.live[i.interface] = i);
		this.ports = ports.map((p) => p.device).filter(Boolean);
		this.snap = snap;
		this.root = E('div', { 'class': 'u-set' });
		/* (#new: the list, and the pane over it) */
		const hash = location.hash;
		this.list();
		if (hash == '#new') this.edit(null);
		data.poll(() => this.tick(), 3);
		/* #ddns=<wan>: that connection's pane, Advanced on, at Dynamic DNS
		   (the VPN page links here when clients get a bare address) */
		const ddnsFor = /^#ddns=([\w.-]+)$/.exec(hash)?.[1];
		const ddnsSec = ddnsFor ? uci.get('network', ddnsFor) : null;
		if (ddnsSec?.['.type'] == 'interface') {
			this.edit(ddnsSec, true);
			setTimeout(() => document.querySelector('.u-wddns')?.scrollIntoView({ block: 'center' }), 300);
		}

		if (fibre || speed || accel || latHash)
			requestAnimationFrame(() => document.getElementById(fibre ? 'u-fibre' : speed ? 'u-speedtest' : latHash ? 'u-latency' : 'u-offload')?.scrollIntoView());

		return this.root;
	},

	/* WAN staging lives in cortex/wan.js (shared with the setup wizard) */
	wanZone: () => wan.wanZone(),
	wans: () => wan.wans(),
	bridge: () => wan.bridge(),

	/* the repeater's uplinks (travelmate trm_*) in the wan zone: Internet
	   connections too, set up on Settings › Repeater */
	repeaters(off) {
		const zn = L.toArray(this.wanZone()?.network);

		/* travelmate also makes an IPv6 half (trm_wwan6, proto dhcpv6): the same uplink, not a second one */
		return uci.sections('network', 'interface').filter((s) => /^trm_/.test(s['.name']) && zn.indexOf(s['.name']) >= 0 && (off || s.disabled != '1') && s.proto != 'dhcpv6');
	},

	/* the Wi-Fi network a repeater uplink is joined to (its enabled station) */
	repeaterSsid(n) {
		return uci.sections('wireless', 'wifi-iface').filter((w) => w.mode == 'sta' && w.disabled != '1' && L.toArray(w.network).indexOf(n) >= 0)[0]?.ssid || null;
	},

	/*
	 * Multi-WAN as UniFi's failover (UCG: wan_failover_priority):
	 * neophoenix multiwan order (priority 1 first); neophoenix-tools writes
	 * mwan3 from it.
	 */
	mwHave() {
		return !!this.mw || !!this.md?.[4]?.have?.mwan3;
	},

	mwOn() {
		/* always on, like UniFi: the connections work by their order */
		return this.mwHave();
	},

	/* failover only: every connection by its place in WAN Priority
	   (Weighted load balancing was removed) */
	mwLb() {
		return 'failover';
	},

	mwSection() {
		if (!uci.get('neophoenix', 'multiwan'))
			uci.add('neophoenix', 'multiwan', 'multiwan');
	},

	/* the order with every connection in it: used ones by priority, then the rest */
	mwOrder(all) {
		const o = L.toArray(uci.get('neophoenix', 'multiwan', 'order')).filter((n) => all.indexOf(n) >= 0);
		/* the default order: Ethernet WANs first, then USB tethering, a
		   mobile modem, and the Wi-Fi repeater last (as neophoenix-tools) */
		const rank = (n) => /^wan\d*$/.test(n) ? 0 : n == 'usb' ? 1 : n == 'mobile' ? 2 : /^trm_/.test(n) ? 4 : 3;
		const rest = all.filter((n) => o.indexOf(n) < 0).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));

		return o.concat(rest);
	},

	mwStage(all, list) {
		this.mwSection();
		/* settings from Weighted load balancing go (failover only) */
		const mw = uci.get('neophoenix', 'multiwan') || {};
		Object.keys(mw).filter((k) => /^(lb|weight)_/.test(k)).forEach((k) => set.put('neophoenix', 'multiwan', k, null));
		if (mw.mode && mw.mode != 'failover') set.put('neophoenix', 'multiwan', 'mode', null);
		const next = list.filter((n) => all.indexOf(n) >= 0 && this.mwLb(n) != 'off');
		/* a connection whose port serves the LAN now keeps its place for its return */
		L.toArray(uci.get('neophoenix', 'multiwan', 'order')).forEach((n, i) => {
			if (uci.get('network', n, 'cortex_lan') == '1' && next.indexOf(n) < 0) next.splice(i, 0, n);
		});
		set.put('neophoenix', 'multiwan', 'order', next);
	},

	/* a connection's own ISP (looked up through it); older answers only
	   have the one carrying the traffic. null while unknown or down. */
	ispOf(n) {
		const own = this.isp?.enabled ? this.isp.wans?.[n] : null;
		const cur = this.snap?.uplink?.iface?.interface;
		const isp = own?.name ? own : this.isp?.enabled && this.isp.name && cur && (n == cur || `${n}_6` == cur || `${n}6` == cur) ? this.isp : null;

		return isp && this.live[n]?.up ? isp : null;
	},

	/*
	 * Gateway Ports (UniFi's): every Ethernet port of the router, 1 to n in
	 * the board's order, coloured by its link speed, and which WAN uses it.
	 * Picking a WAN for a port moves that connection there (wan.movePort);
	 * applied at once like every other change.
	 */
	portsBox() {
		/* a USB modem or phone in use for the Internet (cortex.extra usbtether):
		   after the other ports while it is plugged in, asked every 10 s */
		const now = Date.now();
		if (!this.tetherAt || now - this.tetherAt > 10000) {
			this.tetherAt = now;
			L.resolveDefault(callTether(), null).then((t) => {
				if (!t || JSON.stringify(t) == JSON.stringify(this.tether || [])) return;
				this.tether = t;
				this.update();
			});
		}
		const ports = (this.snap?.ports || []).filter((p) => p.device)
			.concat((this.tether || []).filter((t) => t.name).map((t) => ({ device: t.name, tether: t, up: !!t.up })));

		if (!ports.length)
			return '';

		/* USB Ethernet adapters: LAN only (never a WAN), after the built-in
		   ports; the LAN guard (wan.lastLan) counts only the built-in ones */
		wan.usb.clear();
		ports.filter((p) => p.usb).forEach((p) => wan.usb.add(p.device));

		const eth = this.wans().filter((w) => this.ports.indexOf(wan.portOf(w['.name'])) >= 0);
		const wanOn = (dev) => eth.filter((w) => wan.portOf(w['.name']) == dev)[0]?.['.name'];
		const uplink = this.snap?.uplink?.iface?.interface;
		const live = (n) => !!n && (uplink == n || uplink == `${n}6` || uplink == `${n}_6`);
		const tier = (p) => p.tether ? (!p.up ? 'off' : p.tether.usb_speed >= 5000 ? 'u3' : 'u2') : !p.up ? 'off' : !(p.speed > 0) ? 'auto' : p.speed > 10000 ? 'xg' : p.speed >= 10000 ? '10g' :
			p.speed >= 5000 ? '5g' : p.speed >= 2500 ? '2g5' : p.speed >= 1000 ? '1g' : p.speed >= 100 ? '100' : '10';
		const TIER = { 'u2': 'USB 2', 'u3': 'USB 3', '10': '10 Mbps', '100': '100 Mbps', '1g': 'GbE', '2g5': '2.5 GbE', '5g': '5 GbE', '10g': '10 GbE', 'xg': _('Above 10 GbE'), 'off': _('Disconnected') };
		const speed = (p) => p.tether ? usbSpeed(p.tether) : !p.up ? _('Disconnected') : !(p.speed > 0) ? _('Auto') :
			p.speed > 10000 || p.speed == 5000 || p.speed == 2500 || p.speed == 10000 ? `${p.speed / 1000} GbE` : p.speed == 1000 ? 'GbE' : `${p.speed} Mbps`;
		/* the USB link as agreed by the two ends: its name and rate */
		const usbSpeed = (t) => {
			const r = +t.usb_speed;
			return !r ? '-' : r >= 20000 ? 'USB 3.2 Gen 2x2 · 20 Gbps' : r >= 10000 ? 'USB 3.2 Gen 2 · 10 Gbps' : r >= 5000 ? 'USB 3.2 Gen 1 · 5 Gbps' :
				r >= 480 ? 'USB 2.0 · 480 Mbps' : r >= 12 ? 'USB 1.1 · 12 Mbps' : `USB · ${r} Mbps`;
		};
		const tile = (p, i, small) => {
			const n = p.tether ? p.tether.iface : wanOn(p.device);

			return E('span', { 'class': `u-gp-t u-gp-${tier(p)}${small ? ' sm' : ''}${(p.usb || p.tether) && !small ? ' usb' : ''}`,
				'data-tip': small ? null : [ p.device, p.usb ? _('USB Ethernet adapter') : p.tether ? _('USB Internet') : null, n ? this.connLabel(n) : data.portLabel(p.device), speed(p) ].filter(Boolean).join(' · ') }, [
				n ? data.icon('globe', 'cx-icon u-gp-i') : '',
				(p.usb || p.tether) && !small ? usbGlyph() : '',
				small ? '' : E('span', { 'class': 'u-gp-n' }, [ data.portTile(p.device, i + 1) ]),
				!small && live(n) ? data.icon('chevron-up', 'cx-icon u-gp-u') : ''
			]);
		};
		const NEW = '+', LAN = '-';
		const assign = (p) => {
			if (p.tether)
				return E('span', { 'data-tip': _('A modem or phone on the USB port is always an Internet connection.') }, [ p.tether.iface ? this.inetName(p.tether.iface) : 'WAN' ]);
			if (p.usb)
				return E('span', { 'data-tip': _('USB Ethernet adapters are extra LAN ports; they are never used as a WAN.') }, [ data.portLabel(p.device) ]);
			const cur = wanOn(p.device) || '';
			/* Access Point: every port is on the network of the router in front (Router Mode) */
			if (uci.get('neophoenix', 'mode', 'mode') == 'ap')
				return E('span', { 'data-tip': _('In Access Point mode every port is a LAN port. Router Mode changes that.') }, [ _('LAN') ]);
			/* the connection this port had before it became a LAN port */
			const back = cur ? null : wan.parked(p.device);
			const next = cur || back || wan.freeName();
			/* the first WAN and the only one are parked with their settings
			   (wan.toLan); an additional one is removed, as ever */
			const park = !!cur && (eth.length == 1 || !/^wan\d+$/.test(cur)) && !wan.parked(p.device);
			const sel = E('select', { 'class': `cbi-input-select u-gp-sel${cur ? ' on' : ''}`, 'aria-label': _('WAN assignment of port %d').format(ports.indexOf(p) + 1),
				'change': (ev) => {
					const to = ev.target.value;
					const go = () => {
						if (to == NEW && back)
							wan.toWan(back);
						else if (to == NEW)
							/* one more Internet connection (wan2 ...) by DHCP on this port; its
							   editor changes the rest. It joins WAN Priority by itself. */
							wan.save(null, Object.assign(wan.read(null), { port: p.device, name: wan.freeName() }), this.ports);
						else if (park)
							wan.toLan(cur);
						else
							this.remove(cur);
						set.commit().catch(() => null).then(() => this.list());
					};
					/* the LAN's only built-in port: the LAN is Wi-Fi (and USB adapters) after that */
					const last = !cur && wan.lastLan(p.device);
					const warn = !cur ? vui.wanGuard(this.snap, p.device) ||
						(last ? _('This is the only built-in LAN port. After this, devices reach the router over Wi-Fi or a USB Ethernet adapter.') : null) : null;

					if (!to || to == cur) return;
					if (to == LAN && park) {
						ev.target.value = cur;
						const only = this.lastOn(cur);
						ui.showModal(_('Use the %s port for the LAN?').format(this.connLabel(cur)), [
							E('p', {}, [ _('Unplug the modem or the router in front from %s first: left in, its network and yours become one.').format(p.device) ]),
							E('p', {}, [ only ? _('This is the only Internet connection that is on. The router is offline afterwards until the Repeater or a USB modem or phone connects.') :
								_('The Internet then comes from your other connections.') ]),
							E('p', { 'class': 'u-muted' }, [ _('Its settings are kept: choose %s here again to bring it back.').format(this.connLabel(cur)) ]),
							E('div', { 'class': 'right' }, [
								E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
								E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => { ui.hideModal(); go(); } }, [ _('Use for LAN') ])
							])
						]);
						return;
					}
					if (to == LAN && !confirm(_('Remove the Internet connection %s and use this port for the LAN?').format(this.connLabel(cur)))) { ev.target.value = cur; return; }
					if (last && !this.lanWifi()) {
						ev.target.value = cur;
						ui.addNotification(null, E('p', {}, [ _('Turn on a Wi-Fi network of the LAN first: without it nothing could reach the router once its only LAN port is a WAN.') ]), 'warning');
						return;
					}
					if (!warn) return go();
					ev.target.value = cur;
					ui.showModal(_('Use this port for %s?').format(this.connLabel(next)), [
						E('p', {}, [ warn ]),
						E('div', { 'class': 'right' }, [
							E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
							E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => { ui.hideModal(); go(); } }, [ _('Use Anyway') ])
						])
					]);
				} }, [
				/* two choices: LAN, or a connection of its own (WAN 2 while there
				   is a WAN). Taking over another port's WAN is done in that
				   connection's settings (Port) */
				E('option', { 'value': cur ? LAN : '' }, [ cur ? _('LAN') : data.portLabel(p.device) ]),
				E('option', { 'value': cur || NEW, 'selected': cur ? '' : null }, [ this.connLabel(next) ])
			]);

			/* more than this connection on the port: its name, no drop-down */
			if (park && (!wan.bridge() || wan.shared(cur)))
				return E('span', { 'data-tip': _('Another interface uses this port too, so it cannot join the LAN.') }, [ this.connLabel(cur) ]);
			return sel;
		};
		const conn = (p) => {
			const n = p.tether ? p.tether.iface : wanOn(p.device);

			if (n) return this.ispTag(this.ispOf(n)) || E('span', { 'class': 'u-muted' }, [ this.connLabel(n) ]);
			if (!p.up) return '-';
			const c = (p.clients || []).length;

			return c == 1 ? _('LAN · 1 device') : c ? _('LAN · %d devices').format(c) : _('LAN');
		};
		const seen = [ ...new Set(ports.map(tier)) ];
		const order = [ '10', '100', '1g', '2g5', '5g', '10g', 'xg', 'u2', 'u3' ].filter((t) => seen.indexOf(t) >= 0).concat([ 'off' ]);

		/* UniFi's layout: the label on the left, tiles, legend and table in
		   the settings column */
		return E('div', { 'class': 'u-frow u-gp-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Gateway Ports') ]), E('div', { 'class': 'u-gp-body' }, [
			E('div', { 'class': 'u-gp-row' }, ports.map((p, i) => tile(p, i))),
			E('div', { 'class': 'u-gp-leg' }, [
				...order.map((t) => E('span', {}, [ E('i', { 'class': `u-gp-sw u-gp-${t}` }), TIER[t] ])),
				eth.some((w) => live(w['.name'])) ? E('span', {}, [ data.icon('chevron-up', 'cx-icon u-gp-lu'), _('Uplink') ]) : ''
			]),
			set.table([
				[ _('Port'), (p) => E('span', { 'class': 'u-gp-pn' }, [ tile(p, ports.indexOf(p), true), p.device ]), 'u-gp-c1' ],
				[ _('WAN & LAN'), assign, 'u-gp-c2' ],
				/* USB: the link speed only, nothing to choose */
				[ _('Speed'), (p) => p.tether ? E('span', { 'class': `u-gp-s u-gp-${tier(p)}`, 'data-tip': p.tether.usb_version ? _('The device speaks USB %s.').format(p.tether.usb_version) : null }, [ speed(p) ]) :
					this.portSpeed(p, E('span', { 'class': `u-gp-s u-gp-${tier(p)}` }, [ speed(p) ])), 'u-gp-c3' ],
				[ _('Connection'), conn, 'u-gp-c4' ],
				[ _('Chipset'), (p) => p.tether ? E('span', { 'data-tip': [ p.tether.driver ? _('Driver: %s').format(p.tether.driver) : null, p.tether.vid ? `USB ID ${p.tether.vid}:${p.tether.pid}` : null ].filter(Boolean).join(' · ') || null },
					[ p.tether.phone || [ p.tether.maker, p.tether.product ].filter(Boolean).join(' ').replace(/^(\S+) \1 /, '$1 ') || '-' ]) : this.chipOf(p), 'u-gp-c5' ],
				/* the kernel's count since boot: a loose cable or a modem/fibre box restarting */
				[ _('Link Drops'), (p) => {
					const d = p.tether ? p.tether.drops : this.chips?.[p.device]?.drops;

					return d == null ? '-' : E('span', { 'class': d ? 'u-gp-drops' : 'u-muted',
						'data-tip': _('How often the link on this port went down since the router started: a loose cable, or the modem or fibre box restarting.') }, [ String(d) ]);
				}, 'u-gp-c6' ]
			], ports, null, null, (p) => p.device)
		]) ]);
	},

	/*
	 * A port's speed (WAN, LAN or a USB Ethernet adapter): the link now, and
	 * Auto or "Up to" a speed the port supports (network device option
	 * cortex_speed, set by neophoenix-portspeed when it is saved; the same
	 * setting as the Ports page). A USB adapter's USB link caps its
	 * throughput: USB 2 is shown, since it holds any adapter to ~300 Mbps.
	 */
	/* the port's chipset (cortex.extra portchips), asked once a minute at most
	   (a USB adapter plugged in later is picked up) */
	chipOf(p) {
		const now = Date.now();

		if (!this.chipsAt || now - this.chipsAt > 60000 || (this.chips && !(p.device in this.chips) && now - this.chipsAt > 5000)) {
			this.chipsAt = now;
			L.resolveDefault(callChips(), null).then((c) => { if (c) { this.chips = c; this.update(); } });
		}
		const c = this.chips?.[p.device];

		return c?.chip ? E('span', { 'data-tip': c.driver ? _('Driver: %s').format(c.driver) : null }, [ c.chip ])
			: E('span', { 'class': 'u-muted' }, [ c?.driver || '-' ]);
	},

	portSpeed(p, now) {
		const NAMES = { 10: '10 Mbps', 100: '100 Mbps', 1000: '1 GbE', 2500: '2.5 GbE', 5000: '5 GbE', 10000: '10 GbE' };
		const dev = p.device;

		this.usbSup ??= {};
		if (!this.usbSup[dev]) {
			this.usbSup[dev] = [];
			L.resolveDefault(callDevStatus(dev), {}).then((st) => {
				/* 100 Mbps and up: 10 Mbps is never offered */
				const l = Array.from(new Set((st['link-supported'] || []).map((m) => parseInt(m)).filter((n) => NAMES[n] && n >= 100))).sort((a, b) => b - a);
				if (l.length) { this.usbSup[dev] = l; this.update(); }
			});
		}
		const speeds = this.usbSup[dev];
		const sid = () => uci.sections('network', 'device').filter((x) => x.name == dev && !x.type)[0]?.['.name'];
		const cur = sid() ? uci.get('network', sid(), 'cortex_speed') : null;
		const stage = (v) => {
			let s = sid();
			if (!v) {
				if (s) uci.unset('network', s, 'cortex_speed');
			}
			else {
				if (!s) { s = uci.add('network', 'device'); uci.set('network', s, 'name', dev); }
				uci.set('network', s, 'cortex_speed', String(v));
			}
			set.commit().catch(() => null).then(() => this.list());
		};
		const usb2 = p.usb_speed && p.usb_speed < 5000;
		const sel = speeds.length ? E('select', { 'class': `cbi-input-select u-gp-sel${cur ? ' on' : ''}`, 'aria-label': _('Link speed of port %s').format(dev), 'data-tip': _('Auto: the best speed both ends support. ≤: at most that speed.'),
			'change': (ev) => stage(+ev.target.value || null) }, [
			E('option', { 'value': '', 'selected': cur ? null : '' }, [ _('Auto') ]),
			/* "≤ 2.5 GbE": up to that speed (short, so the drop-down stays narrow) */
			...speeds.map((n) => E('option', { 'value': n, 'selected': String(n) == cur ? '' : null }, [ `≤ ${NAMES[n]}` ]))
		]) : '';

		return E('span', { 'class': 'u-gp-us' }, [ now, sel,
			usb2 ? E('span', { 'class': 'u-gp-usb2', 'data-tip': _('On USB 2 (480 Mb/s): about 300 Mbps at most. Plug it into the USB 3 port firmly, or use a USB 3 cable.') }, [ 'USB 2' ]) : '' ]);
	},

	/* the ISP's logo (by AS number, from static.ui.com) and name */
	ispTag(isp) {
		if (!isp)
			return null;
		/* no logo for this AS: a globe */
		const img = data.asnImg(isp.asn, { 'class': 'u-isp-logo', 'width': 20, 'height': 20 }, () => data.icon('globe'));
		return E('span', { 'class': 'u-isp', 'data-tip': +isp.asn ? `ASN: ${+isp.asn}` : null }, [ img, E('span', { 'class': 'u-isp-n' }, [ isp.name ]) ]);
	},

	/* an enabled Wi-Fi network of the LAN */
	lanWifi() {
		return uci.sections('wireless', 'wifi-iface').some((w) => w.mode == 'ap' && w.disabled != '1' && L.toArray(w.network).indexOf('lan') >= 0 &&
			uci.get('wireless', w.device, 'disabled') != '1');
	},

	connLabel(n) {
		return data.connName(n);
	},

	/*
	 * UniFi's WAN Mode list: the online connections in priority order, each
	 * row moved with its up and down arrows; Role (Primary, First Failover…) follows the place.
	 * The arrows only change the list on this page; Apply, under the label, makes the router use it
	 * (staged before: the list said Primary at once, the router kept the old order, and only the
	 * Unsaved Changes button in the top bar told).
	 */
	mwList(all) {
		const saved = this.mwOrder(all);
		const draft = (this.mwDraft || []).filter((n) => all.indexOf(n) >= 0);
		const list = draft.length ? draft.concat(saved.filter((n) => draft.indexOf(n) < 0)) : saved;
		/* only the online connections are listed (and moved); the offline
		   ones keep the places after them in the saved order */
		const isUp = (x) => !!this.live[x]?.up;
		const inUse = list.filter((x) => this.mwLb(x) != 'off');
		const down = inUse.filter((x) => !isUp(x));
		const used = inUse.filter(isUp);
		const rest = list.filter((x) => inUse.indexOf(x) < 0);
		const NTH = [ _('First Failover'), _('Second Failover'), _('Third Failover'), _('Fourth Failover'), _('Fifth Failover') ];
		const role = (n) => {
			const f = used.indexOf(n) - 1;

			return f < 0 ? _('Primary') : NTH[f] || _('Failover %d').format(f + 1);
		};
		const changed = list.filter(isUp).join(' ') != saved.filter(isUp).join(' ');
		/* (rows and buttons stay on the page: they work with the list as it is now) */
		this.mwNow = { all, list, used, down, rest };
		const apply = () => {
			this.mwStage(this.mwNow.all, this.mwNow.list);
			this.mwDraft = null;
			this.update();
			/* no page reload; not saved: a notice says so and the old order is back */
			return set.commit().catch(() => null).then(() => this.applied());
		};
		const move = (n, d) => {
			const { used, down, rest } = this.mwNow;
			const i = used.indexOf(n);

			if (i + d < 0 || i + d >= used.length)
				return;
			const next = used.slice();
			next.splice(i + d, 0, next.splice(i, 1)[0]);
			this.mwDraft = next.concat(down, rest);
			this.update();
			this.root.querySelector(`.u-mw-wl [data-k="${n}"] .u-mw-arrow[data-d="${d}"]:not([disabled])`)?.focus();
		};
		const row = (n) => {
			const on = used.indexOf(n) >= 0;
			const up = !!this.live[n]?.up;

			return E('div', { 'class': 'u-mw-wrow', 'data-k': n, 'data-move': on ? '' : null, 'role': 'row' }, [
				/* up and down buttons (easy on a phone; no dragging) */
				E('span', { 'role': 'cell', 'class': 'u-mw-mv' }, on && used.length > 1 ? [ -1, 1 ].map((d) => {
					const i = used.indexOf(n), end = i + d < 0 || i + d >= used.length;

					return E('button', { 'type': 'button', 'class': 'u-mw-arrow', 'data-d': String(d), 'disabled': end ? '' : null,
						'aria-label': (d < 0 ? _('Move %s up') : _('Move %s down')).format(this.connLabel(n)),
						'click': () => move(n, d) }, [ data.icon(d < 0 ? 'chevron-up' : 'chevron-down') ]);
				}) : []),
				E('span', { 'role': 'cell' }, [ this.connLabel(n) ]),
				/* by its place in the list: the arrows change it */
				E('span', { 'role': 'cell' }, [ E('span', {}, [ role(n) ]) ]),
				E('span', { 'role': 'cell', 'class': up ? 'u-dok' : 'u-muted' }, [ up ? _('Online') : _('Offline') ])
			]);
		};

		return E('div', { 'class': 'u-frow u-mw-wmode' }, [
			E('div', { 'class': 'u-flabel' }, [
				E('span', { 'data-tip': _('The Primary carries the traffic; the others take over in order when it fails or is unplugged, and it takes over again when it is back. Use the arrows to reorder, then Apply; offline connections are not listed. Tailscale, VPN tunnels and DDNS follow the Primary.') }, [ _('WAN Priority') ]),
				used.length > 1 ? E('div', { 'class': 'u-mw-apply' }, [
					E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'disabled': changed ? null : '', 'click': apply }, [ _('Apply') ]),
					changed ? E('button', { 'type': 'button', 'class': 'btn', 'click': () => { this.mwDraft = null; this.update(); } }, [ _('Cancel') ]) : ''
				]) : '',
				changed ? E('div', { 'class': 'u-mw-pend', 'role': 'status' }, [ _('Not applied yet') ]) : ''
			]),
			E('div', { 'class': 'u-mw-wl', 'role': 'table', 'aria-label': _('WAN Priority') }, [
				E('div', { 'class': 'u-mw-wrow u-mw-whead', 'role': 'row' }, [ '', _('ID'), _('Role'), _('Status') ].map((t) => E('span', { 'role': 'columnheader' }, [ t ]))),
				...used.map(row)
			])
		]);
	},

	/* the connections' order (WAN Priority) and the addresses that tell whether one works */
	mwBox() {
		const mw = uci.get('neophoenix', 'multiwan') || {};
		const all = this.wans().concat(this.repeaters()).map((s) => s['.name']);
		const f = new set.Form();

		f.input('track', _('Check Addresses'), L.toArray(mw.track_ip).join(' ') || '1.1.1.1 8.8.8.8 9.9.9.9', {
			help: _('A connection counts as working while one of these answers pings through it (every 5 seconds; 3 misses = down).'),
			validate: (v) => v.split(/\s+/).filter(Boolean).every((a) => set.IP4.test(a)) && v.trim() ? null : _('Enter IPv4 addresses.') });

		/* the connection check: under Advanced (the list itself sits with Gateway Ports) */
		return set.box(_('Connection Check'), 'activity', [
			set.editor({
				flat: true,
				form: f,
				back: () => { uci.unload('neophoenix'); uci.load('neophoenix').then(() => this.list(true)); },
				saved: () => this.list(),
				save: (v) => {
					this.mwSection();
					set.put('neophoenix', 'multiwan', 'enabled', '1');
					set.put('neophoenix', 'multiwan', 'track_ip', v.track.split(/\s+/).filter(Boolean));
					/* the first time: every connection Failover Only in the default
					   order (Ethernet WAN Primary, repeater last); old per-connection
					   choices from before an order existed are dropped */
					if (!L.toArray(uci.get('neophoenix', 'multiwan', 'order')).length) {
						all.forEach((n) => { set.put('neophoenix', 'multiwan', `lb_${n}`, null); set.put('neophoenix', 'multiwan', `weight_${n}`, null); });
						this.mwStage(all, this.mwOrder(all));
					}
				}
			}),
		], null, 'internet-multiwan');
	},

	/*
	 * UniFi's Peak Util.: the highest 5-minute throughput of the last day
	 * (collectd's MAX archive of the WAN's device) against the line's
	 * capacity, download / upload. Capacity: the Smart Queues rates when a
	 * queue is on for this WAN, else its best speed test of the last 30 days
	 * (a test of another line or a VPN says nothing about it, one bad moment
	 * little); without either the cell stays "-" and says why. Filled in once the RRD is read.
	 */
	peakUtil(s) {
		const i = this.live[s['.name']];
		const host = this.snap?.board?.hostname;
		const dev = i?.l3_device || i?.device;

		if (!i?.up || !dev || !host)
			return null;

		const q = uci.sections('sqm', 'queue').filter((x) => x.enabled == '1' && [ dev, i.device, s['.name'] ].indexOf(x.interface) >= 0)[0];
		const ts = (this.hist || []).filter((r) => r.down > 0 && r.up > 0 && r.iface == dev && r.time > Date.now() / 1000 - 30 * 86400);
		const best = (k) => ts.reduce((a, r) => +r[k] > +a[k] ? r : a, ts[0]);
		const t = ts.length ? best('down') : null;
		/* Mbit/s */
		const cap = q && +q.download && +q.upload ? { down: +q.download / 1000, up: +q.upload / 1000, src: _('Smart Queues rates') }
			: t ? { down: +t.down, up: +best('up').up, src: _('speed test of %s').format(new Date(t.time * 1000).toLocaleString()) } : null;
		const key = cap ? `${dev}|${cap.down}|${cap.up}` : null;
		const kept = key && this.peaks?.[s['.name']]?.key == key ? this.peaks[s['.name']] : null;
		const cell = E('span', { 'class': kept?.cls || null, 'data-tip': cap ? kept?.tip || null : _('Run a speed test (or set Smart Queues rates) so the line capacity is known.') }, [ cap && kept?.text || '-' ]);

		/* read again every 5 minutes, the last answer shown meanwhile */
		if (!cap || kept && Date.now() - kept.at < 300000)
			return cell;
		const p = (this.peaks ??= {})[s['.name']] = { ...kept, key, at: Date.now() };

		chart.rrd(`/tmp/rrd/${host}/interface-${dev}/if_octets.rrd`, '1d', 'MAX').then((r) => {
			/* if_octets: rx, tx bytes/s; the WAN's rx is the download */
			const peak = (k) => Math.max(0, ...((r?.cols?.[k] || []).filter((v) => v != null))) * 8 / 1e6;
			const d = peak(0), u = peak(1);

			if (!r || (!d && !u)) {
				p.tip = _('No peak-rate history yet; it starts after a few minutes.');
				return this.update();
			}

			const pct = (v, c) => `${Math.round(v / c * 100)}%`;
			const hi = Math.max(d / cap.down, u / cap.up) >= 1;

			p.cls = hi ? 'u-dwarn' : null;
			p.tip = _('Peak in the last day: ↓ %s, ↑ %s Mbit/s, against ↓ %s, ↑ %s Mbit/s (%s)').format(d.toFixed(1), u.toFixed(1), cap.down.toFixed(0), cap.up.toFixed(0), cap.src);
			p.text = `${pct(d, cap.down)} / ${pct(u, cap.up)}`;
			this.update();
		});

		return cell;
	},

	portName(dev) {
		return dev ? `${wanform.portLabel(dev)} (${dev})` : '-';
	},

	/*
	 * IT01/IT02, the 10.6 page: the WAN table (its header and Create New
	 * stay when nothing is configured; the LAN-gateway disclosure sits
	 * below it), the port table with each port's WAN assignment, then Flow
	 * Control and Automatic Speed Test. Offloading, fibre bring-up, speed
	 * test history and latency targets are under Advanced.
	 *
	 * The page is drawn once. After that update() brings the connections, the
	 * ports and WAN Priority to their new state in place (cui.settle: rows
	 * slide, fade in and fade out); the sections below are drawn again only
	 * when the settings they show have changed, or with again.
	 */
	list(again) {
		history.replaceState(null, '', location.pathname);
		this.update(true);
		/* what a connection's switch, its name and the order change is not shown there */
		const key = JSON.stringify([ 'network', 'firewall', 'dhcp', 'sqm', 'neophoenix' ].map((c) => uci.sections(c)),
			(k, v) => [ 'disabled', 'cortex_off', 'order', 'cortex_speed', 'enabled_wan' ].indexOf(k) >= 0 ? undefined : v);
		if (again || key != this.restKey) {
			this.restKey = key;
			dom.content(this.rest, this.sections());
		}
		if (!this.rest.parentNode)
			this.root.appendChild(this.rest);
	},

	/* saved and active (or put back): what is up now, without a page reload */
	applied() {
		this.list();
		this.soon = Date.now() + 40000;
		return Promise.all([ this.tick(), L.resolveDefault(wanform.load(), null) ]);
	},

	/*
	 * The connections' state, every 3 s: one light question; ports, uplink and
	 * providers only after a change (and for 40 s after it, while addresses and
	 * names still come in) or every 15 s. Quiet while a change is being saved.
	 */
	tick() {
		const busy = () => document.documentElement.classList.contains('u-switching');

		if (document.hidden || this.ticking || busy() || !this.root.isConnected)
			return Promise.resolve();
		this.ticking = true;
		return set.ifaces().then((ifs) => {
			if (!ifs.length) return;	/* no answer: as it was */
			const now = Date.now();
			const key = JSON.stringify(ifs.map((i) => [ i.interface, i.up, i.available, i.l3_device, Math.floor((i.uptime || 0) / 60),
				(i['ipv4-address'] || []).map((a) => a.address), (i['ipv6-address'] || []).map((a) => a.address), (i['ipv6-prefix'] || []).map((a) => a.address) ]));
			const ups = ifs.filter((i) => i.up).map((i) => i.interface).sort().join();

			if (this.ups != null && ups != this.ups) this.soon = now + 40000;
			this.ups = ups;
			if (key == this.liveKey && !(this.soon > now) && now - (this.fullAt || 0) < 15000) return;
			this.fullAt = now;
			/* a connection this page does not know (a phone just plugged in), or one that is gone */
			const names = ifs.filter((i) => !i.dynamic).map((i) => i.interface).sort().join();
			const news = this.names != null ? names != this.names : ifs.some((i) => !i.dynamic && !uci.get('network', i.interface));
			const conf = news && !cui.formDrawer?.isOpen ? (uci.unload([ 'network', 'firewall' ]), uci.load([ 'network', 'firewall' ])) : null;

			const ppp = this.wans().some((s) => /^(pppoe|dhcp)$/.test(s.proto) && !this.isOff(s) && !ifs.some((i) => i.interface == s['.name'] && i.up));

			return Promise.all([ L.resolveDefault(data.load(true, { bandwidth: false }), null), L.resolveDefault(callIsp(), null), L.resolveDefault(callHealth(), null),
				ppp ? L.resolveDefault(callPppoe(), null) : {}, conf ])
				.then(([ snap, isp, health, why ]) => {
					if (busy()) return;
					if (!news || conf) this.names = names;
					this.liveKey = key;
					this.live = {};
					ifs.forEach((i) => this.live[i.interface] = i);
					if (snap) this.snap = snap;
					if (isp) this.isp = isp;
					if (health?.now) this.health = health;
					if (why) this.ppp = why;
					this.update();
				});
		}).catch((e) => console.warn('internet', e)).finally(() => { this.ticking = false; });
	},

	/* all: after a change made here (a choice that was not kept goes back) */
	update(all) {
		if (!this.rest) this.rest = E('div', { 'class': 'u-it-rest' });
		const c = this.connections();
		const gp = [ this.portsBox(), this.mwOn() ? this.mwList(this.wans().concat(this.repeaters()).map((s) => s['.name'])) : '' ].filter(Boolean);
		const rowsOf = (n) => [ ...n.querySelectorAll('tbody > tr') ];
		const heads = (n) => [ ...n.querySelectorAll('th') ].map((h) => h.textContent).join('|');
		const names = c.rows.map((s) => this.inetName(s['.name'])).join('|');

		if (!this.conns) {
			cui.sign(rowsOf(c.table));
			this.conns = set.box(null, null, cui.colSizer(c.table, 'internet'), c.links);
			/* a mobile modem in front: its band and signal, at the right end of the links */
			this.conns.querySelector('.u-slinks').appendChild(modem.node((n) => this.inetName(n), (w) => this.modemModel(w),
				(n) => { const s = this.wans().find((x) => x['.name'] == n); if (s) this.edit(s); }));
			this.root.appendChild(this.conns);
		}
		else {
			const was = this.conns.querySelector('.u-stbl-wrap'), bar = this.conns.querySelector('.u-slinks');

			if (heads(was) != heads(c.table)) {
				cui.sign(rowsOf(c.table));
				was.replaceWith(cui.colSizer(c.table, 'internet'));
			}
			else
				cui.settle(was.querySelector('tbody'), rowsOf(c.table), was, all);
			const btns = [ ...bar.children ].filter((x) => !x.matches('.u-modems')), next = [ ...set.links(c.links).children ];
			if (btns.map((b) => b.textContent).join('|') != next.map((b) => b.textContent).join('|')) {
				btns.forEach((b) => b.remove());
				bar.prepend(...next);
			}
			if (this.connNames != null && names != this.connNames) modem.read();
		}
		this.connNames = names;
		this.pppUpdate();

		/* Gateway Ports and WAN Priority */
		const kinds = gp.map((n) => n.className).join('|');
		if (!this.gp || kinds != this.gpKinds) {
			const box = E('div', { 'class': 'u-it-rest' }, gp.length ? [ set.box(null, null, gp) ] : []);

			gp.forEach((n) => cui.sign([ ...rowsOf(n), ...n.querySelectorAll('.u-mw-wl > [data-k]') ]));
			if (this.gp) this.gp.replaceWith(box); else this.conns.after(box);
			this.gp = box;
			this.gpKinds = kinds;
		}
		else gp.forEach((n) => {
			const pri = n.matches('.u-mw-wmode'), old = this.gp.querySelector(pri ? '.u-mw-wmode' : '.u-gp-frow');
			const swap = (q) => {
				const o = old.querySelector(q), x = n.querySelector(q);

				x._html = x.innerHTML;
				if ((o._html ?? o.innerHTML) != x._html) o.replaceWith(x);
			};

			if (pri) {
				cui.glide(old, () => swap('.u-flabel'));
				cui.settle(old.querySelector('.u-mw-wl'), [ ...n.querySelectorAll('.u-mw-wl > [data-k]') ], old, all);
				return;
			}
			[ '.u-gp-row', '.u-gp-leg' ].forEach(swap);
			cui.settle(old.querySelector('tbody'), rowsOf(n), old.querySelector('.u-stbl-wrap'), all);
		});
	},

	/*
	 * A PPPoE connection that does not come up, or a DHCP one that gets no
	 * answer, says why, under the table. No
	 * answer at all (no PADO) is as a rule a wrong or missing VLAN ID: behind
	 * an ONU/ONT in bridge mode the router can look for the right one
	 * (neophoenix-vlanscan) and set it.
	 */
	pppNotes() {
		return this.wans().filter((s) => /^(pppoe|dhcp)$/.test(s.proto) && !this.isOff(s) && !this.live[s['.name']]?.up).map((s) => {
			const n = s['.name'], w = this.ppp?.[n], name = this.inetName(n), sc = this.scan?.iface == n ? this.scan : null;
			const why = {
				pado: [ _('%s: VLAN error (PPPoE got no answer)').format(name),
					(w?.vlan ? _('Nobody answers the router’s requests (PADI sent, no PADO) with VLAN ID %d.').format(w.vlan) : _('Nobody answers the router’s requests (PADI sent, no PADO), and no VLAN ID is set.')) + ' ' +
					_('If this connection has never worked, its VLAN ID is most likely wrong or missing. If it has worked before, the ONU/ONT or the provider may be down.') ],
				pads: [ _('%s: the provider opens no session').format(name), _('It answers, so the VLAN ID is right, but gives no session (no PADS). An old session may still be open there: this usually clears within some minutes.') ],
				auth: [ _('%s: wrong user name or password').format(name), _('The provider answers, so the VLAN ID is right, but it refused the sign-in. Check the PPPoE user name and password.') ],
				lcp: [ _('%s: cut off by the provider').format(name), _('The provider answers, so the VLAN ID is right, but it ended the connection while signing in.') ],
				dhcp: [ _('%s: no answer to DHCP').format(name), (w?.vlan ? _('Nobody gives this connection an address on VLAN ID %d.').format(w.vlan) : _('Nobody gives this connection an address.')) + ' ' +
					_('The provider may use a VLAN ID or PPPoE, or the modem or ONU/ONT is not ready yet.') ]
			}[w?.reason];

			if (!why && !sc) return null;
			const btn = (t, fn, main) => E('button', { 'type': 'button', 'class': `btn${main ? ' cbi-button-positive important' : ''}`, 'click': fn }, [ t ]);
			const find = (t) => btn(t, () => this.vlanScan(n));
			const f = sc?.found?.[0];
			let more = [];

			if (sc?.state == 'running')
				more = [ E('p', { 'role': 'status' }, [ sc.total ? _('Looking for the VLAN ID… %d %%').format(Math.min(99, Math.floor(sc.step / sc.total * 100))) : _('Looking for the VLAN ID…') ]) ];
			else if (f && s.proto == 'dhcp' && f.proto == 'pppoe')
				more = [ E('p', {}, [ (f.vlan ? _('Found: the provider answers PPPoE on VLAN ID %d').format(f.vlan) : _('Found: the provider answers PPPoE without a VLAN')) + (f.ac ? ` (${f.ac}). ` : '. ') +
					_('PPPoE needs the user name and password from your provider.') ]),
					btn(_('Set Up PPPoE'), () => this.edit(s, false, { proto: 'pppoe', tagged: !!f.vlan, vlan: f.vlan ? String(f.vlan) : '' }), true) ];
			else if (f && f.vlan == (w?.vlan ?? 0))
				more = [ E('p', {}, [ f.vlan ? _('The provider answers on VLAN ID %d, the one that is set. The connection should come up shortly.').format(f.vlan) : _('The provider answers without a VLAN, as it is set. The connection should come up shortly.') ]) ];
			else if (f)
				more = [ E('p', {}, [ (f.vlan ? _('Found: the provider answers on VLAN ID %d').format(f.vlan) : _('Found: the provider answers without a VLAN')) + (f.ac ? ` (${f.ac}).` : '.') ]),
					btn(f.vlan ? _('Use VLAN %d').format(f.vlan) : _('Use No VLAN'), (ev) => { ev.currentTarget.disabled = true; this.vlanUse(n, f.vlan); }, true) ];
			else if (sc?.state == 'done')
				more = [ E('p', {}, [ _('No answer on any VLAN ID. The ONU/ONT may not be registered at the provider, may be a router itself instead of a bridge, or may let only its own VLAN through.') ]), find(_('Search Again')) ];
			else if (sc?.state == 'failed')
				more = [ E('p', {}, [ sc.error == 'link' ? _('Not searched: no cable on this port.') : _('The search did not run.') ]), find(_('Search Again')) ];
			else if (w?.reason == 'dhcp')
				more = [ E('p', {}, [ _('The router can ask on every VLAN ID which one the provider answers, by DHCP or PPPoE. This works only with the ONU/ONT in bridge (passthrough) mode. It takes up to a minute and changes nothing.') ]), find(_('Find VLAN ID')) ];
			else if (w?.reason == 'pado')
				more = [ E('p', {}, [ _('The router can ask on every VLAN ID which one the provider answers. This works only with the ONU/ONT in bridge (passthrough) mode. It takes up to a minute and signs in nowhere; to connect after that, the PPPoE user name and password must be entered.') ]), find(_('Find VLAN ID')) ];

			return E('div', { 'class': 'u-sinfo warn', 'data-k': n }, [ data.icon('triangle-alert'),
				E('div', {}, [ E('strong', {}, [ (why || [ name ])[0] ]), why ? E('p', {}, [ why[1] ]) : '', ...more ]) ]);
		}).filter(Boolean);
	},

	pppUpdate() {
		if (!this.pppEl) {
			this.pppEl = E('div', { 'class': 'u-ppp' });
			this.conns.querySelector('.u-slinks').before(this.pppEl);
		}
		const next = this.pppNotes(), sig = next.map((n) => n.outerHTML).join('');

		if (sig == (this.pppSig || '')) return;
		const had = [ ...this.pppEl.children ].map((n) => n.dataset.k);
		this.pppSig = sig;
		cui.glide(this.pppEl, () => this.pppEl.replaceChildren(...next));
		next.filter((n) => had.indexOf(n.dataset.k) < 0).forEach((n) => set.appear(n));
	},

	/* follow the search; it goes on at the router when the page is left */
	vlanScan(n) {
		const show = (r) => { this.scan = { ...r, iface: n }; this.pppUpdate(); };
		const ask = (start, miss) => L.resolveDefault(callVlanScan(n, start), null).then((r) => {
			if (r?.state) show(r);
			if (r ? r.state == 'running' : miss < 10)
				window.setTimeout(() => ask(false, r ? 0 : miss + 1), 1000);
			else if (!r) show({ state: 'failed' });
		});

		show({ state: 'running' });
		return ask(true, 0);
	},

	/* the VLAN ID found, on this connection; everything else on it stays */
	vlanUse(n, vlan) {
		wan.save(n, Object.assign(wan.read(uci.get('network', n)), { tagged: !!vlan, vlan: vlan ? String(vlan) : '' }), this.ports);
		return set.commit().catch(() => null).then(() => {
			this.scan = null;
			if (this.ppp) delete this.ppp[n];
			return this.applied();
		});
	},

	/* the connections' table: { table, rows, links } */
	connections() {
		/* a disconnected connection is left out (its settings stay and it comes
		   back when plugged in): a phone or USB modem that is gone, an Ethernet
		   WAN without a cable on its port, a repeater not joined to a network,
		   and any connection down for over an hour (as on the dashboard).
		   "Show Pre-configured WANs" lists them all. */
		if (this.health === undefined) {
			this.health = null;
			L.resolveDefault(callHealth(), null).then((h) => { if (h?.now) { this.health = h; this.update(); } });
		}
		const h = this.health;
		/* nothing is online: every connection is listed, the ones turned off, not
		   plugged in or not connecting too, so that one can be put right */
		const none = !this.wans().concat(this.repeaters()).some((s) => this.live[s['.name']]?.up);
		const gone = (s) => {
			const n = s['.name'], l = this.live[n];
			if (none || this.showAll || l?.up || this.isOff(s)) return false;
			if (/^trm_/.test(n) || l?.available === false) return true;
			if (h?.now && h.now - (h.down?.[n] ?? h.boot ?? h.now) > 3600) return true;
			const dn = l?.l3_device || l?.device || String(s.device || '');
			const dev = dn ? this.snap?.devices?.[dn] : null;
			return /^(usb|mobile)\d*$/.test(n) ? l?.available !== true : !!dn && (!dev || dev.link?.carrier === false);
		};
		const hidden = this.wans().concat(this.repeaters()).filter(gone).length;
		const wans = this.wans().filter((s) => !gone(s));
		const reps = this.repeaters(none).filter((s) => !gone(s));
		const isRep = (s) => /^trm_/.test(s['.name']);
		/* each connection's own time to 1.1.1.1 (cortex.extra wanping, asked
		   every 20 s): the first latency target's figure was shown on every row */
		if (!this.pingAt || Date.now() - this.pingAt > 20000) {
			this.pingAt = Date.now();
			L.resolveDefault(callWanPing(), null).then((m) => {
				if (!m || JSON.stringify(m) == JSON.stringify(this.wanMs || {})) return;
				this.wanMs = m;
				this.update();
			});
		}
		const lat = (s) => {
			const ms = this.wanMs?.[s['.name']];

			return this.live[s['.name']]?.up && ms != null ? `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms` : null;
		};
		/* the VLAN a WAN is tagged with: "eth0.744", or a VLAN device (8021q/8021ad) */
		const vlanOf = (s) => {
			const dev = String(s.device || '');
			const d = uci.sections('network', 'device').filter((x) => x.name == dev && /^8021(q|ad)$/.test(x.type || ''))[0];

			return d?.vid || (/\.(\d+)$/.exec(dev) || [])[1] || null;
		};
		const anyVlan = wans.concat(reps).some(vlanOf);
		/* in WAN Priority's order (the Primary first), as the dashboard numbers them */
		const prio = this.mwOrder(wans.concat(reps).map((x) => x['.name']));
		const byPrio = wans.concat(reps).sort((a, b) => prio.indexOf(a['.name']) - prio.indexOf(b['.name']));
		/* not up: what it waits for */
		const downAs = (s) => {
			const l = this.live[s['.name']], dev = String(s.device || '').split('.')[0];
			const t = l?.up || isRep(s) ? null : dev && this.snap?.devices?.[dev]?.link?.carrier === false ? _('No cable') : l?.pending ? _('Connecting…') : null;

			return t ? E('span', { 'class': 'u-muted' }, [ t ]) : null;
		};
		/* a name longer than its place: cut, the whole of it as a tip */
		const cut = (t) => E('span', { 'class': 'u-itc', 'title': t }, [ t ]);
		const cols = [
			[ _('ISP'), (s) => this.ispTag(this.ispOf(s['.name'])), 'u-iti' ],
			/* UniFi's: Internet 1, 2, 3 (WAN Priority's order, as on the dashboard) or the name given in the pane */
			[ _('Name'), (s) => set.status(this.live[s['.name']]?.up, this.inetName(s['.name'])) ],
			/* the roles are set in WAN Priority below; VLAN only when a WAN uses one */
			...(anyVlan ? [ [ _('VLAN'), (s) => vlanOf(s) || '-' ] ] : []),
			[ _('Interface'), (s) => E('span', { 'data-tip': typeOf(s) }, [ data.baseName(s['.name']) ]) ],
			[ _('IPv4 Address'), (s) => (this.live[s['.name']]?.['ipv4-address'] || []).map((a) => a.address)[0] ],
			[ _('IPv6 Address'), (s) => {
				const n = s['.name'], ifs = [ this.live[`${n}6`], this.live[`${n}_6`], this.live[n] ].filter(Boolean);
				const a = ifs.flatMap((i) => i['ipv6-address'] || []).filter((x) => !/^fe80:/i.test(x.address))[0];
				const p = ifs.flatMap((i) => i['ipv6-prefix'] || [])[0];

				/* (one longer than its place: cut, the whole of it in a box) */
				/* (only one the provider gave: a link-local fe80:: is no Internet address) */
				return a || p ? cui.addr(a ? a.address : `${p.address}/${p.mask}`) : null;
			}, 'u-it6' ],
			[ _('Port'), (s) => {
				if (isRep(s)) {
					const ssid = this.repeaterSsid(s['.name']);

					return ssid ? cut(`${_('WiFi Repeater')} · ${ssid}`) : _('WiFi Repeater');
				}
				const dev = uci.sections('network', 'device').filter((x) => x.name == s.device && x.ifname)[0]?.ifname || String(s.device || '').split('.')[0];
				return dev ? cut(wanform.portLabel(dev)) : null; }, 'u-itp' ],
			[ _('Uptime'), (s) => this.isOff(s) ? E('span', { 'class': 'u-muted' }, [ _('Off') ]) :
				this.live[s['.name']]?.uptime ? data.fmtDuration(this.live[s['.name']].uptime) : downAs(s), 'u-itt' ],
			[ _('Peak Util.'), (s) => this.peakUtil(s), 'u-itu' ],
			[ _('Latency'), lat, 'u-itl' ]
		];
		/* (a row stays while its connection changes: opened as it is by then) */
		const open = (s) => { const c = uci.get('network', s['.name']) || s; return isRep(c) ? this.editRepeater(c) : this.edit(c); };
		const table = set.table(cols, byPrio, open, null, (s) => s['.name']);

		table.querySelectorAll('tbody > tr').forEach((tr, i) => tr.classList.toggle('u-off', this.isOff(byPrio[i])));
		return { table, rows: byPrio, links: [ [ _('Create New'), () => this.edit(null) ],
			/* only when something is left out (or shown because of it) */
			!none && (hidden || this.showAll) ? [ this.showAll ? _('Hide Pre-configured WANs') : _('Show Pre-configured WANs'), () => {
				this.showAll = !this.showAll;
				cui.store('cortex.internet.showAll', this.showAll);
				this.update();
			} ] : null ] };
	},

	/* everything below the ports and WAN Priority */
	sections() {
		const wans = this.wans();
		const gw = this.snap?.uplink;
		const advanced = this.advanced ??= this.hashed;
		const adv = E('div', { 'class': 'u-it-adv', 'hidden': advanced ? null : '' }, [
			this.mwHave() ? this.mwBox() : '',
			E('div', { 'id': 'u-offload' }, set.box(_('Flow Offloading'), 'cpu', this.offload(), null, 'internet-offload')),
			/* fibre (GPON) only on hardware that has it, not on the Beryl 7 */
			this.gpon?.ri?.partition ? this.fibre() : '',
			this.gpon?.ri?.partition ? this.ponIdentity() : '',
			/* speed test (package cortex-speedtest): only when it is installed */
			this.sched ? E('div', { 'id': 'u-speedtest' }, set.box(_('Speed Test'), 'gauge',
				speedtest.settings(set, this.sched, this.hist), null, 'internet-speedtest')) : '',
			/* internet latency targets (package cortex-latency): applied at once, not a setting */
			this.lat ? E('div', { 'id': 'u-latency' }, set.box(_('Internet Latency'), 'activity',
				latency.settings(set, this.lat), [ [ _('Dashboard'), L.url('admin/dashboard') ] ], 'internet-latency')) : '',
			set.links([ [ _('Interfaces (LuCI)'), L.url('admin/network/network') ], [ _('Diagnostics (LuCI)'), L.url('admin/network/diagnostics') ] ])
		]);
		const fold = E('button', { 'type': 'button', 'class': 'u-fold', 'aria-expanded': String(advanced), 'click': (ev) => {
			this.advanced = adv.hidden;
			adv.hidden = !adv.hidden;
			ev.currentTarget.setAttribute('aria-expanded', String(!adv.hidden));
		} }, [ _('Advanced'), data.icon('chevron-down') ]);

		return [
			/* Router Mode and DMZ (was its own page) */
			this.modeNode ??= mode.render(this.md),
			set.box(_('WAN Access'), 'globe', this.wanAccess(), null, 'internet-wan-access'),
			set.box(_('Ping from the Internet'), 'activity', this.pings(), null, 'internet-ping'),
			this.zapNode ??= this.zapret(),
			set.box(_('5G Modem Status'), 'radio-tower', this.modemFar(), null, 'internet-modem'),
			set.box(_('IPv6 Through the Router in Front'), 'shield', this.upstream6(), null, 'internet-upstream6'),
			/* the web page of an ONU/ONT in bridge mode in front of a PPPoE or DHCP WAN */
			onu.render(this) || '',
			wans.length ? '' : set.info([ _('No Internet connection is configured on this router.'),
				gw ? _('It reaches the Internet through %s on %s.').format(gw.gateway, data.connName(gw.iface.interface)) : '' ].filter(Boolean).join(' ')),
			set.info(_('Per-provider WAN SLA and utilization history are unavailable. Live interface information and speed-test results are shown separately.')),
			fold,
			adv
		];
	},

	/*
	 * Zapret Unblocking (switched with the Dashboard's shield button): the
	 * strategy in use and Find What Works, which tries the strategies
	 * against sites the provider blocks (neophoenix-zapret find, about a
	 * minute or two) and keeps the best. Shown only when Zapret is installed;
	 * read after the page, not in load().
	 */
	zapret() {
		const wrap = E('div', {});
		const body = E('div', {});
		const sites = E('input', { 'type': 'text', 'aria-label': _('Test Sites'), 'placeholder': 'example.com, example.net' });
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Find What Works') ]);
		const row = (label, ctl, help) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]),
			E('div', { 'class': 'u-fctl' }, [ ctl, help ? E('div', { 'class': 'u-fhelp' }, [ help ]) : '' ]) ]);
		let poll = null;

		const results = (f) => {
			if (!f || f.state == 'none') return '';
			const of = (n) => _('%d of %d').format(n, f.max);
			if (f.state == 'failed')
				return set.info(_('Not tested: a VPN carries all traffic now. Turn it off and try again.'));
			const rows = [ [ _('Without Zapret'), f.baseline == null ? '…' : of(f.baseline) ] ]
				.concat((f.results || []).map((r) => [ r.name, of(r.score) ]))
				.concat(f.state == 'running' && f.name ? [ [ f.name, _('Testing…') ] ] : []);
			const verdict = f.state != 'done' ? _('Testing %d of %d…').format(Math.max(f.step, 1), f.total)
				: f.score > f.baseline ? _('Kept: %s.').format(f.best)
				: f.baseline >= f.max ? _('These sites open without Zapret: this connection does not block them.')
				: _('No strategy opened more sites than without Zapret. The block may be by address, not by name.');
			return E('div', {}, [
				E('div', { 'class': 'u-fhelp' }, [ _('Sites opened (2 tries each):') ]),
				E('div', {}, cui.kv(rows)),
				E('div', { 'class': `u-fhelp${f.state == 'done' && f.score > f.baseline ? ' u-ok' : ''}` }, [ verdict ])
			]);
		};
		const draw = (z) => {
			const f = z.find, running = f?.state == 'running';
			btn.disabled = running;
			if (!sites.value && document.activeElement !== sites) sites.value = (z.test || []).join(', ');
			dom.content(body, [
				row(_('Status'), E('span', {}, [ z.enabled ? (z.running ? _('On') : _('Starting…')) : _('Off'), ' · ',
					E('a', { 'href': L.url('admin/dashboard') }, [ _('switch it with the shield button on the Dashboard') ]) ])),
				row(_('Strategy'), E('span', {}, [ z.strategy || '-' ])),
				row(_('Test Sites'), sites, _('Sites your provider blocks, up to 5. The test opens each twice without Zapret, then with each strategy.')),
				E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ]),
				row('', results(f))
			]);
			window.clearTimeout(poll);
			if (running) poll = window.setTimeout(refresh, 2000);
		};
		const refresh = () => L.resolveDefault(callZapret(), null).then((z) => {
			if (!z?.have) { dom.content(wrap, ''); return; }
			if (!wrap.firstChild)
				dom.content(wrap, set.box(_('Zapret Unblocking'), 'shield', [
					set.info(_('Opens sites your provider blocks by reading their name (DPI). Traffic still goes through your provider, at full speed; it is not a VPN.')),
					body ], null, 'internet-zapret'));
			draw(z);
		}).catch((e) => console.warn('zapret', e));

		btn.addEventListener('click', () => {
			const hosts = sites.value.split(/[\s,]+/).map((h) => h.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()).filter(Boolean);
			msg.className = 'u-ebar-msg';
			dom.content(msg, '');
			btn.disabled = true;
			L.resolveDefault(callZapretFind(hosts), { ok: false, error: _('The router did not answer. Reload this page to try again.') }).then((r) => {
				if (!r?.ok) {
					btn.disabled = false;
					msg.className = 'u-ebar-msg u-bad';
					dom.content(msg, r?.error || _('The router did not answer. Reload this page to try again.'));
					return;
				}
				window.setTimeout(refresh, 1000);
			});
		});
		refresh();

		return wrap;
	},

	/*
	 * WAN Access: the web interface (HTTPS, port 443) reachable from the
	 * Internet, separately over IPv4 and IPv6: firewall rules np_wan_web4 /
	 * np_wan_web6 (src wan, tcp 443, ACCEPT, family ipv4 / ipv6). Plain
	 * HTTP and the web terminal stay LAN-only.
	 */
	/*
	 * A 4G/5G modem or router in front with its own firewall drops Internet
	 * IPv6 to this router, so the Dynamic DNS name does not answer even with
	 * WAN Access on. For an OpenWrt one (fw4) or a Quectel modem on its own
	 * firmware (QCMAP, upstream6/qcmap.sh), this signs in over SSH once and
	 * adds a rule there that lets IPv6 through to this router only (found
	 * by its MAC address, so it follows a new address). The password is
	 * used for that one call and never stored.
	 */
	upstream6() {
		const f = new set.Form();
		const msg = E('div', { 'class': 'u-fhelp', 'role': 'status', 'style': 'margin-top:8px' });
		const say = (nodes, bad) => { msg.style.color = bad ? 'var(--u-red)' : ''; dom.content(msg, nodes); };
		const gw = (uci.get('network', 'wan', 'gateway')) || '';

		f.input('host', _('Router Address'), gw, { placeholder: '192.168.1.1',
			help: _('The address of the modem or router in front. It is the address of its web page.') });
		f.input('user', _('SSH User'), 'root', {});
		f.input('pass', _('SSH Password'), '', { password: true,
			help: _('Used once to sign in. It is never saved.') });

		/* the gateway from the live status: the WAN port's, else a USB
		   modem's (a modem in front can sit on either) */
		set.ifaces().then((l) => {
			const hop = (n) => ((l || []).find((x) => x.interface == n)?.route || []).find((r) => r.target == '0.0.0.0' && r.nexthop)?.nexthop;
			const nh = hop('wan') || hop('usb');
			const el = [ ...f.node.querySelectorAll('input') ].find((i) => i.getAttribute('aria-label') == _('Router Address'));
			if (nh && el && !el.value) el.value = nh;
		});

		const show = (r) => {
			if (!r?.ok) return say([ r?.error || _('No answer.') ], true);
			if (r.kind == 'openwrt-fw3') return say([ _('This OpenWrt is older than 22.03. It is not supported.') ], true);
			if (r.kind != 'openwrt' && r.kind != 'qcmap') return say([ _('This device is not supported. Open its own settings and allow incoming IPv6 to this router.') ], true);
			const fp = r.fingerprint ? E('div', { 'class': 'u-muted' }, [ _('SSH key of the device: %s').format(r.fingerprint) ]) : '';
			const who = r.model ? E('div', { 'class': 'u-muted' }, [ _('Device: %s').format(r.model) ]) : '';
			if (!r.installed) return say([ _('Not set up yet.'), who, fp ]);
			if (r.active === false) return say([ _('Set up, but not working now: %s. Press Set Up again to repair it.').format(r.issue || _('unknown reason')), who,
				(r.allowed || []).length ? E('div', {}, [ _('Allowed now: %s').format(r.allowed.join(', ')) ]) : '', fp ], true);
			say([ r.kind == 'qcmap' ? _('Working. IPv6 from the Internet reaches this router. After a firmware flash of the modem, press Set Up again.') :
				_('Working. IPv6 from the Internet reaches this router (firewall zone %s).').format(r.zone || '-'), who,
				(r.allowed || []).length ? E('div', {}, [ _('Allowed now: %s').format(r.allowed.join(', ')) ]) : '', fp ]);
		};
		const run = (action) => async (ev) => {
			const v = f.values();
			if (!v.host || !v.pass) return say([ _('Enter the router address and the SSH password.') ], true);
			if (action == 'remove' && !confirm(_('Remove the IPv6 rule from the router in front?'))) return;
			ev.target.disabled = true;
			say([ action == 'install' ? _('Signing in and setting up…') : action == 'remove' ? _('Removing…') : _('Checking…') ]);
			try {
				show(await callUpstream6(action, v.host.trim(), (v.user || 'root').trim(), v.pass));
			} catch (e) {
				say([ e.message || String(e) ], true);
			} finally { ev.target.disabled = false; }
		};
		const b = (label, action, cls) => E('button', { 'type': 'button', 'class': `btn${cls ? ` ${cls}` : ''}`, 'click': run(action) }, [ label ]);

		return [
			E('p', { 'class': 'u-muted', 'style': 'margin:0 0 12px' }, [
				_('Is this router connected to a 4G/5G modem or another router? Then that device usually blocks IPv6 from the Internet. Your Dynamic DNS name and WAN Access will not work over IPv6.') ]),
			E('p', { 'class': 'u-muted', 'style': 'margin:0 0 12px' }, [
				_('Set Up fixes this. It signs in to that device once and adds one rule. The rule lets IPv6 through to this router only. It keeps working when this router gets a new address. After a factory reset of that device, press Set Up again.') ]),
			E('div', { 'class': 'u-muted', 'style': 'margin:0 0 12px' }, [
				E('strong', {}, [ _('Works with') ]),
				E('ul', { 'style': 'margin:4px 0 0; padding-left:18px' }, [
					E('li', {}, [ _('OpenWrt 22.03 or newer (22.03, 23.05, 24.10, 25.12), on any router or modem. The rule stays after firmware updates. OpenWrt 21.02 and older are not supported.') ]),
					E('li', {}, [ _('Quectel 5G modems on their own firmware, with SSH as root. Tested: RM520N-GL. Not tested yet: RM500Q, RM502Q, RM521F, RM530N and RM551E. A firmware flash of the modem removes the rule.') ])
				])
			]),
			f.node,
			E('div', { 'class': 'u-slinks' }, [ b(_('Set Up'), 'install', 'cbi-button-positive important'), b(_('Check'), 'status'), b(_('Remove'), 'remove', 'cbi-button-negative') ]),
			msg
		];
	},

	pings() {
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);

		f.check('v4', _('IPv4'), set.ping(4), _('Answer IPv4 pings from the Internet'), { toggle: true,
			help: _('Behind CGNAT or another router, IPv4 pings from the Internet usually do not reach this router at all.') });
		f.check('v6', _('IPv6'), set.ping(6), _('Answer IPv6 pings from the Internet'), { toggle: true,
			help: _('Off: pings to the devices behind this router are dropped, too. Only pings: the other ICMPv6 messages stay allowed, because IPv6 needs them.') });

		btn.addEventListener('click', () => {
			const v = f.values(), diff = [ 4, 6 ].filter((n) => !!v[`v${n}`] != set.ping(n));

			msg.className = 'u-ebar-msg';
			if (!diff.length) { dom.content(msg, _('Nothing changed.')); return; }
			diff.forEach((n) => set.setPing(n, !!v[`v${n}`]));
			set.saveNow(msg, btn);
		});
		f.refresh();

		return [
			f.node,
			set.info(_('Pings from your own network, from Tailscale and by this router keep working.')),
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ])
		];
	},

	wanAccess() {
		const rid = { 4: 'np_wan_web4', 6: 'np_wan_web6' };
		const on = (v) => { const r = uci.get('firewall', rid[v]); return !!r && r.enabled != '0'; };
		const nopw = !!document.querySelector('.u-setpw');
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);

		f.check('v4', _('IPv4'), on(4), _('Allow the web interface and terminal from the Internet over IPv4'), {
			help: _('Reachable at https://<WAN IPv4 address>. Works only with a public IPv4 address (not behind CGNAT or another router without a port forward).') });
		f.check('v6', _('IPv6'), on(6), _('Allow the web interface and terminal from the Internet over IPv6'), {
			help: _('Reachable at https://[<router IPv6 address>] or a Dynamic DNS name with an AAAA record.') });

		btn.addEventListener('click', () => {
			const v = f.values();
			msg.className = 'u-ebar-msg';
			if (v.v4 == on(4) && v.v6 == on(6)) { dom.content(msg, _('Nothing changed.')); return; }
			/* with no root password anyone could sign in as root (the web
			 * terminal runs /bin/login); neophoenix-tools also switches the
			 * rules off while there is none */
			if (nopw && ((v.v4 && !on(4)) || (v.v6 && !on(6)))) {
				dom.content(msg, _('Set a root password first (Settings › Management).'));
				msg.className = 'u-ebar-msg u-bad';
				return;
			}

			[ 4, 6 ].forEach((n) => {
				const want = v[`v${n}`], sid = rid[n];
				if (!want) { if (uci.get('firewall', sid)) uci.remove('firewall', sid); return; }
				if (!uci.get('firewall', sid)) uci.add('firewall', 'rule', sid);
				set.put('firewall', sid, 'name', `Allow-NeoPhoenix-Web-WAN-IPv${n}`);
				set.put('firewall', sid, 'src', 'wan');
				set.put('firewall', sid, 'proto', 'tcp');
				/* the web interface and the web terminal (ttyd) */
				set.put('firewall', sid, 'dest_port', '443 7681');
				set.put('firewall', sid, 'family', `ipv${n}`);
				set.put('firewall', sid, 'target', 'ACCEPT');
				set.put('firewall', sid, 'enabled', null);
			});

			set.saveNow(msg, btn);
		});
		f.refresh();

		return [
			nopw ? E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ _('No administrator password is set: anyone could sign in from the Internet. Set one (Settings › Management) to allow WAN access.') ]) ]) : '',
			set.info(_('Opens the HTTPS web page (port 443) and the web terminal (port 7681). Use a strong password; for regular remote use, Tailscale is safer.')),
			set.info(_('It stays on while a VPN runs. 10 wrong passwords lock an address out for an hour. Access over Tailscale is never locked.')),
			f.node,
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ])
		];
	},

	/*
	 * Flow offloading (firewall defaults): off, software (an nftables
	 * flowtable: after its first packets a connection skips the firewall
	 * rules and the routing lookup) or hardware (the same flowtable with
	 * "flags offload": the frame engine's PPE forwards the flow). Hardware
	 * needs the PPE (econet_eth en75_ppe=1, cortex.hw offload); when it is
	 * off, fw4 falls back to the software flowtable by itself. Off is
	 * written as '0', and any choice here also sets the marker
	 * system.g2425g_ppe_default, so the image default (uci-defaults
	 * 96-g2425g-ppe, which waits for a boot with the PPE loaded) never
	 * overrides it.
	 */
	offload() {
		const st = this.off;
		const d = uci.sections('firewall', 'defaults')[0];
		const cur = d?.flow_offloading == '1' ? (d.flow_offloading_hw == '1' ? 'hardware' : 'software') : 'off';
		const swOk = st?.software !== false;
		const hwOk = !!st?.hardware;
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);
		const warn = (t) => E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ t ]) ]);
		const hwWhy = !st ? _('Hardware offloading is unavailable: the router did not report its packet engine status.') :
			!st.hardware_driver ? _('Hardware offloading is unavailable: the Ethernet driver in this firmware has no packet engine (PPE) support.') :
			_('Hardware offloading needs the packet engine (PPE) of the Ethernet driver, which is switched off on this boot, possibly by an automatic recovery (see /etc/econet-ppe-recovery.log). To turn it back on, write "on" to /etc/econet-ppe and reboot. Until then, Software offloading works.');

		f.radios('mode', _('Mode'), cur, [
			[ 'off', _('Off') ],
			[ 'software', _('Software'), !swOk && cur != 'software' ],
			[ 'hardware', _('Hardware'), !hwOk && cur != 'hardware' ]
		], { help: hwOk ? _('Hardware: the packet engine forwards Ethernet flows by itself. Flows it cannot carry, such as Wi-Fi, stay on the software path.') : hwWhy });

		if (st)
			f.text(_('Offloaded Now'), st.flows.hardware ?
				_('%d of %d connections (%d in hardware)').format(st.flows.software + st.flows.hardware, st.flows.total, st.flows.hardware) :
				_('%d of %d connections').format(st.flows.software, st.flows.total));

		btn.addEventListener('click', () => {
			const v = f.values();
			let sid = d?.['.name'];

			msg.className = 'u-ebar-msg';

			if (v.mode == cur) {
				dom.content(msg, _('Nothing changed.'));
				return;
			}

			if (!sid)
				sid = uci.add('firewall', 'defaults');

			set.put('firewall', sid, 'flow_offloading', v.mode == 'off' ? '0' : '1');
			set.put('firewall', sid, 'flow_offloading_hw', v.mode == 'hardware' ? '1' : null);

			/* an explicit choice: 96-g2425g-ppe must not override it later. This
			 * stages a change to 'system' as well, so saving also reloads what
			 * watches it (system, log, sysntpd), which is harmless. */
			const sys = uci.sections('system', 'system')[0]?.['.name'];
			if (sys)
				set.put('system', sys, 'g2425g_ppe_default', '1');

			set.saveNow(msg, btn);
		});
		f.refresh();

		return [
			set.info(_('Once a connection has been checked by the firewall, its packets take a short path that skips the firewall rules and the routing lookup. This applies to routed traffic (to the Internet and between networks), not to devices talking within one network. It lowers the processor load per forwarded packet and raises how many packets the router can forward.')),
			cur == 'hardware' && st && !hwOk ? warn(_('Hardware offloading is selected, but the packet engine is off, so the firewall offloads in software.')) : '',
			cur != 'off' && !swOk ? warn(_('This firmware has no flowtable support (kmod-nft-offload), so nothing is offloaded.')) : '',
			f.node,
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ])
		];
	},

	/* Fibre (GPON): link state, identity and progress, read-only */
	fibre() {
		const g = this.gpon;
		const ri = g?.ri || {};
		const f = new set.Form();
		const up = !!g?.pon?.supported;
		const st = this.gst;
		const t = hw.gponText(st);

		if (st) {
			f.head(_('Fibre Link'));
			f.text(_('Laser'), E('strong', {}, [ t.laser || '—' ]), { help: t.tx ? _('The transmitter is driven by the ONU driver: it is on only while registered with the provider, and held off in hardware (TX_DISABLE) otherwise.')
				: _('This firmware only receives: the transmitter is held off in hardware (TX_DISABLE) and nothing is sent to the provider.') });
			if (t.tx) {
				f.text(_('ONU-ID'), t.onuId);
				f.text(_('Transmit Power'), t.txpower);
				f.text(_('Traffic'), t.traffic);
			}
			f.text(_('TX Disable'), t.txdis);
			f.text(_('Receive Power'), t.rx);
			f.text(_('Signal'), t.los);
			f.text(_('Downstream Sync'), t.sync);
			f.text(_('ONU State'), t.onu);
			f.text(_('Optics Temperature'), t.temp);
			f.text(_('Optics Voltage'), t.volt);
			f.text(_('Drivers Loaded'), t.loaded);
			if (!t.tx)
				f.text(_('Upstream Traffic'), E('span', { 'class': t.upBad ? 'u-bad' : null }, [ t.upstream ]));
		}

		f.head(_('ONT Identity'));

		if (ri.readable) {
			f.text(_('Vendor ID'), ri.vendor_id || '-');
			f.text(_('Model'), ri.model || '-');
			f.text(_('Part Number'), ri.part_number || '-');
			f.text(_('Hardware Version'), [ ri.hardware || '-', ri.ics ? ` · ICS ${ri.ics}` : '', ri.variant ? ` · ${_('Variant')} ${ri.variant}` : '' ].join(''));
			f.text(_('GPON Serial Number'), this.serial(ri.serial_masked));
			f.text(_('Source'), [ _('Factory record in the "ri" flash partition, read-only'), ri.checksum ? '' : ` (${_('checksum mismatch')})` ].join(''),
				{ help: _('The PLOAM password and the optics calibration stay on the router; they are never shown.') });
		}
		else {
			f.text(_('ONT Identity'), g ? _('This firmware does not expose the "ri" flash partition.') : _('Not available.'));
		}

		return E('div', { 'id': 'u-fibre' }, set.box(_('Fibre (GPON)'), 'cable', [
			st && t.laser ? E('div', { 'class': 'u-sinfo u-laser' }, [ data.icon('shield'), E('strong', {}, [ t.laser ]) ]) : '',
			st?.service?.phase == 'no-rxinit' ? E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
				_('The fibre service is waiting: this unit\'s optics are not the ones the built-in receive setup is for (%s). Put this unit\'s bank6.txt and bank3.txt in /root/gpon-rxinit/.').format(st.service.last || _('no details')) ]) ]) :
			st && t.registered ? E('div', { 'class': 'u-sinfo' }, [ data.icon('circle-check'), E('span', {}, [
				_('Registered with the provider (O5). The fibre port carries the Internet connection: select "Fibre (PON)" as the port of the WAN.') ]) ]) :
			st && t.tx ? set.info(_('The ONU driver is loaded but not registered with the provider (%s).').format(t.onu)) :
			st?.service ? set.info(_('The fibre service is starting (%s).').format(st.service.last || st.service.phase)) :
			st ? set.info(_('Fibre WAN is not available yet: this is a receive-only monitor. Connect the router to the Internet through a modem or ONT on an Ethernet port, or through the LAN gateway.')) : '',
			st?.halted ? E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ _('The fibre monitor stopped itself: %s').format(st.halt_reason || _('no reason given')) ]) ]) : '',
			st ? '' : E('div', { 'class': `u-sinfo${up ? '' : ' warn'}` }, [
				data.icon(up ? 'info' : 'triangle-alert'),
				E('span', {}, [ up ? _('A fibre (PON) driver is loaded. Fibre WAN is still experimental.')
					: _('Fibre WAN is not supported yet: this firmware has no driver for the fibre port. Connect the router to the Internet through a modem or ONT on an Ethernet port (above), or through the LAN gateway.') ])
			]),
			E('details', { 'class': 'u-hw-details' }, [
				E('summary', {}, [ _('Fibre hardware details') ]),
				f.node,
				E('div', { 'class': 'u-fhead' }, [ _('Progress') ]),
				hw.steps(hw.gponSteps(st))
			])
		], [ [ _('GPON notes on GitHub'), `${hw.NOTES}gpon.md` ] ], 'net-fibre'));
	},

	/*
	 * GPON identity override (/etc/config/g2425g-gpon, package g2425g-gpon):
	 * what the owner types, staged like any form. The fields are blank by
	 * default and never filled from the unit's own identity; the PLOAM
	 * password and the LOID password are password fields. Nothing uses it
	 * while the GPON stack is receive-only.
	 */
	ponIdentity() {
		if (!this.gidConf)
			return '';

		const id = uci.get('g2425g-gpon', 'identity') || {};
		const f = new set.Form();
		const own = _('Use the ONU\'s own serial');

		f.input('serial', _('ONU Serial Number'), id.serial || '', { placeholder: own,
			help: _('Vendor ID (4 letters or digits) and 8 hexadecimal digits, as your provider registered it. Leave empty to use the ONU\'s own.'),
			validate: (v) => !v || /^[A-Za-z0-9]{4}[0-9A-Fa-f]{8}$/.test(v) ? null : _('Four letters or digits, then 8 hexadecimal digits.') });
		f.input('ploam', _('PLOAM Password / Registration ID'), id.ploam_password || '', { password: true, trim: false, placeholder: _('Use the ONU\'s own'),
			help: _('Up to 10 characters (GPON) or 36 characters (XG-PON registration ID), or the same in hexadecimal digits.'),
			validate: (v) => !v || /^[\x20-\x7e]{1,36}$/.test(v) || /^[0-9A-Fa-f]{1,72}$/.test(v) ? null : _('Up to 36 characters or 72 hexadecimal digits.') });
		f.input('loid', _('LOID'), id.loid || '', { placeholder: _('Not used'),
			help: _('Only if your provider registers fibre connections by logical ONU ID.'),
			validate: (v) => !v || /^[\x21-\x7e]{1,24}$/.test(v) ? null : _('Up to 24 characters, no spaces.') });
		f.input('loidpw', _('LOID Password'), id.loid_password || '', { password: true, trim: false, placeholder: _('Not used'),
			validate: (v) => !v || /^[\x20-\x7e]{1,12}$/.test(v) ? null : _('Up to 12 characters.') });

		return E('div', { 'id': 'u-gpon-id' }, set.box(_('GPON Identity Override'), 'shield', [
			set.info(this.gst?.onu ? _('Used instead of this unit\'s own identity the next time the fibre link registers (the link restarts to apply them).')
				: _('Fibre upstream is not available yet, so these values are only stored. Once this router can register on the fibre network, it uses them instead of its own identity.')),
			set.editor({
				flat: true,
				form: f,
				back: () => { uci.unload('g2425g-gpon'); set.quiet(uci.load('g2425g-gpon'), null).then(() => this.list(true)); },
				save: (v) => {
					if (!uci.get('g2425g-gpon', 'identity'))
						uci.add('g2425g-gpon', 'identity', 'identity');

					set.put('g2425g-gpon', 'identity', 'serial', v.serial.toUpperCase());
					set.put('g2425g-gpon', 'identity', 'ploam_password', v.ploam);
					set.put('g2425g-gpon', 'identity', 'loid', v.loid);
					set.put('g2425g-gpon', 'identity', 'loid_password', v.loidpw);
				}
			})
		], null, 'internet-gpon-id'));
	},

	/* masked serial with a Show/Hide toggle; the full value is fetched on demand only */
	serial(masked) {
		if (!masked)
			return _('Not set');

		const val = E('span', { 'class': 'u-mono' }, [ masked ]);
		const label = (shown) => [ data.icon(shown ? 'eye-off' : 'eye'), shown ? _('Hide') : _('Show') ];
		const btn = E('button', { 'type': 'button', 'class': 'u-link u-reveal', 'aria-pressed': 'false' }, label(false));

		btn.addEventListener('click', () => {
			if (btn.getAttribute('aria-pressed') == 'true') {
				val.textContent = masked;
				btn.setAttribute('aria-pressed', 'false');
				dom.content(btn, label(false));
				return;
			}

			hw.gponSerial().then((s) => {
				if (!s) return;
				val.textContent = s;
				btn.setAttribute('aria-pressed', 'true');
				dom.content(btn, label(true));
			});
		});

		return E('span', {}, [ val, btn ]);
	},

	/* preset: values to start with, as if typed in (what the VLAN search found) */
	edit(s, manual, preset) {
		const n = s ? s['.name'] : null;

		if (s && EDITABLE.indexOf(s.proto) < 0) {
			cui.drawer(n.toUpperCase(), () => E('div', {}, [
				set.info(_('The %s connection uses %s. Manage it in the full interface settings.').format(n.toUpperCase(), typeOf(s))),
				set.links([ [ _('Interface settings'), L.url('admin/network/network') ] ])
			]));
			return;
		}

		const port = String(s?.device || '').split('.')[0];
		const br = L.toArray(this.bridge()?.ports);
		/* the LAN's only wired port is not offered */
		const ports = new Set(this.ports.filter((p) => p == port || !wan.lastLan(p)));
		if (port) ports.add(port);

		const { form: f, before } = wanform.build(s, {
			ports, br: br.length > 0, pon: !!this.gpon?.ri?.partition, ponTx: !!this.gst?.onu,
			/* no fibre port on the Beryl 7: the Wi-Fi repeater is offered instead */
			repeater: this.repeaters().length ? 'set' : 'new',
			up: (p) => this.snap?.ports?.find((x) => x.device === p)?.up,
			guarded: (p) => p && p !== port ? vui.wanGuard(this.snap, p) : null,
			manual: !!manual
		});

		Object.entries(preset || {}).forEach(([ k, v ]) => {
			const x = f.rows.find((o) => o.key == k), box = x?.ctl.querySelector('input[type=checkbox]');

			if (box) box.checked = !!v;
			else if (x?.set) x.set(v);
			else x?.ctl.querySelectorAll('input[type=radio]').forEach((o) => { o.checked = o.value == v; });
		});
		if (preset) f.changed();

		if (n) {
			let gone = false;	/* only a removal changes the list behind the drawer */

			this.enabledField(f, n, s, this.nameField(f, n));
			this.modemField(f, n);
			cui.drawer(this.inetName(n), (close) => set.editor({
				form: f,
				back: () => { close(); if (gone) this.list(); },
				saved: () => { close(); this.list(); },
				applied: () => this.applied(),
				save: (v) => { this.setName(n, v.inetname); this.setModem(n, v.modem); this.setModemPass(v.mpass); return Promise.resolve(this.save(n, v, before)).then(() => this.setEnabled(n, s, v.enabled)); },
				remove: () => { gone = true; return this.remove(n); },
				removeLabel: _('Remove Connection'),
				removeText: _('Remove the Internet connection %s?').format(this.inetName(n))
			}));
			return;
		}

		/* a new connection: the same right-hand pane as editing one */
		cui.drawer(_('New Internet Connection'), (close) => set.editor({
			creating: true,
			setup: true,
			applyLabel: _('Create Connection'),
			note: _('If applying this connection cuts off access to the router, it rolls the changes back.'),
			form: f,
			back: close,
			saved: () => { close(); this.list(); },
			applied: () => this.applied(),
			save: (v) => this.save(null, v, before)
		}));
	},

	save(n, v, before) {
		return wanform.save(n, v, this.ports, before);
	},

	/*
	 * A connection's name, UniFi's: "Internet 1, 2, 3" by its place in WAN
	 * Priority (as the dashboard numbers them), or the one typed in the
	 * pane's Name field. That one is only a label in its own config
	 * (neophoenix-labels): no service reloads, the order stays as it is.
	 */
	inetNum(n) {
		const order = this.mwOrder(this.wans().concat(this.repeaters()).map((x) => x['.name']));

		if (!order.includes(n)) return null;
		/* by place in the order, skipping a number another connection's own
		   name already uses (a saved "Internet 2" and a second connection
		   would both read Internet 2 after a reorder) */
		const used = new Set(order.map((x) => data.wanLabel(x)).filter(Boolean));
		let k = 0;

		for (const x of order) {
			if (data.wanLabel(x) && x !== n) continue;
			k++;
			while (used.has(_('Internet %d').format(k)) && data.wanLabel(x) !== _('Internet %d').format(k)) k++;
			if (x === n) return k;
		}
		return null;
	},

	inetName(n) {
		const k = this.inetNum(n);

		return data.wanLabel(n) || (k ? _('Internet %d').format(k) : data.baseName(n));
	},

	/* the pane's Name field, first in the form */
	nameField(f, n) {
		const fld = f.input('inetname', _('Name'), this.inetName(n), { placeholder: _('Internet %d').format(this.inetNum(n) || 1),
			validate: (v) => v.length > 24 ? _('Use up to 24 characters.') : /[<>"\\]/.test(v) ? _('Do not use < > " or \\.') : null });

		f.node.insertBefore(fld.row, f.node.firstChild);
		return fld;
	},

	/* ask the router behind the gateway for a modem's band and signal, too
	   (neophoenix-modem, hop 2): off unless switched on here. Kept with the names:
	   nothing reloads when that file changes */
	modemFar() {
		const cur = uci.get('neophoenix-labels', 'modem_scan', 'hop2') == '1';
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);

		f.check('hop2', _('Modem Behind Another Router'), cur, _('Look for a 4G/5G modem up to 2 hops away'), {
			help: _('Turn this on when this router is connected to another router and that one to the modem. The band and signal then appear below the connections. Only addresses that start with 192.168 are asked, and no password is sent.') });

		btn.addEventListener('click', () => {
			const on = !!f.values().hop2;

			msg.className = 'u-ebar-msg';
			if (on == (uci.get('neophoenix-labels', 'modem_scan', 'hop2') == '1')) { dom.content(msg, _('Nothing changed.')); return; }
			if (!uci.get('neophoenix-labels', 'modem_scan')) uci.add('neophoenix-labels', 'labels', 'modem_scan');
			if (on) uci.set('neophoenix-labels', 'modem_scan', 'hop2', '1'); else uci.unset('neophoenix-labels', 'modem_scan', 'hop2');
			set.saveNow(msg, btn);
		});
		f.refresh();

		return [ f.node, E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ]) ];
	},

	/* the model of the mobile modem in front, for the line under the table,
	   where one answers: some tell it only after signing in */
	/* the model typed in for one modem (w: modem.which). Up to 2.10 it was kept
	   for the connection (section modem), so the next modem there got it too:
	   those are not used any more */
	modemModel(w) {
		return (w && uci.get('neophoenix-labels', 'modem_names', w)) || '';
	},

	modemField(f, n) {
		const said = modem.knows(n);
		if (!modem.has(n)) return;
		this.modemWas = modem.which(n);
		/* (its own word counts) */
		const fld = said || !this.modemWas ? f.text(_('Modem Model'), said || _('Not known')) : f.input('modem', _('Modem Model'), this.modemModel(this.modemWas), { placeholder: 'RM520N-GL',
			help: _('This modem does not give its model without signing in: type it in, or read it below. The model is kept for this one modem: another one on this connection does not get it.'),
			validate: (v) => !v || /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,23}$/.test(v) ? null : _('Use up to 24 letters, digits, spaces, dots and hyphens.') });
		f.node.insertBefore(fld.row, f.node.children[2] || null);
		if (!said && this.modemWas) f.node.insertBefore(this.modemAsk(f, n), fld.row.nextSibling);
		/* a stick whose page needs a sign-in for its signal (QCMAP: VOS 5G) */
		const si = modem.signin(n);
		if (si) {
			const pw = f.input('mpass', _('Modem Password'), uci.get('neophoenix', 'modem', 'qcmap_pass') || '', { password: true, trim: false, placeholder: 'admin',
				help: si == 'password' ? _('The modem refused the password tried. Enter the password of its own web page to show its band and signal.') :
					_('The password of the modem\'s own web page, to read its band and signal. Empty: admin, its default.') });
			f.node.insertBefore(pw.row, fld.row.nextSibling);
		}
	},

	/* ask the modem for its model over SSH, as root, once: it goes into the
	   field above. The password is not part of the form and not kept */
	modemAsk(f, n) {
		const WHY = { password: _('Enter the password.'), refused: _('The modem refused the password.'), nossh: _('SSH is off on the modem.'),
			silent: _('The modem did not answer.'), gone: _('This modem is not connected any more.'), unknown: _('The modem did not give a model. Type it in above.') };
		const pw = E('input', { 'type': 'password', 'class': 'cbi-input-text', 'autocomplete': 'new-password', 'aria-label': _('Modem Root Password'), 'placeholder': _('Root password') });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Read Model') ]);
		const msg = E('div', { 'class': 'u-fhelp', 'role': 'status' }, [ _('Signs in to the modem over SSH as root and asks for its model. The password is used once and never saved.') ]);
		const say = (t, bad) => { dom.content(msg, [ t ]); msg.style.color = bad ? 'var(--u-red)' : ''; };
		const go = () => {
			if (btn.disabled) return;
			if (!pw.value) return say(WHY.password, true);
			btn.disabled = true;
			say(_('Asking the modem…'));
			L.resolveDefault(callModemModel(n, pw.value), null).then((r) => {
				if (!r?.ok || r.id != this.modemWas) return say(WHY[r?.ok ? 'gone' : r?.error] || WHY.silent, true);
				pw.value = '';
				const el = [ ...f.node.querySelectorAll('input') ].find((i) => i.getAttribute('aria-label') == _('Modem Model'));
				el.value = r.model;
				f.changed();
				say(_('This modem is a %s. Apply Changes to keep it.').format(r.model));
			}).finally(() => { btn.disabled = false; });
		};
		btn.addEventListener('click', go);
		/* (typed here: no change of the connection) */
		[ 'input', 'change' ].forEach((t) => pw.addEventListener(t, (ev) => ev.stopPropagation()));
		pw.addEventListener('keydown', (ev) => { if (ev.key == 'Enter') { ev.preventDefault(); go(); } });
		return E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Read from Modem') ]),
			E('div', { 'class': 'u-fctl' }, [ E('div', { 'class': 'u-mmask' }, [ pw, btn ]), msg ]) ]);
	},

	setModemPass(v) {
		if (v == null || v === (uci.get('neophoenix', 'modem', 'qcmap_pass') || '')) return;
		if (!uci.get('neophoenix', 'modem')) uci.add('neophoenix', 'modem', 'modem');
		if (v) uci.set('neophoenix', 'modem', 'qcmap_pass', v); else uci.unset('neophoenix', 'modem', 'qcmap_pass');
	},

	setModem(n, v) {
		/* (the modem the field was opened for, if another one came since) */
		const C = 'neophoenix-labels', S = 'modem_names', w = this.modemWas;

		if (v == null || !w || (v = String(v).trim()) == this.modemModel(w)) return;
		if (!v) return uci.unset(C, S, w);
		if (!uci.get(C, S)) uci.add(C, 'labels', S);
		uci.set(C, S, w, v);
	},

	/*
	 * On or off, a connection's switch in its pane, under its name. Off keeps
	 * it with all its settings but unused (failover skips it); turned on
	 * again here, it stays listed meanwhile. A WAN (also USB tethering): the
	 * interface and its IPv6 half disabled. The repeater: travelmate off, as
	 * the Repeater page's Turn Off (a disabled interface alone left
	 * travelmate retrying and reloading the Wi-Fi). Any connection may be
	 * turned off, the Primary too (the next one in WAN Priority takes over),
	 * but never the last one that is still on: the router would have no
	 * Internet. Its switch is greyed out.
	 */
	isOff(s) {
		const n = s?.['.name'] || '';

		/* the repeater: turned off here and not up (the Repeater page may have turned it on again) */
		if (/^trm_/.test(n))
			return s.cortex_off == '1' && !this.live?.[n]?.up;
		return s?.cortex_off == '1' || s?.disabled == '1';
	},

	/* the connection n is the only one still on */
	lastOn(n) {
		const on = this.wans().concat(this.repeaters()).filter((x) => !this.isOff(x)).map((x) => x['.name']);

		return on.length == 1 && on[0] == n;
	},

	enabledField(f, n, s, after) {
		const on = !this.isOff(s);
		const last = on && this.lastOn(n);
		const fld = f.check('enabled', _('Enabled'), on, '', { toggle: true,
			help: last ? _('This is the only connection that is on: the router reaches the Internet through it, so it cannot be turned off. Turn another connection on first.') :
				_('Off: the connection keeps its settings but is not used, and failover skips it (the Primary: the next one in WAN Priority takes over).') });

		if (last) {
			const c = fld.ctl.querySelector('input');
			c.disabled = true;
			c.setAttribute('aria-disabled', 'true');
			fld.ctl.setAttribute('data-tip', _('The last connection that is on cannot be turned off.'));
		}
		f.node.insertBefore(fld.row, after?.row?.nextSibling || f.node.firstChild);
		return fld;
	},

	/* staged with the pane's other changes (the repeater: travelmate at once) */
	setEnabled(n, s, on) {
		if (on == null || on == !this.isOff(s))
			return;
		/* never the last one on, whatever the form sent */
		if (!on && this.lastOn(n))
			return;
		if (/^trm_/.test(n)) {
			set.put('network', n, 'cortex_off', on ? null : '1');
			return callRepEnable(!!on);
		}
		const c = wan.companion(n);
		for (const k of [ n ].concat(c?.ours ? [ c.s['.name'] ] : [])) {
			set.put('network', k, 'disabled', on ? null : '1');
			set.put('network', k, 'cortex_off', on ? null : '1');
		}
	},

	/* staged with the pane's other changes; the default name is not stored */
	setName(n, v) {
		const C = 'neophoenix-labels';
		const k = this.inetNum(n);

		v = String(v ?? '').trim();
		if (!v || (k && v == _('Internet %d').format(k)) || v == data.baseName(n)) {
			if (uci.get(C, 'wan', n) != null) uci.unset(C, 'wan', n);
			return;
		}
		if (!uci.get(C, 'wan'))
			uci.add(C, 'labels', 'wan');
		uci.set(C, 'wan', n, v);
	},

	/*
	 * The repeater's uplink (travelmate's trm_wwan) in the same side pane as
	 * a WAN: its Wi-Fi network is picked on the Repeater page, the rest is
	 * here: DHCP or a static address, its DNS servers (a hotel's broken DNS
	 * can be replaced), and under Manual the speed limits (Smart Queues),
	 * MTU and the DHCP hostname. No Dynamic DNS or SSL certificates: a
	 * repeated network's own router never lets connections in. Its IPv6
	 * half ("<n>6", trm_wwan6 on "@<n>") is set as on a WAN: Disabled, SLAAC,
	 * DHCPv6, Static or Passthrough, with its own DNS servers.
	 */
	editRepeater(s) {
		const n = s['.name'];
		const dev = this.live[n]?.l3_device || this.live[n]?.device || '';
		const r = wan.read(s);
		const x = wanform.extras(dev ? { proto: 'dhcp', device: dev } : null, n);
		const ssid = this.repeaterSsid(n);
		const stat = (v) => v.proto == 'static';
		const man = (v) => v.advmode == 'manual';
		const ip4 = (req) => (v) => !v && !req ? null : set.IP4.test(v) ? null : _('Enter an IPv4 address.');
		const comp = wan.companion(n);
		const vd = wanform.valid;
		const v6 = (...m) => (v) => m.indexOf(v.v6mode) >= 0;
		const custom = !!(r.mtu || r.hostname || x.sqm);
		const f = new set.Form();

		this.enabledField(f, n, s, this.nameField(f, n));
		f.text(_('WiFi Network'), E('span', {}, [ ssid || _('Not connected'), ' · ',
			E('a', { 'href': L.url('admin/settings/repeater') }, [ _('Change on the Repeater page') ]) ]));

		f.head(_('IPv4 Configuration'));
		f.radios('proto', _('Connection'), r.proto == 'static' ? 'static' : 'dhcp', [ [ 'dhcp', 'DHCP' ], [ 'static', _('Static') ] ], {
			help: _('Static is for a network that gives no address by itself. It applies to every Wi-Fi network the repeater joins.') });
		f.input('address', _('IP Address'), r.address, { show: stat, validate: (v) => set.vIp(v, true) });
		f.input('netmask', _('Subnet Mask'), r.netmask, { show: stat, placeholder: '255.255.255.0',
			validate: (v) => set.IP4.test(v) && set.mask2bits(v) > 0 && set.bits2mask(set.mask2bits(v)) === v ? null : _('Enter a valid subnet mask, such as 255.255.255.0.') });
		f.input('gateway', _('Gateway'), r.gateway, { show: stat, validate: (v) => set.vIp(v, true) });
		f.check('dns4auto', '', r.proto != 'static' && r.dns4auto, _('Auto DNS Server'), { show: (v) => !stat(v),
			help: _('Turn off to use your own DNS servers when the network’s own fail to resolve names.') });
		f.input('dns1', _('Primary Server'), r.dns1, { show: (v) => stat(v) || !v.dns4auto, placeholder: '1.1.1.1', validate: ip4(true) });
		f.input('dns2', _('Secondary Server'), r.dns2, { show: (v) => stat(v) || !v.dns4auto, placeholder: '8.8.8.8', validate: ip4(false) });

		f.head(_('IPv6 Configuration'));
		f.radios('v6mode', _('Connection'), r.v6mode, [ [ 'off', _('Disabled') ], [ 'slaac', 'SLAAC' ], [ 'dhcpv6', 'DHCPv6' ], [ 'static', _('Static') ], [ 'passthrough', _('Passthrough') ] ], {
			help: _('DHCPv6 works with most networks. Passthrough: devices get their addresses straight from the Wi-Fi network. Try it if DHCPv6 gives your devices no IPv6; not every router or device works with it.'),
			validate: (v) => v != 'off' && comp && !comp.ours ? _('Another interface already uses this connection’s IPv6 companion name.') : null });
		set.ip6Check(f, (v) => v.v6mode != 'off');
		f.check('pdauto', _('Prefix Delegation Size'), r.pdauto, _('Auto'), { show: v6('dhcpv6') });
		f.input('pdsize', '', r.pdsize, { show: (v) => v6('dhcpv6')(v) && !v.pdauto, placeholder: '56',
			validate: (v) => /^\d+$/.test(v) && +v >= 48 && +v <= 64 ? null : _('Enter a number from %d to %d.').format(48, 64) })
			.ctl.setAttribute('aria-label', _('Prefix Delegation Size'));
		f.check('dns6auto', '', r.dns6auto, _('Auto DNS Server'), { show: v6('slaac', 'dhcpv6', 'passthrough') });
		f.input('ip6addr', _('IPv6 Address'), r.ip6addr, { show: v6('static'), placeholder: '2001:db8::2/64',
			validate: (v) => vd.words(v).length && vd.words(v).every(vd.ip6net) ? null : _('Enter an IPv6 address with prefix length, such as 2001:db8::2/64.') });
		f.input('ip6gw', _('Gateway'), r.ip6gw, { show: v6('static'), placeholder: '2001:db8::1', validate: (v) => !v || vd.ip6(v) ? null : _('Enter a valid IPv6 address.') });
		f.input('ip6prefix', _('Routed Prefix'), r.ip6prefix, { show: v6('static'), placeholder: '2001:db8:1::/48',
			validate: (v) => vd.words(v).every(vd.ip6net) ? null : _('Enter an IPv6 prefix, such as 2001:db8:1::/48.') });
		const dns6 = (v) => v6('static')(v) || v6('slaac', 'dhcpv6', 'passthrough')(v) && !v.dns6auto;
		f.input('dns6a', _('Primary Server'), r.dns6a, { show: dns6, placeholder: '2606:4700:4700::1111', validate: vd.vIp6s(false),
			help: _('Empty: no IPv6 DNS servers, only the IPv4 ones.') });
		f.input('dns6b', _('Secondary Server'), r.dns6b, { show: dns6, placeholder: '2001:4860:4860::8888', validate: vd.vIp6s(false) });

		f.radios('advmode', _('Advanced'), custom ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ],
			{ help: _('Auto uses the defaults: switching back to Auto clears the settings below.') });
		if (wanform.have.sqm && dev) {
			f.check('sqm', _('Smart Queues'), x.sqm, _('Keep latency low when the line is busy'), { show: man,
				help: _('Set the rates to about 90% of the speeds measured through the repeater.') });
			f.input('sqmdown', _('Download (Mbit/s)'), x.sqmdown, { show: (v) => man(v) && v.sqm, placeholder: '100',
				validate: (v) => /^\d+(\.\d+)?$/.test(v) && +v > 0 ? null : _('Enter a rate in Mbit/s.') });
			f.input('sqmup', _('Upload (Mbit/s)'), x.sqmup, { show: (v) => man(v) && v.sqm, placeholder: '20',
				validate: (v) => /^\d+(\.\d+)?$/.test(v) && +v > 0 ? null : _('Enter a rate in Mbit/s.') });
		}
		f.input('mtu', _('MTU'), r.mtu, { show: man, placeholder: '1500',
			validate: (v) => !v || (/^\d+$/.test(v) && +v >= 576 && +v <= 2304) ? null : _('Enter 576-2304.') });
		f.input('hostname', _('Hostname'), r.hostname, { show: (v) => man(v) && !stat(v), placeholder: uci.sections('system', 'system')[0]?.hostname || '',
			help: _('The name sent to the network. Empty: this router\'s name; * sends none.'),
			validate: (v) => !v || /^(\*|[A-Za-z0-9][A-Za-z0-9.-]{0,62})$/.test(v) ? null : _('Use letters, digits, dots and hyphens.') });

		cui.drawer(this.inetName(n), (close) => set.editor({
			form: f,
			back: close,
			saved: () => { close(); this.list(); },
			applied: () => this.applied(),
			save: (v) => {
				this.setName(n, v.inetname);
				const put = (o, val) => set.put('network', n, o, val);
				const auto = v.advmode != 'manual';
				const st = v.proto == 'static';
				const own = st || !v.dns4auto;

				put('proto', v.proto);
				put('ipaddr', st ? v.address : null);
				put('netmask', st ? v.netmask : null);
				put('gateway', st ? v.gateway : null);
				put('dns', own ? [ v.dns1, ...String(v.dns2 || '').split(/[\s,]+/) ].filter(Boolean) : null);
				put('peerdns', own && !st ? '0' : null);
				put('mtu', auto ? null : v.mtu);
				put('hostname', auto || st ? null : v.hostname);
				this.saveRepeater6(n, v, r, comp);
				if (dev)
					wanform.saveExtras(n, Object.assign({}, v, { proto: 'dhcp', sqm: auto ? false : v.sqm, upnp: undefined }), x, dev);
				return this.setEnabled(n, s, v.enabled);
			}
		}));
	},

	/* the repeater's IPv6 half "<n>6" on "@<n>": DHCPv6 (SLAAC: no address
	   or prefix asked) or static, gone when Disabled; Passthrough relays it */
	saveRepeater6(n, v, was, comp) {
		const six = `${n}6`;
		const cs = comp?.ours ? comp.s : null;
		const mode = v.v6mode;
		const want = mode == 'off' ? null : mode == 'static' ? 'static' : 'dhcpv6';
		const put = (k, x) => set.put('network', six, k, x);
		const list = (x) => String(x || '').split(/[\s,]+/).filter(Boolean);
		const one = (l) => l.length == 1 ? l[0] : l;

		if (comp && !comp.ours)
			return;
		/* the LAN's relay changes only when this one turns Passthrough on or off */
		if ((mode == 'passthrough') != (was.v6mode == 'passthrough'))
			wan.relay6(six, mode == 'passthrough');
		if (!want) {
			if (cs) wan.drop(six);
			return;
		}
		if (!cs) {
			const z = wan.wanZone();

			uci.add('network', 'interface', six);
			if (z && L.toArray(z.network).indexOf(six) < 0) set.put('firewall', z['.name'], 'network', L.toArray(z.network).concat([ six ]));
		}
		put('proto', want);
		put('device', `@${n}`);
		put('cortex_v6pass', mode == 'passthrough' ? '1' : null);
		(want == 'static' ? [ 'reqaddress', 'reqprefix', 'sendopts', 'peerdns' ] : [ 'ip6addr', 'ip6gw', 'ip6prefix' ]).forEach((k) => put(k, null));
		if (want == 'dhcpv6') {
			put('reqaddress', mode == 'slaac' ? 'none' : null);
			put('reqprefix', mode == 'slaac' ? 'no' : v.pdauto ? null : String(v.pdsize));
		}
		else {
			put('ip6addr', one(list(v.ip6addr)));
			put('ip6gw', v.ip6gw || null);
			put('ip6prefix', one(list(v.ip6prefix)));
		}
		const man6 = want == 'static' || !v.dns6auto;
		if (want != 'static') put('peerdns', man6 ? '0' : null);
		put('dns', man6 ? [ v.dns6a, ...list(v.dns6b) ].filter(Boolean) : null);
	},

	remove(n) {
		wanform.removeExtras(n);
		return wan.remove(n, this.ports);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
