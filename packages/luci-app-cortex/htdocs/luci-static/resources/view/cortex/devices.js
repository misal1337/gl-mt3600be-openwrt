'use strict';
'require view';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.chart as chart';
'require uci';
'require cortex.set as set';
'require cortex.radio as radio';
'require cortex.chanai as chanai';

/*
 * Cortex device list. OpenWrt manages exactly one device, this router, so
 * the list has one row; its panel shows the port map, radios and system
 * state. Licensed to the public under the Apache License 2.0.
 */

function speedCls(p) {
	if (!p.up) return 'down';
	if (p.speed > 1000) return 'mg';
	if (p.speed == 1000) return 'ge';

	return 'fe';
}

/* Port map: one square per port plus a greyed WAN/PON placeholder. */
function portMap(snap) {
	const ports = snap.ports.filter((p) => p.role != 'wan');
	const wan = snap.ports.filter((p) => p.role == 'wan')[0];
	const fibre = snap.uplink?.kind == 'fibre';

	return E('div', {}, [
		E('div', { 'class': 'u-pmap', 'role': 'group', 'aria-label': _('Port map') }, ports.map((p) => E('a', {
			'class': `u-port ${speedCls(p)}`,
			'href': L.url('admin/ports') + `#port=${p.device}`,
			'aria-label': `${p.label}: ${p.up ? `${p.speed} Mbps` : _('Disconnected')}`,
			'data-tip': `${p.label}: ${p.up ? `${p.speed} Mbps ${p.duplex || ''}` : _('Disconnected')}`
		}, [ String(p.label).replace(/\D+/g, '') || p.label ])).concat([
			E('span', { 'class': `u-port ${wan ? speedCls(wan) : fibre ? 'ge' : 'na'}`, 'role': 'img',
				'aria-label': wan ? _('WAN port') : fibre ? _('Fibre uplink (GPON)') : _('Fibre uplink unavailable'),
				'data-tip': wan ? `WAN: ${wan.up ? `${wan.speed} Mbps` : _('Disconnected')}` :
					fibre ? _('Fibre (GPON): Internet uplink, %s').format(snap.uplink.proto == 'pppoe' ? 'PPPoE' : snap.uplink.proto || '') :
					_('PON / WAN: not available yet') }, [ wan ? 'W' : 'P' ])
		])),
		E('div', { 'class': 'u-legend' }, [
			E('span', {}, [ E('i', { 'class': 'u-port fe' }), 'FE' ]),
			E('span', {}, [ E('i', { 'class': 'u-port ge' }), 'GbE' ]),
			ports.some((p) => p.up && p.speed > 1000) ? E('span', {}, [ E('i', { 'class': 'u-port mg' }), _('Multi-gigabit') ]) : '',
			E('span', {}, [ E('i', { 'class': 'u-port down' }), _('Disconnected') ]),
			E('span', {}, [ E('i', { 'class': 'u-port na' }), _('Not available') ])
		])
	]);
}

/* Uptime filter steps in seconds: Min, 1D, 3D, 1W, 1M, All. */
const UPTIME = [ 0, 86400, 259200, 604800, 2592000, Infinity ];

return view.extend({
	load() {
		return Promise.all([ data.useStyles(), data.load(false, { bandwidth: false }) ]).then((r) => r[1]);
	},

	render(snap) {
		this.snap = snap;
		this.query = '';
		this.rates = null;

		this.table = new cui.Table([
			{ key: 'online', title: '', cls: 'u-c-dot', fixed: true, phone: true, render: (d) => cui.dot(d.online ? 'ok' : '') },
			{ key: 'type', title: _('Type'), w: 70, cls: 'u-c-type', render: () => cui.glyph('gateway') },
			{ key: 'name', title: _('Name'), fixed: true, phone: true, action: true, cls: 'u-c-name', render: (d) => E('span', { 'class': 'u-name' }, [
				E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ d.name ]), E('span', { 'class': 'u-sub' }, [ [ d.model, d.ip ].filter(Boolean).join(' · ') ]) ])
			]) },
			{ key: 'app', title: _('Application') },
			{ key: 'status', title: _('Status'), phone: true, render: (d) => d.online ? E('span', { 'class': 'u-ok' }, [ _('Online') ]) : _('Offline') },
			{ key: 'ip', title: _('IP Address') },
			{ key: 'uplink', title: _('Uplink'), render: (d) => d.uplink ? E('span', { 'class': 'u-ok' }, [ d.uplink ]) : null },
			{ key: 'parent', title: _('Parent Device') },
			{ key: 'ch2', title: _('Ch. 2.4 GHz') },
			{ key: 'ch5', title: _('Ch. 5 GHz') },
			{ key: 'ch6', title: _('Ch. 6 GHz') },
			{ key: 'clients', title: _('Connected') },
			{ key: 'model', title: _('Model'), hidden: true },
			{ key: 'version', title: _('Firmware'), hidden: true },
			{ key: 'uptime', title: _('Uptime'), hidden: true, render: (d) => data.fmtDuration(d.uptime) }
		], { id: 'devices', rowKey: 'id', noun: _('Devices'), onclick: (d) => this.open() });

		this.panel = new cui.Panel({ onclose: () => { this.table.select(null); history.replaceState(null, '', location.pathname); } });
		this.groupsBox = E('div');
		this.filters = {};
		/* The range groups are built once (and on Clear Filters), so a
		   redraw never detaches a handle that is being dragged. */
		this.rangeBox = E('div');
		const ranges = () => {
			this.uptime = [ 0, UPTIME.length - 1 ];
			dom.content(this.rangeBox, [
				cui.group('devices.uptime', _('Uptime'), [ cui.ticks([ _('Min'), '1D', '3D', '1W', '1M', _('All') ], this.uptime,
					(v) => { this.uptime = v; this.draw(); }, null, _('Uptime')) ]),
				cui.group('devices.install', _('Install Date'), [ cui.ticks([ _('Min'), '3D', '1W', '1M', '6M', '1Y', _('All') ], [ 0, 6 ], null,
					_('The router does not record an install date.'), _('Install Date')) ])
			]);
		};
		ranges();
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		/* DV02: the 10.6 management column. Sort by Topology orders the
		   list from the gateway down; Bulk Update Management belongs to
		   UniFi's device management service and is shown unavailable. */
		const phonebar = cui.side([
			search,
			E('div', { 'class': 'u-snote' }, [ data.icon('info'),
				E('span', {}, [ _('Firmware for this router is managed under Settings › Updates.'), ' ',
					E('a', { 'href': L.url('admin/settings/updates') }, [ _('Open') ]) ]) ]),
			cui.toggle(_('Sort by Topology'), false, (on) => { this.topo = on; this.draw(); }),
			cui.toggle(_('Bulk Update Management'), false, null, _('UniFi update management is not available on OpenWrt.')),
			this.groupsBox,
			this.rangeBox,
			cui.links([
				[ _('Clear Filters'), () => { search.querySelector('input').value = ''; this.query = ''; this.filters = {}; ranges(); this.draw(); }, false ],
				[ _('Device Updates & Settings'), () => location.href = L.url('admin/settings/updates') ],
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		const root = E('div', { 'class': 'u-list' }, [ phonebar, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);

		this.draw();

		if (/device=/.test(location.hash))
			window.setTimeout(() => this.open(), 0);

		data.poll(() => data.load(true, { bandwidth: false }).catch((e) => {
			/* DV06: unreachable -> the row greys out until the next answer */
			this.stale = true;
			this.draw();
			throw e;
		}).then((s) => {
			this.stale = false;
			const dev = data.trafficDevice(s);
			const st = dev ? s.devices[dev.name]?.stats : null;
			const now = Date.now();

			if (st && this.last && now > this.last.t)
				this.rates = [ (st.rx_bytes - this.last.rx) * 8000 / (now - this.last.t), (st.tx_bytes - this.last.tx) * 8000 / (now - this.last.t) ];

			if (st)
				this.last = { t: now, rx: st.rx_bytes, tx: st.tx_bytes };

			this.snap = s;
			this.draw();

			/* live tabs follow the poll; the Settings form is never rebuilt
			   under the user (it would lose what they typed, and reload) */
			if (this.panel.isOpen && this.panel.active != 'settings')
				this.open(true);
		}), 5);

		return root;
	},

	row() {
		const s = this.snap;
		const b = s.board || {};
		const lan = s.lan;
		const gw = s.clients.filter((c) => c.gateway)[0];
		const band = (bd) => s.radios.filter((r) => r.band == bd)[0];
		const ch = (r) => r ? (r.disabled ? _('Off') : String(r.channel ?? '-')) : null;

		return {
			id: 'self',
			/* the page is served by this router, so it is reachable; a failed
			   poll marks it offline (greyed row, as in 10.6) */
			online: !this.stale,
			type: _('Gateway'),
			name: b.hostname || '?',
			model: b.model,
			app: b.release ? `${b.release.distribution} ${b.release.version}` : 'OpenWrt',
			version: b.release ? b.release.description : null,
			ip: lan ? (lan['ipv4-address'] || [])[0]?.address : null,
			uplink: gw ? [ gw.via, gw.tech ].filter(Boolean).join(' ') :
				s.uplink?.kind == 'fibre' ? [ _('Fibre (GPON)'), s.uplink.proto == 'pppoe' ? 'PPPoE' : '' ].filter(Boolean).join(' · ') :
				s.uplink?.kind == 'wan' ? _('WAN') : null,
			parent: gw ? gw.display : null,
			ch2: ch(band('2.4 GHz')),
			ch5: ch(band('5 GHz')),
			clients: String(s.clients.filter((c) => c.online).length),
			uptime: (s.info || {}).uptime
		};
	},

	/* DV02: real filters over the device list (one row on this hardware). */
	draw() {
		const d = this.row();
		const q = this.query;
		const status = (x) => x.online ? _('Online') : _('Offline');
		const groups = [
			[ 'status', _('Status'), status, [ _('Pending Adoption'), _('Online'), _('Offline') ] ],
			[ 'type', _('Devices'), (x) => x.type, [ _('Gateway'), _('Switch'), _('Access Point') ] ],
			[ 'model', _('Models'), (x) => x.model, null ]
		];
		const searched = (!q || [ d.name, d.model, d.ip, d.app ].some((v) => v && String(v).toLowerCase().indexOf(q) >= 0)) ? [ d ] : [];
		const [ lo, hi ] = this.uptime;
		const depth = (x) => [ _('Gateway'), _('Switch'), _('Access Point') ].indexOf(x.type);
		const rows = searched.filter((x) => groups.every(([ id, , fn ]) => !this.filters[id]?.length || this.filters[id].indexOf(fn(x)) >= 0) &&
			(x.uptime ?? 0) >= UPTIME[lo] && (hi == UPTIME.length - 1 || (x.uptime ?? 0) <= UPTIME[hi]));

		dom.content(this.groupsBox, [
			...groups.map(([ id, title, fn, fixed ]) => {
				const counts = {};

				(fixed || []).forEach((k) => counts[k] = 0);
				searched.forEach((x) => { const v = fn(x); if (v != null) counts[v] = (counts[v] || 0) + 1; });

				return Object.keys(counts).length ? cui.group(`devices.${id}`, title, Object.keys(counts).map((k) =>
					cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
						const f = (this.filters[id] || []).filter((x) => x != k);

						if (on) f.push(k);
						if (f.length) this.filters[id] = f; else delete this.filters[id];
						this.draw();
					}))) : '';
			}),
			cui.group('devices.recovery', _('Device Auto-Recovery'), [ E('label', { 'class': 'u-check u-fdis', 'data-tip': _('This router has no PoE ports.') }, [
				E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', {}, [ _('PoE Recovery') ]), E('span', { 'class': 'u-cnt' }, [ '(0)' ]) ]) ]),
		]);

		if (this.topo)
			rows.sort((a, b) => depth(a) - depth(b));

		this.table.update(rows, q || Object.keys(this.filters).length || lo > 0 || hi < UPTIME.length - 1);
	},

	open(refresh) {
		const d = this.row();

		this.table.select('self');

		if (!refresh)
			history.replaceState(null, '', '#device=self');

		this.panel.open(d.name, [
			{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => this.overview(d) },
			{ id: 'insights', icon: 'chart-column', label: _('Insights'), render: () => this.insights() },
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings() }
		], refresh ? this.panel.active : 'overview');
	},

	/*
	 * Overview (G10/DV05), the 10.6 cards: identity with the port map and
	 * Port Manager, then the connection rows. Radios and live uplink
	 * activity follow as their own sections.
	 */
	overview(d) {
		const s = this.snap;
		const lan = s.lan;
		const br = lan ? s.devices[lan.l3_device || lan.device] : null;

		return [
			cui.section(null, [
				cui.ident({
					glyph: cui.glyph('gateway'), off: !d.online, title: d.name, sub: null,
					link: [ d.parent ? _('Connected to') : _('Uplink'), ' ', d.parent ? E('a', { 'href': L.url('admin/clients') }, [ d.parent ]) : '-' ],
					when: d.model
				}),
				portMap(s),
				E('a', { 'class': 'btn u-pact', 'href': L.url('admin/ports') }, [ _('Port Manager') ])
			], { cls: 'u-dv-id' }),
			d.online ? '' : cui.section(null, [ E('div', { 'class': 'u-pwarn' }, [ data.icon('triangle-alert'),
				E('span', {}, [ E('strong', {}, [ _('Device Unreachable.') ]), ' ', _('The last refresh did not get an answer from the router.') ]) ]) ]),
			cui.section(null, cui.kv([
				[ _('Connected Via'), d.uplink || '-' ],
				[ _('IP Address'), d.ip ],
				[ _('MAC Address'), br?.mac ? br.mac.toUpperCase() : null ],
				[ _('Uptime'), data.fmtDuration(d.uptime) ],
				[ _('Firmware'), d.version ]
			])),
			cui.section(_('Uplink Activity'), cui.kv([
				[ _('Download'), this.rates ? E('span', { 'class': 'u-down' }, [ '↓ ', data.fmtRate(this.rates[0]) ]) : '-' ],
				[ _('Upload'), this.rates ? E('span', { 'class': 'u-up' }, [ '↑ ', data.fmtRate(this.rates[1]) ]) : '-' ]
			]), { id: 'device.uplink' }),
			cui.section(_('Radios'), s.radios.length ? cui.kv(s.radios.map((r) => [
				r.band, r.disabled ? E('span', { 'class': 'u-muted' }, [ _('Disabled') ]) : `${_('Channel')} ${r.channel ?? '?'} · ${r.ifaces.length} SSID`
			])) : [ cui.note(_('This router has no WiFi radios.')) ], { id: 'device.radios' })
		];
	},

	/*
	 * Insights (DV05): History (Device | Clients; the router logs no
	 * device events, so it shows the reference's empty state), System
	 * Statistics (memory, storage, load) and the per-interface throughput.
	 */
	insights() {
		const i = this.snap.info || {};
		const m = i.memory || {};
		const used = m.total ? (m.total - (m.available ?? m.free)) : 0;
		const meter = (label, pct, text) => E('div', { 'class': 'u-meter' }, [
			E('div', { 'class': 'u-kv' }, [ E('span', {}, [ label ]), E('span', {}, [ text ]) ]),
			E('div', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${Math.min(100, pct).toFixed(1)}%` }) ])
		]);
		const load = (i.load || []).map((l) => (l / 65536).toFixed(2));
		const hist = E('div', {});
		const drawHist = (v) => dom.content(hist, v == 'clients'
			? cui.note(_('%d clients connected now; the router keeps no connection history.').format(this.snap.clients.filter((c) => c.online).length))
			: cui.note(_('No logged activity for this device')));

		this.histView ??= 'device';
		drawHist(this.histView);

		return [
			cui.section(_('History'), [
				cui.cap([ { id: 'device', label: _('Device') }, { id: 'clients', label: _('Clients') } ], this.histView, (v) => { this.histView = v; drawHist(v); }, 'u-cap-sm'),
				E('div', { 'class': 'u-phist' }, [ hist ])
			], { id: 'device.history' }),
			cui.section(_('System Statistics'), [
				meter(_('Memory'), m.total ? used / m.total * 100 : 0, m.total ? `${data.fmtBytes(used)} / ${data.fmtBytes(m.total)}` : '-'),
				meter(_('Storage'), i.root?.total ? i.root.used / i.root.total * 100 : 0, i.root?.total ? `${data.fmtBytes(i.root.used * 1024)} / ${data.fmtBytes(i.root.total * 1024)}` : '-'),
				meter(_('Temporary'), i.tmp?.total ? i.tmp.used / i.tmp.total * 100 : 0, i.tmp?.total ? `${data.fmtBytes(i.tmp.used * 1024)} / ${data.fmtBytes(i.tmp.total * 1024)}` : '-'),
				...cui.kv([ [ _('Load Average'), load.join(' · ') ], [ _('Uptime'), data.fmtDuration(i.uptime) ] ])
			], { id: 'device.stats', open: false }),
			...this.wifi()
		];
	},

	/*
	 * Wi-Fi throughput per SSID interface (collectd interface plugin, in RAM),
	 * shown only for interfaces with recorded data; kept across refreshes.
	 */
	wifi() {
		const host = this.snap.board?.hostname;
		const ifs = (this.snap.radios || []).flatMap((r) => r.ifaces.filter((w) => w.ifname).map((w) => [ r, w ]));

		this.wcharts ??= {};

		/* the radios first, disabled ones included */
		const list = (this.snap.radios || []).length ? [ cui.section(_('WiFi'), cui.kv(this.snap.radios.map((r) => [
			r.band, r.disabled ? E('span', { 'class': 'u-muted' }, [ _('Disabled') ]) :
				`${_('Channel')} ${r.channel ?? '?'} · ${r.ifaces.reduce((n, w) => n + w.clients.length, 0)} ${_('clients')}`
		])), { id: 'device.wifi' }) ] : [];

		if (!host || !ifs.length)
			return list;

		return list.concat(ifs.map(([ r, w ]) => {
			let node = this.wcharts[w.ifname];

			if (node) {
				node.resume();
			}
			else {
				node = this.wcharts[w.ifname] = chart.card({
					title: w.ssid || w.ifname, sub: [ r.band, w.ifname ].filter(Boolean).join(' · '), key: 'wifi', poll: 60, height: 140, hideEmpty: true,
					series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
					fmt: (v) => data.fmtRate(v),
					/* an access point transmits what its clients download */
					load: (range) => chart.rrd(`/tmp/rrd/${host}/interface-${w.ifname}/if_octets.rrd`, range).then((d) => d && {
						times: d.times, values: [ 1, 0 ].map((k) => (d.cols[k] || []).map((v) => v == null ? null : v * 8))
					})
				});
			}

			return cui.card([ node ], 'u-cx-wcard');
		}));
	},

	/*
	 * Settings (DV04): in-panel controls in the 10.6 order: Name, Radios
	 * (per band: width, channel, transmit power, minimum RSSI), IP
	 * Settings, Advanced, Manage. Name, the LAN address and the MTU are
	 * staged through the shared form and LuCI's apply with rollback; the
	 * LAN address keeps the browser-reachability warning. UniFi-only
	 * controls (Network Override, Flow Control, Locate, Set Replacement
	 * Device) show their unavailable state.
	 */
	settings() {
		const box = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);

		Promise.all([ set.useStyles(), uci.load([ 'system', 'network', 'wireless' ]), set.radios(), L.resolveDefault(chanai.status(), null) ])
			.then(([ , , rinfo, ai ]) => {
				const devs = radio.devices(rinfo);

				return radio.load(devs).then((lists) => dom.content(box, this.settingsForm({ rinfo, ai, devs, lists })));
			}).catch(
			(e) => dom.content(box, cui.section(null, [ E('span', { 'class': 'u-bad' }, [ e.message ]) ])));

		return box;
	},

	/* rad: { rinfo, ai, devs, lists } for the Radios rows (cortex/radio.js) */
	settingsForm(rad) {
		const sys = uci.sections('system', 'system')[0] || {};
		const lan = uci.get('network', 'lan') || {};
		const devsec = uci.sections('network', 'device').filter((d) => d.name == (lan.device || 'br-lan'))[0];
		const f = new set.Form();

		/* The router's own address stays in the Networks editor, which owns
		   the browser-lockout checks; here it is shown with a link. */
		f.input('hostname', _('Name'), sys.hostname || '', { validate: (v) => /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(v) ? null : _('Letters, digits and hyphens; up to 63 characters.') });
		/* Radios, per band, as UniFi's device settings show them */
		const radSaves = [];
		if (rad?.devs.length) {
			f.head(_('Radios'));
			rad.devs.forEach((d) => radSaves.push(radio.rows(f, d, { rinfo: rad.rinfo, ai: rad.ai, lists: rad.lists[d['.name']] })));
		}
		f.head(_('IP Settings'));
		f.check('override', '', false, _('Network Override'), { help: _('Not available: this router is the gateway of its own network.'), helpPopover: true });
		f.text(_('IP Configuration'), E('span', {}, [ lan.proto == 'dhcp' ? _('DHCP') : `${_('Static')} · ${set.cidr(lan) || '-'}`, ' ',
			E('a', { 'href': L.url('admin/settings/networks') }, [ _('Edit in Networks') ]) ]));
		f.head(_('Advanced'));
		f.input('mtu', _('Jumbo Frames (MTU)'), devsec?.mtu || '', { placeholder: '1500', type: 'number', show: () => !!devsec,
			validate: (v) => !v || (+v >= 576 && +v <= 9000) ? null : _('Enter 576-9000, or leave empty for 1500.') });
		f.check('flow', '', false, _('Flow Control'), { help: _('Not configurable on this switch.'), helpPopover: true });
		f.rows.filter((r) => r.key == 'override' || r.key == 'flow').forEach((r) => {
			r.row.querySelector('input').disabled = true;
			r.row.querySelector('.u-fcheck')?.classList.add('u-fdis');
		});

		const ed = set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload([ 'system', 'network', 'wireless' ]); this.panel.draw(); },
			save: (v) => {
				set.put('system', sys['.name'], 'hostname', v.hostname);
				radSaves.forEach((fn) => fn(v));

				if (devsec && (v.mtu || null) != (devsec.mtu || null))
					set.put('network', devsec['.name'], 'mtu', v.mtu || null);
			}
		});

		const manage = (label, href, tip) => E('div', { 'class': 'u-pman' }, [
			href ? E('a', { 'href': href }, [ label ]) : E('span', { 'class': 'u-fdis' }, [ label ]),
			E('span', { 'class': 'u-help-trigger', 'data-tip': tip, 'aria-label': tip, 'role': 'img' }, [ data.icon('info') ])
		]);

		return [
			cui.section(null, [ ed ], { cls: 'u-psec-form' }),
			cui.section(_('Manage'), [
				E('label', { 'class': 'u-check', 'data-tip': _('LED behaviour is set under System › LED Configuration.') }, [
					E('input', { 'type': 'checkbox', 'checked': '', 'disabled': '' }), E('span', {}, [ _('LED') ]) ]),
				manage(_('Set Replacement Device'), null, _('Not available: there is no controller to move settings between devices.')),
				manage(_('Load Configuration'), L.url('admin/system/flash'), _('Restore a configuration backup (Backup / Flash Firmware).')),
				manage(_('Manual Firmware Update'), L.url('admin/settings/updates'), _('Install firmware from Settings › Updates; the firmware slots are under Management.')),
				manage(_('Locate'), null, _('Not available on this router.')),
				manage(_('Restart'), L.url('admin/settings/management') + '#maintenance', _('Restart from Settings › Management › Controls, with a confirmation.'))
			], { id: 'device.manage' })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
