'use strict';
'require view';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require cortex.vlanui as vui';
'require uci';
'require ui';
'require rpc';

/*
 * Cortex port list: the router's Ethernet ports with link state, speed,
 * live rates from the interface counters, errors and the clients seen
 * behind each port (bridge forwarding table).
 * Licensed to the public under the Apache License 2.0.
 */

function speedName(p) {
	if (!p.up || !p.speed) return null;

	return p.speed >= 1000 ? (p.speed == 1000 ? 'GbE' : `${p.speed / 1000} GbE`) : p.speed == 100 ? 'FE' : `${p.speed} Mbps`;
}

function tone(p) {
	return !p.up ? 'down' : p.speed > 1000 ? 'mg' : p.speed == 1000 ? 'ge' : 'fe';
}

/* 10.6 filter order: 24h Anomaly Score, Native VLAN, Status, PoE, Link
   Speed. Status keeps both reference keys at zero; PoE is "None" on every
   port of this router (no PoE hardware). */
const GROUPS = [
	[ 'native', _('Native VLAN'), (p) => p.vlan?.native ],
	[ 'status', _('Status'), (p) => p.up ? _('In Use') : _('Not Connected'), [ _('In Use'), _('Not Connected') ] ],
	[ 'poe', _('PoE'), () => _('None') ],
	[ 'speed', _('Link Speed'), (p) => speedName(p) ],
	[ 'role', _('Operation'), (p) => p.role == 'wan' ? 'WAN' : 'LAN' ]
];

const NO_ANOMALY = _('Port anomaly scores need long-term link statistics, which this router does not record.');

const callDevStatus = rpc.declare({ object: 'network.device', method: 'status', params: [ 'name' ], expect: { '': {} } });

return view.extend({
	load() {
		return Promise.all([ data.useStyles(), data.load(false, { bandwidth: false }) ]).then((r) => r[1]);
	},

	render(snap) {
		this.prev = {};
		this.rates = {};
		this.query = '';
		this.filters = {};
		this.selection = new Set();
		this.selectionStatus = E('span', { 'class': 'u-tbl-note', 'role': 'status' });
		this.take(snap);

		/* A04: a column list saved before Name and PoE Mode existed gets them once */
		const saved = cui.store('cortex.cols.ports');
		if (Array.isArray(saved) && !cui.store('cortex.cols.ports.v2'))
			cui.store('cortex.cols.ports', saved.concat([ 'name', 'poe' ].filter((k) => !saved.includes(k))));
		cui.store('cortex.cols.ports.v2', 1);

		/* For a switch port, what the port transmits goes to the client. */
		this.table = new cui.Table([
			{ key: 'select', title: '', cls: 'u-c-select', fixed: true, render: (p) => E('input', {
				'type': 'checkbox', 'aria-label': _('Select %s').format(p.label),
				'data-table-focus': `port-selection:${p.device}`,
				'checked': this.selection.has(p.device) ? '' : null,
				'click': (ev) => ev.stopPropagation(),
				'change': (ev) => {
					if (ev.target.checked)
						this.selection.add(p.device);
					else
						this.selection.delete(p.device);
					this.updateSelection();
				}
			}) },
			{ key: 'idx', title: _('Port'), fixed: true, phone: true, action: true, cls: 'u-c-port',
				render: (p) => E('span', { 'class': 'u-name' }, [ E('i', { 'class': `u-port ${tone(p)}` }, [ String(p.idx) ]), E('span', { 'class': 'u-name-t' }, [
					E('span', {}, [ p.label ]), E('span', { 'class': 'u-sub' }, [ [ speedName(p) || _('Not Connected'), p.conn ].filter(Boolean).join(' · ') ]) ]) ]) },
			/* A04/PT02: the 10.6 default set (Port, Name, Anomaly, STP,
			   Connection, Operation, PoE Mode, Speed, VLANs); Status and
			   Interface stay available in Customize Columns */
			{ key: 'name', title: _('Name'), value: (p) => p.label },
			{ key: 'state', title: _('Status'), hidden: true, value: (p) => p.up ? 1 : 0, render: (p) => p.up ? E('span', { 'class': 'u-ok' }, [ _('Up') ]) : E('span', { 'class': 'u-muted' }, [ _('Down') ]) },
			{ key: 'device', title: _('Interface'), hidden: true },
			{ key: 'anomaly', title: _('Anomaly'), render: () => '—' },
			{ key: 'stp', title: _('STP'), render: () => '—' },
			{ key: 'conn', title: _('Connection') },
			{ key: 'role', title: _('Operation'), render: (p) => p.role ? String(p.role).toUpperCase() : null },
			{ key: 'poe', title: _('PoE Mode'), tip: _('This router has no PoE ports.'), render: () => _('Unavailable') },
			{ key: 'speed', title: _('Speed'), render: (p) => speedName(p) ? E('span', { 'class': 'u-ok' }, [ speedName(p) ]) : null },
			{ key: 'duplex', title: _('Duplex'), hidden: true, render: (p) => p.up ? p.duplex : null },
			/* VLAN port profile (cortex/vlanui.js) */
			{ key: 'native', title: _('Native VLAN'), value: (p) => p.vlan?.native },
			{ key: 'tagged', title: _('Tagged VLANs'), value: (p) => p.vlan?.tagged },
			{ key: 'down', title: _('Download'), phone: true, value: (p) => this.rates[p.device]?.[0], render: (p) => this.rate(p, 0, 'u-down', '↓') },
			{ key: 'up', title: _('Upload'), value: (p) => this.rates[p.device]?.[1], render: (p) => this.rate(p, 1, 'u-up', '↑') },
			{ key: 'tx', title: _('Total ↓'), hidden: true, value: (p) => p.stats.tx_bytes, render: (p) => data.fmtBytes(p.stats.tx_bytes) },
			{ key: 'rx', title: _('Total ↑'), hidden: true, value: (p) => p.stats.rx_bytes, render: (p) => data.fmtBytes(p.stats.rx_bytes) },
			{ key: 'err', title: _('Errors'), hidden: true, value: (p) => (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0),
				render: (p) => { const n = (p.stats.rx_errors || 0) + (p.stats.tx_errors || 0); return E('span', { 'class': n ? 'u-bad' : '' }, [ String(n) ]); } },
			{ key: 'drops', title: _('Drops'), hidden: true, value: (p) => (p.stats.rx_dropped || 0) + (p.stats.tx_dropped || 0) }
		], { id: 'ports', rowKey: 'device', noun: _('Ports'), onclick: (p) => this.open(p.device),
			noData: [ _('No ports available'), _('The router did not report any network ports.') ] });

		this.panel = new cui.Panel({ onclose: () => { this.table.select(null); history.replaceState(null, '', location.pathname); } });
		this.groupsBox = E('div');
		this.stats = !!cui.store('cortex.ports.stats');
		this.applyStats();

		const host = this.snap?.board?.hostname || _('Router');
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		/* PT03: the 10.6 column. The device scope lists the one managed
		   device; Time Machine, the anomaly score, Reset Stats and Clear
		   Last Seen Device need history or counters the router cannot
		   reset, so they are shown disabled with the reason. */
		const phonebar = cui.side([
			E('label', { 'class': 'u-fscope' }, [ data.icon('ethernet-port'), E('select', { 'aria-label': _('Devices') }, [
				E('option', { 'value': '' }, [ _('All Ports') ]), E('option', { 'value': host }, [ host ]) ]) ]),
			search,
			cui.toggle(_('Time Machine'), false, null, _('Port history before this page was opened is not recorded.')),
			cui.toggle(_('Stats'), this.stats, (on) => { this.stats = on; cui.store('cortex.ports.stats', on); this.applyStats(); this.draw(); }),
			cui.group('ports.anomaly', _('24h Anomaly Score'), [ E('div', { 'class': 'u-ticks-v' }, [ _('0 to 100') ]),
				cui.ticks([ '0', '100' ], 0, null, NO_ANOMALY) ]),
			this.groupsBox,
			cui.links([
				[ _('Reset Stats'), null, true, _('Port counters reset only when the router restarts.') ],
				[ _('Clear Last Seen Device'), null, true, _('The router keeps no last-seen device per port.') ],
				[ _('Clear Filters'), () => {
					search.querySelector('input').value = '';
					this.query = '';
					this.filters = {};
					this.draw();
				} ],
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		/* PT01: the Last 24h / LIVE events timeline between the filter
		   column and the table, from the link events still in the log. */
		this.timeline = new cui.Timeline({
			label: _('Port events, last 24 hours'),
			devices: () => this.ports.map((p) => p.device),
			name: (dev) => this.ports.filter((p) => p.device == dev)[0]?.label,
			uptime: () => this.snap?.info?.uptime,
			open: (dev) => this.open(dev)
		});
		const timeline = this.timeline.node;

		const root = E('div', { 'class': 'u-list u-ports' }, [ phonebar, timeline, E('div', { 'class': 'u-ports-main' }, [ this.table.node,
			E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.selectionStatus ]) ]) ]);

		this.timeline.load();
		this.draw();

		const m = /port=([\w.-]+)/.exec(location.hash);

		if (m)
			window.setTimeout(() => this.open(m[1]), 0);

		/* no per-client rates here: skip nlbwmon, reuse the board and port caches */
		data.poll(() => data.load(true, { bandwidth: false }).then((s) => {
			this.take(s);
			this.draw();
			this.timeline.load();

			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 5);

		return root;
	},

	updateSelection() {
		const count = this.selection.size;
		const label = count ? _('%d selected').format(count) : '';
		if (this.selectionStatus.textContent !== label)
			this.selectionStatus.textContent = label;
	},

	/* Snapshot -> port rows, with rates from the previous counters. */
	take(snap) {
		const now = Date.now();

		this.snap = snap;
		this.vm = vui.fromSnap(snap);	/* VLAN layout, for the port profiles */
		this.ports = snap.ports.map((p, i) => {
			const prev = this.prev[p.device];
			const st = p.stats || {};

			if (prev && now > prev.t)
				this.rates[p.device] = [ (st.tx_bytes - prev.tx) * 8000 / (now - prev.t), (st.rx_bytes - prev.rx) * 8000 / (now - prev.t) ].map((v) => Math.max(0, v));

			this.prev[p.device] = { t: now, tx: st.tx_bytes, rx: st.rx_bytes };

			const names = p.clients.map((c) => c.display);

			return Object.assign({}, p, {
				idx: +(String(p.label).match(/\d+/) || [ i + 1 ])[0],
				conn: names.length ? names[0] + (names.length > 1 ? ` +${names.length - 1}` : '') : null,
				vlan: vui.summary(this.vm, p.device)
			});
		});
		const known = new Set(this.ports.map((p) => p.device));
		for (const device of this.selection) {
			if (!known.has(device))
				this.selection.delete(device);
		}
		this.updateSelection();
	},

	rate(p, i, cls, arrow) {
		const r = this.rates[p.device];

		return (r && p.up) ? E('span', { 'class': cls }, [ E('span', { 'class': 'u-arrow' }, [ arrow ]), data.fmtRate(r[i]) ]) : null;
	},

	/* Stats (PT03): the live rate and counter columns, off by default as in
	   10.6; an explicit Customize Columns choice still wins. */
	applyStats() {
		this.table.cols.forEach((c) => {
			if ([ 'down', 'up', 'tx', 'rx', 'err', 'drops' ].indexOf(c.key) >= 0)
				c.hidden = !this.stats || (c.key != 'down' && c.key != 'up');
		});
	},

	draw() {
		const q = this.query;
		const searched = this.ports.filter((p) => !q || [ p.label, p.device, p.conn ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));
		const rows = searched.filter((p) => GROUPS.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(p)) >= 0));

		dom.content(this.groupsBox, GROUPS.map(([ id, title, fn, fixed ]) => {
			const counts = {};

			(fixed || []).forEach((k) => counts[k] = 0);
			searched.forEach((p) => { const v = fn(p); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = fixed ? Object.keys(counts) : Object.keys(counts).sort();

			return keys.length ? cui.group(`ports.${id}`, title, keys.map((k) => {
				const box = cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
					const f = (this.filters[id] || []).filter((x) => x != k);

					if (on) f.push(k);
					if (f.length) this.filters[id] = f; else delete this.filters[id];

					this.draw();
				});

				/* a reference key with no ports is shown greyed, as in 10.6 */
				if (!counts[k] && !(this.filters[id] || []).length) {
					box.classList.add('u-fdis');
					box.querySelector('input').disabled = true;
				}

				return box;
			})) : '';
		}));

		this.table.update(rows, q || Object.keys(this.filters).length);
	},

	open(dev, refresh) {
		const p = this.ports.filter((x) => x.device == dev)[0];

		if (!p)
			return;

		this.table.select(dev);

		/* PT05: a row opens Settings (the Port Manager), as in 10.6;
		   #port=lan1&tab=overview opens the statistics instead */
		const tab = /[#&]tab=overview/.test(location.hash) ? 'overview' : 'settings';

		if (!refresh)
			history.replaceState(null, '', `#port=${dev}`);

		/* 10.6: Settings (gear) and the port's statistics (chart) */
		this.panel.open(p.label, [
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings(p) },
			{ id: 'overview', icon: 'chart-column', label: _('Overview'), render: () => this.overview(p) }
		], refresh ? this.panel.active : tab);
	},

	/*
	 * Settings (PT04/PT05 hierarchy): Name and Port State, Port Profile,
	 * Core Settings (the VLAN form, cortex/vlanui.js), Advanced, Services.
	 * Name, state, PoE, link speed and services have no per-port setting
	 * here, so they show the live value, disabled, with the reason.
	 */
	settings(p) {
		const off = (label, on, tip) => E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': tip }, [
			E('input', { 'type': 'radio', 'disabled': '', 'checked': on ? '' : null }), E('span', {}, [ label ]) ]);
		const field = (label, body) => E('div', { 'class': 'u-pfield' }, [ E('span', { 'class': 'u-pfield-l' }, [ label ]), body ]);
		const noState = _('Disabling a port is not available here; unplug the cable or change the device in Advanced (LuCI).');

		return [
			cui.section(null, [
				field(_('Name'), E('input', { 'type': 'text', 'value': p.label, 'disabled': '', 'aria-label': _('Name'),
					'data-tip': _('Port names come from the hardware and cannot be changed here.') })),
				field(_('Port State'), E('div', { 'class': 'u-fradios' }, [ off(_('Active'), true, noState), off(_('Disabled'), false, noState) ]))
			], { cls: 'u-psec-form' }),
			cui.section(null, [ cui.toggle(_('Port Profile'), false, null, _('Port profiles are not available; set the networks of this port under Core Settings.')) ]),
			this.portManager(p),
			cui.section(null, [
				field(_('PoE'), E('div', { 'class': 'u-fradios' }, [ off(_('Off'), true, _('This router has no PoE ports.')) ])),
				this.linkSpeed(p)
			], { cls: 'u-psec-form' }),
			cui.section(_('Advanced'), [ cui.note(_('Interface and device options for this port are in Advanced (LuCI).')),
				E('div', { 'class': 'u-actions' }, [
					E('a', { 'class': 'btn u-pact', 'href': L.url('admin/network/network') }, [ _('Interfaces') ]),
					E('a', { 'class': 'btn u-pact', 'href': L.url('admin/network/network') + '#devices' }, [ _('Devices') ])
				]) ]),
			cui.section(_('Services'), [ E('label', { 'class': 'u-check u-fdis', 'data-tip': _('SD-WAN is not available on this router.') }, [
				E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', {}, [ _('SD-WAN Underlay Port') ]) ]) ])
		];
	},

	/*
	 * Auto Negotiate Link Speed: on, the port negotiates up to its best; off,
	 * a speed to stay at or below (network device option cortex_speed, set
	 * by /usr/sbin/neophoenix-portspeed when the change is applied).
	 * Negotiation itself stays on, so the other end follows. Kept per port
	 * across the 5 s refresh.
	 */
	linkSpeed(p) {
		this.ls ??= {};
		if (this.ls[p.device]) return this.ls[p.device];

		const dev = p.device;
		const NAMES = { 10: '10 Mbps', 100: '100 Mbps', 1000: '1 GbE', 2500: '2.5 GbE', 5000: '5 GbE', 10000: '10 GbE' };
		const body = E('div', { 'class': 'u-lspeed' }, [ E('span', { 'class': 'spinning' }, [ _('Loading…') ]) ]);
		const sid = () => uci.sections('network', 'device').filter((x) => x.name == dev && !x.type)[0]?.['.name'];

		Promise.all([ L.resolveDefault(uci.load('network'), null), L.resolveDefault(callDevStatus(dev), {}) ]).then(([ , st ]) => {
			/* the speeds this port supports, best first */
			const speeds = Array.from(new Set((st['link-supported'] || []).map((m) => parseInt(m)).filter((n) => NAMES[n]))).sort((a, b) => b - a);
			const best = speeds[0];
			const draw = () => {
				const set = sid() ? uci.get('network', sid(), 'cortex_speed') : null;
				const auto = !set;
				const stage = (v) => {
					let s = sid();
					if (v == null) {
						if (s) uci.unset('network', s, 'cortex_speed');
					}
					else {
						if (!s) { s = uci.add('network', 'device'); uci.set('network', s, 'name', dev); }
						uci.set('network', s, 'cortex_speed', String(v));
					}
					return uci.save().then(() => ui.changes.init()).then(draw);
				};
				const box = E('input', { 'type': 'checkbox', 'checked': auto ? '' : null, 'change': (ev) => stage(ev.target.checked ? null : (speeds.find((n) => n < best) || best)) });
				const sel = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Link Speed'), 'change': (ev) => stage(+ev.target.value) },
					speeds.map((n) => E('option', { 'value': n, 'selected': String(n) == set ? '' : null }, [ n == best ? _('%s (best)').format(NAMES[n]) : NAMES[n] ])));

				dom.content(body, [
					E('label', { 'class': 'u-check' }, [ box, E('span', {}, [ _('Auto Negotiate Link Speed') ]) ]),
					auto ? E('div', { 'class': 'u-muted u-lspeed-n' }, [ best ? _('Up to %s.').format(NAMES[best]) : '' ])
						: E('div', { 'class': 'u-lspeed-r' }, [ E('span', {}, [ _('Up to') ]), sel ]),
					/* why the Beryl 7's LAN port starts at 1 GbE */
					dev == 'eth1' && /MT3600BE/.test(this.snap?.board?.model || '') ? E('div', { 'class': 'u-muted u-lspeed-n' }, [
						_('Set to 1 GbE at first: at 2.5 GbE this port loses packets with some network cards.') ]) : ''
				]);
			};
			if (!speeds.length) {
				dom.content(body, [ E('div', { 'class': 'u-muted' }, [ _('This port does not report its link speeds.') ]) ]);
				return;
			}
			draw();
		}).catch((e) => {
			console.warn('link speed', e);
			dom.content(body, [ E('div', { 'class': 'u-muted' }, [ _('The router did not answer. Reload this page to try again.') ]) ]);
		});

		return this.ls[dev] = body;
	},

	/* VLAN Port Manager form (cortex/vlanui.js), kept per port across the 5 s refresh */
	portManager(p) {
		this.pm ??= {};

		return this.pm[p.device] ??= cui.card([ vui.portForm({
			port: p.device,
			snap: this.snap,
			saved: () => data.load(false, { bandwidth: false }).then((s) => { this.take(s); this.draw(); })
		}) ], 'u-pm-card');
	},

	/* per-port throughput history (collectd, cortex/chart.js), kept per port across refreshes */
	history(p) {
		const host = this.snap?.board?.hostname;

		this.charts ??= {};

		if (!host)
			return '';

		let node = this.charts[p.device];

		if (!node) {
			const wan = (p.role == 'wan');

			node = this.charts[p.device] = chart.card({
				title: _('Throughput'), key: 'port', poll: 60, height: 160,
				series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
				fmt: (v) => data.fmtRate(v),
				empty: [ _('Needs More Data'), _('Port history is recorded once a minute by the statistics service and kept in RAM until the next reboot.') ],
				load: (range) => chart.rrd(`/tmp/rrd/${host}/interface-${p.device}/if_octets.rrd`, range).then((d) => {
					if (!d) return null;

					/* a LAN port transmits what its client downloads */
					const bits = (a) => (a || []).map((v) => v == null ? null : v * 8);
					const rx = bits(d.cols[0]), tx = bits(d.cols[1]);

					return { times: d.times, values: wan ? [ rx, tx ] : [ tx, rx ] };
				})
			});
		}
		else {
			node.resume();
		}

		return node;
	},

	/*
	 * Overview (PT05): identity and live rates, history, connection,
	 * profile and operation, with the raw counters last and folded. A LAN
	 * port transmits what its client downloads.
	 */
	overview(p) {
		const st = p.stats || {};
		const r = this.rates[p.device];
		const role = p.role == 'wan' ? 'WAN' : _('Switching');
		const link = p.up ? `${speedName(p)}${p.duplex ? ` · ${p.duplex}` : ''}` : _('Not Connected');
		const oper = E('div', {}, cui.kv([ [ _('Operation'), role ], [ _('Link Speed'), link ] ]));
		const hist = this.history(p);

		data.devStatus(p.device).then((ds) => {
			if (!ds || !oper.isConnected)
				return;

			dom.content(oper, cui.kv([
				[ _('Operation'), role ],
				[ _('Link Speed'), link ],
				[ _('Auto Negotiation'), ds.autoneg == null ? null : ds.autoneg ? _('On') : _('Off') ],
				[ _('Flow Control'), ds['flow-control'] ? (ds['flow-control'].autoneg ? _('Auto') : _('Off')) : null ],
				[ _('PoE'), _('None') ]
			]));
		});

		return [
			cui.section(null, [
				cui.ident({
					glyph: E('i', { 'class': `u-port big ${tone(p)}` }, [ String(p.idx) ]),
					off: !p.up, sub: p.device, title: p.label, when: link
				}),
				...cui.kv([
					[ _('Download'), r && p.up ? E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(r[0]) ]) : '-' ],
					[ _('Upload'), r && p.up ? E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(r[1]) ]) : '-' ]
				])
			]),
			hist ? cui.section(null, [ hist ], { cls: 'u-psec-chart' }) : '',
			cui.section(_('Connection'), p.clients.length ? p.clients.map((c) =>
				E('a', { 'class': 'u-kv u-row-link', 'href': L.url('admin/clients') + `#client=${c.mac}` }, [
					E('span', { 'class': 'u-name' }, [ cui.client(c, 16), c.display ]), E('span', {}, [ c.ip || c.mac ])
				])) : [ cui.note(p.up ? _('No clients seen behind this port.') : _('Nothing is connected to this port.')) ]),
			cui.section(_('Port Profile'), cui.kv([
				[ _('Native VLAN'), p.vlan?.native || '-' ],
				[ _('Tagged VLANs'), p.vlan?.tagged || '-' ]
			])),
			cui.section(_('Operation'), [ oper ]),
			cui.section(_('Statistics'), cui.kv([
				[ _('Total ↓ (sent to client)'), data.fmtBytes(st.tx_bytes) ],
				[ _('Total ↑ (from client)'), data.fmtBytes(st.rx_bytes) ],
				[ _('Packets ↓/↑'), `${st.tx_packets ?? 0} / ${st.rx_packets ?? 0}` ],
				[ _('Errors ↓/↑'), `${st.tx_errors ?? 0} / ${st.rx_errors ?? 0}` ],
				[ _('Drops ↓/↑'), `${st.tx_dropped ?? 0} / ${st.rx_dropped ?? 0}` ]
			]), { id: 'port.stats', open: false })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
