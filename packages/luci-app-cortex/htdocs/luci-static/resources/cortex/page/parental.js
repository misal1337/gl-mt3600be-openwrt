'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Settings > Parental Controls: rules that take the Internet away from
 * chosen devices (by MAC address) on chosen days between two times, or at
 * once ("Pause"). The devices still reach this router and each other.
 * Staged as /etc/config/neophoenix "parental" sections; neophoenix-tools
 * checks them every minute and keeps a MAC set in nftables (table inet
 * neophoenix_pc), cutting a device's open connections when it is blocked.
 * Times are the router's (Management > Location / Time Zone).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });

const DAYS = [ [ '1', _('Mon') ], [ '2', _('Tue') ], [ '3', _('Wed') ], [ '4', _('Thu') ], [ '5', _('Fri') ], [ '6', _('Sat') ], [ '0', _('Sun') ] ];
const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

return baseclass.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('neophoenix'), null), set.quiet(callStatus(), {}), data.hints() ]);
	},

	render([ , , st, hints ]) {
		this.st = st || {};
		this.hints = hints || {};
		this.root = E('div', { 'class': 'u-set-in' });
		this.list();

		return this.root;
	},

	name(mac) {
		const h = this.hints[mac.toUpperCase()] || this.hints[mac.toLowerCase()] || {};

		return h.name || L.toArray(h.ipaddrs || h.ipv4)[0] || mac.toUpperCase();
	},

	schedule(s) {
		if (s.always == '1')
			return _('Paused');

		const days = L.toArray(s.days);
		const d = !days.length || days.length == 7 ? _('Every day') : DAYS.filter(([ k ]) => days.indexOf(k) >= 0).map(([ , t ]) => t).join(', ');

		return `${d}, ${s.start || '?'}–${s.stop || '?'}`;
	},

	list() {
		const rules = uci.sections('neophoenix', 'parental');
		const blocked = (this.st.blocked || []).map((m) => m.toLowerCase());
		const conntrack = this.st.have?.conntrack !== false;
		const pause = (s) => {
			const c = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': _('Pause Internet'),
				'checked': s.always == '1' ? '' : null,
				'click': (ev) => ev.stopPropagation(),
				'change': (ev) => {
					set.put('neophoenix', s['.name'], 'always', ev.target.checked ? '1' : null);
					ev.target.disabled = true;
					set.toast('busy', _('Saving…'));
					set.liveApply().then((ok) => {
						if (ok === null) return;
						if (!ok) ev.target.checked = !ev.target.checked;
						ev.target.disabled = false;
						ok ? set.toast('ok', ev.target.checked ? _('The Internet is paused for these devices.') : _('The pause is over.'), 5000) :
							set.toast('warn', _('The router could not be reached after this change, so your old settings are back.'), 15000);
					}).catch((e) => { ev.target.disabled = false; set.toast('warn', _('This was not saved: %s').format(e?.message || e), 12000); });
				} });

			return E('label', { 'class': 'u-ks', 'click': (ev) => ev.stopPropagation() }, [ c ]);
		};

		dom.content(this.root, [
			set.box(_('Parental Controls'), 'calendar-days', [
				E('p', { 'class': 'u-muted' }, [ _('Take the Internet away from chosen devices at set times, or pause it now. The devices keep their Wi-Fi and reach each other and this router.') ]),
				conntrack ? '' : set.info(_('conntrack is not installed: a device that is blocked keeps the connections it already has open.')),
				set.table([
					[ _('Name'), (s) => E('strong', {}, [ s.name || s['.name'] ]) ],
					[ _('Devices'), (s) => L.toArray(s.mac).map((m) => this.name(m)).join(', ') || '-' ],
					[ _('Schedule'), (s) => this.schedule(s) ],
					[ _('Now'), (s) => {
						if (s.enabled == '0') return set.status(false, _('Off'));
						const on = L.toArray(s.mac).some((m) => blocked.indexOf(m.toLowerCase()) >= 0);
						return E('span', { 'class': 'u-stat' }, [ E('span', { 'class': `u-dot${on ? ' bad' : ' ok'}` }), ' ', on ? _('Blocked') : _('Allowed') ]);
					} ],
					[ _('Pause'), pause, 'u-tc' ]
				], rules, (s) => this.edit(s), _('No rules yet.')),
				set.links([ [ _('Create New Rule'), () => this.edit(null) ] ])
			])
		]);
	},

	edit(s) {
		const creating = !s;
		const f = new set.Form();
		const known = Object.keys(this.hints).filter((m) => MAC.test(m)).map((m) => m.toLowerCase());
		const macs = L.toArray(s?.mac).map((m) => m.toLowerCase());
		const choices = [ ...new Set(macs.concat(known)) ].map((m) => [ m, `${this.name(m)}${this.name(m).toLowerCase() != m ? ` (${m.toUpperCase()})` : ''}` ])
			.sort((a, b) => a[1].localeCompare(b[1]));

		f.input('name', _('Name'), s?.name || '', { placeholder: _('e.g. Kids bedtime'), validate: (v) => v ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? s.enabled != '0' : true, _('This rule is on'), { toggle: true });
		f.multi('mac', _('Devices'), macs, choices, { help: _('Devices this router has seen. Add others by MAC address below.') });
		f.input('extra', _('Other MAC Addresses'), '', { placeholder: 'AA:BB:CC:DD:EE:FF',
			validate: (v, a) => {
				const l = v.split(/[\s,]+/).filter(Boolean);
				if (l.some((m) => !MAC.test(m))) return _('Enter MAC addresses like AA:BB:CC:DD:EE:FF.');
				return l.length + a.mac.length ? null : _('Pick at least one device.');
			} });
		f.check('always', _('Pause Internet'), s?.always == '1', _('Block now, whatever the schedule'));
		f.multi('days', _('Days'), L.toArray(s?.days).length ? L.toArray(s.days) : DAYS.map(([ k ]) => k), DAYS, { show: (v) => !v.always,
			validate: (v, a) => a.always || v.length ? null : _('Pick at least one day.') });
		f.input('start', _('Blocked From'), s?.start || '21:00', { type: 'time', show: (v) => !v.always,
			validate: (v) => TIME.test(v) ? null : _('Enter a time, e.g. 21:00.') });
		f.input('stop', _('Blocked Until'), s?.stop || '07:00', { type: 'time', show: (v) => !v.always,
			help: _('Until earlier than From means overnight (e.g. 21:00 to 07:00).'),
			validate: (v, a) => !TIME.test(v) ? _('Enter a time, e.g. 07:00.') : v == a.start ? _('Use two different times.') : null });

		dom.content(this.root, set.editor({
			title: creating ? _('Create New Rule') : (s.name || s['.name']),
			creating,
			form: f,
			back: () => this.list(),
			save: (v) => {
				const sid = s ? s['.name'] : uci.add('neophoenix', 'parental');
				const all = [ ...new Set(v.mac.concat(v.extra.split(/[\s,]+/).filter(Boolean).map((m) => m.toLowerCase()))) ];

				set.put('neophoenix', sid, 'name', v.name);
				set.put('neophoenix', sid, 'enabled', v.enabled ? '1' : '0');
				set.put('neophoenix', sid, 'mac', all);
				set.put('neophoenix', sid, 'always', v.always ? '1' : null);
				set.put('neophoenix', sid, 'days', v.days.length == 7 ? null : v.days);
				set.put('neophoenix', sid, 'start', v.start);
				set.put('neophoenix', sid, 'stop', v.stop);
			},
			remove: s ? () => uci.remove('neophoenix', s['.name']) : null,
			removeLabel: _('Remove Rule')
		}));
	},

});
