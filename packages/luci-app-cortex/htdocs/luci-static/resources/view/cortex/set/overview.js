'use strict';
'require view';
'require uci';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlanui as vlanui';
'require cortex.vpnlogos as vpnlogos';
'require cortex.zerotier as zerotier';
'require cortex.inet as inet';
'require cortex.vpnlist as vpnlist';
'require cortex.awg as awg';
'require cortex.tailscale as tailscale';
'require cortex.speedtest as speedtest';
'require cortex.ui as cui';
'require dom';
'require poll';
'require rpc';

/*
 * Settings > Overview, the 10.6 inventory: one collapsible box per area
 * (WiFi, Networks, Internet, VPN Client, VPN Server, Port Forwarding) with
 * its table and shortcuts. A row opens its settings on its own page; the
 * VPNs' switches work here (cortex/vpnlist.js, as on the VPN page).
 * Licensed to the public under the Apache License 2.0.
 */

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' };
const callInst = rpc.declare({ object: 'luci.wireguard', method: 'getWgInstances', expect: { '': {} } });
const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
const callTs = rpc.declare({ object: 'cortex.tailscale', method: 'status' });
const callWhere = rpc.declare({ object: 'cortex.extra', method: 'vpn_where' });
const callHealth = rpc.declare({ object: 'cortex.extra', method: 'health', expect: { '': {} } });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });
const callLights = rpc.declare({ object: 'cortex.extra', method: 'vpn_lights' });

const S = (p) => L.url('admin/settings', p);
/* a cell's switch or list does not open its row */
const hold = (x) => {
	const quiet = (ev) => { if (ev.target.closest('input, select, button, label, a')) ev.stopPropagation(); };

	return E('span', { 'class': 'u-ov-hold', 'click': quiet, 'keydown': quiet }, [ x ?? '-' ]);
};

return view.extend(Object.assign({}, inet.mixin, vpnlist.mixin, {
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'network', 'dhcp', 'firewall', 'wireless', 'system' ]), set.ifaces(), set.leases(),
			L.resolveDefault(data.load(false, { bandwidth: false }), null), L.resolveDefault(callInst(), {}),
			L.resolveDefault(callVpn(), null), L.resolveDefault(callLights(), null), zerotier.status().then((s) => { zerotier.s = s; }),
			L.resolveDefault(callIsp(), null), L.resolveDefault(callHealth(), null), L.resolveDefault(speedtest.history(100), []),
			L.resolveDefault(callTs(), null), L.resolveDefault(callWhere(), null), L.resolveDefault(awg.tick(), null),
			set.quiet(uci.load('neophoenix'), null), set.quiet(uci.load('sqm'), null) ]);
	},

	render([ , , ifaces, leases, wireless, wgLive, vpn, lights, , isp, health, hist, ts, where ]) {
		Object.assign(this, { ifs: ifaces, live: {}, snap: wireless, vpn, vl: lights, isp, health: health?.now ? health : null, hist: hist || [], where, hasTs: !!ts?.installed });
		ifaces.forEach((i) => this.live[i.interface] = i);
		set.vpnNames = vpn?.names;
		tailscale.recall();
		const live = this.live;
		const host = uci.get('system', '@system[0]', 'hostname') || _('This router');
		const state = (s) => set.status(live[s['.name']]?.up, set.netLabel(s['.name'], vpn?.names));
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

		uci.sections('wireless', 'wifi-device').forEach((d) => radios[d['.name']] = d);

		const ssids = {};

		uci.sections('wireless', 'wifi-iface').filter((s) => !set.idleUplink(s)).forEach((s) => (ssids[s.ssid || '?'] ??= []).push(s));

		const wg = uci.sections('network', 'interface').filter((s) => s.proto == 'wireguard');
		/* VPN Server: WireGuard that waits for clients; tunnels to a VPN service are networks */
		const isServer = (s) => s.listen_port && !set.vpnProvider(s);
		const servers = wg.filter(isServer);
		/* the local networks; the VPNs have their own box */
		const nets = set.lans().filter((s) => s.proto != 'amneziawg' && !(this.hasTs && /^tailscale/.test(s.device || s['.name'])));

		this.root = E('div', { 'class': 'u-set u-ov' }, [
			set.box(_('WiFi'), 'wifi', set.table([
				[ _('Name'), (l) => l[0].ssid || '?' ],
				[ _('Network'), (l) => L.toArray(l[0].network).map((n) => /^trm_/.test(n) ? set.netLabel(n) : n.toUpperCase()).join(', ') ],
				[ _('Broadcasting APs'), (l) => wireless ? (wireless.wifaces.some((w) => w.up && w.mode == 'ap' && w.ssid == l[0].ssid) ? 1 : 0) : null ],
				[ _('Radio Band'), (l) => E('span', { 'class': 'u-chips-ro' }, l.map((s) => set.chip(BAND[radios[s.device]?.band] || s.device, s.disabled == '1' ? 'off' : ''))) ],
				[ _('Clients'), (l) => wireless?.wifaces.filter((w) => w.ssid == l[0].ssid).reduce((sum, w) => sum + w.clients.length, 0) ],
				[ _('Security'), (l) => Array.from(new Set(l.map((s) => String(s.encryption || 'none').split('+')[0]).map((e) => set.SEC_NAME[e] || e))).join(', ') ]
			], Object.values(ssids), (l) => location.href = l[0].mode == 'sta' ? S('repeater') : `${S('wifi')}#edit=${l[0]['.name']}`,
			Object.keys(radios).length ? _('No WiFi networks yet.') : _('This router has no WiFi radios.')),
			[ Object.keys(radios).length && [ _('Create New'), `${S('wifi')}#new` ], [ _('Manage'), S('wifi') ] ], 'ov-wifi'),

			set.box(_('Networks'), 'network', set.table([
				[ _('Name'), (s) => E('span', { 'class': 'u-nw-name' }, [ vpnlogos.netIcon(s['.name']), state(s) ]) ],
				[ _('VLAN ID'), (s) => vlans?.vidOfNet(s['.name']) ],
				[ _('Router'), () => host ],
				[ _('Subnet'), (s) => set.subnet(s) ],
				[ _('IPv6 Subnet'), (s) => { const p = (live[s['.name']]?.['ipv6-prefix-assignment'] || [])[0]; return p ? `${p.address}/${p.mask}` : null; } ],
				[ _('DHCP'), (s) => dhcp(s['.name']) && dhcp(s['.name']).ignore != '1' ? _('Server') : _('None') ],
				[ _('IP Leases'), (s) => { const pool = capacity(s); return pool ? `${pool.used} / ${pool.limit}` : null; } ],
				[ _('Available'), (s) => { const pool = capacity(s); return pool ? Math.max(0, pool.limit - pool.used) : null; } ]
			], nets, (s) => location.href = `${S('networks')}#edit=${s['.name']}`, _('No local networks.')),
			[ [ _('Create New'), `${S('networks')}#new` ], [ _('IP Table'), L.url('admin/clients') ], [ _('Manage'), S('networks') ] ], 'ov-net'),

			this.inetEl = set.box(_('Internet'), 'globe', this.inetTable(), [ [ _('Create New'), `${S('internet')}#new` ], [ _('Manage'), S('internet') ] ], 'ov-inet'),

			set.box(_('VPN Client'), 'shield', [ this.vpnEl = E('div', { 'class': 'u-ov-vpn' }, [ this.vpnTable() ]) ], [ [ _('Manage'), S('vpn') ] ], 'ov-vpnc'),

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
			[ [ _('Create New'), `${S('vpn')}#new-server` ], [ _('Manage'), `${S('vpn')}#wireguard` ] ], 'ov-vpn'),

			set.box(_('Port Forwarding'), 'route', this.fwdTable(), [ [ _('Create New'), `${S('policy/table')}#new-fwd` ], [ _('Manage'), S('policy/table') ] ], 'ov-fwd')
		]);
		this.lights();
		poll.add(() => this.tick(), 5);
		/* a switch was saved: what the page says follows */
		document.addEventListener('cortex-switched', () => this.tick(true));

		return this.root;
	},

	/* UniFi's columns; connections that are not there are left out, as on the
	   Internet page (all of them when none is online) */
	inetTable() {
		const all = this.wans().concat(this.repeaters());
		const none = !all.some((s) => this.live[s['.name']]?.up);
		const order = this.mwOrder(all.map((s) => s['.name']));
		const rows = all.filter((s) => none || !this.isGone(s)).sort((a, b) => order.indexOf(a['.name']) - order.indexOf(b['.name']));

		this.askPings();
		const table = set.table([
			[ _('Name'), (s) => set.status(this.live[s['.name']]?.up, this.inetName(s['.name'])) ],
			[ _('Interface'), (s) => data.baseName(s['.name']) ],
			[ _('ISP'), (s) => this.ispTag(this.ispOf(s['.name'])) ],
			[ _('IPv4 Address'), (s) => (this.live[s['.name']]?.['ipv4-address'] || []).map((a) => a.address)[0] ],
			[ _('IPv6 Address'), (s) => this.addr6(s), 'u-it6' ],
			[ _('Uptime'), (s) => this.uptimeOf(s), 'u-itt' ],
			[ _('Peak Util.'), (s) => this.peakUtil(s), 'u-itu' ],
			[ _('Latency'), (s) => this.latOf(s), 'u-itl' ]
		], rows, (s) => location.href = `${S('internet')}#edit=${s['.name']}`, rows.length ? null : _('No Internet connections yet.'), (s) => s['.name']);

		table.querySelectorAll('tbody > tr').forEach((tr, i) => tr.classList.toggle('u-off', this.isOff(rows[i])));
		cui.sign([ ...table.querySelectorAll('tbody > tr') ]);
		return table;
	},

	/* (called when a figure came in, and by the poll) */
	update() {
		const old = this.inetEl?.querySelector('.u-stbl-wrap, .u-sempty');

		if (!old) return;
		const now = this.inetTable(), body = old.querySelector('tbody'), fresh = now.querySelector('tbody');

		if (body && fresh) cui.settle(body, [ ...fresh.children ], old);
		else old.replaceWith(now);
	},

	/* every VPN with its switches, in a list that scrolls */
	vpnTable() {
		const { rows, s2s } = this.vpnRows();
		const type = (s) => s.zt ? 'ZeroTier' : s.ts ? 'Tailscale' : { amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[s.proto] || 'WireGuard';
		const open = (s) => location.href = `${S('vpn')}#${s.zt ? 'zerotier' : s.ts ? 'tailscale' : s.proto == 'amneziawg' ? 'amnezia' : `${s.proto == 'openvpn' ? 'openvpn' : 'wg'}=${s['.name']}`}`;

		this.vpnKey = rows.map((s) => s['.name'] || type(s)).join();
		return set.table([
			[ _('Name'), (s) => hold(this.vpnCell(s)), 'u-vn' ],
			[ _('VPN Type'), type ],
			[ _('Address'), (s) => s.ts ? s.ts.ip4 : set.tunnelAddr(s, this.live[s['.name']], 4) ],
			...this.vpnSwitches(s2s).map(([ t, fn ]) => [ t, (s) => hold(fn(s)) ])
		], rows, open, _('No VPN is set up yet.'));
	},

	/* a Tailscale exit node was picked */
	draw() {
		dom.content(this.vpnEl, [ this.vpnTable() ]);
		this.lights();
	},

	fwdTable() {
		const lan = uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf('lan') >= 0)[0]?.name || 'lan';
		const rows = uci.sections('firewall', 'redirect').filter((r) => (r.target || 'DNAT').toUpperCase() == 'DNAT' && r.dest_ip && r.src != lan);
		const nets = (r) => L.toArray(uci.sections('firewall', 'zone').filter((z) => z.name == (r.src || 'wan'))[0]?.network).filter((n) => uci.get('network', n) && !/6$/.test(n));
		const ips = (r) => nets(r).flatMap((n) => (this.live[n]?.['ipv4-address'] || []).map((a) => a.address));
		const table = set.table([
			[ _('Name'), (r) => r.name || _('Port Forward') ],
			[ _('Type'), () => _('Port Forwarding') ],
			[ _('Protocol'), (r) => L.toArray(r.proto).join('/').toUpperCase() || 'TCP/UDP' ],
			[ _('Source'), (r) => L.toArray(r.src_ip).join(', ') || _('Any') ],
			[ _('Forward IP / Port'), (r) => `${r.dest_ip}${r.dest_port || r.src_dport ? `:${r.dest_port || r.src_dport}` : ''}` ],
			[ _('WAN IP'), (r) => { const a = ips(r); return a.length > 1 ? E('span', { 'data-tip': a.join(', ') }, [ _('%d IP Addresses').format(a.length) ]) : a[0]; } ],
			[ _('Port'), (r) => r.src_dport ],
			[ _('Interface'), (r) => { const n = nets(r); return n.length > 1 ? _('All') : n[0] ? data.connName(n[0]) : null; } ]
		], rows, (r) => location.href = `${S('policy/table')}#fwd=${r['.name']}`, _('No port forwards yet.'));

		table.querySelectorAll('tbody > tr').forEach((tr, i) => tr.classList.toggle('u-off', rows[i].enabled == '0'));
		return table;
	},

	/* what the router says now, every 5 s: addresses, providers, the VPNs'
	   lights; not while a change is being saved */
	tick(now) {
		if (document.hidden || !now && document.documentElement.classList.contains('u-switching')) return Promise.resolve();
		const slow = now || Date.now() - (this.slowAt || 0) > 30000;

		if (slow) this.slowAt = Date.now();
		return Promise.all([ set.ifaces(), L.resolveDefault(callVpn(), this.vpn), L.resolveDefault(callLights(), this.vl), zerotier.status(),
			slow ? L.resolveDefault(callIsp(), this.isp) : this.isp, slow ? L.resolveDefault(callWhere(), this.where) : this.where,
			slow ? L.resolveDefault(callHealth(), null) : null, slow ? L.resolveDefault(data.load(true, { bandwidth: false }), null) : null ])
			.then(([ ifs, vpn, vl, zt, isp, where, health, snap ]) => {
				if (!ifs?.length) return;
				Object.assign(this, { ifs, vpn, vl, isp, where, live: {} });
				ifs.forEach((i) => this.live[i.interface] = i);
				if (health?.now) this.health = health;
				if (snap) this.snap = snap;
				zerotier.tick(zt);
				this.update();
				set.refreshLive(this.root);
				this.lights();
			});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
}));
