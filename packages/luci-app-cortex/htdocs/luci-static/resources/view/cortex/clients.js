'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';
'require rpc';
'require fs';
'require cortex.chart as chart';
'require cortex.set as cset';

/*
 * Cortex client list: one row per MAC address the router knows about
 * (neighbour table, DHCP leases, Wi-Fi association lists), a filter panel
 * and a properties panel. Licensed to the public under the Apache License 2.0.
 */

const EXP_TIP = _('Estimate, not a measurement: wired clients are rated by their port link, Wi-Fi clients by signal strength.');

function ip6Of(c) {
	const l = (c.ip6addrs || []).filter(Boolean);
	return l.find((a) => /^[23]/.test(a)) || l.find((a) => /^f[cd]/i.test(a)) || l[0] || null;
}

function ipKey(ip) {
	const m = String(ip || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

	return m ? ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + (+m[4]) : String(ip || '');
}

function expTone(e) {
	return e == _('Excellent') || e == _('Good') ? 'u-ok' : e == _('Fair') ? 'u-warn' : e ? 'u-bad' : '';
}

function rate(v, cls, arrow) {
	return (v == null) ? null : E('span', { 'class': cls }, [ arrow ? E('span', { 'class': 'u-arrow' }, [ arrow ]) : '', data.fmtRate(v) ]);
}

/* Filter groups, in the 10.6 order: [ id, title, value(client), fixed keys ]
   Fixed keys stay listed with a zero count (e.g. WiFi with radios off). */
const GROUPS = [
	[ 'status', _('Status'), (c) => c.online ? _('Online') : _('Offline'), [ _('Online'), _('Offline') ] ],
	[ 'conn', _('Connection'), (c) => c.wireless ? _('WiFi') : _('Wired'), [ _('Wired'), _('WiFi') ] ],
	[ 'net', _('VLANs'), (c) => c.network ],
	[ 'port', _('Ports'), (c) => c.port ? c.via : null ],
	[ 'vendor', _('Vendors'), (c) => c.vendor ],
	[ 'speed', _('Link Speeds'), (c) => c.wireless ? null : c.tech ],
	[ 'cfg', _('Configuration'), (c) => c.lease && !(c.lease.expires > 0) ? _('Fixed IP') : _('Default') ]
];

const NO_HISTORY = _('Last-seen history is kept only for this browser session; the router keeps no client history.');

const CLASS_NAME = {
	phone: _('Phone'), tablet: _('Tablet'), laptop: _('Laptop'), desktop: _('Desktop'), tv: _('TV'), streaming: _('Streaming'),
	speaker: _('Speaker'), console: _('Game Console'), printer: _('Printer'), camera: _('Camera'), iot: _('Smart Home'),
	watch: _('Watch'), server: _('Server'), network: _('Network Device')
};

const ICON_CATEGORIES = [
	[ 'handheld', _('Phones & Tablets'), [ 'phone', 'tablet' ] ],
	[ 'computer', _('Computers'), [ 'laptop', 'desktop', 'server' ] ],
	[ 'watch', _('Watches'), [ 'watch' ] ],
	[ 'media', _('TV & Audio'), [ 'tv', 'streaming', 'speaker' ] ],
	[ 'console', _('Game Consoles'), [ 'console' ] ],
	[ 'printer', _('Printers'), [ 'printer' ] ],
	[ 'camera', _('Cameras'), [ 'camera' ] ],
	[ 'network', _('Network Devices'), [ 'network' ] ],
	[ 'iot', _('Smart Home'), [ 'iot' ] ]
];

function canLoadDeviceImages(devices) {
	const urls = devices.slice(0, 2).map((d) => data.devImage({ id: d.dev_id }, 48)?.src).filter(Boolean);

	if (!urls.length || !navigator.onLine)
		return Promise.resolve(false);

	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), 2500);
		let left = urls.length;

		const done = (ok) => {
			clearTimeout(timer);
			resolve(ok);
		};

		urls.forEach((url) => {
			const image = new Image();
			image.referrerPolicy = 'no-referrer';
			image.onload = () => done(true);
			image.onerror = () => { if (--left == 0) done(false); };
			image.src = url;
		});
	});
}

const callHistory = rpc.declare({ object: 'cortex.clientid', method: 'history', params: [ 'mac', 'range' ] });
/* Wake on LAN pins (cortex.wol): the devices the router has seen on a LAN cable */
const callWolList = rpc.declare({ object: 'cortex.wol', method: 'list', expect: { devices: [] } });
const callWolPin = rpc.declare({ object: 'cortex.wol', method: 'pin', params: [ 'mac', 'name' ], expect: { '': {} } });
const callWolUnpin = rpc.declare({ object: 'cortex.wol', method: 'unpin', params: [ 'mac' ], expect: { '': {} } });

return view.extend({
	load() {
		return Promise.all([ data.useStyles(), data.load() ]).then((r) => r[1]);
	},

	render(snap) {
		this.snap = snap;
		this.query = '';
		this.filters = {};
		this.showLL = false;

		this.table = new cui.Table([
			{ key: 'online', title: '', cls: 'u-c-dot', fixed: true, phone: true, render: (c) => cui.dot(c.online ? 'ok' : '') },
			{ key: 'display', w: 142, title: _('Name'), fixed: true, phone: true, action: true, cls: 'u-c-name u-c-client-name', render: (c) => this.nameCell(c) },
			{ key: 'vendor', w: 82, title: _('Vendor') },
			{ key: 'via', w: 118, title: _('Connection') },
			{ key: 'network', w: 88, title: _('Network') },
			{ key: 'ssid', w: 88, title: _('WiFi'), value: (c) => c.wireless ? c.wireless.iface.ssid : null },
			{ key: 'experience', w: 104, title: _('Experience'), tip: EXP_TIP, render: (c) => c.experience ? E('span', { 'class': expTone(c.experience) }, [ c.experience ]) : null },
			{ key: 'tech', w: 102, title: _('Technology'), render: (c) => c.tech ? E('span', { 'class': c.wireless ? '' : 'u-ok' }, [ c.tech ]) : null },
			{ key: 'channel', w: 130, title: _('Channel'), value: (c) => c.wireless ? c.wireless.iface.radio.channel : null },
			{ key: 'ip', w: 98, title: _('IPv4 Address'), value: (c) => ipKey(c.ipaddrs?.[0] || ''), render: (c) => c.ipaddrs?.[0] || null },
			/* the first global IPv6 address (ULA, then link-local, if none) */
			{ key: 'ip6', w: 160, title: _('IPv6 Address'), hidden: true, cls: 'u-mono u-c-ip6',
				value: (c) => ip6Of(c), render: (c) => ip6Of(c) ? cui.addr(ip6Of(c)) : null },
			{ key: 'mac', title: _('MAC Address'), hidden: true, cls: 'u-mono' },
			{ key: 'activity', w: 98, title: _('Activity'), phone: true, render: (c) => rate(c.activity, '') },
			{ key: 'down', w: 98, title: _('Download'), render: (c) => rate(c.down, 'u-down', '↓') },
			{ key: 'up', w: 98, title: _('Upload'), render: (c) => rate(c.up, 'u-up', '↑') },
			{ key: 'usage', w: 114, title: _('Data Usage'), tip: _('Traffic in the current bandwidth monitor period, not the last 24 hours.'), value: (c) => (c.rx_bytes != null) ? c.rx_bytes + c.tx_bytes : null, render: (c) => (c.rx_bytes != null) ? data.fmtBytes(c.rx_bytes + c.tx_bytes) : null },
			{ key: 'uptime', w: 134, title: _('Uptime'), render: (c) => c.uptime ? data.fmtDuration(c.uptime) : null }
		], {
			id: 'clients',
			rowKey: 'mac',
			noun: _('Client Devices'),
			onclick: (c) => this.selectClient(c.mac),
			noData: [ _('No clients yet'), _('Devices appear here once they talk to the router.') ]
		});

		this.note = E('p', { 'class': 'u-tbl-note' });
		this.panel = new cui.Panel({ onclose: () => this.closed() });
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });

		/* CL01: Main | Visibility | Global View. Visibility keeps the
		   filter column's own controls; Global View needs a multi-site
		   controller and shows its unavailable state. */
		this.view = 'main';
		this.viewBox = E('div');
		const views = cui.cap([
			{ id: 'main', icon: 'binoculars', label: _('Main') },
			{ id: 'visibility', icon: 'eye', label: _('Visibility'), text: false },
			{ id: 'global', icon: 'globe', label: _('Global View'), text: false }
		], this.view, (v) => { this.view = v; this.draw(); });

		const phonebar = cui.side([
			views,
			search,
			this.viewBox,
			cui.links([
				[ _('Clear Filters'), () => {
					search.querySelector('input').value = '';
					this.query = '';
					this.filters = {};
					this.draw();
				} ],
				[ _('Add Client'), () => location.href = L.url('admin/network/dhcp') ],
				[ _('Customize Columns'), () => this.table.customize() ]
			])
		]);

		const root = E('div', { 'class': 'u-list' }, [
			phonebar,
			this.table.node,
			E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.note ])
		]);

		this.draw();

		const syncPanel = () => {
			const mac = /(?:^#|&)client=([0-9A-Fa-f:]{17})(?:&|$)/.exec(location.hash)?.[1];
			if (mac)
				this.open(mac.toUpperCase());
			else
				this.panel.close();
		};
		window.addEventListener('hashchange', syncPanel);
		window.setTimeout(syncPanel, 0);

		data.poll(() => data.load(true).then((s) => {
			this.snap = s;
			this.draw();

			/* The Settings tab holds inputs; do not redraw under the user. */
			if (this.panel.isOpen && this.table.selected && this.panel.active != 'settings')
				this.open(this.table.selected, true);
		}), 10);

		return root;
	},

	all() {
		return this.showLL ? this.snap.clients.concat(this.snap.llonly || []) : this.snap.clients;
	},

	nameCell(c) {
		const detail = [ c.gateway ? _('Gateway') : '', c.llonly ? _('IPv6 link-local only') : '' ].filter(Boolean).join(' · ');
		return E('span', { 'class': 'u-name', 'title': detail || null }, [
			cui.client(c, 20),
			E('span', { 'class': 'u-name-t' }, [
				E('span', {}, [ c.display ]),
				E('span', { 'class': 'u-sub' }, [ [ c.via, c.ip ].filter(Boolean).join(' · ') ])
			])
		]);
	},

	draw() {
		const all = this.all();
		const q = this.query;

		/* Group counts are taken over the search result, so they add up. */
		const searched = all.filter((c) => !q || [ c.display, c.name, c.ip, c.mac, c.via, c.vendor, c.network ]
			.concat(c.ipaddrs || [], c.ip6addrs || []).some((v) => v && String(v).toLowerCase().indexOf(q) >= 0));

		const rows = searched.filter((c) => GROUPS.every(([ id, , fn ]) => {
			const f = this.filters[id];

			return !f || !f.length || f.indexOf(fn(c)) >= 0;
		}));

		const group = ([ id, title, fn, fixed ]) => {
			const counts = {};

			(fixed || []).forEach((k) => counts[k] = 0);
			searched.forEach((c) => {
				const v = fn(c);
				if (v != null) counts[v] = (counts[v] || 0) + 1;
			});

			const keys = fixed ? Object.keys(counts) : Object.keys(counts).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

			if (!keys.length)
				return '';

			return cui.group(`clients.${id}`, title, keys.map((k) => cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.draw();
			})));
		};
		const G = (id) => group(GROUPS.filter((g) => g[0] == id)[0]);
		const wifi = all.filter((c) => c.wireless);
		const radios = (this.snap.radios || []).length;

		if (this.view == 'global') {
			dom.content(this.viewBox, cui.group('clients.global', _('Global View'), [
				E('p', { 'class': 'u-muted' }, [ _('Global View lists clients across several sites. This router is a single site.') ]) ]));
		}
		else if (this.view == 'visibility') {
			dom.content(this.viewBox, [ G('status'), G('conn') ]);
		}
		else {
			dom.content(this.viewBox, [
				E('div', {}, [ G('status'), cui.ticks([ '1D', '3D', '1W', '2W', '1M', '6M', _('All') ], 0, null, NO_HISTORY) ]),
				G('conn'),
				cui.toggle(_('WiFi Usage Diagram'), false, null, radios ? _('Needs WiFi clients.') : _('This router has no WiFi radios.')),
				cui.group('clients.groups', _('Groups'), [ E('button', { 'type': 'button', 'class': 'u-link', 'disabled': '',
					'data-tip': _('Client groups are not available on this router.') }, [ _('Create New') ]) ]),
				G('net'), G('port'), G('vendor'), G('speed'),
				cui.group('clients.signal', _('Signal'), [ cui.ticks([ '-90', '-70', '-50', '-30' ], 0, null,
					wifi.length ? _('Signal filtering is not available yet.') : _('No WiFi clients.')) ]),
				cui.group('clients.usage', _('24h Usage'), [ cui.ticks([ _('Min'), '100 MB', '1 GB', _('Max') ], 0, null,
					_('The router counts usage per accounting period, not per 24 hours.')) ]),
				G('cfg')
			]);
		}

		this.table.update(rows, q || Object.keys(this.filters).length);

		const ll = (this.snap.llonly || []).length;

		dom.content(this.note, ll ? [
			this.showLL
				? _('Showing %d neighbour(s) known only by an IPv6 link-local address.').format(ll)
				: _('%d neighbour(s) known only by an IPv6 link-local address (no IPv4, lease or name) are not counted as devices.').format(ll),
			' ',
			E('button', { 'class': 'u-link', 'type': 'button', 'click': () => { this.showLL = !this.showLL; this.draw(); } },
				[ this.showLL ? _('Hide') : _('Show') ])
		] : []);
	},

	selectClient(mac) {
		const hash = `#client=${mac}`;
		if (this.panel.isOpen)
			history.replaceState(history.state, '', hash);
		else
			history.pushState({ ...history.state, cortexClientPanel: true }, '', hash);
		this.open(mac);
	},

	open(mac, refresh) {
		const c = this.snap.clients.concat(this.snap.llonly || []).find((client) => client.mac == mac);

		if (!c) {
			this.panel.close();
			return;
		}

		this.table.select(mac);

		this.panel.open(c.display, [
			{ id: 'overview', icon: 'binoculars', label: _('Overview'), render: () => this.overview(c) },
			{ id: 'insights', icon: 'chart-column', label: _('Insights'), render: () => this.insights(c) },
			{ id: 'settings', icon: 'settings', label: _('Settings'), render: () => this.settings(c) }
		], refresh ? this.panel.active : 'overview');
	},

	closed() {
		this.table.select(null);
		if (history.state?.cortexClientPanel)
			history.back();
		else if (location.hash.startsWith('#client='))
			history.replaceState(history.state, '', location.pathname + location.search);
	},

	/*
	 * Overview (CL04): one card, as in 10.6: the identity block (image
	 * slot, MAC and name, where it is connected, when), Open Observability
	 * (the router's activity view for this client: the Insights tab), then
	 * the key/value rows. Diagnostic rows follow in their own card.
	 */
	overview(c) {
		const w = c.wireless;
		const addrs = (list) => list && list.length ? E('span', { 'class': 'u-addrs' }, list.map((a) => E('span', {}, [ a ]))) : null;
		const via = c.via ? E('a', { 'href': w ? L.url('admin/settings/wifi') : L.url('admin/ports') }, [ c.via ]) : null;
		const usage = c.rx_bytes != null ? data.fmtBytes(c.rx_bytes + c.tx_bytes) : null;
		const picture = cui.client(c, 80, 'cx-icon u-glyph u-dimg-l');
		const canEdit = this.snap.identify && !c.gateway && c.mac != '00:00:00:00:00:00';

		return [
			cui.section(null, [
				cui.ident({
					glyph: canEdit ? E('button', {
						'type': 'button', 'class': 'u-icon-edit', 'aria-label': _('Change Picture'),
						'data-tip': _('Change Picture'), 'click': (ev) => this.iconPicker(c, ev.currentTarget)
					}, [ picture, E('span', { 'class': 'u-icon-edit-badge' }, [ data.icon('pencil') ]) ]) : picture,
					off: !c.online, cls: 'u-pid-l',
					sub: c.mac, title: c.display,
					link: via ? [ c.online ? _('Connected to') : _('Last Connected to'), ' ', via, c.tech ? E('span', { 'class': 'u-ok' }, [ ' ', c.tech ]) : '' ] : null,
					when: c.uptime ? _('Connected for %s').format(data.fmtDuration(c.uptime)) : (c.online ? null : _('Offline')),
					action: E('div', { 'class': 'u-pacts' }, [ cui.cardAction('eye', _('Open Observability'), () => { this.panel.active = 'insights'; this.panel.draw(); }),
						c.gateway ? '' : cui.cardAction('arrow-down-up', _('Show Flows'), () => { location.href = L.url('admin/insights') + `#client=${c.mac}`; }) ])
				}),
				...cui.kv([
					[ _('IPv4 Address'), addrs(c.ipaddrs) || _('Unknown') ],
					[ _('Network'), c.network ],
					[ _('Period Activity'), usage ],
					[ _('Device'), c.dev?.name ],
					[ _('Manufacturer'), c.vendor ],
					[ _('Model'), c.model ]
				])
			]),
			cui.section(_('Details'), cui.kv([
				[ _('Status'), E('span', {}, [ cui.dot(c.online ? 'ok' : ''), ' ', c.online ? _('Online') : _('Offline') ]) ],
				[ _('IPv6 Address'), addrs(c.ip6addrs) ],
				[ _('Hostname'), c.hostname || c.ident?.fqdn ],
				[ _('Model'), c.model || c.dev?.name ],
				[ _('Operating System'), c.os ],
				[ _('Experience'), c.experience ? E('span', { 'class': expTone(c.experience), 'data-tip': EXP_TIP }, [ c.experience ]) : null ],
				[ _('Signal'), w ? `${w.sta.signal} dBm${w.sta.noise ? ` (${_('noise')} ${w.sta.noise} dBm)` : ''}` : null ],
				[ _('Channel'), w ? [ w.iface.radio.band, w.iface.radio.channel ].filter(Boolean).join(' · ') : null ],
				[ _('Rate ↓/↑'), w ? `${data.fmtRate(c.rxrate)} / ${data.fmtRate(c.txrate)}` : null ],
				[ _('DHCP Lease'), c.lease ? (c.lease.expires > 0 ? `${_('expires in')} ${data.fmtDuration(c.lease.expires)}` : _('static / unlimited')) : null ]
			]), { id: 'client.details', open: false })
		];
	},

	/* the pencil on the device's picture: an own picture, or one of the
	   icons; an own picture is shown before any icon, so picking an icon
	   (or Reset to automatic) removes it */
	iconPicker(c, trigger) {
		const current = c.ident?.override;
		const own = !!c.ident?.image;
		let selection = current, remote = false, saving = false, timer, request = 0;
		const search = E('input', { type: 'search', class: 'cbi-input-text', maxlength: 96,
			'placeholder': _('Search by name or vendor'), 'aria-label': _('Search by name or vendor') });
		const category = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Category') }, [
			E('option', { value: '' }, [ _('All Categories') ]),
			...ICON_CATEGORIES.map(([ id, title ]) => E('option', { value: id }, [ title ]))
		]);
		const grid = E('div', { 'class': 'u-icon-grid', 'role': 'group', 'aria-label': _('Icons') });
		const status = E('div', { 'class': 'u-acts-msg', 'role': 'status' }, [ _('Loading icons…') ]);
		const same = (a, b) => a?.dev_id == b?.dev_id && (a?.dev_id || a?.glyph == b?.glyph);
		const active = () => grid.isConnected && document.body.classList.contains('modal-overlay-active');
		const close = () => {
			clearTimeout(timer);
			request++;
			ui.hideModal();
			(trigger.isConnected ? trigger : this.panel.node.querySelector('.u-icon-edit'))?.focus();
		};

		/* op() changes it on the router, then the page shows the result */
		const run = async (op) => {
			saving = true;
			form.inert = true;
			cancel.disabled = reset.disabled = save.disabled = true;

			try {
				await op();
			}
			catch (e) {
				saving = false;
				form.inert = false;
				cancel.disabled = false;
				reset.disabled = !current && !own;
				save.disabled = unchanged();
				dom.content(status, [].concat(e.message || _('Could not save the icon.')));
				return;
			}

			close();
			const snap = await data.load();
			this.snap = snap;
			this.draw();
			this.open(c.mac, true);
			this.panel.node?.querySelector('.u-icon-edit')?.focus();
		};

		const write = (value) => run(async () => {
			const r = await data.setIconOverride(c.mac, value);

			if (!r?.ok)
				throw new Error(_('Could not save the icon.'));
			if (own)
				await data.delImage(c.mac);
		});
		/* with an own picture any icon is a change, also the one set before */
		const unchanged = () => !selection || (!own && !!same(selection, current));

		const file = E('input', { 'type': 'file', 'accept': 'image/*', 'style': 'display:none', 'change': (ev) => {
			const f = ev.target.files?.[0];

			ev.target.value = '';
			if (!f) return;
			dom.content(status, _('Resizing and saving…'));
			run(() => data.setImage(c.mac, f));
		} });
		const upload = E('div', { 'class': 'u-icon-own' }, [
			cui.client(c, 48),
			E('button', { 'type': 'button', 'class': 'btn', 'click': () => file.click() }, [ own ? _('Change Picture…') : _('Upload Picture…') ]),
			own ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => run(() => data.delImage(c.mac)) }, [ _('Remove Picture') ]) : '',
			file,
			E('p', { 'class': 'u-fhelp' }, [ _('PNG, JPEG, WebP or SVG, up to 1 MB. It is resized and kept over firmware updates. Or pick an icon below.') ])
		]);

		const cancel = E('button', { type: 'button', class: 'btn', click: close }, [ _('Cancel') ]);
		const reset = E('button', { type: 'button', class: 'btn', disabled: current || own ? null : '', click: () => write(null) },
			[ _('Reset to automatic') ]);
		const save = E('button', { type: 'button', class: 'btn cbi-button-positive', disabled: '', click: () => write(selection) }, [ _('Save') ]);
		const form = E('div', {}, [ upload, E('div', { 'class': 'u-icon-filters' }, [ search, category ]), grid ]);

		const render = (r) => {
			dom.content(status, r.more ? _('Refine your search to see more devices.') :
				r.devices.length ? '' : _('No matching devices.'));
			dom.content(grid, r.devices.map((d) => {
				const kind = data.classGlyph(d.icon || d.glyph);
				const b = E('button', {
					'type': 'button', 'aria-pressed': String(!!same(d, selection)),
					'click': () => {
						selection = d;
						grid.querySelectorAll('button').forEach((other) => other.setAttribute('aria-pressed', String(b === other)));
						save.disabled = saving || unchanged();
					}
				}, [
					cui.client({ kind, dev: d.dev_id ? { id: d.dev_id } : null }, 48),
					E('span', {}, [ d.name ]),
					d.vendor ? E('small', {}, [ d.vendor ]) : ''
				]);
				return b;
			}));
		};

		const glyphs = () => {
			const kinds = category.value ? ICON_CATEGORIES.find(([ id ]) => id == category.value)[2] : data.classes;
			const q = search.value.trim().toLowerCase();

			return { devices: kinds.filter((glyph) => CLASS_NAME[glyph].toLowerCase().includes(q))
				.map((glyph) => ({ glyph, name: CLASS_NAME[glyph] })) };
		};

		const query = async () => {
			const version = ++request;
			const r = remote ? await L.resolveDefault(data.searchDevices(search.value, category.value, 24), null) : null;

			if (version !== request || !active() || saving)
				return;

			remote = !!r?.available;
			render(remote ? r : glyphs());
		};

		search.addEventListener('input', () => {
			clearTimeout(timer);
			request++;
			timer = setTimeout(query, 200);
		});
		category.addEventListener('change', () => { clearTimeout(timer); query(); });
		ui.showModal(_('Change Picture'), [ form, status, E('div', { 'class': 'right u-icon-actions' }, [ cancel, reset, save ]) ],
			'u-icon-picker');
		form.inert = true;

		L.resolveDefault(data.searchDevices('', '', 24), null).then(async (r) => {
			remote = !!r?.available && await canLoadDeviceImages(r.devices);

			if (active()) {
				form.inert = false;
				render(remote ? r : glyphs());
				search.focus();
			}
		});
	},

	/* per-client traffic history (cortex.clientid, 1 h / 24 h in RAM), kept per client */
	history(c) {
		this.charts ??= {};

		let node = this.charts[c.mac];

		if (node) {
			node.resume();
			return node;
		}

		node = this.charts[c.mac] = chart.card({
			title: _('Traffic Activity'), key: 'client', poll: 60, height: 160, ranges: [ '1h', '1d' ],
			series: [ { label: _('Download'), cls: 'down', arrow: '↓' }, { label: _('Upload'), cls: 'up', arrow: '↑' } ],
			fmt: (v) => data.fmtRate(v),
			empty: [ _('Needs More Data'), _('Sampled every 30 seconds from the bandwidth monitor (nlbwmon), which only counts traffic routed through this router.') ],
			load: (range) => L.resolveDefault(callHistory(c.mac, range), null).then((h) => {
				if (!h || h.start == null || !Array.isArray(h.rx))
					return null;

				const n = h.rx.length;
				const span = (i) => (i == n - 1 && h.span > 0 && h.span < h.step) ? h.span : h.step;
				const rate = (a) => a.map((v, i) => v == null ? null : v * 8 / span(i));

				return {
					times: h.rx.map((v, i) => (h.start + i * h.step + span(i)) * 1000),
					values: [ rate(h.rx), rate(h.tx) ]
				};
			})
		});

		return node;
	},

	/*
	 * Insights (CL05), in the 10.6 order: the connection experience with
	 * live rates, Traffic Activity (history with its ranges) and
	 * Connection Logs (system log lines that name this client).
	 */
	insights(c) {
		const w = c.wireless;
		const logs = E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]);

		L.resolveDefault(fs.exec_direct('/sbin/logread'), '').then((text) => {
			const mac = c.mac.toLowerCase();
			const lines = String(text || '').split('\n').filter((l) => l.toLowerCase().indexOf(mac) >= 0).slice(-20).reverse();

			dom.content(logs, lines.length ? E('ul', { 'class': 'u-plog' }, lines.map((l) => E('li', {}, [ l.replace(/^\w{3} \w{3} +\d+ /, '') ])))
				: cui.note(_('No logs for this client in the current system log.')));
		});

		return [
			cui.section(w ? _('WiFi Experience') : _('Wired Experience'), [
				...cui.kv([
					[ _('Experience'), c.experience ? E('span', { 'class': expTone(c.experience), 'data-tip': EXP_TIP }, [ c.experience ]) : '-' ],
					[ E('span', {}, [ rate(c.down || 0, 'u-down', '↓'), '  ', rate(c.up || 0, 'u-up', '↑') ]), c.uptime ? data.fmtDuration(c.uptime) : '-' ]
				])
			]),
			cui.section(null, [ this.history(c) ], { cls: 'u-psec-chart' }),
			c.rx_bytes == null ? '' : cui.section(_('Period Totals'), [
				E('div', { 'class': 'u-pair' }, [
					E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Download') ]), E('strong', { 'class': 'u-down' }, [ data.fmtBytes(c.rx_bytes) ]) ]),
					E('div', {}, [ E('span', { 'class': 'u-muted' }, [ _('Upload') ]), E('strong', { 'class': 'u-up' }, [ data.fmtBytes(c.tx_bytes) ]) ])
				]),
				...cui.kv([
					[ _('Connections'), c.conns != null ? String(c.conns) : null ],
					[ _('Period'), _('Current bandwidth monitor period') ]
				])
			]),
			cui.section(_('Connection Logs'), [ logs ], { id: 'client.logs' })
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null,

	/*
	 * Settings (CL05), the 10.6 hierarchy: Name (Alias) / Vendor / Model / Note,
	 * IP Settings, Quick Actions, then Block and Remove. Fixed IP, its DNS
	 * record and Block are ordinary UCI changes (dhcp host / firewall
	 * rule), applied at once with the router's rollback.
	 */
	settings(c) {
		const box = E('div', {}, [ cui.section(null, [ E('span', { 'class': 'u-muted' }, [ _('Loading…') ]) ]) ]);

		Promise.all([ uci.load('dhcp'), uci.load('firewall') ]).then(() => dom.content(box, this.actions(c)), (e) =>
			dom.content(box, cui.section(null, [ E('span', { 'class': 'u-bad' }, [ e.message ]) ])));

		return [ cui.section(null, this.identity(c)), box ];
	},

	/* Name (Alias), vendor, model and note (cortex-clientid), saved straight
	   away; the picture is changed with the pencil on it (iconPicker) */
	identity(c) {
		if (!this.snap.identify)
			return [ E('label', { 'class': 'u-flabel' }, [ _('Name (Alias)') ]),
				E('p', { 'class': 'u-muted' }, [ _('Install the cortex-clientid package to name devices and choose their icons.') ]) ];

		const alias = c.ident?.name_source == 'alias';
		const msg = this.idMsg || [ '', '' ];
		const status = E('div', { 'class': `u-acts-msg ${msg[1]}` }, [ msg[0] ]);
		const legacy = c.ident?.alias;
		const nameIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': alias ? c.name : '',
			'placeholder': c.display, 'aria-label': _('Name (Alias)') });
		const noteIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 256, 'value': c.ident?.note || '', 'aria-label': _('Note') });
		/* typed in when detection finds none; the detected value is the
		   placeholder, and what is typed wins over it */
		const detVendor = legacy?.vendor ? '' : (c.vendor || ''), detModel = legacy?.model ? '' : (c.model || c.dev?.name || '');
		const vendorIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': legacy?.vendor || '',
			'placeholder': detVendor || _('Not detected'), 'aria-label': _('Vendor') });
		const modelIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'maxlength': 64, 'value': legacy?.model || '',
			'placeholder': detModel || _('Not detected'), 'aria-label': _('Model') });
		this.idMsg = null;

		const done = (text) => () => {
			this.idMsg = [ text, 'u-ok' ];

			return data.load().then((s) => { this.snap = s; this.draw(); this.open(c.mac, true); });
		};
		const fail = (e) => { dom.content(status, [].concat(e.message || String(e))); status.className = 'u-acts-msg u-bad'; };

		return [
			E('label', { 'class': 'u-flabel' }, [ _('Name (Alias)') ]),
			nameIn,
			E('label', { 'class': 'u-flabel' }, [ _('Vendor') ]),
			vendorIn,
			E('label', { 'class': 'u-flabel' }, [ _('Model') ]),
			modelIn,
			E('label', { 'class': 'u-flabel' }, [ _('Note') ]),
			noteIn,
			E('div', { 'class': 'u-acts-row u-mt8' }, [
				E('button', { 'class': 'btn cbi-button-positive', 'click': () =>
					data.setAlias(c.mac, nameIn.value, legacy, noteIn.value.trim(), vendorIn.value.trim(), modelIn.value.trim()).then(done(_('Saved.')), fail) }, [ _('Save') ]),
				alias ? E('button', { 'class': 'btn', 'click': () =>
					data.setAlias(c.mac, '', legacy, noteIn.value.trim()).then(done(_('Detected name restored.')), fail) }, [ _('Use detected') ]) : ''
			]),
			status
		];
	},

	actions(c) {
		const hasMac = (sec, key) => L.toArray(sec[key]).join(' ').toUpperCase().split(/\s+/).indexOf(c.mac) >= 0;
		const host = uci.sections('dhcp', 'host').filter((h) => hasMac(h, 'mac'))[0];
		const rule = uci.sections('firewall', 'rule').filter((r) => hasMac(r, 'src_mac') && /^(REJECT|DROP)$/.test(r.target) && r.enabled != '0')[0];
		const synthetic = c.mac == '00:00:00:00:00:00';
		const ipIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': host?.ip || c.ip || '', 'placeholder': '192.168.1.100', 'aria-label': _('Fixed IP Address') });
		const dnsIn = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': host?.name || '', 'placeholder': String(c.hostname || c.name || '').replace(/[^A-Za-z0-9-]/g, '-'), 'aria-label': _('Local DNS Record') });
		const msg = this.actMsg || [ '', '' ];
		const status = E('div', { 'class': `u-acts-msg ${msg[1]}` }, [ msg[0] ]);
		const protectedWhy = c.gateway ? _('This is the upstream gateway.') : synthetic ? _('Not a real device.') : null;

		this.actMsg = null;

		/* Redraw the tab so it shows the new state, keeping the message. */
		const stage = (what) => cset.commit().then((ok) => {
			this.actMsg = [ ok ? what : '', 'u-ok' ];
			this.panel.draw();
		}, (e) => { dom.content(status, [].concat(e.message)); status.className = 'u-acts-msg u-bad'; });

		const bad = (text) => { dom.content(status, [].concat(text)); status.className = 'u-acts-msg u-bad'; };

		const saveIp = () => {
			const ip = ipIn.value.trim();
			const dns = dnsOn.checked ? dnsIn.value.trim() : '';

			if (!/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(ip))
				return bad(_('Enter a valid IPv4 address.'));

			if (dns && !/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(dns))
				return bad(_('Letters, digits and hyphens; up to 63 characters.'));

			const taken = uci.sections('dhcp', 'host').filter((h) => h.ip == ip && h !== host)[0];

			if (taken)
				return bad(_('%s is already reserved for another device.').format(ip));

			const sid = host ? host['.name'] : uci.add('dhcp', 'host');

			if (!host)
				uci.set('dhcp', sid, 'mac', c.mac);

			uci.set('dhcp', sid, 'name', dns || null);
			uci.set('dhcp', sid, 'ip', ip);

			return stage(_('Fixed IP %s saved.').format(ip));
		};

		/* CL05: Local DNS Record is listed from the start, disabled until
		   Fixed IP is on; its name field opens when it is ticked. */
		const dnsOn = E('input', { 'type': 'checkbox', 'checked': host?.name ? '' : null, 'disabled': host ? null : '', 'change': (ev) => {
			dnsIn.hidden = !ev.target.checked;
			if (ev.target.checked)
				dnsIn.focus();
		} });
		const fixed = E('input', { 'type': 'checkbox', 'checked': host ? '' : null, 'disabled': protectedWhy ? '' : null, 'change': (ev) => {
			editor.hidden = save.hidden = !ev.target.checked;
			dnsOn.disabled = !ev.target.checked;
			dnsIn.hidden = !(ev.target.checked && dnsOn.checked);
			if (!ev.target.checked && host) {
				uci.remove('dhcp', host['.name']);
				stage(_('Reservation removed.'));
			}
		} });
		const editor = E('div', { 'class': 'u-pfix', 'hidden': host ? null : '' }, [ ipIn ]);
		const save = E('div', { 'class': 'u-acts-row u-mt8', 'hidden': host ? null : '' }, [
			E('button', { 'class': 'btn', 'click': saveIp }, [ host ? _('Update') : _('Reserve') ]) ]);

		dnsIn.hidden = !host?.name;

		const block = () => ui.showModal(_('Block %s?').format(c.display), [
			E('p', {}, [ _('Adds a firewall rule that rejects traffic this device sends through the router (MAC %s).').format(c.mac) ]),
			E('p', { 'class': 'u-muted' }, [ _('If this is the device you are using, you will lose access once the change is applied.') ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
					const sid = uci.add('firewall', 'rule');

					uci.set('firewall', sid, 'name', `Block ${String(c.display).slice(0, 40)}`);
					uci.set('firewall', sid, 'src', '*');
					uci.set('firewall', sid, 'src_mac', c.mac);
					uci.set('firewall', sid, 'dest', '*');
					uci.set('firewall', sid, 'proto', 'all');
					uci.set('firewall', sid, 'target', 'REJECT');
					ui.hideModal();

					return stage(_('Blocked.'));
				} }, [ _('Block') ])
			])
		]);

		/* Pin to Wake on LAN: the device stays in the Dashboard's Wake on LAN
		   list, first, even long after it was last seen. Only a device the
		   router has seen on a LAN cable, and not while it is on Wi-Fi (Wake
		   on LAN over Wi-Fi does not work). */
		const mac = String(c.mac || '').toUpperCase();
		const wol = cui.quick('pin', _('Pin to Wake on LAN'), null, true, _('Checking…'));
		const wolSet = (pinned, why) => {
			wol.querySelector('span').textContent = pinned ? _('Unpin from Wake on LAN') : _('Pin to Wake on LAN');
			wol.disabled = !!why;
			wol.dataset.pinned = pinned ? '1' : '';
			wol.dataset.tip = why || (pinned ? _('Remove it from the Wake on LAN list on the Dashboard') : _('Keep it in the Wake on LAN list on the Dashboard'));
		};
		L.resolveDefault(callWolList(), []).then((list) => {
			const d = (list || []).filter((x) => x.mac == mac)[0];

			if (c.wireless)
				return wolSet(!!d?.pinned, d?.pinned ? null : _('Wake on LAN works only over a LAN cable: this device is on Wi-Fi.'));
			wolSet(!!d?.pinned, d ? null : _('Wake on LAN works only for devices the router has seen on a LAN cable.'));
		});
		wol.addEventListener('click', () => {
			const was = wol.dataset.pinned == '1';

			wol.disabled = true;
			(was ? callWolUnpin(mac) : callWolPin(mac, c.display && c.display != c.mac ? c.display : '')).then((r) => {
				if (r?.error) throw new Error(r.error);
				wolSet(!was, null);
				dom.content(status, was ? _('Removed from Wake on LAN.') : _('Pinned to Wake on LAN on the Dashboard.'));
				status.className = 'u-acts-msg u-ok';
			}).catch((e) => { wolSet(was, null); bad(e.message); });
		});

		const kick = () => ui.showModal(_('Disconnect %s?').format(c.display), [
			E('p', {}, [ _('The device is disconnected from %s now. It may reconnect straight away.').format(c.wireless.iface.ssid || c.wireless.iface.ifname) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
					ui.hideModal();

					return data.kick(c.wireless.iface.ifname, c.mac).then(() => {
						dom.content(status, _('Disconnected.'));
						status.className = 'u-acts-msg u-ok';
					}, (e) => bad(e.message));
				} }, [ _('Disconnect') ])
			])
		]);

		/* Remove: an offline device goes from the list with everything stored
		   about it, until it connects again; of a connected one, what is stored
		   (its reservation and alias). */
		const forget = () => {
			const tasks = [];

			if (host) uci.remove('dhcp', host['.name']);
			if (this.snap.identify && c.ident?.name_source == 'alias') tasks.push(data.setAlias(c.mac, '', null, ''));

			if (!c.online) tasks.push(data.removeClient(c.mac));

			return Promise.all(tasks).then(() => !c.online ? data.load(true).then((s) => {
				this.snap = s;
				this.panel.close();
				this.draw();
				if (host) return stage(_('Reservation removed.'));
			}) : host ? stage(_('Reservation removed.')) : this.panel.draw(), (e) => bad(e.message));
		};

		return [
			cui.section(_('IP Settings'), [
				E('label', { 'class': 'u-check' }, [ fixed, E('span', {}, [ _('Fixed IP Address') ]) ]),
				editor,
				E('label', { 'class': 'u-check' }, [ dnsOn, E('span', {}, [ _('Local DNS Record') ]) ]),
				dnsIn,
				save,
				host ? E('p', { 'class': 'u-muted' }, [ _('Reserved: %s').format(host.ip || '-') ]) : ''
			], { id: 'client.ip' }),
			cui.section(_('Quick Actions'), [ E('div', { 'class': 'u-qacts' }, [
				cui.quick('activity', _('Ping Test'), null, true, _('Not available on this router.')),
				cui.quick('ban', _('Block App'), null, true, _('Application blocking needs a DPI engine this router does not have.')),
				cui.quick('unplug', _('Disconnect'), kick, !(c.wireless && !protectedWhy), c.wireless ? protectedWhy : _('Only Wi-Fi clients can be disconnected.')),
				wol
			]) ], { id: 'client.quick' }),
			rule ? cui.section(null, [ E('div', { 'class': 'u-acts-row' }, [ E('span', { 'class': 'u-bad' }, [ _('Blocked') ]),
				E('button', { 'class': 'btn', 'click': () => { uci.remove('firewall', rule['.name']); return stage(_('Unblocked.')); } }, [ _('Unblock') ]) ]) ]) : '',
			cui.danger([
				rule ? null : [ _('Block'), block, !!protectedWhy, protectedWhy ],
				[ _('Remove'), forget, !(host || !c.online || c.ident?.name_source == 'alias'), _('Nothing is stored for this client, and it is connected. It can be removed when it is offline.') ]
			]),
			status
		];
	}
});
