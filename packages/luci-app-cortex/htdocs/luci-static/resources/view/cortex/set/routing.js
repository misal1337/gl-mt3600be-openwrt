'use strict';
'require view';
'require cortex.data as data';
'require dom';
'require fs';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.fw as fw';
'require rpc';

/*
 * Settings > Policy Engine > Routing Table (UniFi Network 11.1): the routes
 * the kernel holds, read like LuCI's Status › Routing does (ip route show
 * table all; without that, netifd's interface dump), typed Connected,
 * Static, Policy Based or VPN, with filters by type, IP version, interface
 * and state. Static routes configured but not installed are listed too.
 * Create New Route stages a network route / route6 section. BGP and OSPF
 * need a routing daemon this firmware does not ship. Licensed to the
 * public under the Apache License 2.0.
 */

const VPN = /^(wireguard|openvpn|l2tp|pptp|vpnc|openconnect|strongswan|gre|gretap|grev6|vxlan)$/;
const SKIP = /^(local|broadcast|anycast|multicast|nat)$/;
const TYPES = [ [ 'all', _('All Routes') ], [ 'connected', _('Connected') ], [ 'static', _('Static') ], [ 'pbr', _('Policy Based') ], [ 'vpn', _('VPN') ] ];
const TNAME = Object.fromEntries(TYPES);

const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

const v6 = (a) => String(a).indexOf(':') >= 0;
const norm = (d) => d == 'default' ? null : d.indexOf('/') >= 0 ? d : `${d}/${v6(d) ? 128 : 32}`;

/* "a.b.c.d" + 24 -> "a.b.c.0/24" (IPv4 only; IPv6 as given) */
function net(addr, mask) {
	if (v6(addr)) return `${addr}/${mask}`;

	const n = set.ip2n(addr);

	return n == null ? `${addr}/${mask}` : `${set.n2ip(mask ? (n & ((0xffffffff << (32 - mask)) >>> 0)) >>> 0 : 0)}/${mask}`;
}

/* a UCI static route's destination as the kernel shows it */
function target(s) {
	const fam6 = s['.type'] == 'route6';
	const t = s.target || (fam6 ? '::/0' : '0.0.0.0/0');

	return t.indexOf('/') >= 0 ? t : s.netmask ? `${t}/${set.mask2bits(s.netmask)}` : `${t}/${fam6 ? 128 : 32}`;
}

return view.extend({
	load() {
		const ip = (f) => L.resolveDefault(fs.exec('/sbin/ip', [ f, 'route', 'show', 'table', 'all' ]), null).then((r) => r?.code === 0 && r.stdout ? r.stdout : null);

		return Promise.all([ set.useStyles(), Promise.all([ uci.load('network'), set.quiet(uci.load('firewall'), null), set.quiet(uci.load('neophoenix'), null) ]),
			set.ifaces(), ip('-4'), ip('-6'), L.resolveDefault(callIsp(), null) ]);
	},

	render([ , , ifaces, r4, r6, isp ]) {
		this.isp = isp;
		this.ifaces = ifaces || [];
		this.live = r4 != null || r6 != null ? this.parse(r4 || '', false).concat(this.parse(r6 || '', true)) : this.fromDump();
		this.type = 'all';
		this.sel = { fam: new Set(), iface: new Set(), state: new Set() };
		this.pg = {};
		this.root = E('div', { 'class': 'u-set u-pt' });
		this.list();

		const h = location.hash;
		const sid = /^#route=(.+)$/.exec(h);

		if (h == '#new' || sid) {
			history.replaceState(null, '', location.pathname);
			this.edit(sid ? uci.get('network', decodeURIComponent(sid[1])) : null);
		}

		return this.root;
	},

	/* the connection a companion belongs to: wan6 / wan_6 (DHCPv6 on the
	   WAN) and the repeater's trm_wwan6 are the same uplink as wan / trm_wwan */
	base(n) {
		const m = /^(.+?)_?6$/.exec(n || '');

		return m && uci.get('network', m[1]) && (uci.get('network', n, 'proto') == 'dhcpv6' || /^trm_/.test(n)) ? m[1] : n;
	},

	/* its IPv6 half, for an IPv6 route */
	companion6(n) {
		return [ `${n}6`, `${n}_6` ].filter((c) => uci.get('network', c) && (uci.get('network', c, 'proto') == 'dhcpv6' || /^trm_/.test(c)))[0] || null;
	},

	/* the WANs in WAN Priority's order (Settings › Internet; the Primary
	   first, as the dashboard numbers Internet 1, 2, 3), then the rest:
	   Ethernet WANs, USB, mobile, the repeater last */
	wanOrder() {
		const all = set.wans().filter((s) => s.proto != 'dhcpv6').map((s) => s['.name']);
		const o = L.toArray(uci.get('neophoenix', 'multiwan', 'order')).filter((n) => all.indexOf(n) >= 0);
		const rank = (n) => /^wan\d*$/.test(n) ? 0 : n == 'usb' ? 1 : n == 'mobile' ? 2 : /^trm_/.test(n) ? 4 : 3;

		return o.concat(all.filter((n) => o.indexOf(n) < 0).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)));
	},

	/* an interface as the editor and the table name it: WAN 1, WAN 2 (by priority), a VPN by its kind and name */
	ifLabel(n) {
		const b = this.base(n);
		const i = this.wanOrder().indexOf(b);
		const s = uci.get('network', b) || {};

		if (i >= 0) return `${_('WAN')} ${i + 1}`;
		if (s.proto == 'amneziawg') return `AmneziaWG (${s.cortex_label || b})`;
		if (s.proto == 'wireguard') return `WireGuard (${s.cortex_label || b})`;

		return data.connName(b);
	},

	/* a WAN's ISP ({ name, asn }), when the ISP lookup is on */
	ispOf(n) {
		const isp = this.isp;

		if (!isp?.enabled) return null;
		if (isp.wans?.[n]?.name) return isp.wans[n];

		return this.wanOrder().length == 1 && isp.name ? isp : null;
	},

	/* `ip route show table all` -> [{ dest, via, dev, table, metric, proto }] */
	parse(text, six) {
		return text.split('\n').map((l) => l.trim().split(/\s+/)).filter((t) => t[0] && !SKIP.test(t[0])).map((t) => {
			const r = { dest: t[0] };

			for (let i = 1; i < t.length - 1; i++)
				if (/^(via|dev|table|metric|proto|from)$/.test(t[i])) r[t[i]] = t[++i];

			r.dest = r.dest == 'default' ? (six ? '::/0' : '0.0.0.0/0') : norm(r.dest);

			return r;
		}).filter((r) => r.dev && r.table != 'local' && !/^(fe80::\/64|ff00::\/8)$/.test(r.dest));
	},

	/* netifd's view: the subnets and the routes of the interfaces that are up */
	fromDump() {
		const out = [];

		this.ifaces.filter((i) => i.up && i.interface != 'loopback').forEach((i) => {
			const dev = i.l3_device || i.device;

			(i['ipv4-address'] || []).concat(i['ipv6-address'] || []).forEach((a) => a.mask && out.push({ dest: net(a.address, a.mask), dev, proto: 'kernel' }));
			(i.route || []).forEach((r) => out.push({ dest: `${r.target}/${r.mask}`, via: /^(0\.0\.0\.0|::)$/.test(r.nexthop) ? null : r.nexthop, dev, metric: r.metric, table: r.table }));
		});

		return out;
	},

	ifOf(dev) {
		return this.ifaces.filter((i) => i.l3_device == dev || i.device == dev)[0];
	},

	rows() {
		const statics = uci.sections('network', 'route').concat(uci.sections('network', 'route6'));
		const seen = new Set();
		const rows = this.live.map((r) => {
			const ifc = this.ifOf(r.dev);
			const st = statics.filter((s) => target(s) == r.dest && (!s.interface || s.interface == ifc?.interface))[0];

			if (st) seen.add(st['.name']);

			return { dest: r.dest, via: r.via || '', iface: ifc ? this.ifLabel(ifc.interface) : r.dev, metric: r.metric || '', s: st, installed: true,
				type: st ? 'static' : VPN.test(ifc?.proto || '') ? 'vpn' : r.table && r.table != 'main' && r.table != '254' ? 'pbr' : 'connected',
				desc: st?.name || (r.table && r.table != 'main' ? _('Table %s').format(r.table) : '') };
		});

		statics.filter((s) => !seen.has(s['.name'])).forEach((s) => rows.push({ dest: target(s), via: s.gateway || '', iface: s.interface ? this.ifLabel(s.interface) : '',
			metric: s.metric || '', s, installed: false, type: 'static', desc: s.disabled == '1' ? _('Disabled') : _('Interface down') }));

		return rows;
	},

	list() {
		const all = this.rows();
		const vals = { fam: (r) => v6(r.dest) ? 'IPv6' : 'IPv4', iface: (r) => r.iface, state: (r) => r.installed ? _('Installed') : _('Not Installed') };
		const typed = all.filter((r) => this.type == 'all' || r.type == this.type);
		const pass = (r, skip) => Object.keys(vals).every((k) => k == skip || !this.sel[k].size || this.sel[k].has(vals[k](r)));
		const rows = typed.filter((r) => pass(r));
		const redraw = () => { this.pg.page = 0; this.list(); };
		const n = (t) => all.filter((r) => t == 'all' || r.type == t).length;
		const facet = (k, title) => {
			const cnt = new Map();

			typed.filter((r) => pass(r, k)).forEach((r) => cnt.set(vals[k](r), (cnt.get(vals[k](r)) || 0) + 1));
			this.sel[k].forEach((v) => cnt.has(v) || cnt.set(v, 0));

			return cnt.size ? cui.group(`rt-${k}`, title, [ ...cnt.keys() ].sort().map((v) => cui.check(v, cnt.get(v), this.sel[k].has(v), (c) => {
				c ? this.sel[k].add(v) : this.sel[k].delete(v);
				redraw();
			}))) : '';
		};
		const [ shown, foot ] = fw.pager(rows.sort((a, b) => v6(a.dest) - v6(b.dest) || a.dest.localeCompare(b.dest, undefined, { numeric: true })), this.pg, () => this.list(), 25);

		dom.content(this.root, [
			E('div', { 'class': 'u-pt-side' }, [
				E('button', { 'type': 'button', 'class': 'btn u-pt-new', 'click': () => this.edit(null) }, [ _('Create New Route') ]),
				E('div', { 'class': 'u-pt-types', 'role': 'radiogroup', 'aria-label': _('Route Type') }, TYPES.map(([ k, t ]) => E('label', { 'class': `u-check${n(k) || k == 'all' ? '' : ' u-fdis'}` }, [
					E('input', { 'type': 'radio', 'name': 'u-rtype', 'checked': this.type == k ? '' : null, 'disabled': n(k) || k == 'all' ? null : '',
						'change': () => { this.type = k; redraw(); } }), E('span', {}, [ `${t} (${n(k)})` ]) ]))),
				facet('fam', _('IP Version')),
				facet('iface', _('Interface')),
				facet('state', _('Route State')),
				E('button', { 'type': 'button', 'class': 'u-link u-pt-clear', 'disabled': Object.values(this.sel).some((s) => s.size) ? null : '',
					'click': () => { Object.values(this.sel).forEach((s) => s.clear()); redraw(); } }, [ _('Clear Filters') ])
			]),
			E('div', { 'class': 'u-pt-main' }, [
				set.table([
					[ _('Destination'), (r) => E('span', { 'class': r.installed ? null : 'u-muted' }, [ r.dest ]) ],
					[ _('Next Hop'), (r) => r.via || '-' ],
					[ _('Interface'), (r) => r.iface || '-' ],
					[ _('Type'), (r) => TNAME[r.type] ],
					[ _('Metric'), (r) => String(r.metric || '-') ],
					[ _('Description'), (r) => r.desc || '-' ]
				], shown, (r) => r.s ? this.edit(r.s) : null, _('No matching routes.')),
				foot,
				set.info(_('Static routes open their editor; the others come from the interfaces and VPNs. BGP and OSPF need a routing daemon (bird2 or FRR), which this firmware does not include.'))
			])
		]);
	},

	/* a static route (network route / route6) in the drawer */
	edit(s) {
		const f = new set.Form();
		/* one entry per connection (its IPv6 half folded in), the WANs first by priority */
		const order = this.wanOrder();
		const ifs = [ ...new Set(uci.sections('network', 'interface').map((i) => this.base(i['.name'])).filter((n) => n != 'loopback' && !/^onu_/.test(n) || n == this.base(s?.interface))) ]
			.sort((a, b) => ((order.indexOf(a) + 1) || 99) - ((order.indexOf(b) + 1) || 99) || this.ifLabel(a).localeCompare(this.ifLabel(b)));
		const choice = (n) => {
			const isp = order.indexOf(n) >= 0 ? this.ispOf(n) : null;
			const own = data.connName(n);
			const detail = [ isp?.name, /^WAN( \d+)?$/.test(own) ? null : own ].filter(Boolean).join(' · ');

			return [ n, this.ifLabel(n), isp?.asn ? `https://static.ui.com/asn/${+isp.asn}_101x101.png` : null, detail ];
		};
		const old = s ? target(s) : null;
		const vDest = (v) => {
			const m = /^([^/\s]+)\/(\d{1,3})$/.exec(v || '');

			if (!m || !(set.IP4.test(m[1]) ? +m[2] <= 32 : /^[0-9a-fA-F:]+$/.test(m[1]) && v6(m[1]) && +m[2] <= 128)) return _('Enter a destination with prefix length, e.g. 10.0.0.0/8.');
			if (s && v6(m[1]) != (s['.type'] == 'route6')) return _('An existing route keeps its IP version.');

			return null;
		};

		f.input('dest', _('Destination'), old || '', { placeholder: '10.20.0.0/16', validate: vDest });
		f.input('via', _('Next Hop'), s?.gateway || '', { placeholder: _('none (on-link)'),
			validate: (v, a) => !v || (v6(a.dest) ? v6(v) && /^[0-9a-fA-F:]+$/.test(v) : set.IP4.test(v)) ? null : _('A gateway address of the same IP version.') });
		f.pick('iface', _('Interface'), s ? this.base(s.interface) : order[0] || 'wan', ifs.map(choice),
			{ help: _('WANs are numbered by WAN Priority (Settings › Internet). An IPv6 route uses the connection\'s IPv6 side.') });
		f.input('metric', _('Metric'), s?.metric || '', { placeholder: '0', validate: (v) => !v || /^\d{1,9}$/.test(v) ? null : _('A number.') });
		f.check('enabled', _('Enabled'), s ? s.disabled != '1' : true);

		cui.drawer(s ? old : _('Create New Route'), (close) => set.editor({
			title: s ? old : _('Create New Route'), creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save: (v) => {
				const sid = s ? s['.name'] : uci.add('network', v6(v.dest) ? 'route6' : 'route');
				const put = (k, x) => set.put('network', sid, k, x);

				if (v.dest != old) {
					put('target', v.dest);
					put('netmask', null);
				}

				put('gateway', v.via);
				put('interface', v6(v.dest) && this.companion6(v.iface) || v.iface);
				put('metric', v.metric);
				put('disabled', v.enabled ? (s?.disabled == '1' ? null : s?.disabled ?? null) : '1');
			},
			remove: s ? () => uci.remove('network', s['.name']) : null,
			removeLabel: _('Remove Route')
		}));
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
