'use strict';
'require view';
'require dom';
'require ui';
'require rpc';
'require form';
'require cortex.update as upd';

/*
 * LuCI › System › Firmware Updates: NeoPhoenix's updates from GitHub in
 * the stock LuCI look. The same uci config (cortex-update) and the same
 * backend as Settings › Updates in NeoPhoenix, so both pages always show
 * and change the same thing. A file is uploaded under System › Backup /
 * Flash Firmware, or under Settings › Updates › Install from File.
 * Licensed to the public under the Apache License 2.0.
 */

const callCheck = rpc.declare({ object: 'cortex.update', method: 'check', params: [ 'force' ] });
const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));

return view.extend({
	load() {
		return upd.status();
	},

	statusBox(st) {
		if (!st)
			return E('div', { 'class': 'cbi-section' }, [ E('p', {}, [ _('The update service (cortex-update) is not installed.') ]) ]);

		const cmp = st.compare;
		const text = st.checking ? _('Checking…') :
			st.error ? _('The last check failed: %s').format(st.error) :
			cmp == 'upgrade' ? _('%s is available.').format(st.latest.tag) :
			cmp == 'current' ? _('This router runs the latest release.') :
			cmp == 'newer' ? _('This router runs a newer build than the latest release.') :
			cmp == 'unknown' ? _('This router runs a development build; %s is the latest release.').format(st.latest.tag) :
			st.last_check ? _('This router is up to date: no newer release is published.') :
			_('Not checked yet.');
		const row = (k, v) => E('tr', { 'class': 'tr' }, [ E('td', { 'class': 'td left', 'width': '33%' }, [ k ]), E('td', { 'class': 'td left' }, [ v ]) ]);
		const msg = E('span', { 'style': 'margin-left:.5em' });
		const check = E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-action', 'click': () => {
			check.disabled = true;
			dom.content(msg, [ _('Checking…') ]);

			const t0 = Date.now();
			const poll = () => upd.status().then((s) => s?.checking && Date.now() - t0 < 25000 ? sleep(1000).then(poll) : s);

			return callCheck(true).then(() => sleep(800)).then(poll).then((s) => {
				dom.content(this.box, Array.from(this.statusBox(s).childNodes));
			}).catch((e) => { dom.content(msg, [ e.message ]); check.disabled = false; });
		} }, [ _('Check Now') ]);

		return E('div', { 'class': 'cbi-section' }, [
			E('h3', {}, [ _('Status') ]),
			E('table', { 'class': 'table' }, [
				row(_('Installed'), st.installed?.release || _('Unknown')),
				row(_('Latest release'), st.latest ? E('a', { 'href': st.latest.html_url, 'target': '_blank', 'rel': 'noreferrer' }, [ st.latest.tag ]) : '-'),
				row(_('Last checked'), st.last_check ? new Date(st.last_check * 1000).toLocaleString() : _('Never')),
				row(_('State'), text)
			]),
			E('div', { 'class': 'cbi-page-actions', 'style': 'text-align:left' }, [
				check,
				' ',
				st.available ? E('button', { 'type': 'button', 'class': 'btn cbi-button cbi-button-apply', 'click': () => upd.show(st) }, [ _('Install %s…').format(st.latest.tag) ]) : '',
				msg
			])
		]);
	},

	render(st) {
		const dev = st ? upd.isDev(st) : false;
		const m = new form.Map('cortex-update', _('Firmware Updates'),
			_('NeoPhoenix releases from GitHub. These are the same settings as Settings › Updates in the NeoPhoenix interface. To install a file you downloaded yourself, use Backup / Flash Firmware.'));
		const s = m.section(form.NamedSection, 'settings', 'settings', _('Automatic updates'));
		let o;

		s.addremove = false;

		o = s.option(form.Flag, 'enabled', _('Check every day'), _('Look for a new release once a day.'));
		o.default = '1';
		o.rmempty = false;

		o = s.option(form.Flag, 'auto_install', _('Install automatically'),
			dev ? _('Not available on a development build.') :
			_('Install a newer release by itself, a few minutes after the chosen time. Settings are kept, and a firmware that does not come up healthy falls back by itself.'));
		o.default = '0';
		o.rmempty = false;
		o.readonly = dev;
		o.depends('enabled', '1');

		o = s.option(form.ListValue, 'time', _('Time'), _('Local time of the daily check.'));
		for (let h = 0; h < 24; h++) {
			const t = `${String(h).padStart(2, '0')}:00`;
			o.value(t, t);
		}
		o.default = '03:00';
		o.depends('enabled', '1');

		return m.render().then((node) => {
			this.box = E('div', {}, Array.from(this.statusBox(st).childNodes));

			return E('div', {}, [ node, E('div', { 'class': 'cbi-section' }, [ this.box ]) ]);
		});
	}
});
