'use strict';
'require view';
'require dom';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.hw as hw';
'require cortex.voice as voice';

/*
 * Settings > Phone: the phone service (state, Enable), SIP accounts, the
 * line and TR-069 provisioning (cortex.voice, see cortex/voice.js), then
 * the analog phone port (FXS): what the g2425g-fxs package reports
 * (bring-up stage, device-tree nodes, firmware files, loaded modules) and
 * the bring-up checklist, read-only. Licensed to the public under the
 * Apache License 2.0.
 */

const STAGE = {
	identify: _('Identify (access test only)'),
	firmware: _('Firmware download'),
	start: _('Device start'),
	bbd: _('BBD download'),
	calibrate: _('Calibration (line voltage on)'),
	voice: _('Voice')
};
const DT = { pcm: 'PCM', csi: 'CSI', dxs: 'SLIC' };
const MOD = { 'en75xx-lec': _('Echo canceller'), 'en75xx-pcm': 'PCM', 'en75xx-voice': _('Voice'), 'en75xx-isi-spi': 'CSI', 'drv_tapi_dxs': 'TAPI DXS', 'en75xx-slic-dxs': _('SLIC bridge') };

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), hw.fxs(), voice.status() ]);
	},

	render([ , f, vs ]) {
		this.f = f;
		this.vs = vs;
		this.staged = {};
		this.root = E('div', { 'class': 'u-set' });
		this.list();

		return this.root;
	},

	list() {
		const f = this.f;
		const vs = this.vs;
		const notes = [ [ _('Phone port notes on GitHub'), `${hw.NOTES}fxs.md#8-packages-and-bring-up-procedure-2026-12-01` ] ];
		const vnotes = [ [ _('Phone and TR-069 notes on GitHub'), `${hw.NOTES}voice-tr069.md` ] ];

		dom.content(this.root, [
			vs ? voice.bar() : '',
			set.box(_('Phone Hardware Status'), 'phone', f?.installed ? this.status(f) : [
				E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), E('span', {}, [
					f ? _('Phone support arrives with the next firmware update. This firmware does not include the phone port software (g2425g-fxs), so the port is not used.')
						: _('The phone port status is not available.')
				]) ])
			], notes, 'phone-status'),
			vs?.service?.installed ? set.box(_('Phone Service'), 'power', voice.service(vs), null, 'phone-service') : '',
			vs ? set.box(_('SIP Accounts'), 'phone', voice.accounts(vs, this.staged, (a) => voice.editAccount(this.root, vs, a, () => this.list(), this.staged)), vnotes, 'phone-sip') : '',
			vs ? set.box(_('Line'), 'settings', voice.line(vs), null, 'phone-line') : '',
			vs?.cwmp?.installed ? set.box(_('TR-069 Provisioning'), 'server-cog', voice.cwmp(vs), null, 'phone-cwmp') : '',
			set.box(_('Bring-up'), 'list-filter', [
				E('p', { 'class': 'u-muted' }, [ _('How the phone port was brought up on this router, stage by stage. Each driver stage writes chip registers and is run over SSH.') ]),
				hw.steps(hw.fxsSteps(f))
			], null, 'phone-steps')
		]);
	},

	status(f) {
		const fm = new set.Form();
		const dtOn = Object.values(f.dt).every((s) => s == 'okay');
		const mods = Object.keys(f.modules);
		const loaded = mods.filter((m) => f.modules[m]);
		const fwMissing = f.firmware_missing ?? [];
		const chips = (keys, on, name) => E('span', { 'class': 'u-chips-ro' }, keys.map((k) => set.chip(name(k), on(k) ? '' : 'off')));
		let state;

		if (!dtOn)
			state = _('Off in this firmware: the phone port\'s device-tree nodes are disabled, so no driver can start. The first bring-up step is a firmware built with them enabled.');
		else if (fwMissing.length && !f.devices.length)
			state = _('Firmware missing: the voice chip needs %s, which this firmware does not ship. Extract it from the stock firmware with fxs/tools/extract-dxs-firmware.sh and copy it to /lib/firmware/airoha-voice/ (see the README, Phone port).').format(fwMissing.join(', '));
		else if (f.devices.length)
			state = _('The phone line device is up (%s). Calls also need Asterisk and a SIP account.').format(f.devices.map((d) => `/dev/${d}`).join(', '));
		else if (loaded.length)
			state = _('Bring-up in progress: %d of %d voice drivers loaded, stage "%s".').format(loaded.length, mods.length, STAGE[f.mode] || f.mode);
		else
			state = _('Ready for bring-up: the drivers are installed but not loaded.');

		fm.text(_('Service'), set.status(f.enabled, f.enabled ? (f.boot ? _('Enabled, starts at boot') : _('Enabled, manual start')) : _('Disabled')));
		fm.text(_('Bring-up Stage'), STAGE[f.mode] || f.mode || '-');
		fm.text(_('Device Tree'), chips(Object.keys(DT), (k) => f.dt[k] == 'okay', (k) => `${DT[k]} ${f.dt[k] == 'okay' ? _('enabled') : f.dt[k] == 'absent' ? _('absent') : _('disabled')}`));
		fm.text(_('SLIC Reset (GPIO2)'), f.reset_gpios ? _('Driven by the voice driver when it loads') : _('Not used; the SLIC works with it high'));
		fm.text(_('Voice Firmware'), fwMissing.length ? _('Missing: %s').format(fwMissing.join(', ')) : f.firmware.join(', '));
		fm.text(_('Drivers'), loaded.length ? chips(mods, (m) => f.modules[m], (m) => MOD[m] || m) : _('None loaded'));
		fm.text(_('Line Device'), f.devices.length ? f.devices.map((d) => `/dev/${d}`).join(', ') : _('None'));

		return [
			E('div', { 'class': `u-sinfo${f.devices.length ? '' : ' warn'}` }, [ data.icon(f.devices.length ? 'info' : 'triangle-alert'), E('span', {}, [ state ]) ]),
			fm.node
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
