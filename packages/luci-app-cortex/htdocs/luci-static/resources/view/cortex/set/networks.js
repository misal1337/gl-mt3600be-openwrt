'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.set as set';
'require cortex.data as data';
'require cortex.vlan as vlan';
'require cortex.vlanui as vui';
'require cortex.ui as cui';
'require cortex.vpnlogos as vpnlogos';
'require cortex.zerotier as zerotier';
'require cortex.wg as wg';

/*
 * Settings > Networks: the local networks (static interfaces outside the
 * WAN zone) with their DHCP server, IPv6, VLAN ID (a bridge VLAN on the LAN
 * bridge, cortex/vlan.js) and, for new networks, an isolated firewall zone
 * or an existing one. Edits are staged as UCI changes.
 * Licensed to the public under the Apache License 2.0.
 */

const WAN_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|wireguard|openvpn|l2tp|pptp|6in4|6to4|6rd|dslite|map|gre|vxlan)$/;

const DOPT = { 6: 'dns-server', 43: 'vendor-encap', 44: 'netbios-ns', 66: 'tftp-server', 67: 'bootfile-name' };
const dopt = (n) => new RegExp(`^(${n}|option:${DOPT[n]}),`);
/* the first value of DHCP option n in a dhcp section, its arguments joined with j */
const optOf = (d, n, j) => L.toArray(d?.dhcp_option).filter((o) => dopt(n).test(o)).map((o) => o.split(',').slice(1).join(j || ','))[0] || '';

/* AmneziaWG tunnels without a name of their own: the country they exit in */
let exits = {};

const label = (n) => set.netLabel(n, exits);

/* addresses of every device: netifd does not know the ones tailscaled sets */
const callDevices = rpc.declare({ object: 'luci-rpc', method: 'getNetworkDevices', expect: { '': {} } });

const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
const callLights = rpc.declare({ object: 'cortex.extra', method: 'vpn_lights' });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

/* the address ranges Tailscale gives every tailnet */
const TAILNET4 = '100.64.0.0/10', TAILNET6 = 'fd7a:115c:a1e0::/48';

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'dhcp', 'firewall', 'system' ]), set.ifaces(), set.leases(), L.resolveDefault(callDevices(), {}), L.resolveDefault(callVpn(), null), L.resolveDefault(callLights(), null), zerotier.status().then((s) => { zerotier.s = s; }),
			L.resolveDefault(callIsp(), null).then((r) => { this.isp = r; }), data.labels(), L.resolveDefault(uci.load('neophoenix'), null) ]);
	},

	/* the Internet connections a network can take its IPv6 from, by provider:
	   [ [ value, label ] ], the Primary first (neophoenix-nat6 reads the value) */
	v6Sources(cur) {
		const name = (n) => { const i = set.ispOf(this.isp, n)?.name, c = data.connName(n); return i && i != c ? `${i} (${c})` : c; };
		const order = set.wanOrder().filter((n) => !/^onu_/.test(n));
		const first = order.filter((n) => this.live[n]?.up)[0];
		const list = order.map((n) => {
			const six = [ `${n}6`, `${n}_6` ].filter((x) => this.live[x] || uci.get('network', x))[0] || n;
			const p = (this.live[six]?.['ipv6-prefix'] || [])[0];

			return [ six, p ? `${name(n)} · ${p.address}/${p.mask}` : name(n) ];
		});

		if (cur && !list.some((x) => x[0] == cur))
			list.push([ cur, data.connName(cur) ]);

		return [ [ '', first ? _('Primary (now %s)').format(set.ispOf(this.isp, first)?.name || data.connName(first)) : _('Primary') ] ].concat(list);
	},

	/* uplinks with a delegated prefix: [ { name, label, prefix, len } ] (netifd's
	   ipv6-prefix, as ip6class names it: the interface, or its _6 companion) */
	pdSources() {
		return Object.values(this.live).filter((i) => (i['ipv6-prefix'] || []).length).map((i) => {
			const p = i['ipv6-prefix'][0];

			return { name: i.interface, label: `${data.connName(i.interface)} (${p.address}/${p.mask})`, prefix: p.address, len: p.mask };
		});
	},

	render([ , , ifaces, leases, devs, vpn, lights ]) {
		/* tunnels that are up but whose server does not answer: red, as on the VPN page */
		this.dead = lights?.dead || [];
		exits = vpn?.names || {};
		this.devs = devs || {};
		this.live = {};
		ifaces.forEach((i) => this.live[i.interface] = i);
		/* (for the free subnet of a new network) */
		wg.live = ifaces;
		wg.zt = zerotier.s?.live?.address ? `${String(zerotier.s.live.address).split('/')[0]}/${String(zerotier.s.live.address).split('/')[1] || 24}` : null;
		this.leases = leases.dhcp_leases || [];
		this.root = E('div', { 'class': 'u-set' });
		const hash = location.hash;
		this.list();
		if (hash == '#new') this.edit(null);
		/* #edit=<network>: its pane (from Overview) */
		const ed = uci.get('network', /^#edit=([\w.-]+)$/.exec(hash)?.[1] || '-');
		if (ed && set.lans().some((s) => s['.name'] == ed['.name'])) this.edit(ed);

		return this.root;
	},

	zoneOf(n) {
		return uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0)[0];
	},

	/* local networks: not loopback, not WAN-type, not in the wan zone */
	nets() {
		return uci.sections('network', 'interface').filter((s) => s['.name'] != 'loopback' && !WAN_PROTO.test(s.proto || '') && this.zoneOf(s['.name'])?.name != 'wan');
	},

	state(s) {
		if (s == zerotier.NET) return zerotier.netCell('state');
		const n = s['.name'], el = set.status(this.live[n]?.up, label(n));

		/* (a VPN server waits for its clients: no fault) */
		if (s.disabled != '1' && !s.listen_port && this.dead.indexOf(n) >= 0) el.querySelector('.u-dot').className = 'u-dot bad';
		return el;
	},

	/* the list: the local networks, then every VPN tunnel (WireGuard, Proton
	   VPN, NordVPN, PIA and OpenVPN are not local networks to the editor's checks) */
	listed() {
		const l = this.nets();

		return zerotier.withNet(l.concat(uci.sections('network', 'interface').filter((s) => /^(wireguard|openvpn)$/.test(s.proto || '') && l.indexOf(s) < 0)), l.length);
	},

	/* the network whose subnet holds this browser's address (cx-remote), else the page's host */
	sessNet() {
		const ip = String(vui.remote() || '').replace(/^::ffff:/i, '');
		const find = (a) => this.nets().filter((s) => {
			const sb = this.sub(s), x = set.ip2n(a);

			return sb && x != null && ((x & ((0xffffffff << (32 - sb.bits)) >>> 0)) >>> 0) == sb.net;
		})[0]?.['.name'];

		return find(ip) || find(location.hostname) || null;
	},

	dhcpOf(n) {
		return uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == n)[0];
	},

	/* the bridge device section a network sits on directly (br-lan for lan), else null */
	bridgeOf(s) {
		return s?.device ? uci.sections('network', 'device').filter((d) => d.type == 'bridge' && d.name == s.device)[0] || null : null;
	},

	/* { net, bits, ip } of a network */
	sub(s) {
		const c = set.cidr(s);
		const m = c && /^([\d.]+)\/(\d+)$/.exec(c);

		if (!m) return null;

		const bits = +m[2], ip = set.ip2n(m[1]);
		const net = bits ? (ip & ((0xffffffff << (32 - bits)) >>> 0)) >>> 0 : 0;

		return { ip: m[1], bits, net, cidr: `${set.n2ip(net)}/${bits}` };
	},

	/* a Tailscale network: the tailnet's range, with this router's own
	   address in it as the tip (tailscaled sets it, so it comes from the
	   device, not from netifd) */
	tail(s, fam) {
		if (s == zerotier.NET) return zerotier.netCell(fam == 4 ? 'v4' : 'v6');
		const dev = this.live[s['.name']]?.l3_device || this.live[s['.name']]?.device || s.device;

		/* a WireGuard / AmneziaWG / OpenVPN tunnel: its own address on the
		   tunnel (option addresses, not ipaddr; OpenVPN's from its server),
		   live from netifd, else as set */
		if (/^(wireguard|amneziawg|openvpn)$/.test(s.proto || '')) return set.tunnelAddr(s, this.live[s['.name']], fam);
		if (!/^tailscale/.test(dev || '')) return null;
		const a = ((this.devs[dev] || {})[fam == 4 ? 'ipaddrs' : 'ip6addrs'] || []).map((x) => x.address).filter((x) => !/^fe80:/i.test(x))[0];

		return E('span', { 'data-tip': a ? _('This router: %s').format(a) : null }, [ fam == 4 ? TAILNET4 : TAILNET6 ]);
	},

	/* a VPN tunnel (WireGuard, AmneziaWG) or Tailscale: no subnet, VLAN or
	   DHCP of its own; its row opens the VPN page, not the network editor */
	isTunnel(s) {
		if (s == zerotier.NET) return true;
		const dev = this.live[s['.name']]?.l3_device || this.live[s['.name']]?.device || s.device;

		return /^(wireguard|amneziawg|openvpn)$/.test(s.proto || '') || /^tailscale/.test(dev || '');
	},

	/* where a tunnel's own settings are: Tailscale's page, the VPN page's
	   AmneziaWG tab, or the WireGuard tab that lists it (server, client or
	   site-to-site: the VPN page works that out from #wg=) */
	tunnelUrl(s) {
		if (s == zerotier.NET) return L.url('admin/settings/vpn') + '#zerotier';
		if (s.proto == 'amneziawg') return L.url('admin/settings/vpn') + '#amnezia';
		if (s.proto == 'openvpn') return L.url('admin/settings/vpn') + '#openvpn';
		if (s.proto == 'wireguard') return L.url('admin/settings/vpn') + `#wg=${encodeURIComponent(s['.name'])}`;

		return L.url('admin/services/tailscale');
	},

	pool(s, d) {
		const sb = this.sub(s);

		if (!sb || !d || d.ignore == '1') return null;

		const start = sb.net + (+d.start || 100);
		const size = +d.limit || 150;
		const used = this.leases.filter((l) => { const n = set.ip2n(l.ipaddr); return n >= start && n < start + size; }).length;

		return { start, size, used };
	},

	list() {
		history.replaceState(null, '', location.pathname);
		const host = data.hostLabel(uci.get('system', '@system[0]', 'hostname')) || _('This router');
		const vm = this.vm = vlan.model(vui.io);
		const vids = vm ? vm.nets.filter((n) => !n.def).length : 0;

		dom.content(this.root, [
			set.box(null, null, set.table([
				[ _('Name'), (s) => E('span', { 'class': 'u-nw-name' }, [ vpnlogos.netIcon(s['.name'], zerotier.NET['.name']), this.state(s) ]), 'u-nwc-n' ],
				/* UniFi shows the VLAN ID column once a second VLAN exists */
				vids ? [ _('VLAN ID'), (s) => { const v = vm.vidOfNet(s['.name']); return v != null ? E('span', { 'class': 'u-vid' }, [ String(v) ]) : null; }, 'u-nwc-v' ] : null,
				[ _('Router'), () => host, 'u-nwc-r' ],
				[ _('Subnet'), (s) => this.sub(s)?.cidr || this.tail(s, 4), 'u-nwc-s' ],
				[ _('IPv6 Subnet'), (s) => { const p = (this.live[s['.name']]?.['ipv6-prefix-assignment'] || [])[0]; return p ? `${p.address}/${p.mask}` : this.tail(s, 6); }, 'u-nwc-6' ],
				[ _('DHCP'), (s) => { const d = this.dhcpOf(s['.name']); return d && d.ignore != '1' ? _('Server') : _('None'); }, 'u-nwc-d' ],
				[ _('IP Leases'), (s) => { const p = this.pool(s, this.dhcpOf(s['.name'])); return p ? `${p.used} / ${p.size}` : null; }, 'u-nwc-l' ],
				[ _('Available'), (s) => { const p = this.pool(s, this.dhcpOf(s['.name'])); return p ? String(p.size - p.used) : null; }, 'u-nwc-a' ]
			].filter(Boolean), this.listed(), (s) => this.isTunnel(s) ? location.assign(this.tunnelUrl(s)) : this.edit(s), _('No local networks.')), [ [ _('Create New'), () => this.edit(null) ], [ _('Manage'), L.url('admin/network/network') ] ]),
			vm && !vm.filtering && vids ? set.info(_('VLAN filtering is off on the LAN bridge, so every port carries every VLAN. The first change in a port profile turns it on.')) : '',
			this.globals(),
			set.links([
				vm ? [ _('Manage port VLAN assignments'), L.url('admin/ports') ] : null,
				[ _('Interfaces (LuCI)'), L.url('admin/network/network') ],
				[ _('DHCP and DNS (LuCI)'), L.url('admin/network/dhcp') ],
				[ _('Routing (LuCI)'), L.url('admin/network/routes') ]
			])
		]);
	},

	/*
	 * NW02: the page-wide switch settings under the list. Spanning Tree is
	 * the LAN bridge's stp option (the Linux bridge does STP; RSTP needs
	 * mstpd, not installed), applied at once. Jumbo frames and port
	 * profiles are left out for now (v1.0), like UniFi's rows this router
	 * has no service for (security posture, mDNS proxy, IGMP snooping,
	 * RADIUS, rogue DHCP detection, 802.1X).
	 */
	globals() {
		const br = uci.sections('network', 'device').filter((d) => d.type == 'bridge' && d.name == 'br-lan')[0];
		if (!br) return '';
		const row = (label, ctl) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, [ ctl ]) ]);
		const msg = E('span', { 'class': 'u-ebar-msg' });
		const pick = (on) => {
			set.put('network', br['.name'], 'stp', on ? '1' : null);
			set.saveNow(msg);
		};
		const cur = uci.get('network', br['.name'], 'stp') == '1';
		const radios = E('div', { 'class': 'u-fradios' }, [ [ true, _('STP') ], [ false, _('Disabled') ] ].map(([ v, t ]) =>
			E('label', { 'class': 'u-fcheck' }, [
				E('input', { 'type': 'radio', 'name': 'nw-stp', 'checked': v == cur ? '' : null, 'change': () => pick(v) }), E('span', {}, [ t ]) ])));

		return E('div', { 'class': 'u-form u-nw-glob' }, [
			E('div', { 'class': 'u-fhead' }, [ _('Global Switch Settings') ]),
			row(_('Spanning Tree Protocol'), E('div', {}, [ radios, msg ]))
		]);
	},

	edit(s) {
		const n = s ? s['.name'] : null;
		const d = n ? this.dhcpOf(n) : null;
		const sb = s ? this.sub(s) : null;
		const f = new set.Form();
		const taken = uci.sections('network', 'interface').map((x) => x['.name']);
		const dns = optOf(d, 6, ' ');
		const o43 = optOf(d, 43), wins = optOf(d, 44, ' '), bsrv = optOf(d, 66), bfile = optOf(d, 67);
		const zones = uci.sections('firewall', 'zone').map((z) => [ z.name, z.name ]);
		const vm = vlan.model(vui.io);
		const net = vm?.nets.filter((x) => x.name == n)[0];
		const vidNow = net && !net.def ? net.vid : null;
		const sess = this.sessNet();
		const used = vm ? vm.managed.concat(vm.unmanaged).filter((x) => x != vidNow) : [];
		const allow = vm ? vm.bridge.ports.filter((p) => vm.ports[p].mode == 'all').map((p) => data.portLabel(p)) : [];
		const vVlan = (v, all) => {
			if (!v) return null;
			if (!/^\d+$/.test(v) || +v < 1 || +v > 4094) return _('Enter 2-4094.');
			if (+v == (vm?.defVid ?? 1)) return _('VLAN %d is the Default network.').format(+v);
			if (used.indexOf(+v) >= 0) return vm.netOf(+v) ? _('VLAN %d is used by %s.').format(+v, label(vm.netOf(+v).name)) : _('VLAN %d is already set up on the LAN bridge.').format(+v);
			if (n && n == sess && String(v) != String(vidNow ?? '') && !all.override) return _('This browser reaches the router through this network; changing its VLAN would cut this page off.');

			return null;
		};
		const inSub = (v, all) => {
			const c = /^([\d.]+)\/(\d+)$/.exec(all.cidr || ''), x = set.ip2n(v);

			if (!v) return null;	/* empty = auto (.100, 150 addresses), as save() writes it */
			if (!c || x == null) return _('Enter a valid IPv4 address.');

			const m = (0xffffffff << (32 - +c[2])) >>> 0;

			return ((x & m) >>> 0) == ((set.ip2n(c[1]) & m) >>> 0) ? null : _('The address must be inside %s.').format(all.cidr);
		};
		const srv = (v) => v.dhcp == 'server';
		/* an existing DHCP option left as it is always passes, so an untouched network saves unchanged */
		const same = (init, fn) => (v, all) => init && v == init ? null : fn(v, all);
		const ips = (v) => v.split(/[\s,]+/).filter(Boolean).length && v.split(/[\s,]+/).filter(Boolean).every((x) => set.IP4.test(x)) ? null : _('Enter one or more IPv4 addresses.');
		const startIp = sb && d ? set.n2ip(sb.net + (+d.start || 100)) : '';
		const endIp = sb && d ? set.n2ip(sb.net + (+d.start || 100) + (+d.limit || 150) - 1) : '';

		/* NW03: the 10.6 editor groups. Identity (Name, Router, Zone), IPv4
		   (address/subnet with the computed summary, VLAN ID, isolation),
		   DHCP, IPv6, then Advanced. Field keys and save() are unchanged. */
		if (n)
			f.text(_('Name'), label(n));
		else
			f.input('name', _('Name'), '', { placeholder: 'guest', validate: (v) => set.vName(v) || (taken.indexOf(v) >= 0 ? _('This name is already used.') : null) });

		f.text(_('Router'), data.hostLabel(uci.get('system', '@system[0]', 'hostname')) || _('This router'));

		if (!n) {
			f.radios('fw', _('Zone'), 'isolate', [ [ 'isolate', _('Isolated (own zone)') ], [ 'zone', _('Existing zone') ] ], {
				helpPopover: true, help: _('Isolated: its own zone (net_<VLAN ID>) that reaches the Internet but not your other networks; the router answers only DHCP and DNS. Fine-tune it in the Policy Engine.') });
			f.select('zone', '', 'lan', zones, { show: (v) => v.fw == 'zone', help: _('"lan" can reach the Internet and the other local networks.') });
		}
		else {
			f.text(_('Zone'), this.zoneOf(n)?.name || '-');
		}

		f.head(_('IPv4'));
		f.input('cidr', _('Gateway IP/Subnet'), sb ? `${sb.ip}/${sb.bits}` : n ? '' : wg.freeNet(), { placeholder: '192.168.10.1/24', validate: (v) => set.vCidr(v),
			helpPopover: true, help: _('The address of this router on the network, with the subnet size.') });

		/* the 10.6 summary under the address: computed from the field, read-only */
		const summary = E('div', { 'class': 'u-ipsum' });
		const drawSummary = () => {
			const m = /^([\d.]+)\/(\d+)$/.exec(f.values().cidr || '');
			const ip = m && set.ip2n(m[1]);

			if (ip == null || !m || +m[2] > 30 || +m[2] < 8) {
				dom.content(summary, '');
				return;
			}

			const bits = +m[2], mask = (0xffffffff << (32 - bits)) >>> 0, net = (ip & mask) >>> 0, bc = (net | (~mask >>> 0)) >>> 0;
			const v = f.values();
			const a = set.ip2n(v.start) ?? net + 100, b = set.ip2n(v.end) ?? net + 249;

			dom.content(summary, [
				[ _('Gateway IP'), m[1] ], [ _('Broadcast IP'), set.n2ip(bc) ], [ _('Usable IPs'), String(bc - net - 1) ],
				[ _('IP Range'), `${set.n2ip(net + 1)} - ${set.n2ip(bc - 1)}` ], [ _('Subnet Mask'), set.bits2mask(bits) ],
				v.dhcp == 'server' ? [ _('DHCP Pool Size'), String(Math.max(0, b - a + 1)) ] : null,
				v.dhcp == 'server' ? [ _('DHCP Range'), `${set.n2ip(a)} - ${set.n2ip(b)}` ] : null
			].filter(Boolean).map(([ k, x ]) => E('div', {}, [ E('span', {}, [ k ]), E('span', {}, [ x ]) ])));
		};
		f.text('', summary);
		f.node.addEventListener('cortex-form-change', drawSummary);
		f.node.addEventListener('input', drawSummary);

		const vlanHelp = !vm ? _('Device br-lan.ID. Leave empty for a WiFi-only network.') : allow.length
			? _('Carried tagged on the ports set to Allow All (%s); change them on the Ports page. Leave empty for a WiFi-only network.').format(allow.join(', '))
			: _('No port is set to Allow All; set ports to it on the Ports page. Leave empty for a WiFi-only network.');

		if (!n || vidNow != null || (vm && !s.device)) {
			const fv = f.input('vlan', _('VLAN ID'), vidNow != null ? String(vidNow) : '', { type: 'number', placeholder: _('none'), validate: vVlan, help: vlanHelp });
			/* a number input reads '' for text it cannot parse; that is an error, not "no VLAN" */
			fv.get = () => fv.ctl.validity.badInput ? '?' : fv.ctl.value.trim();
			f.check('override', '', false, _('I have another way in; change it anyway'), { show: (v) => n && n == sess && String(v.vlan) != String(vidNow ?? '') });
		}
		else if (net?.def) {
			f.text(_('VLAN ID'), E('span', { 'class': 'u-vid' }, [ `${net.vid} (${_('Default, untagged')})` ]));
		}

		if (!n)
			f.check('inet', '', true, _('Allow Internet Access'), { show: (v) => v.fw == 'isolate' });

		f.radios('dhcp', _('DHCP Mode'), d && d.ignore != '1' ? 'server' : (n ? 'none' : 'server'), [ [ 'none', _('None') ], [ 'server', _('DHCP Server') ], [ 'relay', _('DHCP Relay'), true ] ], {
			helpPopover: true, help: _('DHCP Relay needs the relayd package, which this firmware does not include.') });
		f.input('start', _('DHCP Range Start'), startIp, { show: (v) => v.dhcp == 'server', validate: inSub, placeholder: _('auto') });
		f.input('end', _('DHCP Range Stop'), endIp, { show: (v) => v.dhcp == 'server', placeholder: _('auto'),
			validate: (v, all) => inSub(v, all) || (set.ip2n(v) < set.ip2n(all.start) ? _('The range ends before it starts.') : null) });
		f.radios('dnsmode', _('DNS Server'), dns ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ], { show: (v) => v.dhcp == 'server' });
		f.input('dns', '', dns, { show: (v) => v.dhcp == 'server' && v.dnsmode == 'manual', placeholder: '1.1.1.1 8.8.8.8',
			validate: same(dns, ips) });
		f.input('lease', _('Lease Time'), d?.leasetime || '12h', { show: (v) => v.dhcp == 'server',
			validate: (v) => /^(\d+[smhdw]?|infinite)$/.test(v) ? null : _('E.g. 12h, 30m, 7d or infinite.') });

		f.head(_('IPv6'));
		const v6cur = s?.cortex_ip6share == '1' ? 'share' : s?.ip6assign ? 'pd' : 'off';
		f.radios('v6', _('Interface Type'), v6cur, [ [ 'off', _('None') ], [ 'pd', _('Prefix Delegation') ] ].concat(n == 'lan' ? [] : [ [ 'share', _('Share LAN /64') ] ]).concat([ [ 'static', _('Static'), true ] ]), {
			helpPopover: true, help: _('Prefix Delegation gives the devices IPv6 through an Internet connection: addresses from its prefix when it delegates one, otherwise private ones that leave as the router\'s own address, as with IPv4. Share LAN /64 gives the network addresses from the LAN\'s prefix when the ISP delegates a single /64: the router answers neighbour discovery for the hosts on each side (NDP proxy). With IPv6 Passthrough on the LAN, Share LAN /64 relays the upstream IPv6 to this network too.') });
		f.select('v6size', _('IPv6 Prefix Size'), s?.ip6assign || '64', [ 64, 63, 62, 60, 56 ].map((x) => [ String(x), `/${x}` ]), { show: (v) => v.v6 == 'pd' });

		/* UniFi: Prefix Delegation Interface + Prefix Delegation ID */
		const pds = this.pdSources();
		const v6via = L.toArray(s?.ip6class).filter((x) => x != 'local')[0] || '';
		f.select('v6class', _('Prefix Delegation Interface'), v6via, this.v6Sources(v6via), {
			show: (v) => v.v6 == 'pd', helpPopover: true,
			help: _('The Internet connection this network uses for IPv6. Primary: the one that carries IPv4 too, also after a failover. With another one chosen, IPv6 always leaves by it; while it is down the devices use IPv4.') });
		f.check('v6hintauto', _('Prefix Delegation ID'), !s?.ip6hint, _('Auto'), { show: (v) => v.v6 == 'pd' });
		f.input('v6hint', '', s?.ip6hint || '', { show: (v) => v.v6 == 'pd' && !v.v6hintauto, placeholder: '1',
			help: (() => { const big = pds.filter((x) => x.len).sort((a, b) => a.len - b.len)[0];
				return big ? _('Which /%s of the delegated %s this network gets, in hex (0 to %s).').format('64', `${big.prefix}/${big.len}`, (2 ** Math.max(0, 64 - big.len) - 1).toString(16))
					: _('Which part of the delegated prefix this network gets, in hex. A /64 delegation has only one: 0.'); })(),
			validate: (v, all) => {
				if (all.v6hintauto || all.v6 != 'pd') return null;
				if (!/^[0-9a-fA-F]{1,4}$/.test(v)) return _('Enter a hex number, e.g. 1 or a0.');
				const big = pds.filter((x) => !all.v6class || x.name == all.v6class).map((x) => x.len).filter(Boolean).sort((a, b) => a - b)[0];
				const room = big ? 2 ** Math.max(0, +all.v6size - big) : null;
				if (room != null && parseInt(v, 16) >= room) return _('The delegated /%d has room for %d networks of /%s: enter 0 to %s.').format(big, room, all.v6size, (room - 1).toString(16));
				const dup = uci.sections('network', 'interface').filter((x) => x['.name'] != n && x.ip6assign && x.ip6hint && parseInt(x.ip6hint, 16) == parseInt(v, 16) &&
					(!all.v6class || !x.ip6class || L.toArray(x.ip6class)[0] == all.v6class))[0];
				return dup ? _('The network %s already uses this ID.').format(dup['.name'].toUpperCase()) : null;
			} });
		f.check('ra', _('Router Advertisement'), !d || d.ra == 'server', _('SLAAC'), { show: (v) => v.v6 == 'pd',
			helpPopover: true, help: _('Advertise the prefix so clients can configure their own IPv6 addresses.') });
		f.check('dhcpv6', _('DHCPv6 Server'), d?.dhcpv6 == 'server', null, { show: (v) => v.v6 == 'pd',
			helpPopover: true, help: _('Offer IPv6 addressing and other settings to clients that request DHCPv6.') });

		if (n) set.ip6Check(f, (v) => v.v6 == 'pd' || v.v6 == 'share');

		f.fold();

		/* NW04: the 10.6 DHCP service options, as dnsmasq DHCP options of this network */
		f.text('', E('label', { 'class': 'u-fcheck u-fdis' }, [ E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', {}, [ _('DHCP Guarding') ]) ]), { adv: true, show: srv,
			help: _('Not available: traffic between the LAN ports is switched in hardware, so the router cannot block DHCP offers from other devices.') });
		f.check('o43on', '', !!o43, _('Option 43'), { adv: true, show: srv });
		f.input('o43', '', o43, { adv: true, show: (v) => srv(v) && v.o43on, placeholder: '01:04:c0:00:02:0a', help: _('Vendor-specific information, as hex bytes.'),
			validate: same(o43, (v) => /^[\da-f]{2}(:[\da-f]{2})*$/i.test(v) ? null : _('Enter hex bytes separated by colons.')) });
		f.check('bootOn', '', !!(bsrv || bfile), _('Network Boot'), { adv: true, show: srv });
		/* option 66 and 67 each stand alone: a server without a file name, or a file name served by this router */
		f.input('bsrv', _('Boot Server'), bsrv, { adv: true, show: (v) => srv(v) && v.bootOn, placeholder: '192.0.2.10',
			validate: same(bsrv, (v, all) => set.vIp(v, !all.bfile)) });
		f.input('bfile', _('Boot File'), bfile, { adv: true, show: (v) => srv(v) && v.bootOn, placeholder: 'pxelinux.0',
			validate: same(bfile, (v, all) => (!v && all.bsrv) || (v && !/[\s,]/.test(v)) ? null : _('Enter a file name without spaces or commas.')) });
		f.check('winsOn', '', !!wins, _('WINS Server'), { adv: true, show: srv });
		f.input('wins', '', wins, { adv: true, show: (v) => srv(v) && v.winsOn, placeholder: '192.0.2.20', validate: same(wins, ips) });

		if (n) {
			f.input('gateway', _('Upstream Gateway'), s.gateway || '', { adv: true, validate: (v) => set.vIp(v), placeholder: _('none'),
				help: _('Only when this router reaches the Internet through this network.') });
			f.input('rdns', _('DNS for This Router'), L.toArray(s.dns).join(' '), { adv: true, placeholder: _('none'),
				validate: (v) => v.split(/\s+/).filter(Boolean).every((x) => set.IP4.test(x)) ? null : _('Enter IPv4 addresses.') });
		}

		/* IGMP/MLD snooping on the bridge (netifd: igmp_snooping, multicast_querier; the querier follows snooping when unset) */
		const brd = n ? this.bridgeOf(s) : null;

		if (brd) {
			f.check('mcsnoop', _('Multicast Snooping'), brd.igmp_snooping == '1', _('IGMP/MLD snooping'), { adv: true,
				helpPopover: true, help: _('Sends multicast streams (IPTV, SSDP) only to the ports and WiFi devices that joined them instead of to every port. IPv4 mDNS and other 224.0.0.x traffic still go everywhere; IPv6 groups, mDNS included, follow the joins.') });
			f.check('mcquerier', _('Multicast Querier'), (brd.multicast_querier ?? brd.igmp_snooping) == '1', _('Ask devices which groups they want'), { adv: true,
				show: (v) => v.mcsnoop,
				helpPopover: true, help: _('Needed when nothing else on this network sends IGMP/MLD queries. Another querier (e.g. an upstream router) takes over automatically.') });
		}

		/* 10.6: the editor is the right-hand drawer over the list; only a removal changes the list */
		let gone = false;

		cui.drawer(n ? label(n) : _('Create New Network'), (close) => {
			const ed = set.editor({
				creating: !n,
				form: f,
				back: () => { close(); gone ? this.list() : history.replaceState(null, '', location.pathname); },
				saved: () => { close(); this.list(); },
				applyLabel: n ? null : _('Create'),
				save: (v) => this.save(n, v),
				note: n && n == sess ? _('This browser reaches the router through this network.') : null,
				remove: n && n != 'lan' && n != sess ? () => { gone = true; return this.remove(n); } : null,
				removeLabel: _('Remove Network'),
				removeText: _('Remove the network %s, its DHCP server and its firewall zone membership?').format(n)
			});

			drawSummary();

			return ed;
		});
	},

	save(n, v) {
		const name = n || v.name;
		const m = /^([\d.]+)\/(\d+)$/.exec(v.cidr);
		const bits = +m[2], net = (set.ip2n(m[1]) & ((0xffffffff << (32 - bits)) >>> 0)) >>> 0;
		const put = set.put;
		const vm = vlan.model(vui.io);
		const br = vm?.bridge.name || 'br-lan';
		const oldVid = vm?.nets.filter((x) => x.name == n && !x.def)[0]?.vid ?? null;
		const newVid = v.vlan ? +v.vlan : null;

		if (!n) {
			uci.add('network', 'interface', name);
			put('network', name, 'device', newVid ? `${br}.${newVid}` : null);

			if (v.fw == 'isolate') {
				vlan.isolate(vui.io, name, vlan.zoneName(vui.io, name, newVid), { internet: v.inet, v6: v.v6 == 'pd' || v.v6 == 'share' });
			}
			else {
				const z = uci.sections('firewall', 'zone').filter((x) => x.name == v.zone)[0];

				if (z) put('firewall', z['.name'], 'network', L.toArray(z.network).concat([ name ]));
			}
		}

		/* the bridge VLAN: a new one goes to the Allow All ports; a changed ID keeps its section */
		if (vm && v.vlan !== undefined && newVid != oldVid) {
			const vd = uci.sections('network', 'device').filter((d) => d.type == '8021q' && d.name == uci.get('network', name, 'device'))[0];

			if (n && vd && newVid)
				put('network', vd['.name'], 'vid', String(newVid));
			else if (n)
				put('network', name, 'device', newVid ? `${br}.${newVid}` : null);

			if (oldVid != null && newVid != null)
				vlan.write(vui.io, vm, { renames: { [oldVid]: newVid } });
			else if (oldVid != null)
				vlan.write(vui.io, vm, { vids: vm.managed.filter((x) => x != oldVid || vm.nets.some((y) => y.vid == x && y.name != name)) });
			else
				vlan.write(vui.io, vlan.model(vui.io), {});
		}

		put('network', name, 'proto', 'static');
		put('network', name, 'ipaddr', m[1]);
		put('network', name, 'netmask', set.bits2mask(bits));
		put('network', name, 'ip6assign', v.v6 == 'pd' ? v.v6size : null);
		put('network', name, 'ip6hint', v.v6 == 'pd' && !v.v6hintauto && v.v6hint ? v.v6hint.toLowerCase() : null);
		/* (local: the private range, for a connection that delegates nothing) */
		put('network', name, 'ip6class', v.v6 == 'pd' && v.v6class ? [ v.v6class, 'local' ] : null);
		put('network', name, 'cortex_ip6share', v.v6 == 'share' ? '1' : null);
		/* an isolated zone lets router / neighbour discovery and DHCPv6 in while the network has IPv6 */
		if (n)
			vlan.v6Allow(vui.io, name, v.v6 == 'pd' || v.v6 == 'share');

		if (n) {
			put('network', name, 'gateway', v.gateway);
			put('network', name, 'dns', v.rdns.split(/\s+/).filter(Boolean));
		}

		/* an explicit '0' when off, so the firmware default (uci-defaults) leaves it off after an upgrade */
		const brd = n && v.mcsnoop !== undefined ? this.bridgeOf(uci.get('network', name)) : null;

		if (brd) {
			put('network', brd['.name'], 'igmp_snooping', v.mcsnoop ? '1' : '0');

			if (v.mcsnoop)
				put('network', brd['.name'], 'multicast_querier', v.mcquerier ? '1' : '0');
		}

		let d = this.dhcpOf(name);
		let sid = d?.['.name'];

		if (!d && v.dhcp == 'none' && v.v6 == 'off')
			return;

		if (!d) {
			sid = uci.add('dhcp', 'dhcp', name);
			put('dhcp', sid, 'interface', name);
		}

		put('dhcp', sid, 'ignore', v.dhcp == 'server' ? null : '1');

		if (v.dhcp == 'server') {
			const a = set.ip2n(v.start), b = set.ip2n(v.end);

			put('dhcp', sid, 'start', a != null ? String(a - net) : '100');
			put('dhcp', sid, 'limit', a != null && b != null ? String(b - a + 1) : '150');
			put('dhcp', sid, 'leasetime', v.lease);
			const list = (x) => x.split(/[\s,]+/).filter(Boolean).join(',');
			/* an option the form left as it was keeps its entries byte for byte (spelling, order, duplicates);
			   only a changed one is rewritten, and options this form does not know are never touched */
			const chg = {
				6: (v.dnsmode == 'manual' ? v.dns : '') != optOf(d, 6, ' '),
				43: (v.o43on ? v.o43 : '') != optOf(d, 43),
				44: (v.winsOn ? v.wins : '') != optOf(d, 44, ' '),
				66: (v.bootOn ? `${v.bsrv}\n${v.bfile}` : '\n') != `${optOf(d, 66)}\n${optOf(d, 67)}`
			};

			chg[67] = chg[66];

			if (Object.values(chg).some(Boolean))
				put('dhcp', sid, 'dhcp_option', L.toArray(d?.dhcp_option).filter((o) => !Object.keys(chg).some((k) => chg[k] && dopt(k).test(o))).concat(
					chg[6] && v.dnsmode == 'manual' ? [ `6,${list(v.dns)}` ] : [], chg[43] && v.o43on ? [ `43,${v.o43}` ] : [],
					chg[44] && v.winsOn ? [ `44,${list(v.wins)}` ] : [],
					chg[66] && v.bootOn && v.bsrv ? [ `66,${v.bsrv}` ] : [], chg[66] && v.bootOn && v.bfile ? [ `67,${v.bfile}` ] : []));
		}

		/* Share LAN /64: RA of the shared prefix, not on-link (hosts send everything
		   to the router), and odhcpd's NDP relay between this network and the LAN */
		const share = v.v6 == 'share';
		/* IPv6 Passthrough (the LAN relays the uplink): the LAN owns no prefix
		   to share, so a shared network joins the relay instead (odhcpd relays
		   RA, DHCPv6 and NDP from the uplink to it as to the LAN; beryl7-ip6mode
		   switches it when Passthrough is turned on or off) */
		const pass = share && this.dhcpOf('lan')?.ra == 'relay';

		/* Passthrough is the Internet page's: saving the LAN here leaves it on */
		const relay = pass || name == 'lan' && d?.ra == 'relay' && v.v6 == 'pd' && !v.ra && !v.dhcpv6;

		put('dhcp', sid, 'ra', (v.v6 == 'pd' && v.ra) ? 'server' : share ? (pass ? 'relay' : 'server') : relay ? 'relay' : 'disabled');
		put('dhcp', sid, 'dhcpv6', v.v6 == 'pd' && v.dhcpv6 ? 'server' : relay ? 'relay' : 'disabled');
		/* the router is advertised for IPv6 with private addresses only, too */
		if (v.v6 == 'pd' && v.ra)
			put('dhcp', sid, 'ra_default', d?.ra_default ?? '1');
		put('dhcp', sid, 'ra_slaac', share && !pass ? '1' : share ? null : d?.ra_slaac ?? null);
		put('dhcp', sid, 'ra_offlink', share && !pass ? '1' : null);
		put('dhcp', sid, 'ndp', share ? 'relay' : (d?.ndp == 'relay' ? null : d?.ndp ?? null));

		/* the LAN relays neighbour discovery too while any network shares its
		   prefix. NOT as odhcpd "master": odhcpd serves no RA and no DHCPv6
		   on a master interface (router.c, dhcpv6.c), so in 1.5 the LAN's own
		   devices lost IPv6 as soon as a network shared its /64. The relay
		   works between all interfaces with ndp relay; a master is only for an
		   upstream (IPv6 Passthrough makes the WAN one, beryl7-ip6mode). */
		const lanD = this.dhcpOf('lan');

		if (lanD && name != 'lan')
			this.lanRelay(lanD, share ? null : name);
	},

	/* the LAN's NDP relay: on while a network shares its /64 (skip: the
	   network being changed, whose new state the caller knows is off), or
	   while IPv6 Passthrough relays the WAN to the LAN (lan ra relay) */
	lanRelay(lanD, skip) {
		const on = uci.sections('network', 'interface').some((x) => x['.name'] != skip && x['.name'] != 'lan' &&
			x.cortex_ip6share == '1' && x.proto != 'wireguard');
		const pass = lanD.ra == 'relay';

		set.put('dhcp', lanD['.name'], 'master', null);
		set.put('dhcp', lanD['.name'], 'ndp', on || pass ? 'relay' : (lanD.ndp == 'relay' ? null : lanD.ndp ?? null));
	},

	remove(n) {
		const vm = vlan.model(vui.io);
		const vid = vm?.nets.filter((x) => x.name == n && !x.def)[0]?.vid;

		vlan.unisolate(vui.io, n);
		uci.remove('network', n);

		/* its bridge VLAN goes too, unless another network shares it */
		if (vid != null && !vm.nets.some((x) => x.vid == vid && x.name != n))
			vlan.write(vui.io, vm, { vids: vm.managed.filter((x) => x != vid) });

		uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == n).forEach((d) => uci.remove('dhcp', d['.name']));

		/* the LAN's NDP relay follows the networks that still share its /64 */
		const lanD = this.dhcpOf('lan');

		if (lanD && n != 'lan')
			this.lanRelay(lanD, n);

		uci.sections('firewall', 'zone').forEach((z) => {
			const l = L.toArray(z.network);

			if (l.indexOf(n) >= 0) {
				const r = l.filter((x) => x != n);

				if (r.length) uci.set('firewall', z['.name'], 'network', r); else uci.unset('firewall', z['.name'], 'network');
			}
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
