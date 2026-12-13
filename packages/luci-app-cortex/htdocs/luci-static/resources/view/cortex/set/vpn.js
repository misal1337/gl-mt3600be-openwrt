'use strict';
'require view';
'require rpc';
'require dom';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.wg as wg';
'require cortex.tailscale as tailscale';
'require cortex.awg as awg';
'require cortex.vpnpro as vpnpro';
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

const RULE = (n) => `Allow-WireGuard-${n}`;
const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
/* "AmneziaWG awgin", "Tailscale exit node" */
/* the tunnel's own name when it has one (AmneziaWG: "India · Navi Mumbai") */
const vpnName = (k, n) => k == 'tailscale' ? _('Tailscale exit node') :
	`${{ proton: 'Proton VPN', nord: 'NordVPN' }[uci.get('network', n, 'cortex_provider')] || { wireguard: 'WireGuard', amneziawg: 'AmneziaWG' }[k] || k} "${uci.get('network', n, 'cortex_label') || n}"`;
const full = (p) => L.toArray(p.allowed_ips).some((a) => a == '0.0.0.0/0' || a == '::/0');
const enVal = (s, on) => on ? (s && s.disabled != '1' ? (s.disabled ?? null) : null) : '1';

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall' ]), wg.instances(), set.ifaces(), vpnroutes.load(),
			L.resolveDefault(callVpn(), null) ]);
	},

	render([ , , live, ifaces, routes, vpn ]) {
		this.routes = routes;
		this.vpn = vpn;
		const wan = ifaces.filter((i) => i.interface == 'wan' && i.up)[0];

		this.live = live || {};
		this.pfx6 = wg.lanPrefix(ifaces);
		/* behind CGNAT (100.64.0.0/10) or a private WAN address nobody can
		   reach the IPv4 address: clients connect to the router's IPv6 */
		const v4 = wan?.['ipv4-address']?.[0]?.address || '';
		const n = set.ip2n(v4);
		const unreachable = n != null && ((n >>> 22) == (set.ip2n('100.64.0.0') >>> 22) || (n >>> 24) == 10 ||
			(n >>> 20) == (set.ip2n('172.16.0.0') >>> 20) || (n >>> 16) == (set.ip2n('192.168.0.0') >>> 16));

		this.wanIp = unreachable && this.pfx6 ? `${this.pfx6}::1` : v4;
		this.cgnat = unreachable;
		/* one tab per VPN; WireGuard holds its servers, clients and tunnels
		   (#server, #client and #s2s were tabs of their own: old links and
		   the Networks page's #wg=<interface> open the WireGuard tab) */
		const h = location.hash.slice(1);
		this.tab = [ 'proton', 'nord', 'tailscale', 'amnezia', 'routes' ].indexOf(h) >= 0 ? h : 'wireguard';
		/* a Proton VPN or NordVPN tunnel from the Networks page: its own tab */
		const wgn = /^wg=([\w.-]+)$/.exec(h)?.[1], pro = wgn && uci.get('network', wgn, 'cortex_provider');
		if (pro == 'proton' || pro == 'nord') this.tab = pro;
		if (h != this.tab && h) history.replaceState(null, '', `#${this.tab}`);
		this.root = E('div', { 'class': 'u-set' });
		this.draw();

		return this.root;
	},

	draw() {
		/* each VPN's own logo */
		const lg = (n) => () => vpnlogos.logo(n);
		const tabs = [ { id: 'wireguard', label: _('WireGuard'), logo: lg('wireguard') },
			{ id: 'proton', label: _('Proton VPN'), logo: lg('proton') }, { id: 'nord', label: _('NordVPN'), logo: lg('nord') },
			{ id: 'tailscale', label: _('Tailscale'), logo: lg('tailscale') }, { id: 'amnezia', label: _('AmneziaWG'), logo: lg('amnezia') },
			{ id: 'routes', label: _('VPN Routes'), icon: 'waypoints' } ];
		if (this.tab != 'tailscale') tailscale.stop();

		dom.content(this.root, [
			cui.cap(tabs, this.tab, (t) => { this.tab = t; history.replaceState(null, '', `#${t}`); this.draw(); }, 'u-stabs u-cap-ol'),
			this.vpnLine(),
			...(this.tab == 'proton' || this.tab == 'nord' ? vpnpro.render(this, this.tab) : this.tab == 'tailscale' ? tailscale.render(this) : this.tab == 'amnezia' ? awg.render(this) :
				this.tab == 'routes' ? [ this.routesNode ??= vpnroutes.render(this.routes) ] :
				/* WireGuard: the server and its clients, then client and Site-to-Site tunnels */
				[ ...this.serverTab(), ...this.tunnelTab(true), ...this.tunnelTab(false) ])
		]);
	},

	/*
	 * One VPN at a time (neophoenix-vpnguard on the router): which one carries
	 * the traffic now, and the ones turned off because another was running.
	 */
	vpnLine() {
		const v = this.vpn;
		if (!v) return '';
		const r = v.running;
		const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const recent = (v.blocked || []).filter((b) => Date.now() / 1000 - b.time < 86400).reverse();

		return E('div', { 'class': 'u-vpnrun' }, [
			set.info(r ? _('Running VPN: %s. Only one VPN can run at a time: turn it off before you turn on another one.').format(vpnName(r.kind, r.name)) :
				_('No VPN is running. Only one VPN can run at a time (Tailscale itself, VPN servers and Site-to-Site tunnels are not counted).')),
			v.fallback ? set.info(_('%s does not answer (its server is down, or the subscription or key is no longer valid). Without the Kill Switch, the traffic uses the plain Internet connection until it answers again.').format(vpnName(r?.kind, r?.name))) : '',
			v.v6_blocked ? set.info(_('While %s carries all traffic, the devices behind this router get no IPv6 to the Internet (they use IPv4, through the VPN): their IPv6 addresses are your provider\'s and would leave without the VPN.').format(vpnName(r?.kind, r?.name))) : '',
			v.ddns_paused ? set.info(_('Dynamic DNS is paused while %s carries all traffic, so the DNS name does not point at this router\'s real address. It resumes, and updates the address, when the VPN is turned off.').format(vpnName(r?.kind, r?.name))) : '',
			...recent.map((b) => set.info(_('%s: %s was turned off, because %s was already running. Turn %s off first, then turn %s on again.')
				.format(fmt.format(new Date(b.time * 1000)), vpnName(b.kind, b.name), vpnName(b.by_kind, b.by_name), vpnName(b.by_kind, b.by_name), vpnName(b.kind, b.name))))
		]);
	},

	/* the error to show when kind/name may not start now (another VPN runs), else null */
	async vpnBusy(kind, name) {
		this.vpn = await L.resolveDefault(callVpn(), this.vpn);
		const r = this.vpn?.running;

		return r && !(r.kind == kind && r.name == name) ?
			_('Only one VPN can run at a time: %s is running. Turn it off first, then turn this one on.').format(vpnName(r.kind, r.name)) : null;
	},

	handshake(iface, key) {
		const p = (this.live[iface]?.peers || []).filter((x) => x.public_key == key)[0];
		const t = +(p?.latest_handshake || 0);

		return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Never');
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
					[ _('IPv6 Subnet'), (s) => s.cortex_ip6share == '1' ? (this.pfx6 ? `${this.pfx6}::/64 (${_('LAN')})` : _('LAN /64 (no prefix now)')) : (wg.v6(s) || '-') ],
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
					/* pause a client: its peer is left out of the interface (netifd skips
					   disabled peers) until turned on again; its keys stay */
					[ _('Active'), (r) => set.vpnSwitch(_('Active'), _('Turn off to pause this client: it cannot connect until you turn it on again. Its configuration stays valid.'),
						r.p.disabled != '1', (v) => set.put('network', r.p['.name'], 'disabled', v ? null : '1')) ]
				], peers, (r) => this.editPeer(r.srv, r.p), _('No clients yet. Add one to get its configuration.'))
			], [ [ _('Create New'), () => this.editPeer(servers[0]['.name'], null) ] ]) : ''
		];
	},

	/* VPN Client: a tunnel whose peer takes all traffic; Site-to-Site: one routing remote subnets */
	tunnelTab(client) {
		/* Proton VPN and NordVPN tunnels are on their own tabs */
		const rows = wg.tunnels().filter((s) => !s.cortex_provider && wg.peers(s['.name']).some(full) == client);
		const peer = (s) => wg.peers(s['.name'])[0] || {};
		/* live: the peer as the kernel sees it (endpoint, handshake, bytes) */
		const lp = (s) => (this.live[s['.name']]?.peers || []).filter((x) => x.public_key == peer(s).public_key)[0] || (this.live[s['.name']]?.peers || [])[0];
		const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;

		return [ set.box(client ? _('VPN Client') : _('Site-to-Site VPN'), client ? 'globe' : 'waypoints', [
			E('p', { 'class': 'u-muted' }, [ client ? _('Route traffic through an external provider.') : _('Exchange network access with a 3rd party gateway.') ]),
			set.table([
				/* the same columns as AmneziaWG */
				[ _('Name'), (s) => set.status(s.disabled != '1' && !!this.live[s['.name']], s['.name']) ],
				[ _('Server'), (s) => (lp(s)?.endpoint && lp(s).endpoint != '(none)' ? lp(s).endpoint : null) ||
					(peer(s).endpoint_host ? `${peer(s).endpoint_host}:${peer(s).endpoint_port || 51820}` : '-') ],
				[ client ? _('Address') : _('Remote Subnets'), (s) => (client ? L.toArray(s.addresses) : L.toArray(peer(s).allowed_ips)).join(', ') || '-' ],
				[ _('Last Handshake'), (s) => { const t = +(lp(s)?.latest_handshake || 0);
					return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Never'); } ],
				[ _('Traffic'), (s) => lp(s) ? `↓ ${bytes(+lp(s).transfer_rx || 0)} ↑ ${bytes(+lp(s).transfer_tx || 0)}` : '-' ],
				[ _('Enabled'), (s) => set.vpnEnabled(s['.name'], client ? () => this.vpnBusy('wireguard', s['.name']) : null) ],
				/* a Site-to-Site tunnel routes only its subnets: no Route All */
				client ? [ _('Route All'), (s) => set.vpnRouteAll(s['.name'], () => this.vpnBusy('wireguard', s['.name'])) ] : null,
				[ _('Kill Switch'), (s) => set.killSwitch(s['.name']) ]
			], rows, (s) => location.href = L.url('admin/network/network'), _('None configured.')),
			rows.length ? set.info(client ?
				_('Kill Switch: while this VPN is enabled, the networks behind this router reach the Internet only through it. If the tunnel drops, their Internet stops instead of falling back to the plain connection (IPv4 and IPv6). The router itself and Tailscale are not blocked. Turn the VPN off to use the plain connection again.') :
				_('Kill Switch: while this VPN is enabled, traffic to its remote subnets never leaves by the plain Internet connection, even when the tunnel is down.')) : '',
			set.info(_('This page lists these tunnels; create and edit them under Network > Interfaces with the WireGuard protocol.'))
		], [ [ _('Manage'), L.url('admin/network/network') ] ]) ];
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
		f.check('v6', _('IPv6'), s ? s.cortex_ip6share == '1' : true, _('Give clients IPv6 from the LAN\'s /64'), {
			help: _('Each client gets an address from the LAN\'s IPv6 prefix and reaches the IPv6 Internet; the router answers neighbour discovery for it on the LAN (NDP proxy). Works with an ISP that delegates a single /64.') });
		f.input('dns', _('DNS Server'), s?.cortex_dns || '', { placeholder: _('The router'),
			help: _('Given to clients in their configuration.'),
			validate: (v) => !v || v.split(/[\s,]+/).every((x) => set.IP4.test(x) || /^[0-9a-fA-F:]+$/.test(x)) ? null : _('Enter IP addresses.') });
		f.input('endpoint', _('Public Address'), s?.cortex_endpoint || '', { placeholder: this.wanIp || 'vpn.example.com',
			help: this.cgnat ? _('The WAN\'s IPv4 address is behind the ISP\'s NAT (CGNAT) and cannot be reached from the Internet, so clients connect over IPv6 to the router\'s address. That address changes if the ISP changes the prefix: a Dynamic DNS name is better.')
				: _('The address or host name clients connect to. Empty: the current WAN address.'),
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
				if (v.addr != wg.v4(s))
					set.put('network', sid, 'addresses', [ v.addr ].concat(L.toArray(s?.addresses).filter((a) => a.indexOf(':') >= 0)));
				set.put('network', sid, 'cortex_ip6share', v.v6 ? '1' : null);
				/* clients created before IPv6 was on get their id now; addresses follow on Apply */
				if (v.v6)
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
					const a6 = wg.v6addr(this.pfx6, id6);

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
					set.put('network', sid, 'allowed_ips', [ `${v.addr}/32` ].concat(L.toArray(p.allowed_ips).filter((a) => a.indexOf(':') >= 0)));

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
		const a6 = s.cortex_ip6share == '1' ? wg.v6addr(this.pfx6, c.id6) : '';
		const gw6 = a6 ? `${this.pfx6}::f:0:0` : '';
		const node = !pub ? set.info(_('The server\'s public key is not available yet. Apply the changes and open this client again.')) :
			!host ? set.info(_('Enter the server\'s Public Address first: the WAN has no address now.')) :
			wg.confNode(wg.conf({ priv: c.priv, address: [ c.address ].concat(a6 ? [ `${a6}/128` ] : []).join(', '),
				dns: s.cortex_dns || [ gw ].concat(gw6 ? [ gw6 ] : []).join(', '), pub, psk: c.psk, host, port: s.listen_port }),
				`${(c.name || 'client').replace(/[^\w.-]+/g, '_').slice(0, 32)}.conf`);

		cui.drawer(_('Configuration of %s').format(c.name || _('Client')), () => node);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
