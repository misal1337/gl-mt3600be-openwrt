'use strict';
'require view';
'require cortex.data as data';
'require dom';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.fw as fw';
'require rpc';

const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

/*
 * Settings > Policy Engine > Policy Table (UniFi Network 11.1): every
 * policy in one table: firewall rules (and, with View Default Policies,
 * the zone verdicts and masquerading), port forwards, NAT rules, DNS
 * records, routes (devices by a chosen connection or VPN, policy-based and
 * static ones), with 11.1's filter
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
const TYPES = [ [ 'all', _('All Policies') ], [ 'rule', _('Firewall') ], [ 'route', _('Route') ], [ 'nat', _('NAT') ], [ 'dns', _('DNS') ], [ 'redirect', _('Port Forwarding') ] ];
const IP4 = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
const vNets = (v) => list(v).every((x) => IP4.test(x) && x.split(/[./]/).every((n, i) => +n <= (i < 4 ? 255 : 32)));
const DOMAIN = /^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,}$/i;
const FACETS = [ [ 'action', _('Action') ], [ 'proto', _('Protocols') ], [ 'src', _('Source') ], [ 'dst', _('Destination') ], [ 'iface', _('Interface') ] ];

return view.extend({
	load() {
		return Promise.all([ fw.load(), set.quiet(uci.load('dhcp'), null), set.quiet(uci.load('neophoenix'), null), L.resolveDefault(callIsp(), null),
			L.resolveDefault(data.load(false, { bandwidth: false }), null) ])
			.then(([ m, , , isp, snap ]) => {
				this.isp = isp;
				/* the devices to pick from: [ MAC, name (address) ] */
				m.devices = (snap?.clients || []).filter((c) => !c.gateway && !c.llonly && c.mac).map((c) => [ c.mac.toUpperCase(), c.ip && c.ip != c.display ? `${c.display} (${c.ip})` : c.display ])
					.sort((x, y) => x[1].localeCompare(y[1]));
				return m;
			});
	},

	render(m) {
		this.m = m;
		this.type = 'all';
		this.defs = true;
		this.sel = {};
		this.pg = {};
		this.root = E('div', { 'class': 'u-set u-pt' });
		const hash = location.hash;
		this.list();
		/* #fwd=<redirect>, #new-fwd: a port forward's pane (from Overview) */
		const fwd = uci.get('firewall', /^#fwd=([\w.@[\]-]+)$/.exec(hash)?.[1] || '-');
		if (fwd || hash == '#new-fwd') {
			history.replaceState(null, '', location.pathname);
			this.editFwd(fwd || null);
		}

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
				iface: s.device || (s.src ? nets(s.src) : ''), open: s['.type'] == 'nat' ? () => this.editNat(s) : go('admin/network/firewall/forwards') });
		});

		uci.sections('dhcp', 'domain').concat(uci.sections('dhcp', 'cname')).forEach((s) => {
			const cname = s['.type'] == 'cname';
			const to = cname ? s.target : s.ip;

			out.push({ type: 'dns', sub: cname ? _('DNS Alias (CNAME)') : String(to || '').indexOf(':') >= 0 ? _('DNS Host (AAAA)') : _('DNS Host (A)'),
				name: (cname ? s.cname : s.name) || s['.name'], enabled: true, action: _('Resolve'), proto: '', srcZone: '', src: [], dstZone: '',
				dst: list(to), dport: [], iface: '', open: () => this.editDns(s) });
		});

		uci.sections('neophoenix', 'route').forEach((s) => out.push({ type: 'route', sub: _('Route'), name: s.name || s['.name'], enabled: on(s),
			action: _('Route via %s').format(this.wayName(s.iface)), proto: _('All'), srcZone: '', src: list(s.src).map((x) => this.srcName(x)),
			dstZone: '', dst: list(s.domain).concat(list(s.dest)), dport: [], iface: this.wayName(s.iface), open: () => this.editRoute(s) }));

		uci.sections('network', 'rule').concat(uci.sections('network', 'rule6')).forEach((s) => out.push({ type: 'route', sub: _('Policy-Based Route'),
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

	/* Create Policy: the kind is chosen at the top of the form. Per-device
	   speed limits and switch-level rules are not offered: the first would
	   turn off the hardware acceleration for everyone, the second needs a
	   managed switch. */
	create(kind) {
		const back = () => this.list();

		this.kind = kind || this.kind || 'rule';
		return this.kind == 'redirect' ? this.editFwd(null) : this.kind == 'dns' ? this.editDns(null) : this.kind == 'nat' ? this.editNat(null) :
			this.kind == 'route' ? this.editRoute(null) : fw.editRule(this.root, this.m, null, { top: this.kinds() }, back);
	},

	kinds() {
		return E('div', { 'class': 'u-pt-kinds', 'role': 'radiogroup', 'aria-label': _('Policy Type') }, TYPES.slice(1).map(([ k, t ]) => E('label', { 'class': 'u-fcheck' }, [
			E('input', { 'type': 'radio', 'name': 'u-pt-kind', 'checked': k == this.kind ? '' : null, 'change': () => this.create(k) }), E('span', {}, [ t ]) ])));
	},

	host(s, title, f, save, remove) {
		if (!s) f.node.insertBefore(this.kinds(), f.node.firstChild);
		cui.drawer(title, (close) => set.editor({
			title, creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save, remove, removeLabel: _('Remove Policy')
		}));
	},

	/* ---- routes: devices, networks or destinations by a chosen way
	   (neophoenix "route", /usr/sbin/neophoenix-routes) ---- */

	/* the ways out: Internet connections in WAN Priority's order, then the
	   VPN tunnels that lead to the Internet */
	ways() {
		const peers = (n) => [ 'wireguard', 'amneziawg' ].flatMap((p) => uci.sections('network', `${p}_${n}`));
		const wans = set.wanOrder().map((n) => [ n, data.connName(n), set.ispLogo(set.ispOf(this.isp, n)), set.ispOf(this.isp, n)?.name || _('Internet') ]);
		const vpns = uci.sections('network', 'interface').filter((s) => s.proto == 'openvpn' || /^(wireguard|amneziawg)$/.test(s.proto || '') &&
			peers(s['.name']).some((p) => p.endpoint_host && list(p.allowed_ips).indexOf('0.0.0.0/0') >= 0))
			.map((s) => [ s['.name'], set.netLabel(s['.name']), null, s.disabled == '1' || s.auto == '0' ? _('VPN, off') : _('VPN') ]);

		return wans.concat(vpns);
	},

	wayName(n) {
		return (this.ways().filter(([ w ]) => w == n)[0] || [ n, n || '-' ])[1];
	},

	srcName(x) {
		const v = x.slice(x.indexOf(':') + 1);

		return /^mac:/.test(x) ? (this.m.devices.filter(([ m ]) => m == v.toUpperCase())[0]?.[1] || v) : /^net:/.test(x) ? data.connName(v) : v;
	},

	editRoute(s) {
		const f = new set.Form();
		const ways = this.ways();
		const src = list(s?.src), dst = list(s?.dest), dom = list(s?.domain);
		const of = (k) => src.filter((x) => x.startsWith(`${k}:`)).map((x) => x.slice(k.length + 1));
		const macs = of('mac').map((x) => x.toUpperCase());
		/* a device that is not around now stays in the list */
		const devs = this.m.devices.concat(macs.filter((x) => !this.m.devices.some(([ v ]) => v == x)).map((x) => [ x, x ]));
		const nets = set.lans().filter((n) => !/^(tailscale|zerotier|docker)/.test(n['.name'])).map((n) => [ n['.name'], data.connName(n['.name']) ]);
		const kind = macs.length ? 'mac' : of('net').length ? 'net' : of('ip').length ? 'ip' : s ? 'any' : 'mac';

		if (s?.iface && !ways.some(([ w ]) => w == s.iface)) ways.push([ s.iface, s.iface, null, _('Not set up any more') ]);

		f.input('name', _('Name'), s?.name || '', { validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? on(s) : true, _('Off pauses the route'));
		f.pick('iface', _('Interface / VPN Tunnel'), s?.iface || ways[0]?.[0], ways, { help: _('The way this traffic takes. A VPN can stay without Route All: only what is chosen here uses it.'),
			validate: (v) => v ? null : _('Set up an Internet connection or a VPN first.') });
		f.radios('src_kind', _('Source'), kind, [ [ 'any', _('Any') ], [ 'mac', _('Device') ], [ 'net', _('Network') ], [ 'ip', _('IP') ] ],
			{ validate: (v, a) => v == 'any' && a.dst_kind == 'any' ? _('Pick a source or a destination: everything at once is Route All (VPN) or WAN Priority.') : null });
		f.multi('macs', '', macs, devs, { show: (v) => v.src_kind == 'mac', validate: (v) => v.length ? null : _('Pick at least one device.') });
		f.multi('nets', '', of('net'), nets, { show: (v) => v.src_kind == 'net', validate: (v) => v.length ? null : _('Pick at least one network.') });
		f.input('ips', '', of('ip').join(' '), { show: (v) => v.src_kind == 'ip', placeholder: '192.168.8.20 192.168.8.64/27',
			validate: (v) => v && vNets(v) ? null : _('IPv4 addresses or subnets.') });
		f.radios('dst_kind', _('Destination'), dom.length ? 'dom' : dst.length ? 'ip' : 'any', [ [ 'any', _('Any') ], [ 'ip', _('IP') ], [ 'dom', _('Domain') ] ]);
		f.input('dest', '', dst.join(' '), { show: (v) => v.dst_kind == 'ip', placeholder: '203.0.113.0/24', validate: (v) => v && vNets(v) ? null : _('IPv4 addresses or subnets.') });
		f.input('domain', '', dom.join(' '), { show: (v) => v.dst_kind == 'dom', placeholder: 'example.com example.org',
			help: _('With everything under it: example.com covers www.example.com too. Works for devices that use this router for DNS. A website often loads parts from other domains; add those too.'),
			validate: (v) => v && list(v.replace(/,/g, ' ')).every((x) => DOMAIN.test(x)) ? null : _('Enter domains without https://, separated by spaces.') });
		f.check('strict', _('When It Is Down'), s ? s.strict == '1' : false, _('Stop this traffic instead of using the normal connection'));
		f.text('', E('div', { 'class': 'u-fhelp' }, [ _('Your own networks stay reachable. Devices with a route use IPv4 to the Internet; their name lookups still go through the router.') ]));
		f.text('', set.links([ [ _('Static Routes'), L.url('admin/settings/policy/routing') ] ]));

		this.host(s, s ? (s.name || _('Route')) : _('Create Route'), f, (v) => {
			const sid = s ? s['.name'] : uci.add('neophoenix', 'route');
			const put = (k, x) => set.put('neophoenix', sid, k, x);

			put('name', v.name);
			put('enabled', v.enabled ? (s?.enabled == '1' ? '1' : null) : '0');
			put('iface', v.iface);
			put('src', v.src_kind == 'mac' ? v.macs.map((x) => `mac:${x}`) : v.src_kind == 'net' ? v.nets.map((x) => `net:${x}`) : v.src_kind == 'ip' ? list(v.ips).map((x) => `ip:${x}`) : []);
			put('dest', v.dst_kind == 'ip' ? list(v.dest) : []);
			put('domain', v.dst_kind == 'dom' ? list(v.domain.replace(/,/g, ' ')).map((x) => x.toLowerCase()) : []);
			put('strict', v.strict ? '1' : null);
		}, s ? () => uci.remove('neophoenix', s['.name']) : null);
	},

	/* a source NAT rule (fw4 "nat"; IPv4): src is the zone the traffic leaves by */
	editNat(s) {
		const f = new set.Form();
		const tgt = (s?.target || 'MASQUERADE').toUpperCase();

		f.input('name', _('Name'), s?.name || '', { validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? on(s) : true);
		f.radios('target', _('Action'), tgt, [ [ 'MASQUERADE', _('Masquerade') ], [ 'SNAT', _('Source NAT') ], [ 'ACCEPT', _('No NAT') ] ],
			{ help: _('Masquerade uses the address of the outgoing connection, Source NAT the address you enter, No NAT keeps the device\'s own address.') });
		f.input('snat_ip', _('New Source Address'), s?.snat_ip || '', { show: (v) => v.target == 'SNAT', placeholder: '203.0.113.10', validate: (v) => set.IP4.test(v) ? null : _('Enter an IPv4 address.') });
		f.pick('src', _('Outgoing Zone'), s ? (s.src || '*') : 'wan', this.m.zones().map((z) => set.zoneChoice(z, this.isp)).concat([ [ '*', _('Any Zone') ] ]));
		f.input('src_ip', _('Source'), list(s?.src_ip).join(' '), { placeholder: _('Any'), validate: (v) => !v || IP4.test(v) ? null : _('An IPv4 address or subnet.') });
		f.input('dest_ip', _('Destination'), list(s?.dest_ip).join(' '), { placeholder: _('Any'), validate: (v) => !v || IP4.test(v) ? null : _('An IPv4 address or subnet.') });
		f.radios('proto', _('Protocol'), s ? (!s.proto || /^(all|any|\*)$/.test(proto(s)) ? 'all' : proto(s)) : 'all',
			[ [ 'all', _('All') ], [ 'tcp udp', 'TCP/UDP' ], [ 'tcp', 'TCP' ], [ 'udp', 'UDP' ] ].concat(s?.proto && !/^(all|any|\*|tcp udp|tcp|udp)$/.test(proto(s)) ? [ [ proto(s), proto(s) ] ] : []));
		f.input('dest_port', _('Destination Port'), s?.dest_port || '', { show: (v) => /tcp|udp/.test(v.proto), placeholder: _('Any'), validate: (v) => set.vPort(v) });

		this.host(s, s ? (s.name || _('NAT')) : _('Create NAT Rule'), f, (v) => {
			const sid = s ? s['.name'] : uci.add('firewall', 'nat');
			const put = (k, x) => set.put('firewall', sid, k, x);

			put('name', v.name);
			put('enabled', v.enabled ? (s?.enabled == '1' ? '1' : null) : '0');
			put('family', s?.family || 'ipv4');
			put('target', v.target);
			put('snat_ip', v.target == 'SNAT' ? v.snat_ip : null);
			put('src', v.src);
			put('src_ip', v.src_ip);
			put('dest_ip', v.dest_ip);
			put('proto', v.proto == 'all' ? 'all' : list(v.proto));
			put('dest_port', /tcp|udp/.test(v.proto) ? v.dest_port : null);
		}, s ? () => uci.remove('firewall', s['.name']) : null);
	},

	/* a DNS record of the router: a name's address (dnsmasq "domain"), or
	   another name for a host it knows ("cname") */
	editDns(s) {
		const f = new set.Form();
		const HOST = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;
		const vHost = (v) => HOST.test(v) ? null : _('Enter a host name.');
		const rec = s?.['.type'] == 'cname' ? 'cname' : 'domain';

		if (!s) f.radios('rec', _('Record'), rec, [ [ 'domain', _('Address (A / AAAA)') ], [ 'cname', _('Alias (CNAME)') ] ]);
		f.input('name', _('Domain Name'), (rec == 'cname' ? s.cname : s?.name) || '', { placeholder: 'nas.lan', validate: vHost });
		f.input('ip', _('IP Address'), s?.ip || '', { show: (v) => (v.rec || rec) == 'domain', placeholder: '192.168.1.20',
			validate: (v) => set.IP4.test(v) || /^[0-9a-fA-F:]+$/.test(v) && v.indexOf(':') >= 0 ? null : _('Enter an IPv4 or IPv6 address.') });
		f.input('target', _('Points To'), s?.target || '', { show: (v) => (v.rec || rec) == 'cname', placeholder: 'server.lan', validate: vHost,
			help: _('A name this router knows itself: a device of your network or another record here.') });

		this.host(s, s ? (s.name || s.cname) : _('Create DNS Record'), f, (v) => {
			const kind = v.rec || rec;
			const sid = s ? s['.name'] : uci.add('dhcp', kind);

			set.put('dhcp', sid, kind == 'cname' ? 'cname' : 'name', v.name);
			set.put('dhcp', sid, kind == 'cname' ? 'target' : 'ip', kind == 'cname' ? v.target : v.ip);
		}, s ? () => uci.remove('dhcp', s['.name']) : null);
	},

	/*
	 * The port-forward editor in the drawer, in the 10.6 policy order:
	 * Name, Source Zone (any or IP) with its port, Action, Destination
	 * (forward IP and port), then IP version and protocol. Only what fw4's
	 * DNAT can match is offered.
	 */
	editFwd(s) {
		const f = new set.Form();
		/* each zone with what is in it: WAN 1 · AT&T, WAN 2 · Verizon (WAN Priority order) */
		const zones = this.m.zones().map((z) => set.zoneChoice(z, this.isp));
		const lan = (/^(\d+\.\d+\.\d+)\./.exec(L.toArray(uci.get('network', 'lan', 'ipaddr'))[0] || '') || [])[1];

		f.input('name', _('Name'), s?.name || '', { validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? on(s) : true);
		f.head(_('Source Zone'));
		f.pick('src', '', s?.src || 'wan', zones, { help: _('Where the connections come from; normally the Internet (WAN). A forward from the WAN zone opens the port on every connection in it.') });
		f.radios('src_kind', '', L.toArray(s?.src_ip).length ? 'ip' : 'any', [ [ 'any', _('Any') ], [ 'ip', _('IP') ] ]);
		f.input('src_ip', '', L.toArray(s?.src_ip).join(' '), { show: (v) => v.src_kind == 'ip', placeholder: '203.0.113.0/24',
			validate: (v, all) => all.src_kind != 'ip' || (v && v.split(/\s+/).every((x) => /^[\d.]+(\/\d+)?$/.test(x))) ? null : _('IPv4 addresses or subnets.') });
		f.input('src_dport', _('Port'), s?.src_dport || '', { placeholder: '8080', help: _('One external port or a range.'), validate: (v) => set.vPort(v, true) });
		f.head(_('Action'));
		f.radios('action', '', 'fwd', [ [ 'fwd', _('Forward') ] ]);
		f.head(_('Destination'));
		f.input('dest_ip', _('Forward IP'), s?.dest_ip || '', { placeholder: lan ? `${lan}.20` : '192.168.1.20', validate: (v) => set.vIp(v, true) });
		f.input('dest_port', _('Forward Port'), s?.dest_port || '', { placeholder: _('same'), validate: (v) => set.vPort(v) });
		f.head('');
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
