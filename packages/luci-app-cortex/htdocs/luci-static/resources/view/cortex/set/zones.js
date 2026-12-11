'use strict';
'require view';
'require dom';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.fw as fw';

/*
 * Settings > Policy Engine > Zones: a diagram of the zones, the fw4 zones
 * with UniFi-style names, the zone matrix (source x destination, with the
 * router as "Gateway") and the policies of the selected pair. Edits are
 * staged as UCI changes. Licensed to the public under the Apache License 2.0.
 */

return view.extend({
	load() {
		return fw.load();
	},

	render(m) {
		this.m = m;
		const pair = fw.readPair(m, location.hash);
		this.pair = pair.every(Boolean) ? pair : null;
		this.f = {};
		this.pg = {};
		this.order = null;
		this.root = E('div', { 'class': 'u-set' });
		this.list();

		return this.root;
	},

	pick(src, dest) {
		const was = String(this.pair);

		this.pair = src && dest ? [ src, dest ] : null;
		this.pg.page = 0;

		/* FP04: reordering works within one pair; leaving the pair drops
		   its moves, so none stay pending where they cannot be seen */
		if (String(this.pair) != was)
			this.order = null;

		history.replaceState(history.state, '', location.pathname + location.search + fw.pairHash(src, dest));
		this.draw();
	},

	/* B08: the zones as groups of their networks, External -> Gateway ->
	   Internal first, then the other zones */
	diagram() {
		const m = this.m;
		const node = (ic, t) => E('span', { 'class': 'u-zd-n' }, [ data.icon(ic), E('span', {}, [ t ]) ]);
		const nets = (n) => {
			const z = m.zone(n);
			const l = m.nets(z);

			return l.length ? l.map((x) => node(m.isVpn(z) ? 'key-round' : 'network', data.connName(x))) : [ node('circle-dashed', _('No networks')) ];
		};
		const main = [ 'wan', fw.GW, 'lan' ].filter((n) => n == fw.GW || m.zone(n));
		const rest = m.order().filter((n) => main.indexOf(n) < 0);
		const group = (n) => E('div', { 'class': 'u-zd-g' }, [
			E('div', { 'class': 'u-zd-c' }, [ m.label(n) ]),
			E('div', { 'class': 'u-zd-b' }, n == fw.GW ? [ node('router', _('Gateway')) ] : n == 'wan' ? [ node('globe', _('Internet')) ] : nets(n))
		]);
		const items = [];

		main.forEach((n, i) => items.push(i ? E('span', { 'class': 'u-zd-l', 'aria-hidden': 'true' }) : '', group(n)));
		rest.forEach((n) => items.push(E('span', { 'class': 'u-zd-gap' }), group(n)));

		return set.box(null, null, [
			E('div', { 'class': 'u-zd', 'role': 'img', 'aria-label': _('Zones: %s').format(main.concat(rest).map((n) => m.label(n)).join(', ')) }, items),
			E('p', { 'class': 'u-zd-t' }, [ _('A zone groups networks, so one policy can cover a whole area instead of many single rules. Pick a pair in the zone matrix to see and change what may pass between two zones.') ])
		]);
	},

	list() {
		const m = this.m;
		const rows = m.order().map((n) => n == fw.GW ? { gw: true, name: n } : m.zone(n));

		this.order = null;
		this.matrixBox = E('div');
		this.pairBox = E('div');
		this.tableBox = E('div');

		dom.content(this.root, [
			this.diagram(),
			E('div', { 'class': 'u-zbox' }, set.box(null, null, [
				set.table([
					[ _('Zone Name'), (z) => E('strong', {}, [ m.label(z.name), z.gw || m.builtin(z.name) ?
						E('span', { 'class': 'u-lock', 'data-tip': z.gw ? _('The router itself; set by the global defaults') : _('Built-in zone') }, [ data.icon('lock') ]) : '' ]) ],
					[ _('Networks / Interfaces'), (z) => z.gw ? '-' : (m.nets(z).length ? E('span', { 'class': 'u-chips-ro' }, m.nets(z).map((n) => set.chip(data.connName(n), 'off'))) : '-') ]
				], rows, (z) => z.gw ? null : fw.editZone(this.root, m, z, () => this.list())),
				set.links([ [ _('Create Zone'), () => fw.editZone(this.root, m, null, () => this.list()) ] ]),
				E('div', { 'class': 'u-zm-title' }, [ data.icon('grid-2x2'), E('span', {}, [ E('strong', {}, [ _('Zone Matrix') ]), ' ', E('span', { 'class': 'u-muted' }, [ _('(Click on any zone pair to filter the firewall policies below)') ]) ]) ]),
				this.matrixBox,
				this.pairBox,
				this.tableBox
			])),
			set.links([ [ _('Zones (LuCI)'), L.url('admin/network/firewall/zones') ], [ _('Traffic Rules (LuCI)'), L.url('admin/network/firewall/rules') ] ])
		]);

		this.draw();
	},

	draw() {
		const m = this.m;
		const p = this.pair;
		const reo = !!this.order;
		const inPair = p ? m.policies().filter((r) => r.kind == 'rule' && m.hit([ r.src, r.dest ], p[0], p[1])).length : 0;

		dom.content(this.matrixBox, fw.matrix(m, { sel: p, pick: (s, d) => this.pick(s, d) }));
		dom.content(this.pairBox, p ? E('div', { 'class': 'u-pairh' }, [
			E('strong', {}, [ `${m.label(p[0])} → ${m.label(p[1])}` ]),
			set.links([ [ _('Clear zone filter'), () => this.pick(null, null) ] ]),
			E('details', { 'class': 'u-hw-details' }, [ E('summary', {}, [ _('Default policy for new connections') ]),
				fw.pairForm(m, p[0], p[1], () => this.draw()) ])
		]) : '');

		/* B24: Done stages the new order, Cancel drops it */
		const links = set.links(reo ? [
			[ _('Done'), () => fw.reorder(this.order).then(() => this.list(), (e) => ui.addNotification(null, E('p', {}, [ e.message ]))) ],
			[ _('Cancel'), () => { this.order = null; this.draw(); } ]
		] : [
			[ _('Create Policy'), () => fw.editRule(this.root, m, null, p ? { src: p[0], dest: p[1] } : null, () => this.list()) ],
			[ _('Reorder'), () => { this.order = m.policies().filter((r) => r.kind == 'rule').map((r) => r.sid); this.draw(); } ]
		]);
		const last = links.lastChild;

		if (reo)
			last.classList.add('u-bad');
		else if (inPair < 2) {
			last.disabled = true;
			last.setAttribute('data-tip', p ? _('This pair has fewer than two policies.') : _('Pick a zone pair in the matrix to reorder its policies.'));
		}

		dom.content(this.tableBox, [
			fw.filters(this.f, () => this.draw()),
			fw.table(m, { pair: p, f: this.f, order: this.order, pg: this.pg, redraw: () => this.draw(), edit: (r) => this.edit(r) }),
			links
		]);
	},

	edit(r) {
		if (r.kind == 'rule')
			return fw.editRule(this.root, this.m, r.s, null, () => this.list());

		if (r.kind == 'redirect')
			return location.href = L.url('admin/settings/policy/table');

		this.pick(r.src, r.dest);
		this.pairBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
