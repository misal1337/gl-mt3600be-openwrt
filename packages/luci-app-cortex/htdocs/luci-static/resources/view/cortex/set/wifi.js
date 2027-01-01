'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.chanai as chanai';
'require cortex.vlan as vlan';
'require cortex.vlanui as vui';
'require cortex.qr as qr';
'require rpc';

/*
 * Settings > WiFi: WiFi networks (one row per name, broadcast on one or
 * more radios: OpenWrt keeps one wifi-iface per radio) and the radios
 * (wifi-device: channel, width, power), and the Channel Plan (the radios'
 * chanlist). Edits are staged as UCI changes. The radios' DFS and 160 MHz
 * limits come from Channel AI's phy readout (cortex/chanai.js) when it is
 * installed. Licensed to the public under the Apache License 2.0.
 */

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };

const callStreams = rpc.declare({ object: 'cortex.extra', method: 'streams', expect: { bands: {} } });
const callCountries = rpc.declare({ object: 'iwinfo', method: 'countrylist', params: [ 'device' ], expect: { results: [] } });

/* the regulatory countries the radios know: any radio will do, but one may
   list nothing. Called once /etc/config/wireless is loaded: started next to
   that load, it found no radios and asked nothing, so the radio editor fell
   back to a text field for the country code. */
function countries() {
	const radios = uci.sections('wireless', 'wifi-device').map((d) => d['.name']);
	const next = (i) => i >= radios.length ? Promise.resolve([]) :
		set.quiet(callCountries(radios[i]), []).then((l) => l?.length ? l : next(i + 1));

	return next(0);
}

/* A country's flag: its two regional indicator letters. The theme's
   "Twemoji Country Flags" font draws them where the system has no flag
   emoji (Windows). No country / world: a globe. */
function flagOf(cc) {
	cc = String(cc || '').toUpperCase();

	return /^[A-Z]{2}$/.test(cc) && cc != '00' ? String.fromCodePoint(...[ ...cc ].map((ch) => 0x1F1E6 + ch.charCodeAt(0) - 65)) : '\u{1F310}';
}
const SEC = [
	[ 'sae-mixed', _('WPA2/WPA3 Personal (Recommended)') ],
	[ 'sae', _('WPA3 Personal') ],
	[ 'psk2', _('WPA2 Personal') ],
	[ 'owe', _('Enhanced Open (No Password)') ],
	[ 'none', _('Open (No Password)') ]
];
const SEC_NAME = set.SEC_NAME;

/* hostapd's PMF default for each protocol (netifd) */
const PMF = { psk2: '0', 'sae-mixed': '1', sae: '2', owe: '2' };

const enc = (s) => String(s?.encryption || 'none').split('+')[0];
const on = (v) => v == '1' || v === true;
const personal = (v) => v == 'psk2' || v == 'sae-mixed' || v == 'sae';
const widthOf = (htmode) => (/(\d+)$/.exec(htmode || '') || [])[1];

/* The radio's channel plan as wifi-scripts reads it: "channels" and
   "channel_list" are aliases that win over "chanlist" (validate.uc). Items
   are "36", "36 40" or "36-48". -> sorted channel numbers, [] = all. */
function planOf(sec) {
	const v = sec?.channels ?? sec?.channel_list ?? sec?.chanlist;
	const out = {};

	L.toArray(v).forEach((item) => String(item).trim().split(/[ ,]+/).forEach((tok) => {
		const m = /^(\d+)-(\d+)$/.exec(tok);

		if (m) {
			for (let c = +m[1]; c <= +m[2] && c - +m[1] < 250; c++) out[c] = true;
		}
		else if (/^\d+$/.test(tok))
			out[+tok] = true;
	}));

	return Object.keys(out).map(Number).sort((a, b) => a - b);
}

/* The blocks a width uses on this frequency list: 20 MHz (and every
   2.4 GHz channel) alone; on 5 GHz, n = width / 20 adjacent channels
   counted from 36 (36-48, 52-64, ..., 149-161 at 80 MHz). No 160 MHz block
   forms over 149-177, so centre 163 never appears. */
function blocksOf(fl, band, w) {
	if (band == '2g' || w == 20)
		return fl.map((c) => [ c ]);

	const n = w / 20, by = {};

	fl.forEach((c) => (by[Math.floor((c.channel - 36) / (4 * n))] ??= []).push(c));

	return Object.values(by).filter((b) => b.length == n && b.every((c, i) => !i || c.channel == b[i - 1].channel + 4));
}

return view.extend({
	load() {
		const streams = L.resolveDefault(callStreams(), {}).then((b) => { this.streams = b || {}; });

		return Promise.all([ set.useStyles(), uci.load([ 'wireless', 'network', 'firewall' ]), set.radios(), streams.then(() => data.load()),
			chanai.status(), chanai.available(), null, chanai.settings() ]).then((r) =>
			Promise.all([ countries(), Promise.all(uci.sections('wireless', 'wifi-device').map((d) => set.freqs(d['.name']))) ])
				.then(([ cl, f ]) => { r[6] = cl; return r.concat([ f ]); }));
	},

	render([ , , radios, snap, aiStatus, aiPage, cl, aiSet, freqs ]) {
		this.rinfo = radios || {};
		this.ai = aiStatus;
		this.aiSet = aiSet;
		this.countries = (cl || []).filter((c) => c?.iso3166 && c.iso3166 != '00');
		this.aiPage = aiPage;
		this.cpEdit = {};
		this.rEdit = {};
		this.freq = {};
		uci.sections('wireless', 'wifi-device').forEach((d, i) => this.freq[d['.name']] = (freqs || [])[i] || []);
		this.snap = snap;
		this.root = E('div', { 'class': 'u-set' });

		const hash = location.hash;
		const m = /^#radio=(\w+)/.exec(hash);

		/* the editors open in the drawer over the list (deep links too) */
		this.list();
		if (m) this.editRadio(m[1]); else if (hash == '#new') this.edit(null); else if (hash == '#password') this.wifiPassword();
		/* #edit=<wifi-iface>: the network it belongs to (from Overview) */
		const ed = /^#edit=([\w.@[\]-]+)$/.exec(hash)?.[1], eg = ed && this.groups().find((g) => g.mode == 'ap' && g.ifaces.some((s) => s['.name'] == ed));
		if (eg) this.edit(eg);
		/* the top bar's button while this page is open: only the hash changes */
		window.addEventListener('hashchange', () => { if (location.hash == '#password') this.wifiPassword(); });

		if (hash == '#plan')
			requestAnimationFrame(() => document.getElementById('u-plan')?.scrollIntoView());

		return this.root;
	},

	devices() {
		return uci.sections('wireless', 'wifi-device').map((d) => Object.assign({}, d, {
			band: d.band || this.rinfo[d['.name']]?.config?.band || (/^11a/.test(d.hwmode) ? '5g' : '2g')
		}));
	},

	/* Channel AI's view of a radio (null when it is not installed) */
	aiRadio(name) {
		return chanai.radio(this.ai, name);
	},

	/* DFS / 160 MHz limits of a 5 GHz radio, from the phy (cortex/chanai.js) */
	caps(d) {
		return chanai.caps(this.aiRadio(d['.name']), this.rinfo[d['.name']]?.iwinfo, d.band, !!this.ai);
	},

	/*
	 * The widths offered for a radio, in the newest htmode family its phy
	 * lists (EHT on the Beryl 7's MT7990; cortex/set.js famOf), up to 40 MHz
	 * on 2.4 GHz and 80 MHz on 5 GHz. 160 MHz only
	 * when the phy check says it can work (caps().w160.available: a 160 MHz
	 * block the regdb allows, radar detection for 160 in the nl80211
	 * interface combinations, since every 160 MHz block in 5 GHz includes DFS
	 * channels, and box tests recorded in the build).
	 *
	 * On the G-2425G's MT7663, mt76 advertises VHT160 and 80+80
	 * (mt7615/init.c sets the capability bits unconditionally), but:
	 * - MediaTek's vendor MT7663 driver lists only BW40|BW80 for the chip and
	 *   logs "MT7663 not support BW8080 or BW160";
	 * - on-box test 2026-12-03: a monitor interface at 160 MHz received 0
	 *   frames, against about 2150 per 30 s at 80 MHz on the same primary
	 *   channel (three alternating rounds);
	 * - mt76 gives MT7663 no radar detection (no radar_detect_widths), and the
	 *   IN regdb entry is DFS-UNSET, so no DFS channel, and hence no 160 MHz
	 *   block, is usable.
	 * A wider configured value is kept, so saving the form never changes it
	 * silently. -> [ '20', '40', '80' ] (strings, as in htmode)
	 */
	widths(d, family) {
		const info = this.rinfo[d['.name']]?.iwinfo || {};
		const modes = info.htmodes || [ 'HT20' ];
		const fam = family || this.fam(d);
		const cur = widthOf(d.htmode);
		const w160 = !!this.caps(d)?.w160.available;
		const out = set.widthsOf(modes, fam, d.band).filter((w) => +w <= 80 || (w == '160' && w160) || w == cur);

		if (cur && out.indexOf(cur) < 0) out.push(cur);

		return out.sort((a, b) => a - b);
	},

	/* the radio's Wi-Fi Mode (htmode family): the one it is set to, else the
	   newest its phy lists, so a width change never changes the mode */
	fam(d) {
		const modes = this.rinfo[d['.name']]?.iwinfo?.htmodes || [ 'HT20' ];

		return set.famOfRadio(d.htmode, modes, d.band);
	},

	/* wifi-iface sections grouped by name (access points) */
	groups() {
		const by = {};

		uci.sections('wireless', 'wifi-iface').filter((s) => !set.idleUplink(s)).forEach((s) => {
			const k = (s.mode || 'ap') == 'ap' ? `ap\0${s.ssid}` : `x\0${s['.name']}`;

			(by[k] ??= { ssid: s.ssid || '?', mode: s.mode || 'ap', ifaces: [] }).ifaces.push(s);
		});

		return Object.values(by);
	},

	clients(g) {
		const secs = g.ifaces.map((s) => s['.name']);

		return (this.snap?.wifaces || []).filter((w) => secs.indexOf(w.section) >= 0).reduce((n, w) => n + w.clients.length, 0);
	},

	list() {
		const devs = this.devices();
		const dev = (s) => devs.find((d) => d['.name'] == s.device);
		const band = (s) => BAND[dev(s)?.band] || s.device;
		const groups = this.groups();

		history.replaceState(null, '', location.pathname);
		/* Channel AI is reached from the Channel Plan (its own page keeps the
		   way back), so the list starts at the top like the other settings */
		dom.content(this.root, [
			set.box(null, null, set.table([
				[ _('Name'), (g) => E('strong', {}, [ g.ssid ]), 'u-wfc-n' ],
				[ _('Network'), (g) => L.toArray(g.ifaces[0].network).map((n) => this.netName(n)).join(', '), 'u-wfc-net' ],
				[ _('Broadcasting APs'), (g) => this.snap?.wifaces && g.mode == 'ap' ?
					(this.snap.wifaces.some((w) => w.up && g.ifaces.some((s) => s['.name'] == w.section)) ? 1 : 0) : null, 'u-wfc-ap' ],
				/* a band whose radio is off is greyed out (Channel Plan and the
				   width rows below say "Off" too), so no separate notice */
				[ _('Radio Band'), (g) => E('span', { 'class': 'u-chips-ro' }, g.ifaces.map((s) => {
					const c = set.chip(band(s), on(s.disabled) || on(dev(s)?.disabled) ? 'off' : '');
					if (on(dev(s)?.disabled)) c.title = _('Radio Off');
					return c;
				})), 'u-wfc-b' ],
				[ _('Clients'), (g) => String(this.clients(g)), 'u-wfc-c' ],
				/* the repeater's uplink (client mode): the security of the network it joined */
				[ _('Security'), (g) => g.mode == 'ap' || g.mode == 'sta' ? (SEC_NAME[enc(g.ifaces[0])] || enc(g.ifaces[0])) : `${_('Mode')}: ${g.mode}`, 'u-wfc-s' ]
			], groups, (g) => g.mode == 'ap' ? this.edit(g) : location.href = L.url(g.mode == 'sta' ? 'admin/settings/repeater' : 'admin/network/wireless'),
			devs.length ? _('No WiFi networks yet.') : _('This router has no WiFi radios.')), [ devs.length && [ _('Create New'), () => this.edit(null) ], devs.some((d) => d.band == '2g') && [ _('Create IoT Network'), () => this.edit(null, 'iot') ], [ _('Manage'), L.url('admin/network/wireless') ] ].filter(Boolean)),
			devs.length ? this.radiosBox(this.drafted(devs)) : '',
			devs.length ? this.plan(devs) : '',
			devs.length ? this.globals(this.drafted(devs)) : '',
			set.links([ [ _('Advanced WiFi settings (LuCI)'), L.url('admin/network/wireless') ] ])
		]);
	},

	/*
	 * WF02: the 10.6 Channel Plan. One grid per radio from iwinfo's
	 * frequency list: a row per channel width with the channel blocks that
	 * width uses. Clicking a channel number leaves it out of the radio's
	 * plan: wireless.<radio>.chanlist, which hostapd uses for Auto channel
	 * (ACS at start-up) and Channel AI for its moves. A block is "Left out"
	 * when any of its channels is; "Not available" when the regulatory flags
	 * rule it out (no_ir, no_ht40±, no_80mhz, no_160mhz), when it touches a
	 * DFS channel and the radio has no usable radar detection, or when it
	 * would run past the band edge; "In Use" only while the radio is on.
	 */
	plan(devs) {
		const pending = Object.keys(this.cpEdit).length > 0;
		/* every band's notes go in one list under the legend, so the
		   grids stay compact and line up like the reference */
		const allNotes = [];
		const grids = devs.map((d) => {
			const name = d['.name'];
			const fl = (this.freq[name] || []).filter((c) => c.channel);
			const head = (extra) => E('div', { 'class': 'u-cp-h' }, [
				E('button', { 'type': 'button', 'class': 'u-link', 'data-tip': _('Edit this radio'), 'click': () => this.editRadio(name) }, [ BAND[d.band] || d.band ]),
				...extra ]);

			if (!fl.length)
				return E('div', { 'class': 'u-cp-band' }, [ head([]), E('div', { 'class': 'u-muted' }, [ _('The driver did not report a channel list.') ]) ]);

			const ai = this.aiRadio(name);
			const caps = this.caps(d);
			const dfsOk = chanai.dfsOk(ai);
			const edge = chanai.edge(ai, d.country);
			const curW = +(widthOf(d.htmode) || 20);
			/* the same widths the radio editor offers, 2.4 GHz up to 40 MHz */
			const widths = this.widths(d).map(Number).filter((w) => d.band != '2g' || w <= 40);
			const curC = d.channel && d.channel != 'auto' ? +d.channel : null;
			const live = !on(d.disabled);
			const off = this.excluded(d, fl);
			const flag = (c, f) => (c.flags || []).indexOf(f) >= 0;
			const dfs = (c) => d.band == '5g' && chanai.isDfs(ai, c.channel, c.mhz);
			const why = (cs, w) => {
				for (const c of cs) {
					if (c.restricted || flag(c, 'no_ir')) return _('Transmitting is not allowed here');
					if (w >= 40 && flag(c, 'no_ht40+') && flag(c, 'no_ht40-')) return _('Not allowed at this width');
					if ((w >= 80 && flag(c, 'no_80mhz')) || (w >= 160 && flag(c, 'no_160mhz'))) return _('Not allowed at this width');
					if (!dfsOk && dfs(c)) return caps?.dfs.known ? _('DFS: this radio has no usable radar detection') : _('DFS: radar detection could not be checked');
				}

				if (edge && cs[cs.length - 1].mhz + 10 > edge) return _('Runs past the band edge');

				return null;
			};
			const col = (ch) => fl.findIndex((c) => c.channel == ch);
			const cell = (cs, w) => {
				const bad = why(cs, w);
				const out = cs.some((c) => off.has(c.channel));
				const used = live && curW == w && cs.some((c) => c.channel == curC);
				/* usable blocks that touch a DFS channel get their own state */
				const st = used ? 'use' : bad ? 'na' : out ? 'off' : cs.some(dfs) ? 'dfs' : 'on';
				const label = cs.length > 1 ? `${cs[0].channel}-${cs[cs.length - 1].channel}` : String(cs[0].channel);
				return E('span', { 'class': `u-cp-c u-cp-${st}`, 'style': `grid-column:${col(cs[0].channel) + 2} / span ${cs.length}`,
					'title': `${label} · ${w} MHz · ${used ? _('In Use') : bad ? `${_('Not available')}: ${bad}` : out ? _('Left out') : st == 'dfs' ? `${_('Enabled')} · ${_('DFS')}` : _('Enabled')}` });
			};
			const rows = widths.map((w) => [ E('span', { 'class': 'u-cp-w' }, [ `${w} MHz` ]), ...blocksOf(fl, d.band, w).map((b) => cell(b, w)) ]);
			const lo = Math.min(...fl.map((c) => c.mhz)), hi = Math.max(...fl.map((c) => c.mhz));
			const toggle = (c) => {
				const next = new Set(off);

				if (next.has(c.channel))
					next.delete(c.channel);
				else if (next.size + 1 >= fl.length)
					return ui.addNotification(null, E('p', {}, [ _('Leave at least one channel on.') ]), 'warning');
				else
					next.add(c.channel);

				this.cpEdit[name] = next;
				this.cpMsg = null;
				this.list();
			};
			const notes = [
				curC != null && off.has(curC) ? _('Channel %d is set in the radio editor and is left out. Pick another channel, or Auto, in the radio editor.').format(curC) : null,
				d.band == '2g' ? this.note2g(fl, off) : null,
				off.size && !blocksOf(fl, d.band, curW).some((b) => !why(b, curW) && !b.some((c) => off.has(c.channel))) ?
					_('At %d MHz no whole channel block is left on, so Auto channel and Channel AI have nothing to choose from.').format(curW) : null,
				caps?.dfs.text, caps?.w160.text
			].filter(Boolean);

			notes.forEach((t) => allNotes.push(`${BAND[d.band] || d.band}: ${t}`));

			return E('div', { 'class': 'u-cp-band' }, [
				head([ E('span', { 'class': 'u-muted' }, [ `${lo}-${hi} MHz` ]), live ? '' : E('span', { 'class': 'u-chip off' }, [ _('Radio Off') ]),
					this.cpEdit[name] ? E('span', { 'class': 'u-chip' }, [ _('Not saved') ]) : '' ]),
				E('div', { 'class': 'u-cp-grid', 'style': `grid-template-columns:56px repeat(${fl.length}, minmax(14px, 1fr))` }, [
					E('span', { 'class': 'u-cp-w' }, [ _('Channels') ]),
					...fl.map((c) => E('button', { 'type': 'button', 'class': `u-cp-n u-cp-tog${off.has(c.channel) ? ' off' : ''}`,
						'aria-pressed': String(!off.has(c.channel)),
						'aria-label': off.has(c.channel) ? _('Channel %d, left out. Turn on').format(c.channel) : _('Channel %d, on. Leave out').format(c.channel),
						'title': `${c.channel} (${c.mhz} MHz)${dfs(c) ? ` · ${_('DFS')}` : ''}`, 'click': () => toggle(c) }, [ String(c.channel) ])),
					...[].concat(...rows)
				])
			]);
		});
		const anyOff = devs.some((d) => this.excluded(d, (this.freq[d['.name']] || []).filter((c) => c.channel)).size > 0);
		const msg = this.cpMsg ? E('span', { 'class': `u-cp-msg ${this.cpMsg[1]}`, 'role': 'status' }, [ this.cpMsg[0] ]) : '';

		const box = set.box(_('Channel Plan'), null, [
			E('div', { 'class': 'u-muted u-cp-sub' }, [ _('Click a channel number to leave it out of automatic selection.') ]),
			E('div', { 'class': 'u-cp' }, grids),
			E('div', { 'class': 'u-cp-legend' }, [ [ 'use', _('In Use') ], [ 'on', _('Enabled') ], [ 'dfs', _('DFS') ], [ 'na', _('Not available') ], [ 'off', _('Left out') ] ]
				.map(([ k, t ]) => E('span', {}, [ E('i', { 'class': `u-cp-${k}` }), t ]))),
			allNotes.length ? E('ul', { 'class': 'u-cp-notes' }, allNotes.map((t) => E('li', {}, [ t ]))) : '',
			this.countryRow(devs),
			E('div', { 'class': 'u-slinks' }, [
				pending ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.savePlan() }, [ _('Save Channel Plan') ]) : '',
				pending ? E('button', { 'type': 'button', 'class': 'u-link', 'click': () => { this.cpEdit = {}; this.cpMsg = null; this.list(); } }, [ _('Discard') ]) : '',
				E('button', { 'type': 'button', 'class': 'u-link', 'disabled': anyOff ? null : '', 'data-tip': anyOff ? null : _('Nothing is left out.'),
					'click': () => {
						devs.filter((d) => this.excluded(d, (this.freq[d['.name']] || []).filter((c) => c.channel)).size)
							.forEach((d) => { this.cpEdit[d['.name']] = new Set(); });
						this.cpMsg = null;
						this.list();
					} }, [ _('Restore to Defaults') ]),
				this.aiPage ? E('a', { 'href': L.url('admin/settings/wifi/chanai') }, [ _('Channel AI') ]) : '',
				msg
			].filter(Boolean))
		]);

		box.id = 'u-plan';

		return box;
	},

	/*
	 * Country/Region (UniFi's place: under the plan, above its links): the
	 * regulatory country of every radio (wireless.<radio>.country), which
	 * sets the channels, widths, power and DFS rules. Radios that disagree
	 * show "Different on each radio" until a country is picked, which then
	 * goes to all. Applied at once; the channel list follows after a
	 * reload.
	 */
	countryRow(devs) {
		const ccs = [ ...new Set(devs.map((d) => String(d.country || '').toUpperCase())) ];
		const cur = ccs.length == 1 ? ccs[0] : '*';
		let ctl;

		if (this.countries.length) {
			const opts = this.countries.slice().sort((a, b) => String(a.country).localeCompare(String(b.country)));

			ctl = E('select', { 'class': 'cbi-input-select u-cc-sel', 'aria-label': _('Country/Region'),
				'change': (ev) => this.setCountry(ev.target.value, devs) }, [
				cur == '*' ? E('option', { 'value': '*', 'selected': '' }, [ _('Different on each radio') ]) : '',
				E('option', { 'value': '', 'selected': cur == '' ? '' : null }, [ `${flagOf('')} ${_('Not set (world rules)')}` ]),
				...opts.map((c) => E('option', { 'value': c.iso3166, 'selected': c.iso3166 == cur ? '' : null }, [ `${flagOf(c.iso3166)} ${c.country}` ]))
			].filter(Boolean));
		}
		else {
			ctl = E('input', { 'type': 'text', 'class': 'cbi-input-text u-cc-sel', 'maxlength': 2, 'placeholder': 'IN', 'value': cur == '*' ? '' : cur,
				'aria-label': _('Country/Region'), 'change': (ev) => {
					const v = String(ev.target.value || '').trim().toUpperCase();

					if (!v || /^[A-Z]{2}$/.test(v)) this.setCountry(v, devs);
					else ui.addNotification(null, E('p', {}, [ _('Use a two-letter code, e.g. IN.') ]), 'warning');
				} });
		}

		return E('div', { 'class': 'u-cp-cc' }, [
			E('span', { 'class': 'u-cp-cc-l' }, [ _('Country/Region') ]),
			E('span', { 'class': 'u-cp-cc-f', 'aria-hidden': 'true' }, [ flagOf(cur == '*' ? '' : cur) ]),
			ctl
		]);
	},

	setCountry(v, devs) {
		if (v == '*')
			return;

		devs.forEach((d) => set.put('wireless', d['.name'], 'country', v || null));

		return set.commit().then(() => {
			const c = this.countries.filter((x) => x.iso3166 == v)[0];

			this.cpMsg = [ _('Country/Region: %s. WiFi restarts for a few seconds. Reload this page afterwards for the channels of the new rules.')
				.format(c ? c.country : (v || _('world rules'))), 'u-ok' ];
			this.list();
		}).catch((e) => {
			this.cpMsg = [ e?.message || String(e), 'u-bad' ];
			this.list();
		});
	},

	/*
	 * Extended 5 GHz Spectrum (DFS), UniFi's switch: Channel AI's "dfs"
	 * setting (it may move a radio to channels 52-144) and hostapd's Auto
	 * channel (acs_exclude_dfs when off). It can be switched only when a
	 * 5 GHz radio can use DFS channels at all: radar detection (the phy) and
	 * a country whose rules have a DFS region; otherwise it shows why.
	 */
	dfsSwitch(dfs) {
		const capable = dfs.some((x) => {
			const r = this.aiRadio(x[0]['.name'])?.dfs;

			return !!(r?.available || r?.capable);
		});
		const on_ = capable && this.aiSet?.dfs !== false && dfs.every((x) => x[0].acs_exclude_dfs != '1');
		const why = capable ? null : dfs.map((x) => x[1].dfs.text).filter(Boolean)[0];
		const tip = dfs.map((x) => `${x[1].dfs.text} ${x[1].w160.text}`).join(' ');

		return E('div', {}, [
			E('label', { 'class': `u-fcheck${capable ? '' : ' u-fdis'}`, 'data-tip': tip }, [
				E('input', { 'type': 'checkbox', 'disabled': capable ? null : '', 'checked': on_ ? '' : null,
					'change': (ev) => this.setDfs(ev.target.checked, dfs.map((x) => x[0])) }),
				E('span', {}, [ _('Extended 5 GHz Spectrum (DFS)') ])
			]),
			why ? E('div', { 'class': 'u-muted u-wf-dfs-why' }, [ why, ' ', _('Set the Country/Region in the Channel Plan above.') ]) : ''
		]);
	},

	setDfs(on_, devs5) {
		return chanai.setSettings({ dfs: on_ }).then(() => {
			devs5.forEach((d) => set.put('wireless', d['.name'], 'acs_exclude_dfs', on_ ? null : '1'));

			return set.commit();
		}).then(() => {
			this.aiSet = Object.assign({}, this.aiSet, { dfs: on_ });
			(this.ai?.radios || []).forEach((r) => {
				if (r.dfs?.capable || r.dfs?.available)
					r.dfs = Object.assign({}, r.dfs, { available: on_, capable: true, reason: on_ ? null : 'off' });
			});
			this.cpMsg = [ on_ ? _('Extended 5 GHz Spectrum is on.') :
				_('Extended 5 GHz Spectrum is off.'), 'u-ok' ];
			this.list();
		}).catch((e) => {
			ui.addNotification(null, E('p', {}, [ e?.message || String(e) ]), 'error');
			this.list();
		});
	},

	/*
	 * What Channel AI does on 2.4 GHz with this plan, the same rule as the
	 * daemon (chanai.uc band_default_2g): only 1, 6 and 11 (those left on)
	 * unless overlapping channels are allowed, or none of 1, 6 and 11 is
	 * left on (then the channels left on are the choice).
	 */
	note2g(fl, off) {
		const std = [ 1, 6, 11 ].filter((c) => fl.some((x) => x.channel == c));
		const kept = std.filter((c) => !off.has(c));

		if (this.ai?.overlap_2g)
			return _('Overlapping channels are allowed under Channel AI, so it may use every channel left on.');
		if (!kept.length && std.length)
			return _('None of 1, 6 and 11 is left on, so Channel AI uses the channels you left on, overlapping ones included.');

		return off.size ? _('Channel AI uses only %s here: the channels among 1, 6 and 11 that are left on. Leaving channels out never lets it use overlapping ones.').format(kept.join(', ')) :
			_('Channel AI keeps this radio on 1, 6 or 11, which do not overlap.');
	},

	/* channels left out of a radio's plan: the unsaved edit, else UCI */
	excluded(d, fl) {
		if (this.cpEdit[d['.name']])
			return this.cpEdit[d['.name']];

		const plan = planOf(d);

		return new Set(plan.length ? fl.map((c) => c.channel).filter((c) => plan.indexOf(c) < 0) : []);
	},

	/*
	 * Stage the edited plans: the channels left on as "chanlist" (one item
	 * per channel), with the "channels" / "channel_list" aliases removed so
	 * only one option is left; nothing left out = no option at all. Applying
	 * reloads WiFi on that radio, as any radio setting does.
	 */
	savePlan() {
		const devs = this.devices();

		Object.keys(this.cpEdit).forEach((name) => {
			const d = devs.filter((x) => x['.name'] == name)[0];
			const fl = (this.freq[name] || []).filter((c) => c.channel);

			if (!d || !fl.length) return;

			const off = this.cpEdit[name];
			const keep = off.size ? fl.map((c) => c.channel).filter((c) => !off.has(c)) : [];

			[ 'channels', 'channel_list' ].forEach((o) => { if (d[o] != null) uci.unset('wireless', name, o); });
			set.put('wireless', name, 'chanlist', keep.length ? keep.map(String) : null);
		});

		return set.commit().then(() => {
			this.cpEdit = {};
			this.cpMsg = [ _('Saved. WiFi on the changed radios restarts for a few seconds.'), 'u-ok' ];
			this.list();
		}).catch((e) => {
			this.cpMsg = [ e?.message || String(e), 'u-bad' ];
			this.list();
		});
	},

	/*
	 * WF02: the page-wide AP settings under the plan. Channel widths are the
	 * radios' real htmode; a band opens its radio editor (channel, width,
	 * power, on/off). Meshing, speed limits and the vendor app features have
	 * no installed equivalent on this router and are left out.
	 */
	/*
	 * UniFi's "Default WiFi Speeds": Maximum Speed (the widest width each
	 * radio can use: 40 MHz on 2.4 GHz, 160 MHz on 5 GHz where available),
	 * Conservative (20 and 40 MHz: the most compatible, least interference)
	 * or Custom (each band's width picked below). A pick waits for Apply
	 * Changes, as in Radios; a 5 GHz channel outside the new width's blocks moves
	 * to the nearest one that fits.
	 */
	presetWidth(d, preset) {
		const ws = this.widths(d).map(Number);
		if (d.band == '2g') return String(preset == 'max' ? Math.max(...ws.filter((w) => w <= 40)) : 20);
		return String(preset == 'max' ? Math.max(...ws) : Math.min(40, Math.max(...ws)));
	},

	/* pick a radio's width (keeping its WiFi generation) and, if its fixed
	   channel is not in a block of that width, the closest channel that is */
	setWidth(d, w) {
		const name = d['.name'];
		const ch = d.channel && d.channel != 'auto' ? +d.channel : null;
		this.pick(name, 'htmode', `${this.fam(d)}${w}`);
		if (ch && d.band == '5g' && +w > 20) {
			const bl = this.blocks(d, +w);
			if (bl.length && !bl.some((b) => b.some((c) => c.channel == ch))) {
				const all = bl.flat().map((c) => c.channel);
				this.pick(name, 'channel', String(all.sort((a, b) => Math.abs(a - ch) - Math.abs(b - ch))[0]));
			}
		}
	},

	/* the channel blocks of width w this radio may use (no restricted
	   channels, DFS only with radar detection, not past the band edge) */
	blocks(d, w) {
		const ai = this.aiRadio(d['.name']);
		const dfsOk = chanai.dfsOk(ai);
		const edge = chanai.edge(ai, d.country);
		const fl = (this.freq[d['.name']] || []).filter((c) => c.channel);
		return blocksOf(fl, d.band, w).filter((b) => b.every((c) => !c.restricted && (w < 160 || (c.flags || []).indexOf('no_160mhz') < 0) &&
			(dfsOk || !(d.band == '5g' && chanai.isDfs(ai, c.channel, c.mhz)))) && !(edge && b[b.length - 1].mhz + 10 > edge));
	},

	/* " · WiFi 6 · 4×4 · up to 4804 Mbps": the radio's antenna streams (cortex.extra
	   streams) and its best rate at the chosen channel width */
	linkOf(d, cw) {
		const gen = /^EHT/.test(d.htmode) ? 7 : /^HE/.test(d.htmode) ? 6 : 0;
		const n = this.streams?.[d.band];
		/* Mbps per stream: 1024-QAM 5/6 (HE), 4096-QAM 5/6 (EHT), short guard interval */
		const per = { 6: { 20: 143.4, 40: 286.8, 80: 600.5, 160: 1201 }, 7: { 20: 172.1, 40: 344.1, 80: 720.6, 160: 1441.2 } }[gen]?.[cw];

		return !n || !gen ? '' : ` · WiFi ${gen} · ${n}×${n}${per ? ` · ${_('up to %d Mbps').format(Math.floor(per * n + .01))}` : ''}`;
	},

	/*
	 * UniFi's Radios: per band its channel width, channel and transmit power.
	 * Power: Auto (the driver's maximum for the country), High (the highest
	 * level), Medium (about 6 dB lower, a quarter of the power), Low (about
	 * 12 dB lower), Custom (a level picked in the radio editor), Disabled
	 * (the radio off). Nothing changes on the router before Apply Changes:
	 * every apply restarts WiFi.
	 */
	radiosBox(devs) {
		const box = E('div', { 'class': 'u-form u-wf-radios' });
		const draw = (pw) => dom.content(box, devs.map((d, i) => {
			const name = d['.name'];
			const off = on(d.disabled);
			const cw = widthOf(d.htmode) || '20';
			const lv = (pw[i] || []).map((p) => +p.dbm).sort((a, b) => b - a);
			const near = (t) => lv.filter((x) => x <= t)[0] ?? lv[lv.length - 1];
			const hi = lv[0];
			const lvl = { high: hi, medium: hi != null ? near(hi - 6) : null, low: hi != null ? near(hi - 12) : null };
			const tx = d.txpower != null && d.txpower !== '' ? +d.txpower : null;
			const pcur = off ? 'off' : tx == null ? 'auto' : tx == lvl.high ? 'high' : tx == lvl.medium ? 'medium' : tx == lvl.low ? 'low' : 'custom';
			const chip = (key, label, onClick, tip) => E('button', { 'type': 'button', 'class': `u-wf-w u-wf-p${key == pcur ? ' on' : ''}`,
				'aria-pressed': String(key == pcur), 'data-tip': tip || null, 'click': onClick }, [ label ]);
			const power = (key) => () => {
				if (key == pcur && key != 'custom') return;
				if (key == 'custom') return this.editRadio(name);
				this.pick(name, 'disabled', key == 'off' ? '1' : null);
				if (key != 'off') this.pick(name, 'txpower', key == 'auto' ? null : String(lvl[key]));
				this.list();
			};
			/* channels that fit the current width (5 GHz: inside its blocks) */
			const ai = this.aiRadio(name);
			const fit = d.band == '5g' && +cw > 20 ? new Set(this.blocks(d, +cw).flat().map((c) => c.channel)) : null;
			const chans = (this.freq[name] || []).filter((c) => c.channel && !c.restricted && (!fit || fit.has(c.channel)));
			const curCh = d.channel && d.channel != 'auto' ? String(d.channel) : 'auto';
			const sel = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Channel'), 'disabled': off ? '' : null, 'change': (ev) => {
				this.pick(name, 'channel', ev.target.value);
				this.list();
			} }, [ E('option', { 'value': 'auto' }, [ _('Auto') ]), ...chans.map((c) => E('option', { 'value': String(c.channel), 'selected': String(c.channel) == curCh ? '' : null },
				[ `${c.channel}${d.band == '5g' && chanai.isDfs(ai, c.channel, c.mhz) ? ' (DFS)' : ''}` ])) ]);
			if (curCh != 'auto' && !chans.some((c) => String(c.channel) == curCh))
				sel.appendChild(E('option', { 'value': curCh, 'selected': '' }, [ curCh ]));

			return E('div', { 'class': 'u-wf-radio' }, [
				E('div', { 'class': 'u-wf-rh' }, [ E('strong', {}, [ BAND[d.band] || d.band ]), off ? E('span', { 'class': 'u-muted' }, [ ` · ${_('Off')}` ])
					: E('span', { 'class': 'u-muted' }, [ this.linkOf(d, cw) ]) ]),
				E('div', { 'class': 'u-wf-rrow' }, [
					E('div', {}, [ E('div', { 'class': 'u-wf-sub' }, [ _('Channel Width') ]),
						E('div', { 'class': 'u-wf-ws' }, this.widths(d).filter((w) => d.band != '2g' || +w <= 40).map((w) => E('button', { 'type': 'button',
							'class': `u-wf-w${w == cw ? ' on' : ''}`, 'aria-pressed': String(w == cw), 'disabled': off ? '' : null, 'click': () => {
								if (w == cw) return;
								this.setWidth(d, w);
								this.list();
							} }, [ w ]))) ]),
					E('div', { 'class': 'u-wf-ch' }, [ E('div', { 'class': 'u-wf-sub' }, [ _('Channel') ]), sel ])
				]),
				E('div', { 'class': 'u-wf-sub' }, [ _('Transmit Power') ]),
				E('div', { 'class': 'u-wf-ws u-wf-pw' }, [
					chip('auto', _('Auto'), power('auto'), _('The highest power the radio rules allow.')),
					...(hi != null ? [ chip('high', _('High'), power('high'), `${lvl.high} dBm`), chip('medium', _('Medium'), power('medium'), `${lvl.medium} dBm`),
						chip('low', _('Low'), power('low'), `${lvl.low} dBm`) ] : []),
					chip('custom', pcur == 'custom' ? `${_('Custom')} · ${tx} dBm` : _('Custom'), power('custom'), _('Pick a level in the radio editor.')),
					chip('off', _('Disabled'), power('off'), _('Turns this radio off: every network on it stops.'))
				])
			]);
		}));

		/* the last known power levels at once, so a click does not flash 'Custom' */
		draw(this.pw || []);
		Promise.all(devs.map((d) => set.powers(d['.name']))).then((pw) => {
			const same = JSON.stringify(pw) == JSON.stringify(this.pw);
			this.pw = pw;
			if (!same) draw(pw);
		});

		return set.box(_('Radios'), 'wifi', [ box, this.radioBar() ], [ [ _('Advanced WiFi settings (LuCI)'), L.url('admin/network/wireless') ] ], 'wifi-radios');
	},

	/* the radios with the picks that are not applied yet (this.rEdit) */
	drafted(devs) {
		return devs.map((d) => Object.assign({}, d, this.rEdit[d['.name']]));
	},

	/* a pick in Radios or Default WiFi Speeds: kept on the page only, out of
	   uci, so no other Save button applies it; the saved value again = no change */
	pick(name, opt, val) {
		const cur = uci.get('wireless', name, opt);
		const same = opt == 'disabled' ? on(cur) == on(val) : opt == 'channel' ? String(cur || 'auto') == val : (cur ?? '') === (val ?? '');
		const e = this.rEdit[name] ??= {};

		if (same) delete e[opt]; else e[opt] = val;
		if (!Object.keys(e).length) delete this.rEdit[name];
	},

	/* Cancel and Apply Changes, once something was picked */
	radioBar() {
		if (!Object.keys(this.rEdit).length)
			return '';

		const busy = this.rBusy ? '' : null;

		return E('div', { 'class': 'u-wf-apply' }, [
			E('span', { 'class': 'u-muted' }, [ _('Not applied yet. WiFi restarts for a few seconds when you apply.') ]),
			E('button', { 'type': 'button', 'class': 'btn', 'disabled': busy, 'click': () => { this.rEdit = {}; this.list(); } }, [ _('Cancel') ]),
			E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'disabled': busy, 'click': () => this.applyRadios() }, [ _('Apply Changes') ])
		]);
	},

	/* all picks with one restart; they stay on the page when the router
	   refuses them (commit() shows why) */
	applyRadios() {
		if (this.rBusy) return;

		const sent = this.rEdit;
		Object.entries(sent).forEach(([ name, e ]) => Object.entries(e).forEach(([ o, v ]) => set.put('wireless', name, o, v)));
		this.rBusy = true;
		this.list();

		return set.commit().then(() => { this.rEdit = {}; }, () => null).then(() => {
			this.rBusy = false;
			this.list();
		});
	},

	globals(devs) {
		const row = (label, ctl) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, [ ctl ]) ]);
		const live = devs.filter((d) => !on(d.disabled));
		const is = (p) => live.length && live.every((d) => widthOf(d.htmode) == this.presetWidth(d, p));
		const cur = is('max') ? 'max' : is('cons') ? 'cons' : 'custom';
		const radio = E('div', { 'class': 'u-fradios' }, [ [ 'max', _('Maximum Speed') ], [ 'cons', _('Conservative') ], [ 'custom', _('Custom') ] ].map(([ v, t ]) =>
			E('label', { 'class': 'u-fcheck', 'data-tip': { max: _('The widest channels each radio can use: fastest for nearby devices.'),
				cons: _('20 MHz on 2.4 GHz and 40 MHz on 5 GHz: the most compatible, least affected by neighbours.'),
				custom: _('Pick each band\'s width below.') }[v] }, [
				E('input', { 'type': 'radio', 'name': 'wf-speed', 'checked': v == cur ? '' : null, 'change': () => {
					if (v == 'custom') return;
					live.forEach((d) => this.setWidth(d, this.presetWidth(d, v)));
					this.list();
				} }), E('span', {}, [ t ]) ])));
		const speeds = E('div', { 'class': 'u-wf-speeds' }, devs.map((d) => {
			const cw = widthOf(d.htmode);
			return E('div', { 'class': 'u-wf-band' }, [
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.editRadio(d['.name']) },
					[ `${BAND[d.band] || d.band}${on(d.disabled) ? ` · ${_('Off')}` : ''}` ]),
				E('div', { 'class': 'u-wf-ws' }, this.widths(d).filter((w) => d.band != '2g' || +w <= 40).map((w) => E('button', { 'type': 'button',
					'class': `u-wf-w${w == cw ? ' on' : ''}`, 'aria-pressed': String(w == cw), 'click': () => {
						if (w == cw) return;
						this.setWidth(d, w);
						this.list();
					} }, [ w ])))
			]);
		}));
		/* DFS: Extended 5 GHz Spectrum, a switch once a 5 GHz radio can use
		   DFS channels (radar detection and a country with a DFS region) */
		const dfs = devs.filter((d) => d.band == '5g').map((d) => [ d, this.caps(d) ]).filter((x) => x[1]);

		return E('div', { 'class': 'u-form u-wf-glob' }, [
			row(_('Default WiFi Speeds'), E('div', {}, [
				radio,
				E('div', { 'class': 'u-wf-sub' }, [ _('Channel Width (MHz)') ]), speeds,
				dfs.length ? this.dfsSwitch(dfs) : ''
			])),
			this.radioBar()
		]);
	},

	/* "GUEST (VLAN 20)": an SSID on a VLAN network joins the LAN bridge as an
	   untagged member of that VLAN (netifd, through br-lan.N) */
	netName(n) {
		this.vm ??= vlan.model(vui.io);

		const v = this.vm?.vidOfNet(n);

		return v != null && this.vm.nets.length > 1 ? `${vui.label(n)} (VLAN ${v})` : vui.label(n);
	},

	/* preset 'iot': a new network set up for IoT devices */
	edit(g, preset) {
		const devs = this.devices();
		if (!devs.length && !g)
			return this.list();

		const source = g?.ifaces[0];
		const currentSecurity = g ? enc(source) : 'sae-mixed';
		const securityChoices = SEC.some(([ value ]) => value == currentSecurity)
			? SEC
			: [ [ currentSecurity, _('Current Setting: %s').format(SEC_NAME[currentSecurity] || currentSecurity) ], ...SEC ];

		const nets = set.lans().map((s) => [ s['.name'], this.netName(s['.name']) ]);
		const defaultNetwork = nets.find(([ name ]) => name == 'lan')?.[0] ?? (nets.length == 1 ? nets[0][0] : '');
		const network = g ? L.toArray(source.network)[0] || '' : defaultNetwork;
		const choices = [ [ '', g && !network ? _('Unassigned') : _('Select a Network') ], ...nets ];
		if (network && !nets.some(([ name ]) => name == network))
			choices.push([ network, this.netName(network) ]);

		const enabledRadios = devs.filter((d) => !on(d.disabled));
		const selected = g ? g.ifaces.map((s) => s.device) : (enabledRadios.length ? enabledRadios : devs).map((d) => d['.name']);
		const addsRadio = (radios) => radios.some((radio) => !selected.includes(radio));
		let lastSecurity = currentSecurity;
		const f = new set.Form((form) => {
			const { encryption } = form.values();
			if (encryption != lastSecurity && Object.hasOwn(PMF, encryption))
				pmf.ctl.querySelector('input[value="' + PMF[encryption] + '"]').checked = true;
			lastSecurity = encryption;
		});

		f.input('ssid', _('WiFi Name'), g?.ssid || '', {
			validate: (v) => {
				if (!v || new TextEncoder().encode(v).length > 32)
					return _('Enter a WiFi name of 1–32 bytes.');
				if (v != g?.ssid && this.groups().some((other) => other.mode == 'ap' && other.ssid == v))
					return _('A WiFi network with this name already exists.');
				return null;
			}
		});
		/* B20: the password right after the name, as in the 10.6 form */
		const key = personal(currentSecurity) ? source?.key || '' : '';
		f.input('key', _('Password'), key, {
			password: true, trim: false, show: (v) => personal(v.encryption),
			validate: (v, all) => {
				if (g && all.encryption == currentSecurity && v == key && !addsRadio(all.radios))
					return null;
				if (all.encryption == 'psk2' && /^[a-fA-F0-9]{64}$/.test(v))
					return null;
				const size = new TextEncoder().encode(v).length;
				return size >= 8 && size <= 63 ? null : _('Enter a password of 8–63 bytes.');
			}
		});
		/* for guests' phones; only of the network as it is set, not of edits */
		if (g && (personal(currentSecurity) || currentSecurity == 'none' || currentSecurity == 'owe'))
			f.text(_('QR Code'), this.qrRow(g.ssid, personal(currentSecurity) ? key : null, on(source?.hidden)), {
				show: (v) => v.ssid == g.ssid && v.encryption == currentSecurity && (!personal(currentSecurity) || (v.key == key && !!key)) });
		f.select('network', _('Local Network'), network, choices, {
			helpPopover: true, help: _('Devices that connect to this WiFi join the selected local network.'),
			validate: (v) => v || (g && !network) ? null : _('Choose a local network for connected devices.')
		});
		f.multi('radios', _('Radio Band'), selected, devs.map((d) => {
			const label = BAND[d.band] || d.band;
			return [ d['.name'], on(d.disabled) ? _('%s (Radio Off)').format(label) : label ];
		}), {
			helpPopover: true, help: _('The radios that broadcast this WiFi network. Devices that support both bands can switch between them.'),
			validate: (v, all) => {
				if (!v.length)
					return _('Select at least one WiFi band.');
				if (!SEC.some(([ value ]) => value == all.encryption) && addsRadio(v))
					return _('Choose a supported security mode before adding a band.');
				return null;
			}
		});
		f.text('', _('The selected radios are off. Enable one under Radios to start broadcasting.'), {
			show: (v) => v.radios.length > 0 && !enabledRadios.some((d) => v.radios.includes(d['.name']))
		});

		f.select('encryption', _('Security'), currentSecurity, securityChoices);
		f.fold();
		f.check('enabled', _('Broadcasting'), g ? g.ifaces.some((s) => !on(s.disabled)) : true, _('Broadcast this WiFi network'), { adv: true });
		f.check('hidden', _('Hide WiFi Name'), on(source?.hidden), _('Do not broadcast the name'), { adv: true });
		f.check('isolate', _('Client Device Isolation'), on(source?.isolate), _('Devices on this WiFi cannot reach each other'), { adv: true });
		const pmfDefault = Object.hasOwn(PMF, currentSecurity) ? PMF[currentSecurity] : '0';
		const pmf = f.radios('pmf', _('Protected Management Frames'), source?.ieee80211w ?? pmfDefault,
			[ [ '0', _('Disabled') ], [ '1', _('Optional') ], [ '2', _('Required') ] ],
			{ adv: true, show: (v) => Object.hasOwn(PMF, v.encryption),
				validate: (v, all) => PMF[all.encryption] == '2' && v != '2'
					? _('%s requires protected management frames.').format(SEC_NAME[all.encryption]) : null });
		f.input('dtim', _('DTIM Period'), source?.dtim_period || '2', {
			adv: true, helpPopover: true, help: _('Controls how often WiFi tells sleeping devices about waiting broadcast traffic.'),
			validate: (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 255 ? null : _('Enter 1-255.')
		});
		/* each of these was checked on the Beryl 7 (hostapd takes it and the
		   network comes up): 802.11r/k/v, multicast to unicast, proxy ARP,
		   UAPSD, group rekey, MAC filter */
		const secured = (v) => v.encryption != 'none' && v.encryption != 'owe';
		f.check('ft', _('Fast Roaming (802.11r)'), on(source?.ieee80211r), _('Quicker hand-over between access points'), {
			adv: true, show: secured, helpPopover: true,
			help: _('Devices move between access points of this network without signing in again. Some older devices cannot join a network with it on.') });
		f.check('kv', _('Handoff Suggestions (802.11k/v)'), on(source?.bss_transition) || on(source?.ieee80211k), _('Tell devices about better access points and bands'), {
			adv: true, helpPopover: true, help: _('Neighbour reports (802.11k) and BSS transition (802.11v): the router can suggest that a device move, for example to 5 GHz.') });
		f.check('m2u', _('Multicast to Unicast'), on(source?.multicast_to_unicast), _('Send multicast to each device directly'), {
			adv: true, helpPopover: true, help: _('Multicast (casting, streams) reaches each device at its own speed instead of the slowest rate.') });
		f.check('parp', _('Proxy ARP'), on(source?.proxy_arp), _('The router answers ARP for connected devices'), {
			adv: true, helpPopover: true, help: _('Fewer broadcasts over the air, so devices asleep stay asleep longer.') });
		f.check('uapsd', _('UAPSD'), source?.uapsd != '0', _('Power saving for devices that support it'), {
			adv: true, helpPopover: true, help: _('Unscheduled automatic power save delivery. Turn it off only if a device has trouble with it.') });
		f.input('rekey', _('Group Rekey Interval'), source?.wpa_group_rekey || '', {
			adv: true, show: secured, placeholder: _('Default'), helpPopover: true,
			help: _('Seconds between new group keys. Empty: the default.'),
			validate: (v) => !v || (/^\d+$/.test(v) && +v >= 0 && +v <= 604800) ? null : _('Enter 0-604800 seconds, or leave empty.') });
		f.select('macfilter', _('MAC Address Filter'), [ 'allow', 'deny' ].indexOf(source?.macfilter) >= 0 ? source.macfilter : '', [
			[ '', _('Off') ], [ 'allow', _('Allow only the listed devices') ], [ 'deny', _('Block the listed devices') ] ], { adv: true });
		f.input('maclist', _('MAC Addresses'), L.toArray(source?.maclist).join(' '), {
			adv: true, show: (v) => !!v.macfilter, placeholder: 'AA:BB:CC:DD:EE:FF',
			help: _('Separate addresses with spaces.'),
			validate: (v, all) => {
				const l = v.split(/[\s,]+/).filter(Boolean);
				if (all.macfilter == 'allow' && !l.length) return _('List at least one device, or nobody can join.');
				return l.every((m) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(m)) ? null : _('Use addresses like AA:BB:CC:DD:EE:FF.');
			} });

		/* the IoT preset (list: Create IoT Network): 2.4 GHz only, WPA2 with
		   PMF off and devices kept apart, which old IoT devices need */
		if (!g && preset == 'iot') {
			const two = devs.filter((d) => d.band == '2g').map((d) => d['.name']);
			f.rows.forEach((r) => {
				const el = r.ctl?.querySelector?.('select') || (r.ctl?.tagName == 'SELECT' ? r.ctl : null);
				if (r.key == 'encryption' && el) el.value = 'psk2';
				if (r.key == 'radios') r.ctl.querySelectorAll('input').forEach((c, i) => c.checked = two.indexOf(devs[i]['.name']) >= 0);
				if (r.key == 'isolate') r.ctl.querySelector('input').checked = true;
				if (r.key == 'pmf') r.ctl.querySelectorAll('input').forEach((c) => c.checked = c.value == '0');
				if (r.key == 'ssid') r.ctl.querySelector?.('input') ? r.ctl.querySelector('input').value = 'IoT' : (r.ctl.value = 'IoT');
			});
		}

		const initial = f.values();
		/* B06/WF03: the editor is the 400 px drawer over the list, as on
		   Networks; Save for Later joins Create once something is entered */
		cui.drawer(g ? g.ssid : _('Create WiFi Network'), (close) => set.editor({
			creating: !g,
			applyLabel: !g ? _('Create') : null,
			form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save: (v) => this.save(g, v, initial),
			remove: g ? () => g.ifaces.forEach((s) => uci.remove('wireless', s['.name'])) : null,
			removeLabel: _('Remove WiFi'),
			removeText: _('Remove the WiFi network %s from every radio?').format(g?.ssid)
		}));
	},

	/* "Show QR Code": the code to join this WiFi, drawn when asked for */
	qrRow(ssid, key, hidden) {
		const box = E('div', { 'hidden': '' });
		const btn = E('button', { 'type': 'button', 'class': 'u-link', 'aria-expanded': 'false', 'click': () => {
			box.hidden = !box.hidden;
			dom.content(box, box.hidden ? '' : [ qr.node(qr.wifi(ssid, key, hidden), _('QR code to join %s').format(ssid)),
				E('div', { 'class': 'u-muted' }, [ _('Scan it with a phone\'s camera to join this WiFi. It holds the password.') ]) ].slice(0, key == null ? 1 : 2));
			dom.content(btn, box.hidden ? _('Show QR Code') : _('Hide QR Code'));
			btn.setAttribute('aria-expanded', String(!box.hidden));
		} }, [ _('Show QR Code') ]);

		return E('div', {}, [ btn, box ]);
	},

	/*
	 * Set Wi-Fi Password (the top bar's button, #password): one password for
	 * the main Wi-Fi networks (access points on the LAN) of every band, 2.4
	 * and 5 GHz alike. An open network becomes WPA2/WPA3; one already with a
	 * password keeps its security. Guest and other networks are left alone.
	 */
	wifiPassword() {
		const aps = uci.sections('wireless', 'wifi-iface').filter((s) => s.mode == 'ap' && L.toArray(s.network).indexOf('lan') >= 0);
		const bands = Array.from(new Set(aps.map((s) => BAND[this.devices().find((d) => d['.name'] == s.device)?.band]).filter(Boolean)));
		const f = new set.Form();
		const meter = set.pwMeter();

		if (!aps.length)
			f.text('', set.info(_('There is no WiFi network on the LAN yet. Create one first.')));
		else
			f.text('', E('p', { 'class': 'u-muted', 'style': 'margin:0' }, [
				_('One password for %s: %s.').format(bands.join(' + ') || _('every band'),
					Array.from(new Set(aps.map((s) => s.ssid))).join(', ')) ]));
		f.input('key', _('WiFi Password'), '', { password: true, trim: false,
			help: _('Devices already connected must join again with the new password.'),
			validate: (v) => {
				const size = new TextEncoder().encode(v).length;
				return size >= 8 && size <= 63 ? null : _('Enter a password of 8–63 bytes.');
			} });
		f.text(_('Strength'), meter.node);
		f.input('key2', _('Confirm Password'), '', { password: true, trim: false,
			validate: (v, a) => v == a.key ? null : _('The passwords do not match.') });
		/* blank: an empty bar (the root password's "no password" note is not meant here) */
		const draw = () => {
			const k = f.values().key || '';
			meter.draw(k);
			if (!k) dom.content(meter.node.lastChild, '');
		};
		f.node.addEventListener('cortex-form-change', draw);
		draw();

		cui.drawer(_('Set WiFi Password'), (close) => set.editor({
			form: f,
			untilDirty: true,
			back: () => { close(); this.list(); },
			saved: () => { close(); history.replaceState(null, '', location.pathname); this.list(); },
			save: (v) => {
				aps.forEach((s) => {
					const put = (k, val) => set.put('wireless', s['.name'], k, val);

					if (!personal(enc(s)) && enc(s) != 'psk' && enc(s) != 'psk-mixed')
						[ [ 'encryption', 'sae-mixed' ], [ 'ieee80211w', PMF['sae-mixed'] ] ].forEach(([ k, x ]) => put(k, x));
					put('key', v.key);
				});
			}
		}));
	},

	save(g, v, initial) {
		const source = g?.ifaces[0];
		const securityChanged = v.encryption != initial.encryption;
		const open = v.encryption == 'none' || v.encryption == 'owe';

		for (const d of this.devices()) {
			const name = d['.name'];
			const ex = g?.ifaces.find((s) => s.device == name);

			if (!v.radios.includes(name)) {
				if (ex)
					uci.remove('wireless', ex['.name']);
				continue;
			}

			const sid = ex ? ex['.name'] : uci.add('wireless', 'wifi-iface');
			const put = (k, val) => set.put('wireless', sid, k, val);
			/* Each band can have different legacy settings. Only change edited fields. */
			const putChanged = (field, option, val) => {
				if (!ex || v[field] != initial[field])
					put(option, val);
			};

			if (!ex) {
				put('device', name);
				put('mode', 'ap');
			}

			putChanged('ssid', 'ssid', v.ssid);
			putChanged('network', 'network', source && v.network == initial.network ? source.network : v.network);
			putChanged('encryption', 'encryption', !securityChanged ? source?.encryption ?? v.encryption : v.encryption);
			if (!ex || securityChanged || v.key != initial.key)
				put('key', open ? null : v.key);
			putChanged('hidden', 'hidden', v.hidden ? '1' : null);
			putChanged('isolate', 'isolate', v.isolate ? '1' : null);
			if (!ex || securityChanged || v.pmf != initial.pmf)
				put('ieee80211w', v.encryption == 'none' || (ex?.ieee80211w == null && v.pmf == PMF[v.encryption]) ? null : v.pmf);
			putChanged('dtim', 'dtim_period', v.dtim == '2' ? null : v.dtim);
			putChanged('enabled', 'disabled', v.enabled ? null : '1');
			/* 802.11r with keys made on this router (no key exchange setup) */
			if (!ex || v.ft != initial.ft || securityChanged) {
				const ft = v.ft && !open;
				put('ieee80211r', ft ? '1' : null);
				put('ft_psk_generate_local', ft && personal(v.encryption) ? '1' : null);
			}
			if (!ex || v.kv != initial.kv) {
				put('ieee80211k', v.kv ? '1' : null);
				put('bss_transition', v.kv ? '1' : null);
			}
			putChanged('m2u', 'multicast_to_unicast', v.m2u ? '1' : null);
			putChanged('parp', 'proxy_arp', v.parp ? '1' : null);
			putChanged('uapsd', 'uapsd', v.uapsd ? null : '0');
			putChanged('rekey', 'wpa_group_rekey', open ? null : v.rekey || null);
			if (!ex || v.macfilter != initial.macfilter || v.maclist != initial.maclist) {
				put('macfilter', v.macfilter || null);
				put('maclist', v.macfilter ? v.maclist.split(/[\s,]+/).filter(Boolean).map((m) => m.toUpperCase()) : null);
			}
		}
	},

	editRadio(name) {
		const d = this.devices().filter((x) => x['.name'] == name)[0];

		if (!d)
			return this.list();

		/* what the editor saves replaces the same picks in Radios; others stay */
		const was = Object.assign({}, d);
		const saved = () => {
			[ 'htmode', 'channel', 'disabled', 'txpower' ].forEach((o) => {
				if (this.rEdit[name] && (uci.get('wireless', name, o) ?? null) !== (was[o] ?? null)) delete this.rEdit[name][o];
			});
			if (this.rEdit[name] && !Object.keys(this.rEdit[name]).length) delete this.rEdit[name];
			this.list();
		};
		const info = this.rinfo[name]?.iwinfo || {};
		/* widths: see widths() for why 160 MHz is offered only when the phy check passes */
		const fam = this.fam(d);
		const curW = widthOf(d.htmode);
		const hmodes = info.htmodes || [ 'HT20' ];
		const newest = set.famOf(hmodes, d.band);
		/* the newest mode's widths: the Width check refuses what the picked mode cannot do */
		const widths = this.widths(d, newest);
		const mchoices = set.modeChoices(hmodes, d.band);
		const ai = this.aiRadio(name);
		const caps = this.caps(d);
		const dfsOk = chanai.dfsOk(ai);
		const edge = chanai.edge(ai, d.country);
		const plan = planOf(d);

		return Promise.all([ set.freqs(name), set.powers(name) ]).then(([ freqs, powers ]) => {
			const f = new set.Form();
			const fl = freqs.filter((c) => c.channel);
			const isDfs = (ch) => d.band == '5g' && fl.some((c) => c.channel == ch && chanai.isDfs(ai, c.channel, c.mhz));
			/* DFS channels: unavailable unless Channel AI's phy readout says
			   the radio has usable radar detection; an unknown state counts
			   as unavailable (the readout works while the radio is off) */
			const dfsTag = (c) => !isDfs(c.channel) || dfsOk ? '' : caps?.dfs.known ? ` · ${_('DFS, not available')}` : ` · ${_('DFS, radar detection not checked')}`;
			const chans = [ [ 'auto', plan.length ? _('Auto (from your channel plan)') : _('Auto') ] ]
				.concat(fl.filter((c) => !c.restricted).map((c) => [ String(c.channel), `${c.channel} (${c.mhz} MHz)${dfsTag(c)}` ]));
			/* 160 MHz blocks this radio may use: never past the band edge (no
			   centre 163 under IN), never DFS without radar detection */
			const ok160 = blocksOf(fl, '5g', 160).filter((b) => b.every((c) => !c.restricted && (c.flags || []).indexOf('no_160mhz') < 0 && (dfsOk || !isDfs(c.channel))) &&
				!(edge && b[b.length - 1].mhz + 10 > edge));

			if (d.channel && d.channel != 'auto' && !chans.some((c) => c[0] == String(d.channel)))
				chans.push([ String(d.channel), String(d.channel) ]);

			f.text(_('Radio'), `${BAND[d.band] || d.band} · ${info.hardware?.name || name} (${info.hwmodes_text || ''})`);
			f.check('enabled', _('Enabled'), !on(d.disabled), _('Radio on'),
				{ help: _('Turning a radio on starts broadcasting every enabled WiFi network on it.') });
			const chSel = f.select('channel', _('Channel'), d.channel || 'auto', chans, {
				help: plan.length ? _('Auto picks from the channels left on in the Channel Plan.') : null,
				validate: (v, all) => all.enabled && v != String(d.channel || 'auto') && isDfs(v) && !dfsOk ?
					(caps?.dfs.known ? _('Channel %s is a DFS channel, and this radio has no usable radar detection.').format(v) :
						_('Channel %s is a DFS channel, and this radio\'s radar detection could not be checked.').format(v)) : null
			});

			/* the configured channel stays selectable, so the form loads as saved */
			if (d.band == '5g' && !dfsOk)
				Array.from(chSel.ctl.options).forEach((o) => { if (isDfs(o.value) && o.value != String(d.channel)) o.disabled = true; });

			/* IoT on 2.4 GHz: WiFi 4 only (802.11n, 20 MHz: htmode HT20), which
			   many smart plugs and bulbs need to join reliably */
			if (d.band == '2g') f.check('wifi4', _('IoT Mode'), d.htmode == 'HT20', _('Force WiFi 4 (802.11n, 20 MHz)'), {
				help: _('For smart plugs, bulbs and other IoT devices that fail to join a WiFi 6/7 network. Every network on this radio uses it. For a fixed channel, pick 1, 6 or 11 above.') });
			/* Wi-Fi Mode: the WiFi generation (htmode family); IoT Mode on
			   2.4 GHz is WiFi 4 at 20 MHz, so the newest is shown under it */
			if (mchoices.length > 1)
				f.select('mode', _('WiFi Mode'), d.band == '2g' && d.htmode == 'HT20' ? newest : fam, mchoices, {
					show: (v) => !v.wifi4, helpPopover: true,
					help: _('The newest WiFi generation this radio offers. Pick an older one only for devices that fail to connect or misbehave on the newest: every network on this radio uses it, and older generations are slower. A repeater connection uses what both sides support either way.') });
			f.chips('width', _('Channel Width (MHz)'), curW || widths[0], widths.map((w) => [ w, w ]), {
				show: (v) => !v.wifi4,
				cls: 'u-wf-wch', helpPopover: true, help: _('Available widths depend on the radio, its driver and the radio rules. 160 MHz is offered only when this radio can use it.'),
				validate: (v, all) => {
					const m = all.mode || fam, mw = set.widthsOf(hmodes, m, d.band);
					if (!all.wifi4 && mw.length && mw.indexOf(v) < 0)
						return _('%s goes up to %s MHz on this radio.').format(set.famLabel(m), mw[mw.length - 1]);
					if (v != '160' || !all.enabled) return null;
					if (!caps?.w160.available) return caps?.w160.text || _('160 MHz is not available on this radio.');
					/* no block: usually the country (world rules allow no radar
					   channels, and every 160 MHz block needs some) */
					if (!ok160.length) return (all.country || d.country) ?
						_('No 160 MHz block is usable with these radio rules. Turn on DFS channels in Channel AI, or pick 80 MHz.') :
						_('No 160 MHz block is usable without a country: set the Country/Region first (160 MHz needs radar (DFS) channels).');
					if (all.channel == 'auto') return null;
					return ok160.some((b) => b.some((c) => String(c.channel) == all.channel)) ? null :
						_('At 160 MHz pick a channel in %s.').format(ok160.map((b) => `${b[0].channel}-${b[b.length - 1].channel}`).join(', '));
				}
			});
			if (curW == '160' && !caps?.w160.available)
				f.text('', _('This radio is set to 160 MHz, which it cannot use here. Pick 80 MHz.'), { show: (v) => v.width == '160' });
			if (caps) {
				f.text(_('DFS Channels'), caps.dfs.text);
				f.text(_('160 MHz'), caps.w160.text);
			}
			f.select('txpower', _('Transmit Power'), d.txpower || '', [ [ '', _('Auto') ] ].concat(powers.map((p) => [ String(p.dbm), `${p.dbm} dBm (${p.mw} mW)` ])));
			/* OpenWrt's cell density: the lowest basic and supported rate */
			f.select('density', _('Minimum Data Rate'), [ '2', '3' ].indexOf(String(d.cell_density)) >= 0 ? String(d.cell_density) : '', [
				[ '', _('Auto (6 Mbps)') ], [ '2', _('12 Mbps') ], [ '3', _('24 Mbps') ] ], {
				helpPopover: true, help: _('Devices far away or on old WiFi cannot connect below this rate, which keeps slow devices from holding up the radio. Higher values shrink the range.') });
			if (this.countries.length)
				f.select('country', _('Country/Region'), d.country || '', [ [ '', _('Not set (world rules)') ] ].concat(
					this.countries.map((c) => [ c.iso3166, `${flagOf(c.iso3166)} ${c.country} (${c.iso3166})` ])), {
					help: _('The country sets which channels, widths and power this radio may use. The Channel Plan sets it for every radio.') });
			else
				f.input('country', _('Country Code'), d.country || '', { placeholder: info.country || '00',
					validate: (v) => !v || /^[A-Z]{2}$/.test(v) ? null : _('Use a two-letter code, e.g. DE.') });

			/* B07: the radio editor opens in the drawer over the page too */
			cui.drawer(`${_('Radio')} ${BAND[d.band] || name}`, (close) => set.editor({
				form: f,
				back: close,
				saved: () => { close(); saved(); },
				save: (v) => {
					const put = (k, val) => set.put('wireless', name, k, val);

					put('disabled', v.enabled ? (d.disabled == '0' ? '0' : null) : '1');
					put('channel', v.channel);
					const m = v.mode || fam;
					put('htmode', v.wifi4 ? 'HT20' : m == fam && v.width == curW && d.htmode != 'HT20' ? d.htmode : `${m}${v.width}`);
					put('txpower', v.txpower);
					put('cell_density', v.density || null);
					put('country', v.country);
				}
			}));
		});
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
