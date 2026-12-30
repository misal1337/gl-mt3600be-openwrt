'use strict';
'require baseclass';
'require uci';
'require cortex.set as set';
'require cortex.vlan as vlan';
'require cortex.vlanui as vui';

/*
 * WAN connections (DHCP, static, PPPoE) on a port of this router, in the
 * "wan" firewall zone: the UCI staging shared by Settings › Internet and
 * the setup wizard. Everything here only stages UCI changes; applying is
 * LuCI's Save & Apply. Licensed to the public under the Apache License 2.0.
 *
 * read(s) turns a connection into the editor's values and save(n, v)
 * writes them back field by field: a field equal to what read() gave is
 * not written at all, so an untouched connection stages nothing, values
 * kept in an equivalent form (keepalive "5,1", "a.b.c.d/nn" addresses, an
 * unset default) stay as written, and keys the caller leaves out of v (the
 * setup wizard) leave the configuration alone. Changing the protocol
 * rewrites everything and drops the old protocol's options.
 *
 * Besides the interface itself a connection may own:
 *   "<name>6"     IPv6 companion: dhcpv6 (DHCPv6, SLAAC) or static, on the
 *                 same device or on "@<name>" (PPPoE static IPv6);
 *   "<name>_ip"   additional IPv4 addresses: static on "@<name>";
 *   device <dev>  "mtu 1508" for PPPoE at 1500 bytes (RFC 4638).
 *
 * IPv4 over IPv6 (editor proto "v4v6"): the interface itself is the tunnel,
 * proto dslite (DS-Lite) or map (MAP-E / MAP-T), with tunlink "<name>6",
 * the IPv6 companion that holds the port. The interface keeps "device"
 * too (netifd ignores it for tunnel protocols), so the port, the companion
 * and the lists treat it like any other connection. The companion's own
 * automatic tunnels (iface_dslite / iface_map from DHCPv6) are off then,
 * so there is only one.
 */

const WAN_PROTO = /^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|static|dslite|map)$/;
const TUNNEL = /^(dslite|map)$/;
const KEYS = {
	static: [ 'ipaddr', 'netmask', 'gateway' ],
	pppoe: [ 'username', 'password', 'ipv6', 'reqprefix', 'service', 'ac', 'host_uniq', 'keepalive', 'keepalive_adaptive', 'demand',
		'padi_attempts', 'padi_timeout', 'pppd_options' ],
	dhcp: [ 'hostname', 'vendorid', 'clientid', 'sendopts' ],
	dslite: [ 'peeraddr', 'tunlink', 'encaplimit' ],
	map: [ 'type', 'peeraddr', 'ipaddr', 'ip4prefixlen', 'ip6prefix', 'ip6prefixlen', 'ealen', 'psidlen', 'offset', 'tunlink', 'legacymap' ]
};
/* the editor's MAP fields and their options */
const MAPKEYS = [ [ 'br', 'peeraddr' ], [ 'mapip4', 'ipaddr' ], [ 'mapip4len', 'ip4prefixlen' ], [ 'mapip6', 'ip6prefix' ],
	[ 'mapip6len', 'ip6prefixlen' ], [ 'ealen', 'ealen' ], [ 'psidlen', 'psidlen' ], [ 'psidoffset', 'offset' ] ];
const dnsServers = (value) => String(value || '').split(/[\s,]+/).filter(Boolean);
const empty = (x) => x == null || x === '' || (Array.isArray(x) && !x.length);
const same = (a, b) => L.toArray(a).join(' ') === L.toArray(b).join(' ');
const one = (l) => l.length > 1 ? l : (l[0] || null);
const slaac = (c) => c.reqaddress == 'none' && c.reqprefix == 'no';

/* uci set/unset unless the current value is equivalent (an unset option counts as def) */
function putEq(sid, opt, val, def) {
	const cur = uci.get('network', sid, opt);
	const a = empty(cur) ? def : cur;
	const b = empty(val) ? def : val;

	if (empty(a) && empty(b) || !empty(a) && !empty(b) && same(a, b))
		return;

	set.put('network', sid, opt, empty(val) ? null : val);
}

return baseclass.extend({
	WAN_PROTO: WAN_PROTO,
	TUNNEL: TUNNEL,
	dnsServers: dnsServers,

	wanZone() {
		return uci.sections('firewall', 'zone').filter((z) => z.name == 'wan')[0];
	},

	/* WAN connections: interfaces in the wan zone with a WAN protocol,
	   without the companions and address aliases a connection owns */
	wans() {
		const zn = L.toArray(this.wanZone()?.network);
		const all = uci.sections('network', 'interface').filter((s) => zn.indexOf(s['.name']) >= 0 && WAN_PROTO.test(s.proto || ''));
		const owned = new Set();

		all.forEach((s) => { if (this.companion(s['.name'])?.ours) owned.add(`${s['.name']}6`); });

		/* the repeater's uplink (travelmate trm_wwan) belongs to Settings ›
		   Repeater, not to this list */
		return all.filter((s) => !owned.has(s['.name']) && String(s.device || '')[0] != '@' && !/^trm_/.test(s['.name']) && !s.cortex_onu && s.cortex_lan != '1');
	},

	bridge() {
		return uci.sections('network', 'device').filter((d) => d.name == 'br-lan')[0];
	},

	/* a free name for a new connection and its IPv6 companion: wan, wan2, ... */
	freeName() {
		const taken = new Set(uci.sections('network', 'interface').map((x) => x['.name']));
		let name = 'wan';

		for (let suffix = 2; taken.has(name) || taken.has(`${name}6`); suffix++)
			name = `wan${suffix}`;

		return name;
	},

	/* the Ethernet port under a connection: "eth0" for eth0, eth0.744 or a
	   VLAN device (802.1Q/802.1ad) on eth0 */
	portOf(n) {
		const dev = String(uci.get('network', n, 'device') || '');
		const vd = uci.sections('network', 'device').filter((d) => d.name == dev && /^8021(q|ad)$/.test(d.type || ''))[0];

		return vd ? String(vd.ifname || '') : dev.split('.')[0];
	},

	/*
	 * The WAN port as a LAN port (Gateway Ports). Its connection is parked:
	 * it stays in the configuration with every setting, disabled and marked
	 * cortex_lan, and is no connection to the pages meanwhile (wans()).
	 * toWan() puts it back as it was.
	 */
	parked(port) {
		return uci.sections('network', 'interface').filter((s) => s.cortex_lan == '1' && !s.cortex_onu &&
			!(/6$/.test(s['.name']) && uci.get('network', s['.name'].slice(0, -1), 'cortex_lan') == '1') && this.portOf(s['.name']) == port)[0]?.['.name'] || null;
	},

	/* the interfaces that go with connection n: its IPv6 half, its ONU/ONT access */
	family(n) {
		return [ n ].concat(this.companion(n)?.ours ? [ `${n}6` ] : [],
			uci.sections('network', 'interface').filter((s) => s.cortex_onu == n).map((s) => s['.name']));
	},

	/* something other than connection n is on its port (another VLAN of the
	   line, an interface made in LuCI): the port cannot join the LAN */
	shared(n) {
		const own = this.family(n), port = this.portOf(n);

		return uci.sections('network', 'interface').some((s) => own.indexOf(s['.name']) < 0 && s.cortex_lan != '1' && s.device && this.portOf(s['.name']) == port);
	},

	toLan(n) {
		const s = uci.get('network', n);
		const b = this.bridge();
		const port = this.portOf(n);

		if (!s || !b || !port || this.shared(n))
			return false;

		/* the jumbo MTU of PPPoE at 1500 and the Smart Queue are the line's, not the LAN's */
		if (s.proto == 'pppoe' && s.mtu == '1500')
			this.mtuDevs(s.device).forEach((d) => this.devMtu(d, false, n));
		uci.sections('sqm', 'queue').filter((q) => q.interface == s.device && q.enabled == '1').forEach((q) => {
			set.put('sqm', q['.name'], 'enabled', '0');
			set.put('sqm', q['.name'], 'cortex_lan', n);
		});
		this.family(n).forEach((k) => {
			/* one that was off already stays off when it comes back */
			set.put('network', k, 'cortex_lan_off', uci.get('network', k, 'disabled') == '1' ? '1' : null);
			set.put('network', k, 'cortex_lan', '1');
			set.put('network', k, 'disabled', '1');
		});
		this.joinLan(port);
		return true;
	},

	toWan(n) {
		const s = uci.get('network', n);

		if (s?.cortex_lan != '1')
			return false;

		this.leaveLan(this.portOf(n));
		this.family(n).forEach((k) => {
			set.put('network', k, 'disabled', uci.get('network', k, 'cortex_lan_off') == '1' ? '1' : null);
			set.put('network', k, 'cortex_lan_off', null);
			set.put('network', k, 'cortex_lan', null);
		});
		/* (again: only now does a MAC address set on the connection count) */
		this.portMac(this.portOf(n), true);
		if (s.proto == 'pppoe' && s.mtu == '1500')
			this.mtuDevs(s.device).forEach((d) => this.devMtu(d, true, n));
		uci.sections('sqm', 'queue').filter((q) => q.cortex_lan == n).forEach((q) => {
			set.put('sqm', q['.name'], 'enabled', '1');
			set.put('sqm', q['.name'], 'cortex_lan', null);
		});
		return true;
	},

	/* p is the LAN's only wired port (Beryl 7, Beryl AX and other routers
	   with one LAN port): moving a WAN there is refused; a WAN 2 of its own
	   is asked about first (Gateway Ports) */
	lastLan(p) {
		/* USB Ethernet adapters (Gateway Ports) do not count: unplugged, the
		   LAN would be left without a wired port */
		const br = L.toArray(this.bridge()?.ports).filter((d) => !this.usb.has(d));

		return br.length == 1 && br[0] == p;
	},

	/* connection n onto port p (Gateway Ports): its VLAN tag goes with it, its
	   IPv6 companion follows; a connection already on p swaps onto n's old
	   port; p leaves the LAN bridge and a port nothing uses any more goes
	   back to it. ports: the router's Ethernet ports. */
	/* the USB Ethernet adapters on the LAN (set from the port list) */
	usb: new Set(),

	movePort(n, p, ports) {
		const from = this.portOf(n);

		if (!p || from == p || this.lastLan(p))
			return;

		const other = this.wans().filter((w) => w['.name'] != n && this.portOf(w['.name']) == p)[0];
		const onto = (c, port) => {
			const dev = String(uci.get('network', c, 'device') || '');
			const vd = uci.sections('network', 'device').filter((d) => d.name == dev && /^8021(q|ad)$/.test(d.type || ''))[0];

			if (vd) {
				set.put('network', vd['.name'], 'ifname', port);
				return;
			}
			const nd = port + dev.slice(dev.split('.')[0].length);
			const six = this.companion(c);

			if (six?.ours && six.s.device == dev)
				set.put('network', `${c}6`, 'device', nd);
			set.put('network', c, 'device', nd);
			/* its Smart Queue is on the device (pppoe-<n> stays) */
			uci.sections('sqm', 'queue').filter((q) => q.interface == dev).forEach((q) => set.put('sqm', q['.name'], 'interface', nd));
		};

		const vm = vlan.model(vui.io);	/* before the port lists change */

		onto(n, p);
		if (other && from)
			onto(other['.name'], from);

		const b = this.bridge();

		if (!b)
			return;

		const used = (port) => uci.sections('network', 'interface').some((x) => x.device && x.cortex_lan != '1' && this.portOf(x['.name']) == port);
		let list = L.toArray(b.ports).filter((x) => x != p);

		this.portMac(p, true);
		if (from) this.portMac(from, used(from));

		if (from && !used(from) && (ports || []).indexOf(from) >= 0 && list.indexOf(from) < 0)
			list = list.concat([ from ]);
		if (list.join(' ') != L.toArray(b.ports).join(' ')) {
			set.put('network', b['.name'], 'ports', list);
			if (vm?.filtering)
				vlan.write(vui.io, vm, { ports: list });
		}
	},

	/* "<n>6": { s, ours }; ours when it is a DHCPv6 or static interface on
	   the connection's device or on "@<n>" */
	companion(n) {
		const s = n ? uci.get('network', `${n}6`) : null;
		const dev = uci.get('network', n, 'device');

		return s ? { s, ours: s['.type'] == 'interface' && /^(dhcpv6|static)$/.test(s.proto || '') && !!s.device && (s.device == dev || s.device == `@${n}`) } : null;
	},

	/* the static interface on "@<n>" that carries additional IPv4 addresses */
	alias(n) {
		return uci.sections('network', 'interface').filter((x) => x['.name'] != `${n}6` && x.proto == 'static' &&
			x.device == `@${n}` && L.toArray(x.ipaddr).length)[0] || null;
	},

	aliasIps(a) {
		const bits = a?.netmask ? set.mask2bits(a.netmask) ?? 32 : 32;

		return L.toArray(a?.ipaddr).map((ip) => ip.indexOf('/') > 0 ? ip : `${ip}/${bits}`);
	},

	/* devices that need "mtu 1508" for PPPoE at 1500: the port, and its VLAN */
	mtuDevs(dev) {
		const port = String(dev || '').split('.')[0];

		return !port || port[0] == '@' ? [] : (dev == port ? [ port ] : [ port, dev ]);
	},

	/*
	 * The editor's values for connection s (null: a new one). Field names
	 * are the keys of save()'s v.
	 */
	read(s) {
		const n = s?.['.name'];
		const proto = s?.proto || 'dhcp';
		const ppp = proto == 'pppoe';
		const map = proto == 'map';
		const [ port, vid ] = String(s?.device || '').split('.');
		const comp = n ? this.companion(n) : null;
		const c6 = comp?.ours ? comp.s : null;
		const dns = L.toArray(s?.dns);
		const d4 = ppp ? dns.filter((a) => a.indexOf(':') < 0) : dns;
		/* PPPoE: IPv6 DNS on "<n>6" (wan6 on @wan, like GL.iNet); an old PPPoE on
		   "ipv6 auto" (the dynamic <n>_6) kept them on the connection itself */
		const d6w = ppp ? dns.filter((a) => a.indexOf(':') >= 0) : [];
		const d6 = d6w.concat(L.toArray(c6?.dns));
		const ka = String(s?.keepalive || '').split(/[\s,]+/).filter(Boolean);
		const [ addr, bits ] = proto == 'static' ? (set.cidr(s) || '').split('/') : [];
		const pd = String((ppp && !c6 ? s?.reqprefix : c6?.reqprefix) || '');
		let mode = s ? 'off' : 'dhcpv6';

		if (ppp && s.ipv6 != '0')
			mode = c6 ? (c6.proto == 'static' ? 'static' : slaac(c6) ? 'slaac' : 'dhcpv6') : s.ipv6 == '1' ? 'off' : s.reqprefix == 'no' ? 'slaac' : 'dhcpv6';
		else if (!ppp && c6)
			mode = c6.proto == 'static' ? 'static' : slaac(c6) ? 'slaac' : 'dhcpv6';

		/* IPv6 Passthrough: DHCPv6 on the WAN, relayed to the LAN by odhcpd */
		if (c6?.cortex_v6pass == '1' && mode == 'dhcpv6')
			mode = 'passthrough';

		const mapv = Object.fromEntries(MAPKEYS.map(([ k, o ]) => [ k, map ? String(s[o] ?? '') : '' ]));

		return {
			port: port || '', tagged: !!vid, vlan: vid || '', proto: TUNNEL.test(proto) ? 'v4v6' : proto,
			v4v6: map ? (s.type == 'map-t' ? 'map-t' : 'map-e') : 'dslite', aftr: proto == 'dslite' ? s.peeraddr || '' : '', ...mapv,
			address: addr || '', netmask: bits ? set.bits2mask(+bits) : '', gateway: s?.gateway || '',
			user: s?.username || '', pass: s?.password || '',
			macaddr: s?.macaddr || '', mtu: s?.mtu || '', mtu1500: ppp && s.mtu == '1500',
			service: s?.service || '', ac: s?.ac || '', hostuniq: s?.host_uniq || '',
			lcpfail: ka[0] ?? '5', lcpint: ka[1] ?? (ka.length ? '5' : '1'), lcpadaptive: s?.keepalive_adaptive != '0',
			demand: s?.demand || '', padiattempts: s?.padi_attempts || '', paditimeout: s?.padi_timeout || '', pppdopts: s?.pppd_options || '',
			hostname: s?.hostname || '', vendorid: s?.vendorid || '', clientid: s?.clientid || '', sendopts: L.toArray(s?.sendopts),
			dns4auto: proto != 'static' && !(d4.length || s?.peerdns == '0' && !(ppp && d6w.length)),
			dns1: d4[0] || '', dns2: d4.slice(1).join(' '),
			extraips: n ? this.aliasIps(this.alias(n)) : [],
			v6mode: mode, v6opts: L.toArray(c6?.proto == 'dhcpv6' ? c6.sendopts : null),
			pdauto: !/^\d+$/.test(pd), pdsize: /^\d+$/.test(pd) ? pd : '',
			dns6auto: !(d6.length || c6?.peerdns == '0'),
			dns6a: d6[0] || '', dns6b: d6.slice(1).join(' '),
			ip6addr: L.toArray(c6?.proto == 'static' ? c6.ip6addr : null).join(' '),
			ip6gw: c6?.proto == 'static' ? c6.ip6gw || '' : '',
			ip6prefix: L.toArray(c6?.proto == 'static' ? c6.ip6prefix : null).join(' ')
		};
	},

	/* the setup wizard's keys: dnsmode/dns and a v6 boolean */
	compat(v, was) {
		const o = Object.assign({}, v);

		if (o.dnsmode !== undefined && o.dns4auto === undefined) {
			const l = dnsServers(o.dns).filter((a) => o.proto != 'pppoe' || a.indexOf(':') < 0);
			/* "manual" with only IPv6 servers (PPPoE): IPv4 stays as read */
			const auto = o.dnsmode != 'manual' || !l.length && o.proto == was.proto && was.dns4auto;

			Object.assign(o, { dns4auto: o.proto != 'static' && auto, dns1: l[0] || '', dns2: l.slice(1).join(' ') });
		}

		/* v6: a DHCPv6 companion or PPPoE IPv6; any other IPv6 setup stays */
		if (o.v6 !== undefined && o.v6mode === undefined)
			o.v6mode = o.v6 ? (was.v6mode != 'off' ? was.v6mode : 'dhcpv6') : (was.v6mode == 'static' && o.proto != 'pppoe' ? 'static' : 'off');

		return o;
	},

	/*
	 * Stage connection n (null: a new one named v.name).
	 * v: read()'s fields, or the wizard's { port, tagged, vlan, proto,
	 *    address, netmask, gateway, user, pass, dnsmode, dns, v6, mtu, name }
	 * ports: the router's built-in Ethernet port names.
	 */
	save(n, v, ports) {
		const name = n || v.name;
		const put = (sid, k, x) => set.put('network', sid, k, x);
		const was = this.read(n ? uci.get('network', n) : null);
		const oldDev = n ? uci.get('network', n, 'device') : null;
		const c6 = n ? this.companion(n) : null;
		const al = n ? this.alias(n) : null;
		/* the zone as it is now, each time: from one read at the start, the IPv6
		   companion's join dropped the connection itself from the WAN zone */
		const join = (x) => {
			const z = this.wanZone();

			if (z && L.toArray(z.network).indexOf(x) < 0)
				set.put('firewall', z['.name'], 'network', L.toArray(z.network).concat([ x ]));
		};

		v = this.compat(v, was);
		const val0 = (k) => v[k] !== undefined ? v[k] : was[k];

		/* the UCI protocol: IPv4 over IPv6 is dslite or map */
		const tp = v.proto == 'v4v6' ? (val0('v4v6') == 'dslite' ? 'dslite' : 'map') : v.proto;
		const realWas = n ? uci.get('network', n, 'proto') : null;
		const tun = TUNNEL.test(tp);
		const protoCh = !n || realWas != tp;
		const ch = (...ks) => ks.some((k) => v[k] !== undefined && (protoCh || JSON.stringify(v[k]) !== JSON.stringify(was[k])));
		const val = (k) => v[k] !== undefined ? v[k] : was[k];
		const ppp = v.proto == 'pppoe';
		const dev = v.tagged ? `${v.port}.${v.vlan}` : v.port;
		const devCh = !!n && oldDev != dev;

		if (!n) {
			uci.add('network', 'interface', name);
			join(name);
		}

		put(name, 'proto', tp);
		put(name, 'device', dev);

		/* the old protocol's options go */
		if (n && protoCh) {
			(KEYS[realWas] || []).forEach((k) => put(name, k, null));
			if (v.proto == 'static') put(name, 'peerdns', null);
		}

		if (v.proto == 'static') {
			if (ch('address', 'netmask')) {
				put(name, 'ipaddr', v.address);
				put(name, 'netmask', v.netmask);
			}
			if (ch('gateway')) put(name, 'gateway', v.gateway);
		}
		else if (ppp) {
			if (ch('user')) put(name, 'username', v.user);
			if (ch('pass')) put(name, 'password', v.pass);
			[ [ 'service', 'service' ], [ 'ac', 'ac' ], [ 'hostuniq', 'host_uniq' ], [ 'demand', 'demand' ], [ 'padiattempts', 'padi_attempts' ],
				[ 'paditimeout', 'padi_timeout' ], [ 'pppdopts', 'pppd_options' ] ].forEach(([ k, o ]) => { if (ch(k)) putEq(name, o, v[k]); });
			if (ch('lcpfail', 'lcpint')) putEq(name, 'keepalive', `${val('lcpfail')} ${val('lcpint')}`, '5 1');
			if (ch('lcpadaptive')) putEq(name, 'keepalive_adaptive', v.lcpadaptive ? '1' : '0', '1');
		}
		else if (tun) {
			put(name, 'tunlink', `${name}6`);
			if (tp == 'dslite') {
				if (ch('aftr')) put(name, 'peeraddr', v.aftr);
			}
			else {
				if (ch('v4v6')) put(name, 'type', val('v4v6') == 'map-t' ? 'map-t' : 'map-e');
				MAPKEYS.forEach(([ k, o ]) => { if (ch(k)) putEq(name, o, v[k]); });
			}
		}
		else if (v.proto == 'dhcp') {
			[ 'hostname', 'vendorid', 'clientid', 'sendopts' ].forEach((k) => { if (ch(k)) putEq(name, k, v[k]); });
		}

		if (ch('macaddr')) putEq(name, 'macaddr', v.macaddr);

		/* MTU; "Use 1500 MTU" over PPPoE needs 1508-byte frames on the port */
		const was1500 = was.proto == 'pppoe' && was.mtu1500;
		const now1500 = ppp && (v.mtu1500 !== undefined ? !!v.mtu1500 : String(val('mtu')) == '1500');

		if (ch('mtu', 'mtu1500')) putEq(name, 'mtu', now1500 ? '1500' : v.mtu);

		const oldDevs = was1500 ? this.mtuDevs(oldDev) : [];
		const newDevs = now1500 ? this.mtuDevs(dev) : [];

		if (oldDevs.join() != newDevs.join()) {
			oldDevs.filter((d) => newDevs.indexOf(d) < 0).forEach((d) => this.devMtu(d, false, name));
			newDevs.forEach((d) => this.devMtu(d, true, name));
		}

		const mode = val('v6mode');
		/* IPv6: "<name>6", also over PPPoE (DHCPv6 on "@<name>" with "ipv6 1" on
		   the PPPoE side, as GL.iNet does): a named interface for DDNS, the
		   firewall and failover, not netifd's dynamic "<name>_6" */
		const six = `${name}6`;
		const cs = c6?.ours ? c6.s : null;
		const csProto = cs?.proto;
		const csDev = cs?.device;
		const pass = mode == 'passthrough';
		const want = mode == 'off' ? null : mode == 'static' ? 'static' : 'dhcpv6';
		const v6ch = ch('v6mode', 'pdauto', 'pdsize');
		const pd = val('pdauto') ? 'auto' : String(val('pdsize'));
		/* an old PPPoE on "ipv6 auto" (uci-defaults converts it at upgrade) changes
		   only when its IPv6 settings or the protocol do */
		const oldAuto = ppp && !cs && !v6ch && !protoCh;

		/* DNS: IPv4 servers on the interface, IPv6 ones on "<name>6" (an old
		   PPPoE on "ipv6 auto" keeps them on the interface) */
		const l4 = [ val('dns1'), ...dnsServers(val('dns2')) ].filter(Boolean);
		const l6 = [ val('dns6a'), ...dnsServers(val('dns6b')) ].filter(Boolean);
		const man4 = v.proto == 'static' || !val('dns4auto');

		if (ppp && ch('dns4auto', 'dns1', 'dns2', 'dns6auto', 'dns6a', 'dns6b', 'v6mode')) {
			const man6 = oldAuto && mode != 'off' && l6.length > 0 && !val('dns6auto');

			putEq(name, 'peerdns', man4 || man6 ? '0' : null, '1');
			putEq(name, 'dns', (man4 ? l4 : []).concat(man6 ? l6 : []));
		}
		else if (!ppp && ch('dns4auto', 'dns1', 'dns2')) {
			if (v.proto != 'static') putEq(name, 'peerdns', man4 ? '0' : null, '1');
			putEq(name, 'dns', man4 ? l4 : null);
		}

		/* additional IPv4 addresses */
		if (ch('extraips')) this.aliasSave(name, val('extraips'), al, join);


		if (ppp && (v6ch || protoCh)) {
			put(name, 'ipv6', mode == 'off' ? '0' : '1');
			put(name, 'reqprefix', null);
		}

		if (v6ch || protoCh) {
			this.relay6(six, want && pass);
		}

		if (c6 && !c6.ours) {
			/* another interface has the name: left alone (the editor refuses) */
		}
		else if (oldAuto) {
			/* left as it is */
		}
		else if (!want) {
			if (cs && (v6ch || protoCh)) this.drop(six);
		}
		else {
			if (!cs) {
				uci.add('network', 'interface', six);
				join(six);
			}

			put(six, 'cortex_v6pass', pass ? '1' : null);
			/* one tunnel: the connection's own, not another one from DHCPv6 */
			putEq(six, 'iface_dslite', tun ? '0' : null);
			putEq(six, 'iface_map', tun ? '0' : null);
			if (!cs || v6ch || protoCh || devCh) {
				put(six, 'proto', want);
				put(six, 'device', ppp || csDev == `@${name}` ? `@${name}` : dev);
				if (cs && csProto != want)
					(want == 'static' ? [ 'reqaddress', 'reqprefix', 'sendopts', 'peerdns' ] : [ 'ip6addr', 'ip6gw', 'ip6prefix' ]).forEach((k) => put(six, k, null));
				if (want == 'dhcpv6') {
					putEq(six, 'reqaddress', mode == 'slaac' ? 'none' : 'try', 'try');
					putEq(six, 'reqprefix', mode == 'slaac' ? 'no' : pd, 'auto');
				}
			}

			const fresh = !cs || csProto != want;

			if (want == 'dhcpv6' && (fresh || ch('v6opts'))) putEq(six, 'sendopts', val('v6opts'));
			if (want == 'static' && (fresh || ch('ip6addr', 'ip6gw', 'ip6prefix'))) {
				putEq(six, 'ip6addr', one(dnsServers(val('ip6addr'))));
				putEq(six, 'ip6gw', val('ip6gw'));
				putEq(six, 'ip6prefix', one(dnsServers(val('ip6prefix'))));
			}
			if (fresh || v6ch || ch('dns6auto', 'dns6a', 'dns6b')) {
				const man6 = want == 'static' || !val('dns6auto');

				if (want != 'static') putEq(six, 'peerdns', man6 ? '0' : null, '1');
				putEq(six, 'dns', man6 ? l6 : null);
			}
		}

		this.leaveLan(v.port);
	},

	/* the port leaves the LAN bridge */
	leaveLan(port) {
		this.portMac(port, true);

		const b = this.bridge();

		if (b && L.toArray(b.ports).indexOf(port) >= 0) {
			const vm = vlan.model(vui.io);	/* before the port list changes */
			const rest = L.toArray(b.ports).filter((p) => p != port);

			set.put('network', b['.name'], 'ports', rest.length ? rest : null);
			/* no port left: the LAN stays up for Wi-Fi and USB adapters */
			if (!rest.length) set.put('network', b['.name'], 'bridge_empty', '1');

			/* and every bridge VLAN (cortex/vlan.js) */
			if (vm?.filtering)
				vlan.write(vui.io, vm, { ports: rest });
		}
	},

	/* LAN ports that all have the LAN's MAC address (Flint 2): as a WAN each
	   needs its own, or two WANs on one router in front are one device to it.
	   neophoenix.portmac (26-neophoenix-portmac) has them; the other routers'
	   ports have their own already, and no such section. A MAC address set by
	   hand on the connection (MAC Address Clone) or the port wins. */
	portMac(port, on) {
		const mac = uci.get('neophoenix', 'portmac', port);

		if (!mac) return;

		const sec = uci.sections('network', 'device').filter((x) => x.name == port)[0];
		const own = on && !uci.sections('network', 'interface').some((s) => s.macaddr && s.cortex_lan != '1' && this.portOf(s['.name']) == port);

		if (own) {
			if (sec?.macaddr) return;
			const sid = sec?.['.name'] || uci.add('network', 'device');

			if (!sec) set.put('network', sid, 'name', port);
			set.put('network', sid, 'macaddr', mac);
		}
		else if (sec?.macaddr == mac) {
			if (Object.keys(sec).some((k) => k[0] != '.' && k != 'name' && k != 'macaddr'))
				set.put('network', sec['.name'], 'macaddr', null);
			else
				uci.remove('network', sec['.name']);
		}
	},

	/* additional addresses: "<name>_ip" (or a free name) on "@<name>" */
	aliasSave(name, list, al, join) {
		if (!list.length) {
			if (al) this.drop(al['.name']);
			return;
		}

		if (al && same(this.aliasIps(al), list))
			return;

		let sid = al?.['.name'];

		if (!sid) {
			sid = `${name}_ip`;
			for (let i = 2; uci.get('network', sid); i++)
				sid = `${name}_ip${i}`;
			uci.add('network', 'interface', sid);
			join(sid);
			set.put('network', sid, 'proto', 'static');
			set.put('network', sid, 'device', `@${name}`);
		}

		set.put('network', sid, 'ipaddr', list);
		set.put('network', sid, 'netmask', null);
	},

	/* "mtu 1508" on device d: a "config device" section, reused or created;
	   released only when no other PPPoE connection at 1500 uses d */
	devMtu(d, on, self) {
		const sec = uci.sections('network', 'device').filter((x) => x.name == d)[0];

		if (on) {
			const sid = sec?.['.name'] || uci.add('network', 'device');

			if (!sec) set.put('network', sid, 'name', d);
			if (!(+uci.get('network', sid, 'mtu') >= 1508)) set.put('network', sid, 'mtu', '1508');
			return;
		}

		if (!sec || sec.mtu != '1508' || this.wans().some((w) => w['.name'] != self && w.proto == 'pppoe' && w.mtu == '1500' && this.mtuDevs(w.device).indexOf(d) >= 0))
			return;

		if (Object.keys(sec).some((k) => k[0] != '.' && k != 'name' && k != 'mtu'))
			set.put('network', sec['.name'], 'mtu', null);
		else
			uci.remove('network', sec['.name']);
	},

	/* an interface and its firewall zone membership */
	/*
	 * IPv6 Passthrough: odhcpd relays RA, DHCPv6 and NDP between the WAN6
	 * interface (master) and the LAN, so LAN clients get addresses from the
	 * ISP's own /64, as if connected directly. Off: the LAN goes back to
	 * odhcpd's server mode with the delegated prefix.
	 */
	relay6(six, on) {
		if (!uci.sections('dhcp').length) return;
		const lan = uci.sections('dhcp', 'dhcp').filter((s) => s.interface == 'lan')[0];

		/* turned off on one connection while another one still has it: stays */
		if (!on && uci.sections('network', 'interface').some((s) => s['.name'] != six && s.cortex_v6pass == '1')) return;
		let w = uci.sections('dhcp', 'dhcp').filter((s) => s.interface == six)[0]?.['.name'];

		if (on && !w) {
			w = uci.add('dhcp', 'dhcp', six);
			uci.set('dhcp', w, 'interface', six);
			uci.set('dhcp', w, 'ignore', '1');
		}
		if (w) {
			set.put('dhcp', w, 'master', on ? '1' : null);
			[ 'ra', 'dhcpv6', 'ndp' ].forEach((k) => set.put('dhcp', w, k, on ? 'relay' : null));
		}
		/* networks sharing the LAN's IPv6 (Share LAN /64) follow: in the relay
		   while Passthrough is on (the LAN owns no prefix then), else the
		   shared /64 by RA (the same as beryl7-ip6mode sync) */
		const shared = uci.sections('network', 'interface').filter((s) => s.cortex_ip6share == '1' && !/^(wireguard|amneziawg|openvpn)$/.test(s.proto || ''))
			.map((s) => uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == s['.name'])[0]).filter(Boolean);

		shared.forEach((d) => {
			set.put('dhcp', d['.name'], 'ndp', 'relay');
			set.put('dhcp', d['.name'], 'ra', on ? 'relay' : 'server');
			set.put('dhcp', d['.name'], 'dhcpv6', on ? 'relay' : 'disabled');
			set.put('dhcp', d['.name'], 'ra_slaac', on ? null : '1');
			set.put('dhcp', d['.name'], 'ra_offlink', on ? null : '1');
		});
		if (lan) {
			/* (beryl7-ip6mode: Passthrough waiting while a PPPoE line is in use) */
			set.put('dhcp', lan['.name'], 'cortex_v6auto', null);
			set.put('dhcp', lan['.name'], 'ra', on ? 'relay' : 'server');
			set.put('dhcp', lan['.name'], 'dhcpv6', on ? 'relay' : 'server');
			if (!on) set.put('dhcp', lan['.name'], 'ra_default', lan.ra_default ?? '1');
			/* the NDP relay stays on while a network shares the LAN's /64 */
			set.put('dhcp', lan['.name'], 'ndp', on || shared.length ? 'relay' : null);
		}
	},

	drop(sid) {
		uci.remove('network', sid);
		uci.sections('firewall', 'zone').forEach((z) => {
			const l = L.toArray(z.network);

			if (l.indexOf(sid) >= 0) set.put('firewall', z['.name'], 'network', l.filter((x) => x != sid));
		});
	},

	remove(n, ports) {
		const s = uci.get('network', n);
		const port = String(s?.device || '').split('.')[0];
		const al = this.alias(n);

		if (s?.proto == 'pppoe' && s.mtu == '1500')
			this.mtuDevs(s.device).forEach((d) => this.devMtu(d, false, n));
		if (this.companion(n)?.ours) this.drop(`${n}6`);
		if (al) this.drop(al['.name']);
		/* its ONU/ONT access (cortex/onu.js): the interface and its route */
		uci.sections('network').filter((x) => x.cortex_onu == n).forEach((x) => x['.type'] == 'interface' ? this.drop(x['.name']) : uci.remove('network', x['.name']));
		this.drop(n);

		/* give the port back to the LAN when nothing else uses it */
		const used = uci.sections('network', 'interface').some((x) => x.cortex_lan != '1' && String(x.device || '').split('.')[0] == port);

		if (port && (ports || []).indexOf(port) >= 0 && !used)
			this.joinLan(port);
	},

	joinLan(port) {
		this.portMac(port, false);

		const b = this.bridge();

		if (b && L.toArray(b.ports).indexOf(port) < 0) {
			const vm = vlan.model(vui.io);
			const all = L.toArray(b.ports).concat([ port ]);

			set.put('network', b['.name'], 'ports', all);

			/* back as Default untagged + Allow All */
			if (vm?.filtering)
				vlan.write(vui.io, vm, { ports: all });
		}
	}
});
