'use strict';
'require view';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vlanui';
'require cortex.ui as cui';
'require cortex.zerotier as zerotier';
'require rpc';

/*
 * Settings > Overview, the 10.6 inventory: one collapsible box per area
 * (WiFi, Networks, VPN Server) with its table and shortcuts. Internet has
 * its own page. VPN Server's Create New opens a WireGuard form drawer.
 * Licensed to the public under the Apache License 2.0.
 */

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' };
const callKeys = rpc.declare({ object: 'luci.wireguard', method: 'generateKeyPair', expect: { keys: {} } });
const callInst = rpc.declare({ object: 'luci.wireguard', method: 'getWgInstances', expect: { '': {} } });
const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
const callLights = rpc.declare({ object: 'cortex.extra', method: 'vpn_lights' });

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'dhcp', 'firewall', 'wireless', 'system' ]), set.ifaces(), set.leases(),
			L.resolveDefault(data.wireless(), null), L.resolveDefault(callInst(), {}),
			L.resolveDefault(callVpn(), null), L.resolveDefault(callLights(), null), zerotier.status().then((s) => { zerotier.s = s; }) ]);
	},

	render([ , , ifaces, leases, wireless, wgLive, vpn, lights ]) {
		const live = {};
		const host = uci.get('system', '@system[0]', 'hostname') || _('This router');
		const S = (p) => L.url('admin/settings', p);
		/* as on the Networks page: the same names, and red when a tunnel's server does not answer */
		const dead = lights?.dead || [];
		const state = (s) => {
			if (s == zerotier.NET) return zerotier.netCell('state');
			const n = s['.name'], el = set.status(live[n]?.up, set.netLabel(n, vpn?.names));
			if (s.disabled != '1' && !s.listen_port && dead.indexOf(n) >= 0) el.querySelector('.u-dot').className = 'u-dot bad';
			return el;
		};
		const dhcp = (n) => uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == n)[0];
		const radios = {};
		const lst = leases.dhcp_leases || [];
		const vlans = vlanui.model();
		const capacity = (s) => {
			const d = dhcp(s['.name']), sub = set.subnet(s);
			if (!d || d.ignore == '1' || !sub)
				return null;
			const [ address, mask ] = sub.split('/');
			const base = set.ip2n(address), start = Number(d.start ?? 100), limit = Number(d.limit ?? 150);
			const first = base + start, last = first + limit;
			if (!Number.isFinite(limit) || !Number.isFinite(start) || start < 0 || limit < 1)
				return null;
			const used = lst.filter((lease) => {
				const ip = set.ip2n(lease.ipaddr || '');
				return ip != null && ip >= first && ip < last && (ip >>> (32 - Number(mask))) === (base >>> (32 - Number(mask)));
			}).length;
			return { used, limit };
		};

		ifaces.forEach((i) => live[i.interface] = i);
		uci.sections('wireless', 'wifi-device').forEach((d) => radios[d['.name']] = d);

		const ssids = {};

		uci.sections('wireless', 'wifi-iface').forEach((s) => (ssids[s.ssid || '?'] ??= []).push(s));

		const wg = uci.sections('network', 'interface').filter((s) => s.proto == 'wireguard');
		/* VPN Server: WireGuard that waits for clients; tunnels to a VPN service are networks */
		const isServer = (s) => s.listen_port && !set.vpnProvider(s);
		const servers = wg.filter(isServer);
		const lans = set.lans();
		const nets = zerotier.withNet(lans.concat(uci.sections('network', 'interface').filter((s) => lans.indexOf(s) < 0 &&
			(s.proto == 'openvpn' || (s.proto == 'wireguard' && !isServer(s))))), lans.length);

		return E('div', { 'class': 'u-set u-ov' }, [
			set.box(_('WiFi'), 'wifi', set.table([
				[ _('Name'), (l) => l[0].ssid || '?' ],
				[ _('Network'), (l) => L.toArray(l[0].network).map((n) => /^trm_/.test(n) ? set.netLabel(n) : n.toUpperCase()).join(', ') ],
				[ _('Broadcasting APs'), (l) => wireless ? (wireless.wifaces.some((w) => w.up && w.mode == 'ap' && w.ssid == l[0].ssid) ? 1 : 0) : null ],
				[ _('Radio Band'), (l) => E('span', { 'class': 'u-chips-ro' }, l.map((s) => set.chip(BAND[radios[s.device]?.band] || s.device, s.disabled == '1' ? 'off' : ''))) ],
				[ _('Clients'), (l) => wireless?.wifaces.filter((w) => w.ssid == l[0].ssid).reduce((sum, w) => sum + w.clients.length, 0) ],
				[ _('Security'), (l) => Array.from(new Set(l.map((s) => s.encryption == 'none' ? _('Open') : s.encryption))).filter(Boolean).join(', ') ]
			], Object.values(ssids), () => location.href = S('wifi'),
			Object.keys(radios).length ? _('No WiFi networks yet.') : _('This router has no WiFi radios.')),
			[ Object.keys(radios).length && [ _('Create New'), `${S('wifi')}#new` ], [ _('Manage'), S('wifi') ] ], 'ov-wifi'),

			set.box(_('Networks'), 'network', set.table([
				[ _('Name'), state ],
				[ _('VLAN ID'), (s) => vlans?.vidOfNet(s['.name']) ],
				[ _('Router'), () => host ],
				/* a Tailscale network: the tailnet's ranges (tailscaled sets the
				   addresses, so netifd has none) */
				[ _('Subnet'), (s) => s == zerotier.NET ? zerotier.netCell('v4') : set.tunnelAddr(s, live[s['.name']], 4) || set.subnet(s) || (/^tailscale/.test(s.device || '') ? '100.64.0.0/10' : null) ],
				[ _('IPv6 Subnet'), (s) => { if (s == zerotier.NET) return zerotier.netCell('v6'); const t = set.tunnelAddr(s, live[s['.name']], 6); if (t) return t; const p = (live[s['.name']]?.['ipv6-prefix-assignment'] || [])[0]; return p ? `${p.address}/${p.mask}` : /^tailscale/.test(s.device || '') ? 'fd7a:115c:a1e0::/48' : null; } ],
				[ _('DHCP'), (s) => dhcp(s['.name']) && dhcp(s['.name']).ignore != '1' ? _('Server') : _('None') ],
				[ _('IP Leases'), (s) => { const pool = capacity(s); return pool ? `${pool.used} / ${pool.limit}` : null; } ],
				[ _('Available'), (s) => { const pool = capacity(s); return pool ? Math.max(0, pool.limit - pool.used) : null; } ]
			], nets, (s) => location.href = s == zerotier.NET ? `${S('vpn')}#zerotier` : S('networks'), _('No local networks.')),
			[ [ _('Create New'), `${S('networks')}#new` ], [ _('IP Table'), L.url('admin/clients') ], [ _('Manage'), S('networks') ] ], 'ov-net'),

			/* B01: the VPN table keeps its header when there is no server, as 10.6 */
			set.box(_('VPN Server'), 'lock', [ set.table([
				[ _('Name'), (s) => set.status(live[s['.name']]?.up, s['.name']) ],
				[ _('VPN Type'), () => 'WireGuard' ],
				[ _('Subnet'), (s) => L.toArray(s.addresses).filter((a) => a.indexOf(':') < 0).join(', ') ],
				[ _('IPv6 Subnet'), (s) => L.toArray(s.addresses).filter((a) => a.indexOf(':') >= 0).join(', ') ],
				[ _('Address'), (s) => (live[s['.name']]?.['ipv4-address'] || []).map((a) => a.address)[0] ],
				[ _('Port'), (s) => s.listen_port ],
				[ _('Interface'), (s) => s['.name'] ],
				/* connected now: a handshake in the last 3 minutes (WireGuard renews it every 2) */
				[ _('Active Clients'), (s) => String((wgLive?.[s['.name']]?.peers || []).filter((p) => +p.latest_handshake && Date.now() / 1000 - p.latest_handshake < 180).length) ]
			], servers, () => location.href = L.url('admin/network/network')), servers.length ? '' : E('div', { 'class': 'u-sempty' }, [ _('No VPN servers.') ]) ],
			[ [ _('Create New'), () => cui.drawer(_('Create New VPN Server'), (close) => this.vpnForm(close)) ], [ _('Manage'), `${S('vpn')}#wireguard` ] ], 'ov-vpn')
		]);
	},

	/*
	 * OV04: Create New VPN Server opens the 10.6 drawer form, backed by
	 * WireGuard (the VPN this firmware has): Name, VPN Type (WireGuard
	 * only), Server Address (tunnel subnet gateway), Port, and the network
	 * the clients join. Saving stages a wireguard interface with a fresh
	 * key pair, its firewall zone membership and a rule opening the UDP
	 * port from the Internet zone; it applies through LuCI's Save & Apply
	 * with rollback. No Teleport or UniFi gateway service is implied.
	 */
	vpnForm(close) {
		const used = new Set(uci.sections('network', 'interface').map((s) => s['.name']));
		const name = [ 'wg0', 'wg1', 'wg2', 'wg3' ].filter((n) => !used.has(n))[0] || `wg${used.size}`;
		const ports = new Set(uci.sections('network', 'interface').filter((s) => s.proto == 'wireguard').map((s) => String(s.listen_port)));
		const port = [ 51820, 51821, 51822 ].filter((p) => !ports.has(String(p)))[0] || 51830;
		const zones = uci.sections('firewall', 'zone').map((z) => z.name).filter((z) => z && z != 'wan');
		const f = new set.Form();

		f.input('name', _('Name'), name, { validate: (v) => !/^[a-z][a-z0-9_]{0,10}$/i.test(v) ? _('Use 1 to 11 letters, digits or _ (starting with a letter).') :
			used.has(v) ? _('An interface with this name exists.') : null });
		f.radios('type', _('VPN Type'), 'wireguard', [ [ 'wireguard', 'WireGuard' ] ], {
			help: _('This firmware provides WireGuard. OpenVPN, L2TP and Teleport servers are not available.') });
		f.input('address', _('Gateway IP/Subnet'), '10.8.0.1/24', { help: _('The server address inside the tunnel; clients get addresses from this subnet.'),
			validate: (v) => set.vCidr(v) });
		f.input('port', _('Port'), String(port), { validate: (v) => !/^\d+$/.test(v) || +v < 1 || +v > 65535 ? _('Enter a port from 1 to 65535.') :
			ports.has(v) ? _('Another WireGuard server uses this port.') : null });
		f.select('zone', _('Network Access'), zones.indexOf('lan') >= 0 ? 'lan' : zones[0], zones.map((z) => [ z, z.toUpperCase() ]), {
			help: _('Clients are treated like this firewall zone.') });
		f.fold(_('Advanced'));
		f.input('mtu', _('MTU'), '', { placeholder: '1420', validate: (v) => v && (!/^\d+$/.test(v) || +v < 1280 || +v > 9200) ? _('Enter 1280 to 9200, or leave empty.') : null });

		return set.editor({
			creating: true,
			form: f,
			back: close,
			saved: () => { close(); location.reload(); },
			applyLabel: _('Create'),
			save: (v) => callKeys().then((keys) => {
				if (!keys?.priv)
					throw new Error(_('Could not generate a WireGuard key pair.'));

				uci.add('network', 'interface', v.name);
				uci.set('network', v.name, 'proto', 'wireguard');
				uci.set('network', v.name, 'private_key', keys.priv);
				uci.set('network', v.name, 'listen_port', v.port);
				uci.set('network', v.name, 'addresses', [ v.address ]);
				if (v.mtu) uci.set('network', v.name, 'mtu', v.mtu);

				const z = uci.sections('firewall', 'zone').filter((x) => x.name == v.zone)[0];

				if (z)
					uci.set('firewall', z['.name'], 'network', L.toArray(z.network).concat([ v.name ]));

				const r = uci.add('firewall', 'rule');

				uci.set('firewall', r, 'name', `Allow-WireGuard-${v.name}`);
				uci.set('firewall', r, 'src', 'wan');
				uci.set('firewall', r, 'proto', 'udp');
				uci.set('firewall', r, 'dest_port', v.port);
				uci.set('firewall', r, 'target', 'ACCEPT');
			})
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
