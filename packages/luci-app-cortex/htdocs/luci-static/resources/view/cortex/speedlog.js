'use strict';
'require view';
'require dom';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.speedtest as speedtest';

/*
 * Logs > Speed Tests: every stored speed test (cortex-speedtest keeps the
 * last 100), one list per Internet provider (its AS name and number),
 * newest first, with the kind of connection it ran on: WAN, Repeater, VPN
 * or Tethering. Through a VPN the provider is the VPN server's network.
 * Was "Speed Test History" in Settings > Management until 1.14.
 * Licensed to the public under the Apache License 2.0.
 */

const TYPE = { wan: _('WAN'), repeater: _('Repeater'), vpn: _('VPN'), tethering: _('Tethering') };
const provider = (r) => r.isp?.asn ? `AS${r.isp.asn}` : r.isp?.name || '';

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), data.labels(), speedtest.history(100) ]);
	},

	render([ , , hist ]) {
		this.ok = Array.isArray(hist);
		this.all = this.ok ? hist : [];
		this.type = '';
		this.body = E('div');
		this.draw();
		data.poll(() => speedtest.history(100).then((h) => {
			/* only when there is a new test: an open list stays still */
			if (!Array.isArray(h) || (this.ok && h.length == this.all.length && h[0]?.id == this.all[0]?.id))
				return;
			this.ok = true;
			this.all = h;
			this.draw();
		}), 15);

		return E('div', { 'class': 'u-set u-stlog' }, [ this.body ]);
	},

	draw() {
		const f = speedtest.fmt;
		const types = Object.keys(TYPE).filter((t) => this.all.some((r) => r.type == t));
		if (this.type && types.indexOf(this.type) < 0) this.type = '';
		const rows = this.all.filter((r) => !this.type || r.type == this.type);
		const groups = new Map();

		/* newest first, so the provider tested last comes first; the unknown ones last */
		rows.forEach((r) => { const k = provider(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
		const keys = [ ...groups.keys() ].sort((a, b) => (a == '') - (b == ''));
		const avg = (l, k) => f.mbps(l.reduce((a, r) => a + (+r[k] || 0), 0) / l.length);

		const pick = types.length > 1 ? E('select', { 'class': 'cbi-input-select', 'aria-label': _('Connection Type'),
			'change': (ev) => { this.type = ev.target.value; this.draw(); } },
			[ [ '', _('All connection types') ], ...types.map((t) => [ t, TYPE[t] ]) ].map(([ v, l ]) =>
				E('option', { 'value': v, 'selected': this.type == v ? '' : null }, [ l ]))) : '';

		dom.content(this.body, [
			set.box(_('Speed Tests'), 'gauge', [ pick,
				E('p', { 'class': 'u-muted' }, [ this.ok ? _('The last 100 speed tests, by Internet provider. For a test through a VPN that is the network of the VPN server.') :
					_('The speed tests could not be read.') ]),
				this.ok && !this.all.length ? E('div', { 'class': 'u-sempty' }, [ _('No speed tests yet. Run one from the dashboard.') ]) : ''
			], this.all.length ? [ [ _('Clear History'), () => this.clear() ] ] : null, 'logs-speed-tests'),
			...keys.map((k) => {
				const l = groups.get(k), done = l.filter((r) => !r.error && r.down != null);
				const isp = l[0].isp;

				return set.box(k ? [ isp.name, isp.asn ? `AS${isp.asn}` : null ].filter(Boolean).join(' · ') : _('Unknown provider'), null, [
					E('p', { 'class': 'u-muted' }, [ !k ? _('The router did not note the provider of these tests.') :
						done.length ? _('%d tests · average ↓ %s ↑ %s').format(done.length, avg(done, 'down'), avg(done, 'up')) : '' ]),
					set.table([
						[ _('Time'), (r) => E('span', { 'title': new Date(r.time * 1000).toLocaleString() }, [ f.when(r.time) ]) ],
						[ _('Connection Type'), (r) => {
							const t = TYPE[r.type], n = r.conn ? data.connName(r.conn) : null;
							return t ? [ t, n && n != t && !(r.type == 'tethering' && r.conn == 'usb' && n == _('USB Tethering')) ? ` (${n})` : '' ].join('') : '-';
						} ],
						[ _('Download'), (r) => r.error ? E('span', { 'class': 'u-bad' }, [ _('Failed') ]) : E('span', { 'class': 'u-down' }, [ '↓ ', f.mbps(r.down) ]) ],
						[ _('Upload'), (r) => r.error ? E('span', { 'class': 'u-muted' }, [ r.error ]) : E('span', { 'class': 'u-up' }, [ '↑ ', f.mbps(r.up) ]) ],
						[ _('Latency'), (r) => r.latency != null ? `${r.latency} ms` : '-' ],
						[ _('Server'), (r) => f.server(r.server) || '-', 'hide-sm' ],
						[ _('Started By'), (r) => r.trigger == 'schedule' ? _('Schedule') : _('Manual'), 'hide-sm' ],
						[ '', (r) => r.id ? E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Delete this speed test'), 'data-tip': _('Delete'),
							'click': (ev) => { ev.stopPropagation(); this.del(r); } }, [ data.icon('trash-2') ]) : '' ]
					], l)
				]);
			})
		]);
	},

	ask(title, text, label, run) {
		ui.showModal(title, [
			E('p', {}, [ text ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
					ui.hideModal();
					return run().then((r) => {
						if (!r?.ok) ui.addNotification(null, E('p', {}, [ _('The speed test history could not be changed.') ]), 'danger');
						return speedtest.history(100).then((h) => {
							if (!Array.isArray(h)) return;
							this.all = h;
							this.draw();
						});
					});
				} }, [ label ])
			])
		]);
	},

	del(r) {
		const f = speedtest.fmt;

		this.ask(_('Delete This Speed Test?'), r.error ? _('%s, failed').format(f.when(r.time)) :
			_('%s, ↓ %s ↑ %s').format(f.when(r.time), f.mbps(r.down), f.mbps(r.up)), _('Delete'), () => speedtest.historyDelete(r.id));
	},

	clear() {
		this.ask(_('Clear the Speed Test History?'), _('All %d stored speed tests are removed. New tests are recorded from now on.').format(this.all.length),
			_('Clear History'), () => speedtest.historyClear());
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
