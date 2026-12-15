'use strict';
'require view';
'require dom';
'require fs';
'require ui';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * Cortex events: the system log (logread) as a dense table with a
 * category, the reporting program, the message, a four-step severity bar
 * and the time. The plain System Log and Kernel Log tabs stay next to it.
 * Licensed to the public under the Apache License 2.0.
 */

const MAX = 500;

/* syslog priority -> 1 (info) .. 4 (error and worse) */
const LEVEL = { emerg: 4, alert: 4, crit: 4, err: 4, warn: 3, warning: 3, notice: 2, info: 1, debug: 1 };
const LEVEL_NAME = [ null, _('Info'), _('Notice'), _('Warning'), _('Error') ];

const CATEGORY = {
	kern: _('System'), user: _('Programs'), daemon: _('Services'), auth: _('Security'), authpriv: _('Security'),
	cron: _('Scheduler'), syslog: _('Logging'), mail: _('Services'), news: _('Services'), lpr: _('Services')
};

const LINE = /^\w{3} (\w{3}) +(\d+) (\d\d:\d\d:\d\d) (\d{4}) (\w+)\.(\w+) ([^:]+?): ?(.*)$/;
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const WINDOWS = [ [ 1, '1D' ], [ 3, '3D' ], [ 7, '1W' ], [ 14, '2W' ], [ 30, '1M' ] ];

function eventType(program, msg) {
	if (program === 'netifd') {
		if (/link is down/i.test(msg)) return _('Network link down');
		if (/link is up/i.test(msg)) return _('Network link up');
		return _('Network interface');
	}
	if (program === 'hostapd') return _('WiFi access point');
	if (program === 'dnsmasq-dhcp' || program === 'odhcpd') return _('Address assignment');
	if (program === 'dropbear') return _('SSH');
	return program;
}

function parse(text) {
	const out = [];

	String(text || '').split('\n').forEach((l, i) => {
		const m = l.match(LINE);

		if (!m)
			return;

		const [ hh, mm, ss ] = m[3].split(':').map(Number);
		const program = m[7].replace(/\[\d+\]$/, '');

		out.push({
			id: i,
			t: new Date(+m[4], MON[m[1]] ?? 0, +m[2], hh, mm, ss),
			facility: m[5],
			cat: CATEGORY[m[5]] || m[5],
			level: LEVEL[m[6]] || 1,
			prog: program,
			event: eventType(program, m[8]),
			msg: m[8]
		});
	});

	return out.reverse();
}

function sevBar(n) {
	return E('span', { 'class': `u-sev s${n}`, 'data-tip': LEVEL_NAME[n] }, [ E('i'), E('i'), E('i'), E('i') ]);
}

function when(d) {
	const now = new Date();
	const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	const diff = Math.round((day(now) - day(d)) / 86400000);
	const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });

	if (diff == 0) return `${_('Today at')} ${time}`;
	if (diff == 1) return `${_('Yesterday at')} ${time}`;

	return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
}

/* 10.6: the categories (no heading), then Events; severity is the
   four-bar selector above */
const GROUPS = [
	[ 'cat', _('Category'), (r) => r.cat ],
	[ 'event', _('Events'), (r) => r.event ]
];

return view.extend({
	load() {
		return Promise.all([
			data.useStyles(),
			L.resolveDefault(fs.exec_direct('/sbin/logread'), null)
		]).then((r) => r[1]);
	},

	render(text) {
		this.rows = parse(text);
		this.ok = text != null;
		this.query = '';
		this.filters = {};
		this.minLevel = 0;
		this.days = 1;
		this.type = 'general';

		this.table = new cui.Table([
			{ key: 'cat', title: _('Category'), cls: 'u-c-cat' },
			{ key: 'event', title: _('Event'), cls: 'u-c-prog' },
			/* LG05: one dense line per event on every width; the list scrolls sideways */
			{ key: 'msg', title: _('Description'), fixed: true, phone: true, action: true, cls: 'u-c-msg' },
			{ key: 'level', title: _('Severity'), phone: true, render: (r) => sevBar(r.level) },
			{ key: 't', title: _('Date / Time'), value: (r) => r.t.getTime(), render: (r) => when(r.t) }
		], { id: 'logs', rowKey: 'id', noun: _('Events'), onclick: (r) => this.detail(r),
			noData: [ _('No events yet'), _('The system log is empty.') ],
			unavailable: () => this.type == 'audit' ? [ _('Audit log unavailable'), _('This router does not keep a separate audit log.') ] :
				this.ok ? null : [ _('Log unavailable'), _('The system log could not be read.') ] });

		this.groupsBox = E('div');
		this.note = E('p', { 'class': 'u-tbl-note' });
		this.sev = E('div', { 'class': 'u-sevsel', 'role': 'group', 'aria-label': _('Minimum severity') }, [ 1, 2, 3, 4 ].map((n) =>
			E('button', { 'type': 'button', 'aria-label': `${LEVEL_NAME[n]}+`, 'data-tip': `${LEVEL_NAME[n]}+`,
				'click': () => { this.minLevel = (this.minLevel == n) ? 0 : n; this.draw(); } }, [ sevBar(n) ])));
		const search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });
		const ranges = E('div');
		const drawRanges = () => dom.content(ranges, cui.cap(WINDOWS.map(([ id, label ]) => ({ id, label })), this.days, (days) => {
			this.days = days;
			this.draw();
		}, 'u-cap-sm'));
		drawRanges();

		/* 10.6 column order: Search with refresh, the info strip, time
		   window, severity, General | Audit, Similarity Grouping, the
		   category and event groups, then the links. Raw System Log and
		   Kernel Log are advanced links here instead of a tab strip (LG01). */
		this.typeBox = E('div', { 'class': 'u-fradios u-logs-type' });
		const drawType = () => dom.content(this.typeBox, [ [ 'general', _('General'), this.rows.length ], [ 'audit', _('Audit'), 0 ] ].map(([ id, label, n ]) =>
			E('label', { 'class': 'u-fcheck' }, [ E('input', { 'type': 'radio', 'name': 'logs-type', 'checked': this.type == id ? '' : null,
				'change': () => { this.type = id; this.draw(); } }), E('span', {}, [ `${label} (${n})` ]) ])));
		this.drawType = drawType;
		drawType();

		const phonebar = cui.side([
			E('div', { 'class': 'u-logs-search' }, [ search,
				E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Refresh'), 'data-tip': _('Refresh'), 'click': () => this.refresh() }, [ data.icon('refresh-cw') ]) ]),
			E('div', { 'class': 'u-snote' }, [ data.icon('info'), E('span', {}, [ _('Traffic logs → '),
				E('a', { 'href': L.url('admin/insights') }, [ _('Flows') ]), _(' section.') ]) ]),
			ranges,
			this.sev,
			this.typeBox,
			cui.toggle(_('Similarity Grouping'), false, null, _('Events are listed one by one; the router does not group similar events.')),
			this.groupsBox,
			cui.links([
				[ _('Clear Filters'), () => {
					search.querySelector('input').value = '';
					this.query = '';
					this.filters = {};
					this.minLevel = 0;
					this.days = 1;
					drawRanges();
					this.draw();
				} ],
				[ _('Push Notification Settings'), () => ui.showModal(_('Push Notification Settings'), [
					E('p', {}, [ _('Push notifications are not available on this router.') ]),
					E('div', { 'class': 'button-row' }, [ E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
				]) ],
				[ _('Export to SIEM Server'), () => ui.showModal(_('Export to SIEM Server'), [
					E('p', {}, [ _('SIEM export is not available on this router. Download the retained events as CSV instead.') ]),
					E('div', { 'class': 'button-row' }, [
						E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]),
						E('button', { 'class': 'btn primary', 'click': () => { ui.hideModal(); this.download(); } }, [ _('Download CSV') ])
					])
				]) ],
				[ _('Customize Columns'), () => this.table.customize() ],
				[ _('Speed Tests'), () => { location.href = L.url('admin/status/logs/speedtests'); } ],
				[ _('System Log'), () => { location.href = L.url('admin/status/logs/syslog'); } ],
				[ _('Kernel Log'), () => { location.href = L.url('admin/status/logs/dmesg'); } ]
			])
		]);

		this.draw();
		data.poll(() => this.refresh(), 15);

		return E('div', { 'class': 'u-list u-logs' }, [ phonebar, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot, this.note ]) ]);
	},

	detail(event) {
		ui.showModal(event.event, [
			...cui.kv([ [ _('Program'), event.prog ], [ _('Facility'), event.facility ], [ _('Severity'), LEVEL_NAME[event.level] ],
				[ _('Date / Time'), event.t.toLocaleString() ] ]),
			E('pre', {}, [ event.msg ]),
			E('div', { 'class': 'button-row' }, [ E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
		]);
	},

	download() {
		const header = [ _('Date / Time'), _('Category'), _('Event'), _('Program'), _('Severity'), _('Description') ];
		const rows = (this.filteredRows || []).map((r) => [ r.t.toISOString(), r.cat, r.event, r.prog, LEVEL_NAME[r.level], r.msg ]);
		cui.downloadCSV('cortex-events.csv', [ header, ...rows ]);
	},

	refresh() {
		return L.resolveDefault(fs.exec_direct('/sbin/logread'), null).then((text) => {
			if (text != null) {
				this.ok = true;
				this.rows = parse(text);
				this.draw();
			}
		});
	},

	draw() {
		this.drawType?.();

		const q = this.query;
		const earliest = Date.now() - this.days * 86400000;
		const available = this.type == 'general' ? this.rows : [];
		const searched = available.filter((r) => r.t.getTime() >= earliest && r.level >= this.minLevel &&
			(!q || [ r.msg, r.prog, r.cat, r.event ].some((v) => String(v).toLowerCase().indexOf(q) >= 0)));
		const rows = searched.filter((r) => GROUPS.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].indexOf(fn(r)) >= 0));

		this.sev.querySelectorAll('button').forEach((b, i) => {
			const on = this.minLevel == i + 1;
			b.classList.toggle('on', on);
			b.setAttribute('aria-pressed', String(on));
		});

		dom.content(this.groupsBox, GROUPS.map(([ id, title, fn ]) => {
			const counts = {};

			searched.forEach((r) => { const v = fn(r); if (v != null) counts[v] = (counts[v] || 0) + 1; });

			const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);

			return keys.length ? cui.group(`logs.${id}`, title, keys.slice(0, 15).map((k) => cui.check(k, counts[k], (this.filters[id] || []).indexOf(k) >= 0, (on) => {
				const f = (this.filters[id] || []).filter((x) => x != k);

				if (on) f.push(k);
				if (f.length) this.filters[id] = f; else delete this.filters[id];

				this.draw();
			}))) : '';
		}));

		this.filteredRows = rows;
		this.table.update(rows.slice(0, MAX), (available.length && !rows.length) || q || this.minLevel || Object.keys(this.filters).length);

		this.note.textContent = rows.length > MAX ? _('Newest %d of %d shown').format(MAX, rows.length) : '';
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
