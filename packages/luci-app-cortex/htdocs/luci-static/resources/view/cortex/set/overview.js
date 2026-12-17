'use strict';
'require view';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vlanui';
'require cortex.vpnlogos as vpnlogos';
'require cortex.zerotier as zerotier';
'require rpc';

/*
 * Settings > Overview, the 10.6 inventory: one collapsible box per area
 * (WiFi, Networks, VPN Server) with its table and shortcuts. Internet has
 * its own page. VPN Server's Create New opens the VPN page's form.
 * Licensed to the public under the Apache License 2.0.
 */

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' };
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
				[ _('Name'), (s) => E('span', { 'class': 'u-nw-name' }, [ vpnlogos.netIcon(s['.name'], zerotier.NET['.name']), state(s) ]) ],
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
			], servers, () => location.href = `${S('vpn')}#wireguard`), servers.length ? '' : E('div', { 'class': 'u-sempty' }, [ _('No VPN servers.') ]) ],
			[ [ _('Create New'), `${S('vpn')}#new-server` ], [ _('Manage'), `${S('vpn')}#wireguard` ] ], 'ov-vpn')
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
