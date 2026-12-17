'use strict';
'require view';
'require dom';
'require fs';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';

/*
 * Cortex insights: traffic activity from the bandwidth monitor (nlbwmon),
 * per client and per application (protocol/port), for the current or a
 * stored accounting period. Licensed to the public under the Apache
 * License 2.0.
 */

const ACTION = '/usr/libexec/nlbwmon-action';
const PNUM = { ICMP: 1, IGMP: 2, TCP: 6, UDP: 17, GRE: 47, ESP: 50, ICMPV6: 58, SCTP: 132 };

function share(n, total) {
	const pct = total ? n / total * 100 : 0;

	return E('span', { 'class': 'u-share' }, [ E('span', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${pct.toFixed(1)}%` }) ]), `${pct.toFixed(pct < 10 ? 1 : 0)} %` ]);
}

return view.extend({
	load() {
		return Promise.all([
			data.useStyles(),
			data.load(),
			L.resolveDefault(fs.exec_direct(ACTION, [ 'periods' ], 'json'), null),
			L.resolveDefault(fs.read('/usr/share/nlbwmon/protocols'), '')
		]);
	},

	render([ , snap, periods, protos ]) {
		this.snap = snap;
		this.period = '';
		this.view = cui.store('cortex.ins.view') == 'flows' ? 'flows' : 'activity';
		this.mode = cui.store('cortex.ins.mode') == 'clients' ? 'clients' : 'apps';
		this.stats = cui.store('cortex.ins.stats') ?? true;
		this.range = cui.store('cortex.ins.range') || '1d';
		this.query = '';
		this.filters = {};
		this.names = {};

		String(protos || '').split('\n').forEach((l) => {
			const m = l.match(/^(\d+)\s+(\d+)\s+(.+)$/);
			if (m) this.names[`${m[1]} ${m[2]}`] = m[3].trim();
		});

		this.periods = (periods && Array.isArray(periods.periods)) ? periods.periods.slice().sort().reverse() : [];
		/* as high as they were last time, until their data is there: the page
		   does not jump when the lists and the chart arrive */
		const h = cui.store('cortex.ins.h') || {};
		this.groupsBox = E('div', { 'style': `min-height:${+h.groups || 400}px` });
		this.sideBox = E('div', { 'class': 'u-ins-side' });
		this.search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		/* IN01: Flows | Activity is the main switch */
		const phonebar = cui.side([
			cui.cap([ { id: 'flows', label: _('Flows'), icon: 'arrow-down-up' }, { id: 'activity', label: _('Activity'), icon: 'chart-column' } ], this.view, (v) => {
				this.view = v;
				cui.store('cortex.ins.view', v);
				this.drawSide();
				this.draw();
			}),
			this.sideBox
		]);

		this.table = new cui.Table([], { id: 'ins' });
		this.chartBox = E('div', { 'class': 'u-ins-chart', 'style': this.stats === false ? '' : `min-height:${+h.chart || 280}px` });
		this.flows = E('div', { 'class': 'u-ins-flows' });
		this.body = E('div', { 'class': 'u-ins u-card' }, [ this.chartBox, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);

		this.drawSide();
		this.fetch();
		data.poll(() => this.period ? Promise.resolve() : this.fetch(), 30);

		return E('div', { 'class': 'u-list u-ins-page' }, [ phonebar, this.flows, this.body ]);
	},

	/*
	 * The side column of the selected view. Activity (10.6): Stats with the
	 * Internet Activity metric, the 30m..1M range, Anchor by, the anchor's
	 * filter list and Clear Filters; the nlbwmon accounting period is a
	 * separate, labelled choice because it is not a sliding window. Flows:
	 * the flow filters, disabled because fw4 keeps no flow log.
	 */
	drawSide() {
		const flows = this.view == 'flows';

		this.flows.hidden = !flows;
		this.body.hidden = flows;

		if (flows) {
			const noFlows = _('The firewall does not log flows on this router.');
			const off = (id, title, keys) => cui.group(`ins.f.${id}`, title, keys.map((k) => {
				const box = cui.check(k, null, false, () => {});

				box.classList.add('u-fdis');
				box.setAttribute('data-tip', noFlows);
				box.querySelector('input').disabled = true;

				return box;
			}));

			/* IN02: the per-field source and destination filters, folded
			   and disabled like the rest of this view */
			const field = (title) => E('section', { 'class': 'u-fgrp shut u-fdis', 'data-tip': noFlows }, [
				E('button', { 'type': 'button', 'class': 'u-fgrp-head', 'disabled': '', 'aria-expanded': 'false' }, [ E('span', {}, [ title ]), data.icon('chevron-up') ]) ]);
			/* G07: Flows opens on Blocked, as in 10.6 */
			const kind = cui.group('ins.f.kind', _('Flows'), [ E('div', { 'class': 'u-fradios', 'data-tip': noFlows }, [ [ _('Blocked'), true ], [ _('Threats'), false ] ].map(([ label, on ]) =>
				E('label', { 'class': 'u-fcheck u-fdis' }, [ E('input', { 'type': 'radio', 'name': 'ins-fkind', 'disabled': '', 'checked': on ? '' : null }), E('span', {}, [ label ]) ]))) ]);

			dom.content(this.sideBox, [
				this.search,
				E('div', { 'class': 'u-ins-ranges', 'data-tip': noFlows }, [ cui.cap([ '1h', '1D', '1W', '1M' ].map((id) => ({ id, label: id })), '1D', () => {}, 'u-cap-sm u-cap-off') ]),
				off('risk', _('Risk'), [ _('Low'), _('Suspicious'), _('Concerning'), _('High') ]),
				kind,
				off('dir', _('Direction'), [ _('Incoming'), _('Outgoing'), _('Internal') ]),
				off('src', _('Source'), [ _('Clients'), _('Zones'), _('IP Address') ]),
				...[ _('Source Zone'), _('Source Network'), _('Source MAC'), _('Source IP'), _('Source Port'), _('Source Region') ].map(field),
				off('dst', _('Destination'), [ _('Applications'), _('Regions'), _('Domains') ]),
				...[ _('Destination Zone'), _('Destination Network'), _('Destination MAC'), _('Destination IP'), _('Destination Port'), _('Destination Region') ].map(field),
				/* IN05: the list actions, disabled while there is no flow list */
				cui.links([ [ _('Clear Filters'), null, true ], [ _('Download'), null, true, noFlows ], [ _('Customize Columns'), null, true, noFlows ] ])
			]);
			dom.content(this.flows, E('div', { 'class': 'u-ins-fempty' }, [
				E('strong', {}, [ _('No Blocked Flows') ]),
				E('span', {}, [ _('This router does not log firewall flows, so blocked connections are not recorded here. Traffic totals are under Activity.') ])
			]));
			return;
		}

		const sel = E('select', { 'aria-label': _('Accounting period'), 'change': (ev) => { this.period = ev.target.value; this.fetch(); } },
			[ E('option', { 'value': '' }, [ _('Current period') ]) ].concat(this.periods.map((p) => E('option', { 'value': p, 'selected': p == this.period ? '' : null }, [ `${_('Period from')} ${p}` ]))));
		this.metric = E('span', { 'class': 'u-ins-metric-v' });

		dom.content(this.sideBox, [
			E('div', { 'class': 'u-ins-stats' }, [
				cui.toggle(_('Stats'), this.stats, (on) => { this.stats = on; cui.store('cortex.ins.stats', on); this.drawChart(); }),
				E('div', { 'class': 'u-ins-metric' }, [ E('i', { 'class': 'u-ins-sw' }), E('span', {}, [ _('Internet Activity') ]), this.metric ])
			]),
			E('div', { 'class': 'u-ins-ranges' }, [ cui.cap([ [ '1h', '30m' ], [ '1h', '1h' ], [ '1d', '1D' ], [ '1w', '1W' ], [ '1m', '1M' ] ]
				.map(([ id, label ], i) => ({ id: i ? id : '30m', label })), this.range, (id) => {
					this.range = id == '30m' ? '1h' : id;
					cui.store('cortex.ins.range', this.range);
					this.drawChart(id == '30m');
				}, 'u-cap-sm') ]),
			cui.group('ins.anchor', _('Anchor by'), [ E('div', { 'class': 'u-fradios' }, [ [ 'apps', _('Applications') ], [ 'clients', _('Clients') ] ].map(([ id, label ]) =>
				E('label', { 'class': 'u-fcheck' }, [ E('input', { 'type': 'radio', 'name': 'ins-anchor', 'checked': this.mode == id ? '' : null, 'change': () => {
					this.mode = id;
					this.filters = {};
					cui.store('cortex.ins.mode', id);
					this.draw();
				} }), E('span', {}, [ label ]) ]))) ]),
			this.groupsBox,
			cui.group('ins.period', _('Accounting Period'), [ E('div', { 'class': 'u-fgrp-sel' }, [ sel ]),
				E('p', { 'class': 'u-muted u-ins-pnote' }, [ _('Totals cover the bandwidth monitor accounting period, not the chart range.') ]) ]),
			this.search,
			cui.links([
				[ _('Clear Filters'), () => { this.filters = {}; this.search.querySelector('input').value = ''; this.query = ''; this.draw(); } ],
				[ _('Customize Columns'), () => this.table.customize() ],
				[ _('Download activity CSV'), () => this.download() ],
				[ _('Bandwidth Monitor Settings'), () => location.href = L.url('admin/services/nlbw/config') ]
			])
		]);
		this.drawChart();
	},

	/* Internet Activity chart: the uplink's collectd history (WAN when there
	   is one, else the LAN bridge, labelled), the reference empty state
	   when there is too little. */
	drawChart(half) {
		const host = this.snap.board?.hostname;
		const wan = this.snap.wans.filter((w) => w.up)[0];
		const dev = wan ? (wan.l3_device || wan.device) : (this.snap.lan?.l3_device || this.snap.lan?.device);
		const R = chart.RANGES[this.range];

		if (!this.stats) {
			dom.content(this.chartBox, '');
			this.chartBox.style.minHeight = '';
			return;
		}

		this.chart ??= chart.create({ title: _('Internet Activity'), height: 280, fmt: (v) => data.fmtRate(v),
			series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ] });

		const req = this.chartReq = (this.chartReq || 0) + 1;

		if (!host || !dev) {
			dom.content(this.chartBox, cui.empty('chart-no-axes-column', _('Needs More Data'), _('The router has no interface with traffic counters.')));
			return;
		}

		chart.rrd(`/tmp/rrd/${host}/interface-${dev}/if_octets.rrd`, this.range).then((d) => {
			if (req != this.chartReq)
				return;

			let times = d?.times || [];
			let cols = d?.cols || [];

			if (half && times.length) {
				const cut = times.findIndex((t) => t >= Date.now() - 1800000);

				times = times.slice(Math.max(0, cut));
				cols = cols.map((c) => c.slice(Math.max(0, cut)));
			}

			const bits = (a) => (a || []).map((v) => v == null ? null : v * 8);
			const values = wan ? [ bits(cols[0]), bits(cols[1]) ] : [ bits(cols[1]), bits(cols[0]) ];
			const total = (a) => a.reduce((n, v, i) => n + (v || 0) / 8 * (i ? (times[i] - times[i - 1]) / 1000 : 0), 0);

			if (this.metric)
				this.metric.textContent = data.fmtBytes(total(values[0]) + total(values[1]));

			if (values[0].filter((v) => v != null).length < 3) {
				dom.content(this.chartBox, cui.empty('chart-no-axes-column', _('Needs More Data'),
					_('The statistics service keeps available history in RAM and starts again after each reboot.')));
				this.settle(this.chartBox, 'chart');
				return;
			}

			this.chart.update({ times, values, labels: chart.labels(times, R.every, new Intl.DateTimeFormat(undefined, R.axis)) });
			dom.content(this.chartBox, [ wan ? '' : E('p', { 'class': 'u-muted u-ins-src' }, [ _('No Internet connection is configured; showing the LAN bridge.') ]), this.chart.node ]);
			this.settle(this.chartBox, 'chart');
		});
	},

	/* a box has its content: its own height from now on, kept for the next visit */
	settle(box, key) {
		box.style.minHeight = '';
		window.requestAnimationFrame(() => {
			const h = cui.store('cortex.ins.h') || {};

			if (box.offsetHeight > 0 && h[key] != box.offsetHeight) {
				h[key] = box.offsetHeight;
				cui.store('cortex.ins.h', h);
			}
		});
	},

	fetch() {
		const args = [ 'download', '-g', 'mac,proto,port', '-o', '-rx_bytes' ];

		if (this.period)
			args.push('-t', this.period);

		return L.resolveDefault(fs.exec_direct(ACTION, args, 'json'), null).then((j) => {
			const rows = [];

			if (j && Array.isArray(j.columns)) {
				const col = {};

				j.columns.forEach((c, i) => col[c] = i);
				(j.data || []).forEach((r) => rows.push({
					mac: String(r[col.mac] || '').toUpperCase(), proto: r[col.proto], port: r[col.port],
					conns: r[col.conns] || 0, rx: r[col.rx_bytes] || 0, tx: r[col.tx_bytes] || 0
				}));
			}

			this.raw = j ? rows : null;
			this.draw();
		});
	},

	appName(proto, port) {
		const num = PNUM[String(proto).toUpperCase()] ?? proto;
		const service = [ proto || _('Protocol'), port || null ].filter(Boolean).join('/');

		return this.names[`${num} ${port}`] || _('Unknown (%s)').format(service);
	},

	download() {
		const period = this.period || _('Current period');
		const subject = this.mode == 'clients' ? _('Client') : _('Application');
		const columns = [ subject, _('Period'), _('Download bytes'), _('Upload bytes'), _('Connections') ];
		const rows = (this.table.rows || []).map((row) => [ row.name, period, row.rx, row.tx, row.conns ]);
		cui.downloadCSV('cortex-activity.csv', [ columns, ...rows ]);
	},

	/* Raw (mac, proto, port) rows -> client or application rows. */
	rows() {
		const by = Object.create(null);
		const clients = {};

		this.snap.clients.forEach((c) => clients[c.mac] = c);

		/* The router's own addresses: shown as the router, not as a MAC. */
		Object.values(this.snap.devices || {}).forEach((d) => {
			if (d.mac) clients[String(d.mac).toUpperCase()] ??= { display: this.snap.board?.label || this.snap.board?.hostname || _('This router'), kind: 'gateway', vendor: _('This router') };
		});

		this.known = clients;

		(this.raw || []).forEach((r) => {
			/* nlbwmon books traffic it cannot tie to a host to 00:00:00:00:00:00 */
			const c = clients[r.mac];
			const app = this.appName(r.proto, r.port);
			const k = this.mode == 'clients' ? r.mac : app;
			const e = by[k] ??= this.mode == 'clients' ?
				{ id: k, mac: r.mac, name: c ? c.display : (r.mac == '00:00:00:00:00:00' ? _('Unattributed') : r.mac), kind: c ? c.kind : 'generic', dev: c?.dev,
				  ip: c?.ip, vendor: c?.vendor || data.vendorHint(r.mac), apps: {}, conns: 0, rx: 0, tx: 0 } :
				{ id: k, name: app, proto: String(r.proto), port: r.port, apps: {}, conns: 0, rx: 0, tx: 0 };

			e.conns += r.conns;
			e.rx += r.rx;
			e.tx += r.tx;
			e.apps[this.mode == 'clients' ? app : r.mac] = (e.apps[this.mode == 'clients' ? app : r.mac] || 0) + r.rx + r.tx;
		});

		return Object.values(by).map((e) => Object.assign(e, { total: e.rx + e.tx, n: Object.keys(e.apps).length }));
	},

	/* IN03: the 10.6 Activity columns. Anchored by applications: Application,
	   Total Data (Traffic %), Download, Upload, Top Client, Clients;
	   anchored by clients the roles swap. Protocol, port and connection
	   counts stay available through Customize Columns. */
	columns(total) {
		const apps = this.mode != 'clients';
		const pct = (r) => total ? r.total / total * 100 : 0;

		return [
			apps ? { key: 'name', title: _('Application'), fixed: true, phone: true, cls: 'u-c-name' } :
				{ key: 'name', title: _('Client'), fixed: true, phone: true, action: true, cls: 'u-c-name', render: (r) => E('span', { 'class': 'u-name' }, [ cui.client(r, 20),
					E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ r.name ]), E('span', { 'class': 'u-sub' }, [ r.ip || r.mac ]) ]) ]) },
			{ key: 'total', title: _('Total Data (Traffic %)'), render: (r) => `${data.fmtBytes(r.total)} (${pct(r).toFixed(pct(r) < 10 ? 1 : 0)}%)` },
			{ key: 'rx', title: _('Download'), phone: true, render: (r) => data.fmtBytes(r.rx) },
			{ key: 'tx', title: _('Upload'), render: (r) => data.fmtBytes(r.tx) },
			{ key: 'topname', title: apps ? _('Top Client') : _('Top Application'), value: (r) => this.top(r) },
			{ key: 'n', title: apps ? _('Clients') : _('Applications') },
			{ key: 'share', title: _('Share'), hidden: true, value: (r) => r.total, render: (r) => share(r.total, total) },
			apps ? { key: 'proto', title: _('Protocol'), hidden: true } : { key: 'ip', title: _('IP Address'), hidden: true },
			apps ? { key: 'port', title: _('Port'), hidden: true, render: (r) => r.port ? String(r.port) : '-' } : { key: 'vendor', title: _('Vendor'), hidden: true },
			{ key: 'conns', title: _('Connections'), hidden: true }
		];
	},

	/* The biggest member (client for an application, application for a client). */
	top(r) {
		const keys = Object.keys(r.apps).sort((a, b) => r.apps[b] - r.apps[a]);

		if (!keys.length)
			return null;

		return this.mode == 'clients' ? keys[0] : (this.known?.[keys[0]]?.display || (keys[0] == '00:00:00:00:00:00' ? _('Unattributed') : keys[0]));
	},

	draw() {
		if (this.view == 'flows')
			return;

		/* the anchor's own filter list (Clients or Applications), as in 10.6 */
		const groups = this.mode == 'clients' ?
			[ [ 'client', _('Clients'), (r) => r.name ], [ 'vendor', _('Vendor'), (r) => r.vendor ] ] :
			[ [ 'app', _('Applications'), (r) => r.name ], [ 'proto', _('Protocol'), (r) => r.proto ] ];
		const q = this.query;
		const all = this.rows();
		const searched = all.filter((r) => !q || [ r.name, r.ip, r.mac, r.proto, r.port ].some((v) => v != null && String(v).toLowerCase().indexOf(q) >= 0));
		const rows = searched.filter((r) => groups.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(r)) >= 0));
		const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
		const total = sum('total');

		dom.content(this.groupsBox, groups.map(([ id, title, fn ]) => {
			const counts = {};

			searched.forEach((r) => { const v = fn(r); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b)).slice(0, 12);

			return keys.length ? cui.group(`ins.${id}`, title, keys.map((k) => cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.draw();
			}))) : '';
		}));
		if (this.raw !== undefined) this.settle(this.groupsBox, 'groups');

		this.table.cols = this.columns(total);
		this.table.opts = {
			id: `ins-${this.mode}`, rowKey: 'id', noun: this.mode == 'clients' ? _('Clients') : _('Applications'),
			onclick: this.mode == 'clients' ? (r) => { location.href = L.url('admin/clients') + `#client=${r.mac}`; } : null,
			canOpen: (r) => r.mac != '00:00:00:00:00:00',
			noData: [ _('There is no traffic on this network.'), '' ],
			unavailable: () => this.raw == null ? [ _('Activity unavailable'),
				_('The bandwidth monitor (nlbwmon) is not running or returned no data.') ] : null
		};
		this.table.sort = cui.store(`cortex.sort.ins-${this.mode}`) || { key: 'total', dir: -1 };

		if (!this.table.cols.some((c) => c.key == this.table.sort.key))
			this.table.sort = { key: 'total', dir: -1 };

		this.table.shown = cui.store(`cortex.cols.ins-${this.mode}`);
		this.table.update(rows, q || Object.keys(this.filters).length);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
