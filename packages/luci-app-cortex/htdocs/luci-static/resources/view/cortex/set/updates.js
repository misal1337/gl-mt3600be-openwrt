'use strict';
'require view';
'require dom';
'require ui';
'require rpc';
'require fs';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.update as upd';

/*
 * Settings > Updates, as UniFi Network 11.1 lists firmware: one row for
 * this router with Status, Release Channel, Version and Auto-Update
 * (daily, at an hour). Backed by cortex-update (GitHub releases); the
 * popup, the progress dialog and the dev-build safeguards stay in
 * cortex/update.js. Settings are staged and applied with Apply Changes.
 * Install from File: an image uploaded by hand goes through the same
 * installer (cortex-update file check / install, LuCI's /tmp/firmware.bin),
 * so LuCI's System pages and this one never disagree.
 * Licensed to the public under the Apache License 2.0.
 */

const callCheck = rpc.declare({ object: 'cortex.update', method: 'check', params: [ 'force' ] });
const callFileCheck = rpc.declare({ object: 'cortex.update', method: 'file_check' });
const callFileInstall = rpc.declare({ object: 'cortex.update', method: 'file_install', params: [ 'sha256', 'mode' ] });
const IMG = '/tmp/firmware.bin';
const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));

/* "03:00" -> "3 AM" */
function hourLabel(t) {
	const [ h, m ] = t.split(':').map(Number);
	const t12 = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}`;

	return h < 12 ? _('%s AM').format(t12) : _('%s PM').format(t12);
}

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), upd.status(), data.board() ]);
	},

	render([ , st, board ]) {
		this.st = st;
		this.model = board?.model || _('This router');
		this.root = E('div', { 'class': 'u-set u-upds' });
		this.draw();

		return this.root;
	},

	draw() {
		const st = this.st;

		if (!st)
			return dom.content(this.root, set.box(null, null, [ set.info(_('The update service (cortex-update) is not installed, so this router cannot look for new firmware. Install firmware by hand under System › Backup / Flash Firmware.')),
				set.links([ [ _('Backup / Flash Firmware'), L.url('admin/system/flash') ] ]) ]));

		const dev = upd.isDev(st);
		const sv = st.settings || {};
		const t0 = /^\d{1,2}:\d{2}$/.test(sv.time || '') ? sv.time.padStart(5, '0') : '03:00';
		const hours = Array.from({ length: 24 }, (x, h) => `${String(h).padStart(2, '0')}:00`);
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });

		if (hours.indexOf(t0) < 0) hours.push(t0);

		const auto = E('input', { 'type': 'checkbox', 'checked': sv.auto_install && !dev ? '' : null, 'disabled': dev ? '' : null, 'aria-label': _('Auto-Update') });
		const time = E('select', { 'class': 'u-upd-hour', 'aria-label': _('Time') }, hours.sort().map((h) => E('option', { 'value': h, 'selected': h == t0 ? '' : null }, [ hourLabel(h) ])));
		const daily = E('input', { 'type': 'checkbox', 'checked': sv.enabled ? '' : null });
		const init = () => [ daily.checked, auto.checked, time.value ].join('|');
		const was = init();
		const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.draw() }, [ _('Cancel') ]);
		const save = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => {
			save.disabled = true;
			document.documentElement.classList.add('u-applying');
			/* installing by itself needs the daily check */
			upd.setSettings(daily.checked || auto.checked, !dev && auto.checked, time.value).then((r) => {
				if (!r?.ok) throw new Error(r?.error || _('The router refused the change.'));
				return ui.changes.init();
			}).then(() => {
				this.st = Object.assign({}, st, { settings: { enabled: daily.checked || auto.checked, auto_install: !dev && auto.checked, time: time.value } });
				this.draw();
				ui.changes.apply(true);
			}).catch((e) => { document.documentElement.classList.remove('u-applying'); save.disabled = false; dom.content(msg, [ e.message ]); msg.className = 'u-ebar-msg u-bad'; });
		} }, [ _('Apply Changes') ]);
		const bar = E('div', { 'class': 'u-ebar', 'hidden': '' }, [ msg, cancel, save ]);
		const sync = () => {
			if (auto.checked && !daily.checked) daily.checked = true;
			daily.disabled = auto.checked;
			time.disabled = !daily.checked && !auto.checked;
			bar.hidden = init() == was;
		};

		[ auto, time, daily ].forEach((n) => n.addEventListener('change', sync));
		sync();

		const p = st.progress;
		const busy = p && [ 'downloading', 'verifying', 'installing' ].indexOf(p.phase) >= 0;
		const status = st.checking ? E('span', { 'class': 'u-muted' }, [ _('Checking…') ]) :
			busy ? E('span', {}, [ _('Installing') ]) :
			p?.phase == 'failed' && !st.available ? E('span', { 'class': 'u-bad', 'data-tip': p.error }, [ _('Install Failed') ]) :
			st.available ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => upd.show(st) }, [ st.compare == 'upgrade' ? _('Update Available') : _('Install %s').format(st.latest.tag) ]) :
			st.error ? E('span', { 'class': 'u-bad', 'data-tip': st.error }, [ _('Check Failed') ]) :
			st.compare == 'newer' ? E('span', {}, [ _('Newer than Release') ]) :
			st.latest || st.last_check ? E('span', {}, [ _('Up to Date') ]) : E('span', { 'class': 'u-muted' }, [ _('Not Checked') ]);
		const version = st.installed?.release || st.installed?.revision || _('Unknown version');

		dom.content(this.root, [
			set.table([
				[ _('Firmware'), () => E('span', { 'class': 'u-upd-name' }, [ data.icon('router'), E('strong', {}, [ this.model ]) ]) ],
				[ _('Status'), () => status ],
				[ _('Release Channel'), () => E('span', { 'data-tip': dev ? _('A development build: updates install the latest release by hand only.') : _('Releases published on GitHub.') },
					[ dev ? _('Development') : _('Official') ]) ],
				[ _('Version'), () => version ],
				[ '', () => st.latest ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => upd.show(st) }, [ _('Release Notes') ]) : '' ],
				[ _('Auto-Update'), () => E('span', { 'class': 'u-upd-auto', 'data-tip': dev ? _('Not available on a development build: its release image would bring the release defaults (DHCP server on the LAN).') : null },
					[ E('label', { 'class': `u-fcheck${dev ? ' u-fdis' : ''}` }, [ auto, E('span', {}, [ _('Daily') ]) ]), time ]) ]
			], [ st ]),
			E('div', { 'class': 'u-upd-foot' }, [
				E('label', { 'class': 'u-fcheck' }, [ daily, E('span', {}, [ _('Check for new releases every day') ]) ])
			]),
			E('p', { 'class': 'u-fhelp' }, [ dev ? _('Development builds are never updated automatically.') :
				_('Auto-Update installs only newer releases, a few minutes after the chosen hour. Settings are kept, and a new firmware that does not come up healthy falls back by itself.') ]),
			/* in one column with Upload Firmware below */
			E('div', { 'class': 'u-upd-now' }, [
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': (ev) => this.check(ev.currentTarget) }, [ _('Check Now') ]),
				E('span', { 'class': 'u-muted' }, [ st.last_check ? _('Last checked %s').format(new Date(st.last_check * 1000).toLocaleString()) : _('Never checked') ])
			]),
			bar,
			set.box(_('Install from File'), 'upload', [
				E('p', { 'class': 'u-muted' }, [ _('Install a firmware image you downloaded yourself, for example a NeoPhoenix release or a test build. The router checks that it is made for this model before anything is written.') ]),
				E('div', { 'class': 'u-sacts' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'disabled': busy ? '' : null, 'click': (ev) => this.upload(ev.currentTarget) }, [ _('Upload Firmware…') ])
				])
			], null, 'updates-file')
		]);
	},

	/* upload to LuCI's path, let cortex-update check it, then confirm */
	upload(b) {
		b.disabled = true;

		return ui.uploadFile(IMG, b).then(() => {
			ui.showModal(_('Checking the image'), [ E('p', { 'class': 'spinning' }, [ _('Checking the uploaded file…') ]) ]);

			return callFileCheck();
		}).then((r) => this.confirmFile(r))
			.catch((e) => { if (e?.message) ui.addNotification(null, E('p', {}, [ e.message ])); ui.hideModal(); })
			.finally(() => { b.disabled = false; });
	},

	confirmFile(r) {
		const drop = () => L.resolveDefault(fs.remove(IMG), null).then(ui.hideModal);
		const v = r?.version;
		const ver = v ? [ v.dist, v.version, v.revision ].filter(Boolean).join(' ') : _('Unknown');
		const kv = (k, val) => E('div', { 'class': 'u-kv' }, [ E('span', {}, [ k ]), E('span', { 'class': 'u-mono' }, [ val ]) ]);
		/* what stays: all settings, only Tailscale, ZeroTier, SSL and Dynamic DNS, or nothing */
		const f = new set.Form();

		f.radios('mode', _('Settings'), 'all', [
			[ 'all', _('Upgrade (preserve all settings)') ],
			[ 'essentials', _('Upgrade (preserve Tailscale, ZeroTier, SSL and Dynamic DNS)') ],
			[ 'none', _('Factory Reset (clear all settings)') ]
		], { help: _('Without all settings the router starts at its defaults (https://192.168.8.1); choose Factory Reset for a clean start or when going back to GL.iNet firmware.') });

		if (!r?.ok)
			return ui.showModal(_('This image cannot be installed'), [
				E('p', {}, [ _('Nothing was written. The router keeps running its current firmware.') ]),
				E('pre', { 'class': 'u-slot-out' }, [ r?.error || _('(no details)') ]),
				E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': drop }, [ _('Close') ]) ])
			]);

		ui.showModal(_('Install this firmware?'), [
			kv(_('Firmware'), ver),
			kv(_('Size'), '%1024.2mB'.format(r.size)),
			kv(_('SHA-256'), r.sha256),
			kv(_('Running now'), r.installed || _('Unknown')),
			E('div', { 'class': 'u-fstack', 'style': 'margin-top:12px' }, [ f.node ]),
			E('div', { 'class': 'button-row' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': drop }, [ _('Cancel') ]),
				' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => this.installFile(r, f.values().mode) }, [ _('Install') ])
			])
		]);
	},

	installFile(r, mode) {
		const keep = mode == 'all';
		let pass = null;

		const line = E('p', { 'class': 'spinning' }, [ _('Checking the image again…') ]);

		ui.showModal(_('Installing firmware'), [ line ]);

		const fail = (msg) => { document.body.classList.remove('u-fwup'); ui.showModal(_('Firmware not installed'), [
			E('p', {}, [ _('Nothing was written. The router keeps running its current firmware.') ]),
			E('pre', { 'class': 'u-slot-out' }, [ msg || _('(no details)') ]),
			E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': () => { ui.hideModal(); upd.status().then((s) => { if (s) this.st = s; this.draw(); }); } }, [ _('Close') ]) ])
		]); };
		const down = () => {
			upd.blackout();
			ui.showModal(_('Installing firmware'), [
				E('p', { 'class': 'spinning' }, [ _('Writing the new firmware, then restarting. This takes a few minutes; do not power off the router.') ]),
				E('p', { 'class': 'u-muted' }, [ keep ? _('This page reloads when the router answers again.') :
					mode == 'essentials' ? _('The settings are reset, except Tailscale, ZeroTier, SSL and Dynamic DNS: connect to the router again and open https://192.168.8.1.') :
					_('The settings are reset: connect to the router again and open https://192.168.8.1.') ])
			]);
		};

		/* settings kept: signed in again after the restart (a pass first) */
		return (keep ? upd.getPass() : Promise.resolve(null)).then((p) => { pass = p; return callFileInstall(r.sha256, mode); }).then(async (x) => {
			if (!x?.ok) return fail(x?.error);

			/* the router saves the settings first: waited for until it is really down */
			const why = await upd.untilDown((p) => { if (p?.phase == 'installing') down(); });

			if (why) return fail(why);
			down();
			upd.comeBack(keep ? pass : null, '192.168.8.1');
		}, (e) => fail(e?.message));
	},

	check(b) {
		b.disabled = true;

		const t0 = Date.now();
		const poll = () => upd.status().then((s) => s?.checking && Date.now() - t0 < 25000 ? sleep(1000).then(poll) : s);

		return callCheck(true).then(() => sleep(800)).then(poll).then((s) => { if (s) this.st = s; this.draw(); })
			.catch((e) => ui.addNotification(null, E('p', {}, [ e.message ])))
			.finally(() => { b.disabled = false; });
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
