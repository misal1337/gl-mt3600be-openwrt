'use strict';
'require view';
'require cortex.data as data';
'require dom';
'require uci';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.fw as fw';
'require rpc';

const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

/*
 * Settings > Policy Engine > Policy Table (UniFi Network 11.1): every
 * policy in one table: firewall rules (and, with View Default Policies,
 * the zone verdicts and masquerading), port forwards, NAT rules, DNS
 * records, policy-based routes and static routes, with 11.1's filter
 * column (Policy Type, Action, Protocols, Source, Destination, Interface).
 * Firewall rules, port forwards and DNS records open their editors in the
 * drawer; edits are staged as UCI. Replaces Firewall & Security
 * (admin/settings/security). Licensed to the public under the Apache
 * License 2.0.
 */

const on = (s) => s.enabled != '0';
const list = (v) => L.toArray(v).join(' ').split(/[\s,]+/).filter(Boolean);
const proto = (s) => L.toArray(s.proto).join(' ').toLowerCase() || 'tcp udp';
const protoVal = (s, p) => s && proto(s) == p ? (s.proto ?? null) : (p == 'tcp udp' ? [ 'tcp', 'udp' ] : p);
const TYPES = [ [ 'all', _('All Policies') ], [ 'dns', _('DNS Records') ], [ 'rule', _('Firewall') ], [ 'nat', _('NAT Rules') ],
	[ 'pbr', _('Policy-Based Routes') ], [ 'redirect', _('Port Forwarding') ], [ 'route', _('Static Routes') ] ];
const TNAME = Object.fromEntries(TYPES);
const FACETS = [ [ 'action', _('Action') ], [ 'proto', _('Protocols') ], [ 'src', _('Source') ], [ 'dst', _('Destination') ], [ 'iface', _('Interface') ] ];

return view.extend({
	load() {
		return Promise.all([ fw.load(), set.quiet(uci.load('dhcp'), null), set.quiet(uci.load('neophoenix'), null), L.resolveDefault(callIsp(), null) ])
			.then(([ m, , , isp ]) => { this.isp = isp; return m; });
	},

	render(m) {
		this.m = m;
		this.type = 'all';
		this.defs = true;
		this.sel = {};
		this.pg = {};
		this.root = E('div', { 'class': 'u-set u-pt' });
		this.list();

		return this.root;
	},

	/* Every policy as a row: { type, sub, name, enabled, builtin, action, proto, srcZone, src[], dstZone, dst[], dport[], iface, open() } */
	rows() {
		const m = this.m;
		const back = () => this.list();
		const nets = (z) => m.nets(m.zone(z)).map((n) => data.connName(n)).join(', ');
		const go = (path) => () => location.href = L.url(path);
		const out = m.policies().map((p) => ({
			type: p.kind == 'redirect' ? 'redirect' : 'rule', sub: p.kind == 'redirect' ? _('Port Forwarding') : _('Firewall'), builtin: p.kind == 'builtin',
			name: p.name, enabled: p.enabled !== false, action: fw.ACTION[p.action] || p.action, proto: p.protoText,
			srcZone: m.label(p.src), src: p.srcAddr, dstZone: m.label(p.dest), dst: p.destAddr, dport: p.destPort,
			iface: p.kind == 'redirect' ? nets(p.src) : p.s?.device || '',
			open: p.kind == 'rule' ? () => fw.editRule(this.root, m, p.s, null, back) : p.kind == 'redirect' ? () => this.editFwd(p.s)
				: () => location.href = L.url('admin/settings/policy/zones') + fw.pairHash(p.src, p.dest)
		}));

		m.zones().filter((z) => z.masq == '1').forEach((z) => out.push({ type: 'nat', sub: _('Masquerade NAT'), builtin: true, enabled: true,
			name: _('Masquerade to %s').format(m.label(z.name)), action: fw.ACTION.SNAT, proto: _('All'), srcZone: '', src: list(z.masq_src),
			dstZone: m.label(z.name), dst: list(z.masq_dest), dport: [], iface: nets(z.name), open: go('admin/settings/policy/zones') }));

		uci.sections('firewall', 'nat').concat(uci.sections('firewall', 'redirect').filter((s) => (s.target || '').toUpperCase() == 'SNAT')).forEach((s) => {
			const t = (s.target || (s['.type'] == 'nat' ? 'SNAT' : 'DNAT')).toUpperCase();

			out.push({ type: 'nat', sub: t == 'MASQUERADE' ? _('Masquerade NAT') : _('Source NAT'), name: s.name || s['.name'], enabled: on(s),
				action: fw.ACTION[t == 'MASQUERADE' ? 'SNAT' : t] || t, proto: s.proto ? m.protoText(s) : _('All'), srcZone: s.src ? m.label(s.src) : '',
				src: list(s.src_ip), dstZone: s.dest ? m.label(s.dest) : '', dst: list(s.dest_ip), dport: list(s.dest_port),
				iface: s.device || (s.src ? nets(s.src) : ''), open: go(s['.type'] == 'nat' ? 'admin/network/firewall/snats' : 'admin/network/firewall/forwards') });
		});

		uci.sections('dhcp', 'domain').concat(uci.sections('dhcp', 'cname')).forEach((s) => {
			const cname = s['.type'] == 'cname';
			const to = cname ? s.target : s.ip;

			out.push({ type: 'dns', sub: cname ? _('DNS Alias (CNAME)') : String(to || '').indexOf(':') >= 0 ? _('DNS Host (AAAA)') : _('DNS Host (A)'),
				name: (cname ? s.cname : s.name) || s['.name'], enabled: true, action: _('Resolve'), proto: '', srcZone: '', src: [], dstZone: '',
				dst: list(to), dport: [], iface: '', open: cname ? go('admin/network/dhcp') : () => this.editDns(s) });
		});

		uci.sections('network', 'rule').concat(uci.sections('network', 'rule6')).forEach((s) => out.push({ type: 'pbr', sub: _('Policy-Based Route'),
			name: s.name || _('Lookup table %s').format(s.lookup || '-'), enabled: s.disabled != '1', action: _('Route'), proto: s.ipproto || _('All'),
			srcZone: '', src: list(s.src), dstZone: '', dst: list(s.dest), dport: list(s.dest_port), iface: (s.in || s.out || '').toUpperCase(),
			open: go('admin/network/routes') }));

		uci.sections('network', 'route').concat(uci.sections('network', 'route6')).forEach((s) => {
			const dst = s.target ? (s.netmask && s.target.indexOf('/') < 0 ? `${s.target}/${set.mask2bits(s.netmask)}` : s.target) : _('Any');

			out.push({ type: 'route', sub: _('Static Route'), name: s.name || dst, enabled: s.disabled != '1', action: s.gateway ? _('Route via %s').format(s.gateway) : _('Route'),
				proto: _('All'), srcZone: '', src: [], dstZone: '', dst: [ dst ], dport: [], iface: (s.interface || '').toUpperCase(),
				open: () => location.href = `${L.url('admin/settings/policy/routing')}#route=${encodeURIComponent(s['.name'])}` });
		});

		return out;
	},

	/* the values a row offers to a filter; Source/Destination: zone, then addresses or Any */
	vals(r, k) {
		const ends = (z, a) => (z && z != _('Any') ? [ `z:${z}` ] : []).concat(a.length ? a.map((x) => `a:${x}`) : [ '*' ]);

		return k == 'src' ? ends(r.srcZone, r.src) : k == 'dst' ? ends(r.dstZone, r.dst) : k == 'iface' ? list(r.iface) : r[k] ? [ r[k] ] : [];
	},

	list() {
		const all = this.rows().filter((r) => this.defs || !r.builtin);
		const n = (t) => all.filter((r) => t == 'all' || r.type == t).length;

		if (!n(this.type)) this.type = 'all';

		const typed = all.filter((r) => this.type == 'all' || r.type == this.type);
		const pass = (r, skip) => FACETS.every(([ k ]) => k == skip || !this.sel[k]?.size || this.vals(r, k).some((v) => this.sel[k].has(v)));
		const rows = typed.filter((r) => pass(r));
		const redraw = () => { this.pg.page = 0; this.list(); };
		const defs = this.rows().filter((r) => r.builtin).length;
		const radio = ([ k, t ]) => E('label', { 'class': `u-check${n(k) || k == 'all' ? '' : ' u-fdis'}` }, [
			E('input', { 'type': 'radio', 'name': 'u-ptype', 'checked': this.type == k ? '' : null, 'disabled': n(k) || k == 'all' ? null : '',
				'change': () => { this.type = k; redraw(); } }),
			E('span', {}, [ k == 'all' ? t : `${t} (${n(k)})` ]) ]);
		/* one facet: its values with counts (over the rows the other filters leave) */
		const facet = ([ k, title ]) => {
			const cnt = new Map();
			const sel = this.sel[k] || new Set();

			typed.filter((r) => pass(r, k)).forEach((r) => new Set(this.vals(r, k)).forEach((v) => cnt.set(v, (cnt.get(v) || 0) + 1)));
			sel.forEach((v) => cnt.has(v) || cnt.set(v, 0));

			if (!cnt.size)
				return '';

			const kinds = k == 'src' || k == 'dst' ? [ [ '*', _('Any') ], [ 'z:', _('Zones') ], [ 'a:', _('IP Addresses') ] ] : [ [ '', '' ] ];
			const body = [];

			kinds.forEach(([ pre, cap ]) => {
				const vs = [ ...cnt.keys() ].filter((v) => pre == '*' ? v == '*' : v != '*' && v.startsWith(pre)).sort((a, b) => cnt.get(b) - cnt.get(a) || a.localeCompare(b));

				if (!vs.length) return;
				if (cap) body.push(E('div', { 'class': 'u-pt-cap' }, [ cap ]));

				vs.forEach((v) => body.push(cui.check(v == '*' ? _('Any') : v.replace(/^[za]:/, ''), cnt.get(v), sel.has(v), (c) => {
					c ? sel.add(v) : sel.delete(v);
					this.sel[k] = sel;
					redraw();
				})));
			});

			return cui.group(`pt-${k}`, title, body);
		};
		const [ shown, foot ] = fw.pager(rows, this.pg, () => this.list(), 25);
		const many = (a) => a.length ? a.join(', ') : _('Any');

		dom.content(this.root, [
			E('div', { 'class': 'u-pt-side' }, [
				E('button', { 'type': 'button', 'class': 'btn u-pt-new', 'click': () => this.create() }, [ _('Create New Policy') ]),
				E('label', { 'class': 'u-check u-pt-defs' }, [ E('input', { 'type': 'checkbox', 'checked': this.defs ? '' : null,
					'change': (ev) => { this.defs = ev.target.checked; redraw(); } }), E('span', {}, [ _('View Default Policies (%d)').format(defs) ]) ]),
				cui.group('pt-type', _('Policy Type'), E('div', { 'role': 'radiogroup', 'aria-label': _('Policy Type') }, TYPES.map(radio))),
				...FACETS.map(facet),
				E('button', { 'type': 'button', 'class': 'u-link u-pt-clear', 'disabled': Object.values(this.sel).some((s) => s.size) ? null : '',
					'click': () => { this.sel = {}; redraw(); } }, [ _('Clear Filters') ])
			]),
			E('div', { 'class': 'u-pt-main' }, [
				set.table([
					[ _('Name'), (r) => E('span', { 'class': `u-sc-name${r.enabled ? '' : ' u-muted'}` }, [ r.name ]) ],
					[ _('Policy Type'), (r) => r.sub ],
					[ _('Action'), (r) => r.action ],
					[ _('Protocol'), (r) => r.proto || '-' ],
					[ _('Src. Zone'), (r) => r.srcZone || '-' ],
					[ _('Source'), (r) => r.type == 'dns' ? '-' : many(r.src) ],
					[ _('Dst. Zone'), (r) => r.dstZone || '-' ],
					[ _('Destination'), (r) => many(r.dst) ],
					[ _('Dst. Port'), (r) => r.type == 'dns' ? '-' : many(r.dport) ],
					[ _('Interface'), (r) => r.iface || '-' ]
				], shown, (r) => r.open(), _('No matching policies.')),
				foot,
				set.links([ [ _('Zones'), L.url('admin/settings/policy/zones') ], [ _('Manage'), L.url('admin/network/firewall/rules') ] ])
			])
		]);
	},

	/* 11.1's Create New Policy: pick the kind first */
	create() {
		const back = () => this.list();
		const pick = (icon, label, fn) => E('button', { 'type': 'button', 'class': 'btn', 'click': () => { ui.hideModal(); fn(); } }, [ cui.icon(icon), label ]);

		ui.showModal(_('Create New Policy'), [
			E('div', { 'class': 'u-pt-kinds' }, [
				pick('shield', _('Firewall Policy'), () => fw.editRule(this.root, this.m, null, null, back)),
				pick('external-link', _('Port Forward'), () => this.editFwd(null)),
				pick('globe', _('DNS Record'), () => this.editDns(null)),
				pick('route', _('Static Route'), () => location.href = `${L.url('admin/settings/policy/routing')}#new`),
				pick('arrow-down-up', _('NAT Rule (LuCI)'), () => location.href = L.url('admin/network/firewall/snats'))
			]),
			E('div', { 'class': 'right' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]) ])
		]);
	},

	host(s, title, f, save, remove) {
		cui.drawer(title, (close) => set.editor({
			title, creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save, remove, removeLabel: _('Remove Policy')
		}));
	},

	/* a DNS host record (dnsmasq "domain": name -> address) */
	editDns(s) {
		const f = new set.Form();

		f.input('name', _('Domain Name'), s?.name || '', { placeholder: 'nas.lan', validate: (v) => /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(v) ? null : _('Enter a host name.') });
		f.input('ip', _('IP Address'), s?.ip || '', { placeholder: '192.168.1.20', validate: (v) => set.IP4.test(v) || /^[0-9a-fA-F:]+$/.test(v) && v.indexOf(':') >= 0 ? null : _('Enter an IPv4 or IPv6 address.') });

		this.host(s, s ? s.name : _('Create DNS Record'), f, (v) => {
			const sid = s ? s['.name'] : uci.add('dhcp', 'domain');

			set.put('dhcp', sid, 'name', v.name);
			set.put('dhcp', sid, 'ip', v.ip);
		}, s ? () => uci.remove('dhcp', s['.name']) : null);
	},

	/*
	 * The port-forward editor in the drawer, in the 10.6 policy order:
	 * Name, Source Zone (any or IP) with its port, Action, Destination
	 * (forward IP and port), then IP version and protocol. Values fw4's DNAT
	 * cannot match are shown disabled.
	 */
	editFwd(s) {
		const f = new set.Form();
		/* each zone with what is in it: WAN 1 · AT&T, WAN 2 · Verizon (WAN Priority order) */
		const zones = this.m.zones().map((z) => set.zoneChoice(z, this.isp));
		const lan = (/^(\d+\.\d+\.\d+)\./.exec(L.toArray(uci.get('network', 'lan', 'ipaddr'))[0] || '') || [])[1];
		const NA = true;

		f.input('name', _('Name'), s?.name || '', { validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? on(s) : true);
		f.head(_('Source Zone'));
		f.pick('src', '', s?.src || 'wan', zones, { help: _('Where the connections come from; normally the Internet (WAN). A forward from the WAN zone opens the port on every connection in it.') });
		f.radios('src_kind', '', L.toArray(s?.src_ip).length ? 'ip' : 'any', [ [ 'any', _('Any') ], [ 'device', _('Device'), NA ], [ 'ip', _('IP') ] ]);
		f.input('src_ip', '', L.toArray(s?.src_ip).join(' '), { show: (v) => v.src_kind == 'ip', placeholder: '203.0.113.0/24',
			validate: (v, all) => all.src_kind != 'ip' || (v && v.split(/\s+/).every((x) => /^[\d.]+(\/\d+)?$/.test(x))) ? null : _('IPv4 addresses or subnets.') });
		f.radios('src_pk', _('Port'), 'specific', [ [ 'any', _('Any'), NA ], [ 'specific', _('Specific') ], [ 'list', _('List'), NA ] ],
			{ help: _('A port forward always matches one external port or range.') });
		f.input('src_dport', '', s?.src_dport || '', { placeholder: '8080', validate: (v) => set.vPort(v, true) });
		f.head(_('Action'));
		f.radios('action', '', 'fwd', [ [ 'fwd', _('Forward') ] ]);
		f.head(_('Destination'));
		f.input('dest_ip', _('Forward IP'), s?.dest_ip || '', { placeholder: lan ? `${lan}.20` : '192.168.1.20', validate: (v) => set.vIp(v, true) });
		f.input('dest_port', _('Forward Port'), s?.dest_port || '', { placeholder: _('same'), validate: (v) => set.vPort(v) });
		f.head('');
		f.radios('family', _('IP Version'), 'ipv4', [ [ 'any', _('Both'), NA ], [ 'ipv4', 'IPv4' ], [ 'ipv6', 'IPv6', NA ] ], { help: _('Port forwarding (DNAT) applies to IPv4.') });
		f.radios('proto', _('Protocol'), s ? proto(s) : 'tcp udp', [ [ 'tcp udp', 'TCP/UDP' ], [ 'tcp', 'TCP' ], [ 'udp', 'UDP' ] ]);
		f.fold();
		f.pick('dest', _('Destination Zone'), s ? (s.dest ?? '') : 'lan', [ [ '', _('Automatic') ] ].concat(zones), { adv: true });

		this.host(s, s ? (s.name || _('Port Forward')) : _('Create New Port Forward'), f, (v) => {
			const sid = s ? s['.name'] : uci.add('firewall', 'redirect');
			const put = (k, val) => set.put('firewall', sid, k, val);

			put('name', v.name);
			put('enabled', v.enabled ? (s?.enabled == '1' ? '1' : null) : '0');
			put('target', s && !s.target ? null : 'DNAT');
			put('src', v.src);
			put('dest', v.dest || null);
			put('proto', protoVal(s, v.proto));
			put('src_dport', v.src_dport);
			put('dest_ip', v.dest_ip);
			put('dest_port', v.dest_port);
			put('src_ip', v.src_kind == 'ip' ? v.src_ip.split(/\s+/).filter(Boolean) : []);

			if (!s) put('family', 'ipv4');
		}, s ? () => uci.remove('firewall', s['.name']) : null);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
