'use strict';
'require baseclass';
'require dom';
'require rpc';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.applogos as applogos';

/*
 * Insights > Flows: the devices' connections as the router saw them, from
 * cortex-apps (ubus cortex.apps; off until turned on here, in memory only).
 * Finished ones come in chunks that never change, each fetched once; the
 * newest and the open ones with every reading. Filters, totals and sorting
 * are done here. Licensed to the public under the Apache License 2.0.
 */

const S = { '': {} };
const callFlows = rpc.declare({ object: 'cortex.apps', method: 'flows', expect: S });
const callChunk = rpc.declare({ object: 'cortex.apps', method: 'flow_chunk', params: [ 'seq' ], expect: S });
const callSet = rpc.declare({ object: 'cortex.apps', method: 'flows_set', params: [ 'on' ], expect: S });
const callClear = rpc.declare({ object: 'cortex.apps', method: 'flows_clear', expect: S });

const PROTO = { 1: 'ICMP', 2: 'IGMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 50: 'ESP', 58: 'ICMPv6', 132: 'SCTP' };
const RANGES = { '1h': 3600, '6h': 21600, '1D': 86400, 'all': 0 };

function parse(text, open) {
	return String(text || '').split('\n').filter(Boolean).map((l) => {
		const w = l.split(' ');

		return { id: `${w[1]} ${w.slice(2, 8).join(' ')}`, last: +w[0], first: +w[1], dir: w[2], local: w[3], remote: w[4], proto: +w[5], port: +w[6], from: +w[7],
			rx: +w[8], tx: +w[9], total: +w[8] + +w[9], app: w[10], host: w[11] == '-' ? '' : w[11], open };
	});
}

function duration(s) {
	return s < 60 ? _('%d s').format(s) : s < 3600 ? _('%d min').format(Math.round(s / 60)) : _('%d h %d min').format(Math.floor(s / 3600), Math.round(s % 3600 / 60));
}

const Flows = baseclass.extend({
	/* view: Insights (its snapshot and the names of protocols and ports) */
	__init__(view) {
		this.view = view;
		this.cache = new Map();
		this.filters = {};
		this.query = '';
		this.range = RANGES[cui.store('cortex.flows.range')] != null ? cui.store('cortex.flows.range') : '1h';
		this.table = new cui.Table(this.columns(), { id: 'flows', noun: _('Flows'), onclick: (r) => this.show(r),
			noData: [ _('No flows yet'), _('Connections of your devices show up here within a minute.') ],
			unavailable: () => this.state == null ? [ _('Flows unavailable'), _('The app counter (cortex-apps) is not running.') ] : null });
		this.table.sort = cui.store('cortex.sort.flows') || { key: 'last', dir: -1 };
		this.table.shown = cui.store('cortex.cols.flows');
		this.panel = new cui.Panel({ onclose: () => this.table.select(null) });
		this.cards = E('div', { 'class': 'u-fl-cards' });
		this.node = E('div', { 'class': 'u-ins-flows' });
		this.search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });
		this.groups = E('div');
		this.clientsOf();
	},

	clientsOf() {
		this.clients = {};
		(this.view.snap.clients || []).forEach((c) => [ ...(c.ipaddrs || []), ...(c.ip6addrs || []) ].forEach((ip) => this.clients[ip] = c));
	},

	/* the side column */
	side() {
		const on = !!this.state?.on;

		return on ? [
			this.search,
			E('div', { 'class': 'u-ins-ranges' }, [ cui.cap(Object.keys(RANGES).map((id) => ({ id, label: id == 'all' ? _('All') : id })), this.range, (id) => {
				this.range = id;
				cui.store('cortex.flows.range', id);
				this.older().then(() => this.draw());
				this.draw();
			}, 'u-cap-sm') ]),
			this.groups,
			cui.links([
				[ _('Clear Filters'), () => { this.filters = {}; this.query = ''; this.search.querySelector('input').value = ''; this.draw(); } ],
				[ _('Customize Columns'), () => this.table.customize() ],
				[ _('Download CSV'), () => this.download() ],
				[ _('Forget All Flows'), () => callClear().then(() => { this.cache.clear(); this.panel.close(); return this.fetch(); }) ],
				[ _('Turn Off Flows'), () => this.turn(false) ]
			])
		] : [];
	},

	turn(on) {
		return callSet(on).then(() => { this.cache.clear(); this.panel.close(); return this.fetch(); });
	},

	/* a reading: the open ones, the newest, and the chunks not here yet */
	fetch() {
		return L.resolveDefault(callFlows(), null).then((s) => {
			const was = this.state === undefined ? null : !!this.state?.on;

			this.state = s && 'on' in s ? s : null;

			if (was !== !!this.state?.on || !this.drawn)
				this.view.drawSide();

			if (!this.state?.on)
				return this.draw();

			const live = new Set(this.state.chunks.map((c) => c[0]));

			for (const seq of this.cache.keys())
				if (!live.has(seq)) this.cache.delete(seq);

			this.fresh = parse(this.state.open, true).concat(parse(this.state.cur));
			this.draw();

			return this.older().then((n) => { if (n) this.draw(); });
		});
	},

	/* chunks as far back as the range goes, newest first, four at a time */
	older() {
		const start = this.start(), want = [];
		const chunks = (this.state?.chunks || []).slice().reverse();

		for (let i = 0; i < chunks.length; i++) {
			/* (finished in this order, give or take the time one is idle first) */
			if (i && chunks[i - 1][1] < start - 600)
				break;

			if (!this.cache.has(chunks[i][0]))
				want.push(chunks[i][0]);
		}

		const n = want.length;
		const next = () => {
			const seq = want.shift();

			return seq == null ? null : L.resolveDefault(callChunk(seq), null).then((c) => {
				if (c?.text) this.cache.set(seq, parse(c.text));
				return next();
			});
		};

		return Promise.all([ next(), next(), next(), next() ]).then(() => n);
	},

	start() {
		return RANGES[this.range] ? Date.now() / 1000 - RANGES[this.range] : 0;
	},

	clientName(ip) {
		return this.clients[ip]?.display || ip;
	},

	service(r) {
		return this.view.names[`${r.proto} ${r.port}`] || [ PROTO[r.proto] || r.proto, r.port || null ].filter(Boolean).join('/');
	},

	appName(r) {
		return r.app[0] == '#' ? this.service(r) : this.state?.names?.[r.app] || r.app;
	},

	when(t) {
		this.day ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

		return this.day.format(t * 1000);
	},

	columns() {
		const two = (glyph, a, b) => E('span', { 'class': 'u-name' }, [ glyph, E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ a ]), b ? E('span', { 'class': 'u-sub' }, [ b ]) : '' ]) ]);

		return [
			{ key: 'src', title: _('Source'), fixed: true, phone: true, action: true, cls: 'u-c-name', value: (r) => this.clientName(r.local), render: (r) => {
				const c = this.clients[r.local];

				return two(c ? cui.client(c, 20) : cui.glyph('generic'), c ? c.display : cui.addr(r.local), c ? cui.addr(r.local) : null);
			} },
			{ key: 'dst', title: _('Destination'), fixed: true, phone: true, cls: 'u-c-name', value: (r) => r.host || r.remote,
				render: (r) => two('', r.host || cui.addr(r.remote), r.host ? cui.addr(r.remote) : null) },
			{ key: 'service', title: _('Service'), value: (r) => this.service(r) },
			{ key: 'appname', title: _('Application'), value: (r) => this.appName(r), render: (r) => E('span', { 'class': 'u-fl-app' }, [ applogos.logo(r.app) || '', this.appName(r) ]) },
			{ key: 'dir', title: _('Direction'), value: (r) => r.dir == 'i' ? _('Incoming') : _('Outgoing') },
			{ key: 'rx', title: _('Download'), render: (r) => E('span', { 'class': 'u-down' }, [ data.fmtBytes(r.rx) ]) },
			{ key: 'tx', title: _('Upload'), render: (r) => E('span', { 'class': 'u-up' }, [ data.fmtBytes(r.tx) ]) },
			{ key: 'dur', title: _('Duration'), hidden: true, value: (r) => r.last - r.first, render: (r) => duration(r.last - r.first) },
			{ key: 'proto', title: _('Protocol'), hidden: true, value: (r) => PROTO[r.proto] || String(r.proto) },
			{ key: 'port', title: _('Port'), hidden: true },
			{ key: 'last', title: _('Date / Time'), render: (r) => this.when(r.last) }
		];
	},

	rows() {
		const start = this.start(), all = [];

		(this.fresh || []).forEach((r) => all.push(r));
		this.cache.forEach((c) => c.forEach((r) => all.push(r)));

		return all.filter((r) => r.last >= start);
	},

	/* what Forget, a filter or a click on a card acts on */
	facets() {
		return [ [ 'dir', _('Direction'), (r) => r.dir == 'i' ? _('Incoming') : _('Outgoing') ],
			[ 'client', _('Source'), (r) => this.clientName(r.local) ],
			[ 'app', _('Applications'), (r) => this.appName(r) ],
			[ 'service', _('Service'), (r) => this.service(r) ] ];
	},

	pick(id, v, on) {
		const f = (this.filters[id] || []).filter((x) => x != v);

		if (on) f.push(v);
		if (f.length) this.filters[id] = f; else delete this.filters[id];

		this.draw();
	},

	draw() {
		if (this.view.view != 'flows')
			return;

		this.drawn = true;

		if (this.state && !this.state.on) {
			this.shape = null;
			dom.content(this.node, E('div', { 'class': 'u-ins-fempty' }, [
				E('strong', {}, [ _('Flows are off') ]),
				E('span', {}, [ _('Turned on, the router lists every connection of your devices: which device, where to, which app, how much and when. Everybody who can sign in here can see it, so it is off until you want it.') ]),
				E('span', {}, [ _('The newest %s are kept, in memory only: a restart or turning it off forgets them.').format(this.state.max.toLocaleString()) ]),
				E('div', {}, [ E('button', { 'type': 'button', 'class': 'btn cbi-button-action', 'click': (ev) => { ev.currentTarget.disabled = true; this.turn(true); } }, [ _('Turn On Flows') ]) ])
			]));
			return;
		}

		if (this.shape != 'list') {
			this.shape = 'list';
			dom.content(this.node, [ this.cards, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);
		}

		const q = this.query, facets = this.facets(), all = this.rows();
		const found = all.filter((r) => !q || [ r.local, r.remote, r.host, this.clientName(r.local), this.appName(r), this.service(r), String(r.port) ].some((v) => v.toLowerCase().includes(q)));
		const rows = found.filter((r) => facets.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].includes(fn(r))));

		dom.content(this.groups, facets.map(([ id, title, fn ]) => {
			const n = {}, on = this.filters[id] || [];

			found.forEach((r) => { const v = fn(r); n[v] = (n[v] || 0) + 1; });
			on.forEach((v) => n[v] ??= 0);

			const keys = Object.keys(n).sort((a, b) => on.includes(b) - on.includes(a) || n[b] - n[a] || a.localeCompare(b)).slice(0, 12);

			return keys.length ? cui.group(`flows.${id}`, title, keys.map((v) => cui.check(v, n[v], on.includes(v), (x) => this.pick(id, v, x)))) : '';
		}));

		this.drawCards(rows);
		this.table.update(rows, q || Object.keys(this.filters).length);
	},

	drawCards(rows) {
		const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
		const top = (fn, glyph, act) => {
			const by = new Map();

			rows.forEach((r) => {
				const k = fn(r), e = by.get(k) || { k, r, n: 0 };

				e.n += r.total;
				by.set(k, e);
			});

			const list = [ ...by.values() ].sort((a, b) => b.n - a.n).slice(0, 5);

			return list.length ? list.map((e) => E('button', { 'type': 'button', 'class': 'u-fl-row', 'click': () => act(e.k) },
				[ glyph ? glyph(e.r) : '', E('span', {}, [ e.k ]), E('b', {}, [ data.fmtBytes(e.n) ]) ])) : E('span', { 'class': 'u-muted' }, [ _('No traffic yet') ]);
		};
		const card = (title, body) => E('section', { 'class': 'u-fl-card' }, [ E('h4', {}, [ title ]) ].concat(body));
		const kv = (k, v, cls) => E('div', { 'class': 'u-fl-row' }, [ E('span', {}, [ k ]), E('b', { 'class': cls || '' }, [ v ]) ]);

		dom.content(this.cards, [
			card(_('Flow Summary'), [ kv(_('Flows'), String(rows.length)), kv(_('Open now'), String(rows.filter((r) => r.open).length)),
				kv(_('Download'), `↓ ${data.fmtBytes(sum('rx'))}`, 'u-down'), kv(_('Upload'), `↑ ${data.fmtBytes(sum('tx'))}`, 'u-up') ]),
			card(_('Top Destinations'), top((r) => r.host || r.remote, null, (k) => {
				this.query = k.toLowerCase();
				this.search.querySelector('input').value = k;
				this.draw();
			})),
			card(_('Top Clients'), top((r) => this.clientName(r.local), (r) => this.clients[r.local] ? cui.client(this.clients[r.local], 16) : '', (k) => this.pick('client', k, true))),
			card(_('Top Apps'), top((r) => this.appName(r), (r) => applogos.logo(r.app) || '', (k) => this.pick('app', k, true)))
		]);
	},

	/* the panel at the right */
	show(r) {
		const c = this.clients[r.local], logo = applogos.logo(r.app);
		const inward = r.dir == 'i';

		this.table.select(r.id);
		this.panel.open(r.host || r.remote, [ { id: 'flow', icon: 'info', label: _('Flow'), render: () => [
			cui.section(_('Source'), cui.kv([
				[ _('Device'), inward ? null : c?.display ],
				[ _('IP Address'), cui.addr(inward ? r.remote : r.local) ],
				[ _('Host name'), inward ? r.host : null ],
				[ _('MAC Address'), inward ? null : c?.mac ],
				[ _('Port'), r.from ? String(r.from) : null ]
			])),
			cui.section(_('Destination'), cui.kv([
				[ _('Device'), inward ? c?.display : null ],
				[ _('Host name'), inward ? null : r.host ],
				[ _('IP Address'), cui.addr(inward ? r.local : r.remote) ],
				[ _('Port'), r.port ? String(r.port) : null ],
				[ _('Service'), this.service(r) ],
				[ _('Application'), r.app[0] == '#' ? null : E('span', { 'class': 'u-fl-app' }, [ logo || '', this.appName(r) ]) ]
			])),
			cui.section(_('Traffic Info'), cui.kv([
				[ _('Direction'), inward ? _('Incoming') : _('Outgoing') ],
				[ _('Protocol'), PROTO[r.proto] || String(r.proto) ],
				[ _('Download'), E('span', { 'class': 'u-down' }, [ `↓ ${data.fmtBytes(r.rx)}` ]) ],
				[ _('Upload'), E('span', { 'class': 'u-up' }, [ `↑ ${data.fmtBytes(r.tx)}` ]) ],
				[ _('Traffic'), data.fmtBytes(r.total) ],
				[ _('First seen'), this.when(r.first) ],
				[ _('Last seen'), this.when(r.last) ],
				[ _('State'), r.open ? _('Open') : _('Finished') ]
			])),
			c ? cui.section('', [ cui.cardAction('monitor-smartphone', _('Open Device'), () => { location.href = L.url('admin/clients') + `#client=${c.mac}`; }) ]) : ''
		] } ]);
	},

	download() {
		cui.downloadCSV('neophoenix-flows.csv', [ [ _('First seen'), _('Last seen'), _('Direction'), _('Source'), _('Source address'), _('Destination'), _('Destination address'),
			_('Protocol'), _('Port'), _('Application'), _('Download bytes'), _('Upload bytes') ] ].concat((this.table.rows || []).map((r) => [
			new Date(r.first * 1000).toISOString(), new Date(r.last * 1000).toISOString(), r.dir == 'i' ? _('Incoming') : _('Outgoing'), this.clientName(r.local), r.local,
			r.host, r.remote, PROTO[r.proto] || r.proto, r.port, this.appName(r), r.rx, r.tx ])));
	}
});

return baseclass.extend({ Flows: Flows });
