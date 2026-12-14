'use strict';
'require view';
'require dom';
'require ui';
'require rpc';
'require poll';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Logs > Connection History: when each Internet connection went down and
 * came back, why (the cable, modem or Wi-Fi link was lost, or only the
 * connection ended), how long it was down, and the Internet check failing
 * or passing (mwan3). Kept in RAM since the router started, the newest 200
 * (hotplug.d/iface/67-neophoenix-wanlog); Clear History empties it.
 * Was a box on the Internet page until 1.9.
 * Licensed to the public under the Apache License 2.0.
 */

const callWanlog = rpc.declare({ object: 'cortex.extra', method: 'wanlog', expect: { '': {} } });
const callWanlogClear = rpc.declare({ object: 'cortex.extra', method: 'wanlog_clear', expect: { '': {} } });

const bad = (e) => e.event == 'down' || e.event == 'offline';

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), data.labels(), L.resolveDefault(callWanlog(), null) ]);
	},

	render([ , , log ]) {
		this.body = E('div');
		this.root = E('div', { 'class': 'u-set' }, [
			set.box(_('Connection History'), 'history', [ this.body,
				E('p', { 'class': 'u-muted' }, [ _('Since the router last started, or since the history was cleared. The newest 200 events are kept.') ]) ],
				[ [ _('Clear History'), () => this.clear() ] ], 'logs-connection-history')
		]);
		this.draw(log);
		poll.add(() => L.resolveDefault(callWanlog(), null).then((r) => r && this.draw(r)), 10);

		return this.root;
	},

	draw(r) {
		const fmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
		const dur = (s) => s < 60 ? _('%d s').format(s) : s < 3600 ? _('%d min %d s').format(Math.floor(s / 60), s % 60) :
			_('%d h %d min').format(Math.floor(s / 3600), Math.floor(s % 3600 / 60));
		const what = (e) => e.event == 'down' ? (e.cause == 'link' ? _('Disconnected: the cable, modem or Wi-Fi link was lost') : _('Disconnected'))
			: e.event == 'up' ? _('Connected') : e.event == 'offline' ? _('No Internet (the connection check failed)') : _('Internet back');
		const ev = (r?.events || []).map((e) => Object.assign({}, e));
		const last = {};

		/* how long each one was down: from its down/offline to the next up/online */
		ev.forEach((e) => {
			if (bad(e)) last[e.iface] = e.time;
			else if (last[e.iface] != null) { e.after = e.time - last[e.iface]; delete last[e.iface]; }
		});
		const rows = ev.reverse();

		dom.content(this.body, rows.length ? [ set.table([
			[ _('Time'), (e) => fmt.format(new Date(e.time * 1000)) ],
			[ _('Connection'), (e) => data.connName(e.iface) ],
			[ _('Event'), (e) => set.status(!bad(e), what(e)) ],
			[ _('Down For'), (e) => e.after != null ? dur(e.after) : '-' ]
		], rows) ] : [ E('div', { 'class': 'u-sempty' }, [ _('No connection has gone down since the router started or the history was cleared.') ]) ]);
	},

	clear() {
		ui.showModal(_('Clear the Connection History?'), [
			E('p', {}, [ _('Every event listed here is removed. New events are recorded from now on.') ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
					ui.hideModal();
					return L.resolveDefault(callWanlogClear(), null).then((r) => {
						if (!r?.ok) ui.addNotification(null, E('p', {}, [ _('The history could not be cleared.') ]), 'danger');
						return L.resolveDefault(callWanlog(), null).then((l) => this.draw(l));
					});
				} }, [ _('Clear History') ])
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
