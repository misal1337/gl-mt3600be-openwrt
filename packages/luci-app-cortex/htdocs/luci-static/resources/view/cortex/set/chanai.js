'use strict';
'require view';
'require dom';
'require ui';
'require uci';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.set as set';
'require cortex.chanai as chanai';

/*
 * Settings › WiFi › Channel AI (package cortex-chanai). Per radio: what
 * Channel AI sees now (channel, width, score, outside airtime), "Optimize
 * Now", a proposed move with Apply / Keep Current, the nearby networks
 * from the last scan and the channels it may use; then its settings
 * (staged UCI, applied with Save & Apply) and the history of changes and
 * waits.
 *
 * Channel AI changes the channel only, by a channel switch announcement:
 * never the width or the power, never a WiFi restart. Off-channel scans
 * happen only in the nightly window or after "Optimize Now".
 * Licensed to the public under the Apache License 2.0.
 */

const { ago, when, full, pct, dbm, score, sentence } = chanai.fmt;
const BUSY = { scanning: 1, confirming: 1, applying: 1, checking: 1, rollback: 1 };
const STAGE = {
	switch: _('switching'),
	check1: _('first check, 1 minute after the switch'),
	check2: _('last check, 5 minutes after the switch'),
	rollback_pending: _('a check failed; switching back waits until it is safe'),
	rollback: _('switching back')
};
/* states of a stopped or switched-off Channel AI (set by rpcd) */
const STALE = { off: 1, stopped: 1 };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const ch = (c) => c?.channel != null ? _('Ch %d').format(c.channel) : '-';

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), chanai.status(), chanai.settings(), chanai.history('24h'), set.radios(),
			uci.load('wireless').catch(() => null) ]);
	},

	render([ , st, cfg, hist, rinfo ]) {
		this.st = st;
		this.cfg = cfg;
		this.hist = hist || [];
		this.range = '24h';
		this.rinfo = rinfo || {};
		this.pending = null;
		this.note = null;
		this.root = E('div', { 'class': 'u-set' });

		const radios = this.radios();
		const m = /^#(\w+)$/.exec(location.hash);
		const pick = radios.filter((r) => m && r.name == m[1])[0] || radios.filter((r) => r.band == '5g')[0] || radios[0];

		this.sel = pick?.name || null;
		this.live = E('div');
		this.histNode = E('div');

		if (!st && !cfg) {
			dom.content(this.root, [ chanai.tabs('chanai'),
				set.info(_('Channel AI is not answering. It may still be starting; reload this page in a minute.')) ]);

			return this.root;
		}

		dom.content(this.root, [
			chanai.tabs('chanai'),
			radios.length > 1 ? cui.cap(radios.map((r) => ({ id: r.name, label: chanai.BAND[r.band] || r.name })), this.sel, (id) => {
				this.sel = id;
				history.replaceState(null, '', `#${id}`);
				this.note = null;
				this.drawLive();
			}, 'u-stabs') : '',
			this.live,
			cfg ? this.settingsBox() : '',
			this.histNode
		]);
		this.drawLive();
		this.drawHistory();
		this.sig = this.signature();
		data.poll(() => this.refresh(), 5);

		return this.root;
	},

	/* every radio: the daemon's list, then wireless radios it has not reported */
	radios() {
		const out = (this.st?.radios || []).map((r) => ({ name: r.name, band: r.band }));

		uci.sections('wireless', 'wifi-device').forEach((d) => {
			if (!out.some((r) => r.name == d['.name']))
				out.push({ name: d['.name'], band: d.band || this.rinfo[d['.name']]?.config?.band || '' });
		});

		return out.sort((a, b) => String(a.band).localeCompare(String(b.band)) || a.name.localeCompare(b.name));
	},

	/* what changes when a run or a move ends: then the history is reread */
	signature() {
		return JSON.stringify((this.st?.radios || []).map((r) => [ r.name, r.state, r.last_move, r.last_run?.t, r.last_request?.id, r.plan?.id ]));
	},

	refresh() {
		return chanai.status().then((st) => {
			if (!st) return;

			this.st = st;
			this.drawLive();

			const sig = this.signature();

			if (sig != this.sig) {
				this.sig = sig;
				return this.loadHistory();
			}
		});
	},

	loadHistory() {
		return chanai.history(this.range).then((h) => {
			this.hist = h;
			this.drawHistory();
		});
	},

	/* ------------------------------------------------------------------
	 * the selected radio: status, plan, nearby networks, channels
	 * --------------------------------------------------------------- */

	drawLive() {
		const st = this.st;
		const r = chanai.radio(st, this.sel);
		const band = this.radios().filter((x) => x.name == this.sel)[0]?.band;

		if (this.pending && r?.last_request?.id == this.pending.id) {
			const lr = r.last_request;

			if (!lr.ok)
				this.note = { radio: r.name, cmd: lr.cmd, error: lr.error, plan_id: this.pending.plan_id };

			this.pending = null;
		}

		const banner = !st?.enabled ? set.info(_('Channel AI is off. Turn it on under Settings below, then apply the change.')) :
			!st.running ? set.info(_('Channel AI is not running yet. It starts shortly after it is turned on and applied, and after each restart.')) : '';

		dom.content(this.live, [
			banner,
			!this.sel ? set.info(_('This router has no WiFi radios.')) : this.statusBox(r, band),
			r?.plan ? this.planBox(r) : '',
			r?.last_run?.neighbours?.length ? this.envBox(r) : '',
			r?.channels?.length ? this.chanBox(r) : ''
		]);
	},

	statusBox(r, band) {
		const st = this.st;
		const iw = this.rinfo[this.sel]?.iwinfo;
		const caps = chanai.caps(r, iw, band, true);
		const row = (label, node) => node == null || node === '' ? '' : E('div', { 'class': 'u-frow' }, [
			E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, [ E('div', { 'class': 'u-fstatic' }, [].concat(node)) ]) ]);
		const state = r?.state || 'disabled';
		const stale = !!STALE[state];
		const now = Date.now() / 1000;
		let what;

		if (!r || !r.up)
			what = _('Channel AI starts on this radio when the radio is turned on.');
		else if (state == 'off')
			what = _('Channel AI is off, so this radio keeps its channel.');
		else if (state == 'stopped')
			what = _('Channel AI is not running, so nothing below is live.');
		else if (state == 'excluded')
			what = _('This radio is left out. Include it under Settings below.');
		else if (state == 'deferred')
			what = r.reason ? _('Waiting because %s. It tries again in a few minutes.').format(chanai.reason(r.reason)) : _('Waiting for a quieter moment.');
		else if (state == 'idle')
			what = r.reason == 'daily_limit' ? _('Watching this channel. No automatic move until %s: %s.').format(when(r.next_auto_move) || '-', chanai.reason(r.reason)) :
				_('Watching this channel once a minute, without leaving it.');
		else if (state == 'confirming')
			what = _('A better channel showed up. Channel AI checks again in about a minute before it proposes it.');
		else if (state == 'proposed')
			what = _('See the proposed change below.');
		else if (r.job)
			what = _('From %s to %s: %s.').format(ch(r.job.from), ch(r.job.to), STAGE[r.job.stage] || r.job.stage) +
				(r.job.stage == 'rollback_pending' && r.reason ? ' ' + _('Waiting because %s.').format(chanai.reason(r.reason)) : '');

		if (this.pending && this.pending.radio == this.sel)
			what = _('Request sent. Waiting for Channel AI…');

		const cur = r?.up && !stale && r.channel != null ? [
			E('strong', {}, [ _('Ch %d').format(r.channel) ]), ` · ${_('%d MHz').format(r.width)}`,
			r.score != null ? ` · ${_('score %s').format(score(r.score))}` : '',
			r.last_scan ? ` · ${_('last checked %s').format(when(r.last_scan))}` : ''
		] : null;
		const air = r?.up && !stale && r.last_sample ? [
			_('%s outside airtime').format(pct(r.ext_busy)), ' · ', _('noise %s').format(dbm(r.noise)), ' · ',
			r.stations == 1 ? _('1 device') : _('%d devices').format(r.stations || 0),
			E('span', { 'class': 'u-muted' }, [ ` (${ago(r.last_sample)})` ])
		] : null;
		const night = st?.nightly ? _('Every night at %s router time (window %s-%s)%s.').format(st.window?.slot || st.window?.start || '-',
			st.window?.start || '-', st.window?.end || '-', st.nightly_apply ? '' : _(', suggest only')) : _('Nightly optimization is off.');
		const lr = r?.last_run;
		const last = lr ? [ when(lr.t), ' · ', chanai.TRIGGER[lr.trigger] || lr.trigger, ' · ',
			lr.proposed ? _('proposed %s').format(ch(lr.proposed)) : sentence(lr.reason) || _('no better channel'),
			lr.best && !lr.proposed && lr.best.channel != lr.current?.channel ? E('span', { 'class': 'u-muted' },
				[ ` (${_('best other: %s, score %s').format(ch(lr.best), score(lr.best.score))})` ]) : '' ] : _('No scan yet.');

		const block = this.optimizeBlock(r);
		const btn = E('button', { 'type': 'button', 'class': 'btn cbi-button-action', 'disabled': block ? '' : null,
			'click': () => this.confirmOptimize(r) }, [ data.icon('scan'), ' ', _('Optimize Now') ]);
		const note = this.note && this.note.radio == this.sel ? this.noteNode(r) : '';

		return set.box(_('Channel AI'), 'radio-tower', [
			note,
			E('div', { 'class': 'u-form' }, [
				row(_('Status'), [ set.status(r?.up && state != 'excluded' && !stale, chanai.STATE[state] || state), what ? E('div', { 'class': 'u-fhelp' }, [ what ]) : '' ]),
				row(_('Current'), cur || (r?.up ? '-' : _('Radio off'))),
				row(_('Airtime'), air),
				r?.scan?.supported === false ? row(_('Scanning'), _('Not possible on this radio: its driver cannot scan other channels while the radio broadcasts. Channel AI keeps watching this channel but cannot compare it with others.')) : '',
				row(_('Last Scan'), last),
				row(_('Schedule'), night),
				r?.last_move ? row(_('Last Move'), [ when(r.last_move), r.next_auto_move > now ?
					E('span', { 'class': 'u-muted' }, [ ` · ${_('next automatic move after %s').format(when(r.next_auto_move))}` ]) : '' ]) : '',
				caps ? row(_('DFS Channels'), caps.dfs.text) : '',
				caps ? row(_('160 MHz'), caps.w160.text) : '',
				E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-fctl' }, [
					btn,
					block ? E('div', { 'class': 'u-fhelp u-ai-block' }, [ block ]) : '',
					E('div', { 'class': 'u-fhelp' }, [ _('Scanning briefly takes this radio off its channel. Connected devices may pause for a few seconds. A phone call in progress blocks the scan.') ])
				]) ])
			])
		]);
	},

	/* why "Optimize Now" cannot run now, or null */
	optimizeBlock(r) {
		const st = this.st;

		if (!st?.enabled) return _('Turn Channel AI on first.');
		if (!st.running) return _('Channel AI is not running yet.');
		if (!r?.up) return _('Turn this radio on first.');
		if (!r.enabled_ai) return _('This radio is left out of Channel AI.');
		if (STALE[r.state]) return _('Channel AI is not running yet.');
		if (BUSY[r.state] || r.job || (this.pending && this.pending.radio == r.name)) return _('Channel AI is busy with this radio. Wait for it to finish.');
		if (r.scan?.supported === false) return chanai.error('scan_unsupported');
		/* the daemon checks the line only before a scan or a switch: an old
		   reading must not keep the button disabled */
		if (st.call?.active && (st.updated || 0) - (st.call.t || 0) < 120) return _('A phone call is in progress. Try again after the call.');

		return null;
	},

	/* the last request failed: say why; busy devices may be overridden */
	noteNode(r) {
		const n = this.note;
		const again = chanai.FORCEABLE[n.error] && (n.cmd == 'optimize' || (n.cmd == 'apply' && r?.plan?.id == n.plan_id));

		return E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
			n.cmd == 'apply' ? _('The channel was not changed. %s').format(chanai.error(n.error, n.message, this.st)) :
				n.cmd == 'dismiss' ? chanai.error(n.error, n.message, this.st) : _('The scan did not run. %s').format(chanai.error(n.error, n.message, this.st)),
			again ? E('span', {}, [ ' ', E('button', { 'type': 'button', 'class': 'u-link', 'click': () => n.cmd == 'apply' ?
				this.confirmApply(r, true) : this.confirmOptimize(r, true) }, [ n.cmd == 'apply' ? _('Switch anyway') : _('Scan anyway') ]) ]) : ''
		]) ]);
	},

	modal(title, text, label, go, danger) {
		ui.showModal(title, [
			E('p', {}, [].concat(text)),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'class': `btn ${danger ? 'cbi-button-negative' : 'cbi-button-positive'} important`, 'click': () => { ui.hideModal(); go(); } }, [ label ])
			])
		]);
	},

	/* queue a request; the daemon's answer arrives in status (last_request) */
	send(radio, cmd, p, plan_id) {
		this.note = null;

		return p.then((res) => {
			if (res.ok)
				this.pending = { id: res.id, radio: radio, cmd: cmd, plan_id: plan_id };
			else
				this.note = { radio: radio, cmd: cmd, error: res.error, message: res.message, plan_id: plan_id };

			this.drawLive();

			return res.ok ? this.refresh() : null;
		});
	},

	confirmOptimize(r, force) {
		const band = chanai.BAND[r.band] || r.name;

		this.modal(_('Optimize %s now?').format(band), [
			_('Scanning briefly takes this radio off its channel. Connected devices may pause for a few seconds. A phone call in progress blocks the scan.'),
			force ? E('div', {}, [ E('br'), _('Devices on this radio are busy. Scanning now may interrupt them.') ]) : ''
		], force ? _('Scan Anyway') : _('Scan Now'), () => this.send(r.name, 'optimize', chanai.optimize(r.name, force)), !!force);
	},

	confirmApply(r, force) {
		const p = r.plan;

		if (!p) return;

		this.modal(_('Move to channel %d?').format(p.proposed.channel), [
			_('The radio announces the switch, and devices follow it to channel %d at the same width. Most do not notice. Channel AI checks one and five minutes later that devices stayed connected, and switches back if they did not.').format(p.proposed.channel),
			force ? E('div', {}, [ E('br'), _('Devices on this radio are busy. Switching now may interrupt them.') ]) : ''
		], force ? _('Switch Anyway') : _('Apply'), () => this.send(r.name, 'apply', chanai.apply(r.name, p.id, force), p.id), !!force);
	},

	planBox(r) {
		const p = r.plan;
		const a = p.current || {}, b = p.proposed || {};
		const rows = [
			[ _('Channel'), ch(a), E('strong', {}, [ ch(b) ]) ],
			[ _('Width'), _('%d MHz').format(a.width || r.width), _('%d MHz (unchanged)').format(b.width || r.width) ],
			[ _('Outside Airtime'), pct(a.ext_busy), pct(b.ext_busy) ],
			[ _('Overlapping Networks'), String(a.neighbours ?? '-'), String(b.neighbours ?? '-') ],
			[ _('On the Same Channel'), String(a.cochannel ?? '-'), String(b.cochannel ?? '-') ],
			[ _('Noise'), dbm(a.noise), dbm(b.noise) ],
			[ _('Score (lower is better)'), score(a.score), score(b.score) ]
		];
		const busy = BUSY[r.state] || r.job || (this.pending && this.pending.radio == r.name);
		const meta = [
			chanai.TRIGGER[p.trigger] || p.trigger, when(p.created),
			p.confirmed_by == 'scans' ? _('confirmed by two scans') : p.confirmed_by == 'samples' ? _('confirmed over three minutes') : null,
			p.expires ? _('valid until %s (router time)').format(when(p.expires)) : null
		].filter(Boolean).join(' · ');

		return set.box(_('Proposed Change'), 'circle-check', [
			E('p', { 'class': 'u-ai-reason' }, [ sentence(p.reason) || _('%s looks quieter than %s.').format(ch(b), ch(a)) ]),
			p.forced ? set.info(_('The current channel is no longer allowed (by your channel plan or the radio rules), so this move is recommended even without a gain.')) : '',
			set.table([ [ '', (x) => x[0] ], [ _('Current'), (x) => x[1] ], [ _('Proposed'), (x) => x[2] ] ], rows),
			E('div', { 'class': 'u-sacts' }, [
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'disabled': busy ? '' : null,
					'click': () => this.confirmApply(r, false) }, [ _('Apply') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'disabled': busy ? '' : null,
					'click': () => this.send(r.name, 'dismiss', chanai.dismiss(r.name, p.id), p.id) }, [ _('Keep Current') ])
			]),
			E('div', { 'class': 'u-fhelp' }, [ meta ])
		]);
	},

	envBox(r) {
		const n = r.last_run.neighbours;

		return set.box(_('Nearby Networks'), 'binoculars', [
			E('div', { 'class': 'u-muted u-cp-sub' }, [ _('From the scan %s. Channel and width are what each network announces.').format(when(r.last_run.t)) ]),
			set.table([
				[ _('Name'), (x) => x.ssid ? E('strong', {}, [ x.ssid ]) : E('span', { 'class': 'u-muted' }, [ _('(hidden)') ]) ],
				[ _('Channel'), (x) => x.channel != null ? String(x.channel) : '-' ],
				[ _('Width'), (x) => x.width ? _('%d MHz').format(x.width) : '-' ],
				[ _('Signal'), (x) => x.signal != null ? E('span', { 'class': 'u-stat' }, [ data.signalBars(x.signal), ` ${dbm(x.signal)}` ]) : '-' ]
			], n.slice(0, 64))
		], null, 'chanai-env');
	},

	chanBox(r) {
		const chips = r.channels.map((c) => {
			const now = r.up && c.channel == r.channel;
			const tip = now ? _('In use now') : c.usable ? _('Channel AI may use this channel') : (chanai.CHAN_REASON[c.reason] || sentence(c.reason) || _('Not usable'));

			return E('span', { 'class': `u-chip${now ? ' u-ai-now' : c.usable ? '' : ' off'}`, 'title': `${c.channel} (${c.freq} MHz): ${tip}` }, [ String(c.channel) ]);
		});
		const why = {};

		r.channels.forEach((c) => { if (!c.usable && c.reason) (why[c.reason] ??= []).push(c.channel); });

		return set.box(_('Channels Channel AI Can Use'), 'grid-2x2', [
			E('div', { 'class': 'u-chips-ro u-ai-chans' }, chips),
			E('ul', { 'class': 'u-ai-why' }, Object.keys(why).map((k) => E('li', {}, [
				E('strong', {}, [ why[k].join(', ') ]), ': ', chanai.CHAN_REASON[k] || sentence(k) ]))),
			E('div', { 'class': 'u-fhelp' }, [ _('Channel AI keeps the width at %d MHz and only uses channels whose whole block is allowed and left on in your channel plan.').format(r.width || 20) ])
		], [ [ _('Edit Channel Plan'), `${L.url('admin/settings/wifi')}#plan` ] ], 'chanai-chans');
	},

	/* ------------------------------------------------------------------
	 * settings (uci cortex-chanai, staged in the session)
	 * --------------------------------------------------------------- */

	settingsBox() {
		const c = this.cfg;
		const f = new set.Form();
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
		const btn = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);
		const radios = this.radios();
		const lock = (text) => E('span', { 'class': 'u-lock' }, [ text, data.icon('lock') ]);
		const intIn = (lo, hi) => (v) => /^\d+$/.test(v) && +v >= lo && +v <= hi ? null : _('Enter %d-%d.').format(lo, hi);
		const p100 = (v) => String(Math.round((+v || 0) * 100));

		f.check('enabled', _('Channel AI'), !!c.enabled, _('Pick quieter channels automatically'),
			{ help: _('It changes the channel only, never the width or the transmit power, and never restarts WiFi.') });
		if (radios.length)
			f.multi('radios', _('Radios'), radios.filter((r) => c.radios?.[r.name]?.enabled !== false).map((r) => r.name),
				radios.map((r) => [ r.name, chanai.BAND[r.band] || r.name ]), { show: (v) => v.enabled });
		f.check('nightly', _('Nightly Optimization'), !!c.nightly, _('Scan for a better channel each night'), { show: (v) => v.enabled });
		f.radios('nightly_apply', _('Nightly Result'), c.nightly_apply ? '1' : '0',
			[ [ '1', _('Switch automatically') ], [ '0', _('Only suggest; I apply it') ] ], { show: (v) => v.enabled && v.nightly,
				help: _('A nightly suggestion waits on this page for 24 hours. Apply still checks that the radio has not changed channel since.') });
		f.input('window_start', _('Window Starts'), c.window_start || '03:00', { type: 'time', show: (v) => v.enabled && v.nightly,
			validate: (v) => HHMM.test(v) ? null : _('Enter a time (HH:MM).') });
		f.input('window_end', _('Window Ends'), c.window_end || '05:00', { type: 'time', show: (v) => v.enabled && v.nightly,
			help: c.slot ? _('This router starts at %s, its own time inside the window, and retries every 10 minutes while it has to wait. At most one automatic move per radio a day.').format(c.slot) :
				_('Each router starts at its own time inside the window. At most one automatic move per radio a day.'),
			validate: (v, all) => !HHMM.test(v) ? _('Enter a time (HH:MM).') : v == all.window_start ? _('The window must not be empty.') : null });
		f.check('remember_channel', _('Remember Channel'), !!c.remember_channel, _('Save a new channel to the WiFi settings'), { show: (v) => v.enabled,
			help: _('Off: a move lasts until WiFi restarts. On: a radio with a fixed channel keeps the new one (a radio on Auto stays on Auto). Written to flash at most once every 10 minutes.') });
		f.check('overlap_2g', _('Overlapping 2.4 GHz Channels'), !!c.overlap_2g, _('Also use 2.4 GHz channels between 1, 6 and 11'), { show: (v) => v.enabled,
			help: _('Off: on 2.4 GHz Channel AI uses only 1, 6 and 11 (those left on in the channel plan), which do not overlap. Leaving channels out never widens this.') });
		f.text(_('Skip While Busy'), lock(_('Always on: Channel AI waits while a phone call is active or devices are busy, also before switching back.')));
		f.text(_('DFS Channels'), lock(c.dfs_locked ? _('Off: not offered on this firmware.') : _('Off')));
		f.fold();
		f.input('min_gain', _('Minimum Improvement (%)'), p100(c.min_gain), { adv: true, validate: intIn(5, 90),
			help: _('A move is proposed only when the new channel scores at least this much better.') });
		f.input('stay_bonus', _('Stay Bonus (%)'), p100(c.stay_bonus), { adv: true, validate: intIn(0, 50),
			help: _('The current channel counts this much better, so the radio does not flip between similar channels.') });
		f.input('max_stations', _('Skip Nightly Run Above (Devices)'), String(c.max_stations ?? 16), { adv: true, validate: intIn(0, 512),
			help: _('Nightly runs wait while more devices than this are connected.') });
		f.input('min_sta_ratio', _('Devices That Must Stay (%)'), p100(c.min_sta_ratio), { adv: true, validate: intIn(0, 100),
			help: _('After a move, at least this share of devices must still be connected, or the radio switches back.') });
		f.input('busy_bytes', _('Busy Device (KB per minute)'), String(Math.round((c.busy_bytes ?? 1000000) / 1000)), { adv: true, validate: intIn(10, 10000000),
			help: _('A device that moves more than this in a minute counts as busy.') });
		f.input('call_bytes', _('Call-like Traffic (KB per minute)'), String(Math.round((c.call_bytes ?? 150000) / 1000)), { adv: true, validate: intIn(1, 10000000),
			help: _('Steady two-way traffic above this for two minutes looks like a WiFi call.') });

		let init = f.values();

		btn.addEventListener('click', () => {
			msg.className = 'u-ebar-msg';

			if (!f.validate()) return;

			const v = f.values();
			const o = {};
			const changed = (k) => JSON.stringify(v[k]) != JSON.stringify(init[k]);

			[ 'enabled', 'nightly', 'remember_channel', 'overlap_2g' ].forEach((k) => { if (changed(k)) o[k] = !!v[k]; });
			if (changed('nightly_apply')) o.nightly_apply = v.nightly_apply == '1';
			[ 'window_start', 'window_end' ].forEach((k) => { if (changed(k)) o[k] = v[k]; });
			[ 'min_gain', 'stay_bonus', 'min_sta_ratio' ].forEach((k) => { if (changed(k)) o[k] = String(+v[k] / 100); });
			if (changed('max_stations')) o.max_stations = +v.max_stations;
			[ 'busy_bytes', 'call_bytes' ].forEach((k) => { if (changed(k)) o[k] = +v[k] * 1000; });
			if (v.radios && changed('radios')) {
				o.radios = {};
				radios.forEach((r) => o.radios[r.name] = v.radios.indexOf(r.name) >= 0);
			}

			if (!Object.keys(o).length) {
				dom.content(msg, _('Nothing changed.'));
				return;
			}

			btn.disabled = true;
			chanai.setSettings(o).then((res) => {
				if (!res.ok)
					throw new Error(res.fields ? _('Check the values: %s').format(Object.keys(res.fields).join(', ')) : chanai.error(res.error, res.message));

				init = v;
				dom.content(msg, _('Saved. Apply it with Save & Apply under Unsaved Changes.'));
				msg.className = 'u-ebar-msg u-ok';

				return ui.changes.init();
			}).catch((e) => {
				dom.content(msg, e.message);
				msg.className = 'u-ebar-msg u-bad';
			}).finally(() => { btn.disabled = false; });
		});
		f.refresh();

		return set.box(_('Settings'), 'settings', [
			f.node,
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), E('div', { 'class': 'u-sacts' }, [ btn, msg ]) ])
		], null, 'chanai-settings');
	},

	/* ------------------------------------------------------------------
	 * history: moves, scans and waits, newest first
	 * --------------------------------------------------------------- */

	drawHistory() {
		const band = (name) => chanai.BAND[this.radios().filter((r) => r.name == name)[0]?.band] || name;
		const change = (e) => e.from && e.to ? `${e.from.channel} → ${e.to.channel}` : e.to ? `→ ${e.to.channel}` : e.from ? String(e.from.channel) : '-';
		const detail = (e) => {
			const parts = [];

			if (e.reason) parts.push(chanai.REASON[e.reason] ? sentence(chanai.REASON[e.reason]) : sentence(e.reason));
			if (e.score != null && e.proposed_score != null) parts.push(_('score %s → %s').format(score(e.score), score(e.proposed_score)));

			return parts.join(' · ') || '-';
		};
		const bad = { failed: 1, rolled_back: 1, detected: 1 };

		dom.content(this.histNode, set.box(_('History'), 'history', [
			cui.cap([ { id: '24h', label: _('24 Hours') }, { id: '7d', label: _('7 Days') } ], this.range, (id) => {
				this.range = id;
				this.loadHistory();
			}, 'u-cap-sm u-ai-range'),
			set.table([
				[ _('Time'), (e) => E('span', { 'title': full(e.t) }, [ when(e.t) ]) ],
				[ _('Band'), (e) => band(e.radio) ],
				[ _('Channel'), (e) => change(e) ],
				[ _('Started By'), (e) => chanai.TRIGGER[e.trigger] || sentence(e.trigger) ],
				[ _('Result'), (e) => E('span', { 'class': bad[e.result] ? 'u-bad' : e.type == 'move' && e.result == 'ok' ? 'u-ok' : null }, [ chanai.result(e) ]) ],
				[ _('Details'), (e) => E('span', { 'class': 'u-ai-detail' }, [ detail(e) ]), 'hide-sm' ]
			], this.hist, null, this.range == '7d' ? _('Nothing in the last 7 days.') : _('Nothing in the last 24 hours.'))
		], null, 'chanai-history'));
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
