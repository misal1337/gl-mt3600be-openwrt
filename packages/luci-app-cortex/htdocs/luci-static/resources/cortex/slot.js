'use strict';
'require baseclass';
'require dom';
'require ui';
'require rpc';
'require cortex.data as data';

/*
 * Firmware slot of a dual-image board (the Nokia G-2425G port): which slot
 * runs, whether this boot is a one-shot trial that falls back to the stock
 * firmware, and the "Keep OpenWrt" / "Return to stock" actions. Backed by
 * the rpcd object g2425g.slot (g2425g-bootflag); on boards without it,
 * status() resolves to null and nothing is shown. Every action is checked
 * with a dry run first. Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'g2425g.slot', method: 'status' });
const callKeep = rpc.declare({ object: 'g2425g.slot', method: 'keep', params: [ 'dry_run' ] });
const callRevert = rpc.declare({ object: 'g2425g.slot', method: 'revert', params: [ 'dry_run' ] });
const callKeepalive = rpc.declare({ object: 'g2425g.slot', method: 'keepalive' });

function minutes(sec) {
	if (sec == null) return null;
	if (sec < 60) return _('less than a minute');

	const m = Math.round(sec / 60);

	return m == 1 ? _('about 1 minute') : _('about %d minutes').format(m);
}

/* Remaining dead-man time, counted down locally between status polls. */
function remaining(s) {
	const d = s?.deadman;

	if (!d?.armed || d.remaining == null || !s._at) return null;

	return Math.max(0, d.remaining - Math.round((Date.now() - s._at) / 1000));
}

function failed(res) {
	ui.showModal(_('Nothing was changed'), [
		E('p', {}, [ _('The boot flag tool refused the change. Its output:') ]),
		E('pre', { 'class': 'u-slot-out' }, [ res?.output || _('(no output)') ]),
		E('div', { 'class': 'right' }, [ E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
	]);
}

/* dry run -> confirm -> the real call */
function guarded(call, title, body, label, cls, done) {
	return call(true).then((dry) => {
		if (!dry?.ok)
			return failed(dry);

		ui.showModal(title, body.concat([
			E('details', { 'class': 'u-slot-det' }, [ E('summary', {}, [ _('Planned change') ]), E('pre', { 'class': 'u-slot-out' }, [ dry.output ]) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': `btn ${cls}`, 'click': ui.createHandlerFn(null, () => call(false).then((res) => {
					if (!res?.ok)
						return failed(res);

					return done(res);
				})) }, [ label ])
			])
		]));
	}).catch((e) => ui.addNotification(null, E('p', {}, [ e.message ])));
}

return baseclass.extend({
	/* -> status object, or null when the board has no slot backend */
	status() {
		return L.resolveDefault(callStatus(), null).then((s) => {
			if (!s?.available) return null;

			s._at = Date.now();
			return s;
		});
	},

	isTrial: (s) => s?.state == 'trial',

	keep(onchange) {
		return guarded(callKeep, _('Keep OpenWrt?'), [
			E('p', {}, [ _('OpenWrt (slot B) becomes the firmware this router starts by default, and the automatic return to the stock firmware is switched off.') ]),
			E('p', {}, [ _('The stock firmware stays untouched in slot A. You can return to it from Settings › System › Firmware at any time.') ])
		], _('Keep OpenWrt'), 'cbi-button-positive important', (res) => {
			ui.hideModal();
			ui.addNotification(null, E('p', {}, [ _('OpenWrt is now the default firmware. The previous boot flags were saved in %s.').format(res.save_dir) ]), 'info');
			if (res.status) res.status._at = Date.now();
			onchange?.(res.status?.available ? res.status : null);
		});
	},

	revert() {
		return guarded(callRevert, _('Return to the stock firmware?'), [
			E('p', {}, [ _('The router restarts into the Nokia firmware in slot A. Every device loses its connection while it restarts.') ]),
			E('p', {}, [ _('OpenWrt stays in slot B. To come back to it later, run the installer again from the stock firmware.') ])
		], _('Return to stock'), 'cbi-button-negative important', () => {
			ui.showModal(_('Restarting into the stock firmware…'), [
				E('p', {}, [ _('This page will not come back: after the restart the stock web interface answers at this address instead.') ])
			]);
		});
	},

	more(onchange) {
		return callKeepalive().then((r) => {
			if (r?.ok) {
				ui.addNotification(null, E('p', {}, [ _('The automatic return to stock was pushed back.') ]), 'info');
				return this.status().then((s) => onchange?.(s));
			}
		}).catch((e) => ui.addNotification(null, E('p', {}, [ e.message ])));
	},

	/* "returns to stock in about N minutes" for a trial boot */
	countdown(s) {
		const left = remaining(s);

		if (!this.isTrial(s)) return '';
		if (left == null)
			return _('The next restart starts the stock firmware unless you keep OpenWrt.');

		return _('Unless you keep OpenWrt, the router returns to the stock firmware in %s.').format(minutes(left));
	},

	/* Dashboard banner while trial-booted; '' otherwise. */
	banner(s, onchange) {
		if (!this.isTrial(s)) return '';

		const text = E('p', {}, [ this.countdown(s) ]);
		const node = E('div', { 'class': 'alert-message warning u-banner u-slot-banner' }, [
			E('h4', {}, [ _('Trial boot of OpenWrt') ]),
			text,
			E('div', { 'class': 'u-slot-btns' }, [
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => this.keep(onchange) }, [ _('Keep OpenWrt') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.revert() }, [ _('Return to stock') ]),
				E('a', { 'href': L.url('admin/settings/management') + '#firmware' }, [ _('Details') + ' ›' ])
			])
		]);

		node._tick = window.setInterval(() => {
			if (!node.isConnected) return window.clearInterval(node._tick);
			dom.content(text, this.countdown(s));
		}, 15000);

		return node;
	},

	/* Settings > System > Firmware: state, details and actions. */
	card(s, onchange) {
		if (!s)
			return E('p', { 'class': 'u-muted' }, [ _('This router has no second firmware slot to manage.') ]);

		const w = s.record || {};
		const trial = this.isTrial(s);
		const left = remaining(s);
		const kv = (k, v) => E('div', { 'class': 'u-kv' }, [ E('span', {}, [ k ]), E('span', {}, [ v ]) ]);
		const head = trial ?
			E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ _('This is a trial boot.') + ' ' + this.countdown(s) ]) ]) :
			s.state == 'committed' ?
				E('div', { 'class': 'u-sinfo' }, [ data.icon('circle-check'), E('span', {}, [ _('OpenWrt is the default firmware. The stock firmware stays in slot A as the fallback: after 9 failed starts in a row the router switches back to it by itself.') ]) ]) :
				E('div', { 'class': 'u-sinfo warn' }, [ data.icon('info'), E('span', {}, [ _('The boot flags are in a state this page does not manage.') ]) ]);

		return E('div', { 'class': 'u-slot' }, [
			head,
			E('div', { 'class': 'u-slot-kv' }, [
				kv(_('Running'), w.active == 1 ? _('OpenWrt, slot B') : _('Slot %d').format(w.active)),
				kv(_('Next start'), w.next_active == 1 && w.commit == 1 ? _('OpenWrt (slot B)') : w.next_active == 0 ? _('Stock firmware (slot A)') : _('Slot %d').format(w.next_active)),
				kv(_('Default firmware'), w.commit == 1 ? _('OpenWrt (slot B)') : _('Stock firmware (slot A)')),
				kv(_('Stock firmware'), w.image0_is_valid == 1 ? _('Slot A, kept as the fallback') : _('Not marked valid')),
				kv(_('Failed starts'), _('%d of 9').format(w.boot_fail_num ?? 0)),
				kv(_('Automatic return to stock'), left != null ? minutes(left) : _('Off')),
				w.records_match ? '' : kv(_('Flag copies'), _('flag and flagback differ'))
			]),
			E('div', { 'class': 'u-sact' }, [
				trial ? E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => this.keep(onchange) }, [ data.icon('circle-check'), ' ', _('Keep OpenWrt') ]) : '',
				left != null ? E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.more(onchange) }, [ data.icon('clock'), ' ', _('More time') ]) : '',
				E('button', { 'type': 'button', 'class': 'btn u-danger', 'click': () => this.revert() }, [ data.icon('refresh-cw'), ' ', _('Return to stock') ])
			])
		]);
	}
});
