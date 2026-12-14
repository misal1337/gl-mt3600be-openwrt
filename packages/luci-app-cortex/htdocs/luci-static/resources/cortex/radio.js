'use strict';
'require baseclass';
'require uci';
'require cortex.set as set';
'require cortex.chanai as chanai';

/*
 * The per-radio rows of a device's Settings tab (Devices › router ›
 * Settings › Radios), as UniFi lays them out per band: Channel Width
 * chips, Channel, Transmit Power (Auto / High / Medium / Low / Custom /
 * Disabled) and Minimum RSSI. The same limits as the WiFi radio editor:
 * widths from iwinfo, 160 MHz and DFS channels only when Channel AI's phy
 * readout says the radio can use them (cortex/chanai.js), so no choice
 * here can break the radio rules. Licensed to the public under the
 * Apache License 2.0.
 */

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };
const widthOf = (htmode) => (/(\d+)$/.exec(htmode || '') || [])[1];
const on = (v) => v == '1' || v === true;

/* hostapd rejects association below this (rssi_reject_assoc_rssi); the
   UniFi default when the box is ticked */
const RSSI_DEF = -80;

/* Transmit power presets, as steps below the radio's maximum from
   iwinfo's txpowerlist: High = maximum, Medium = 6 dB less, Low = 12 dB
   less (each the nearest listed level at or below). Auto leaves txpower
   unset (the driver's regulatory maximum). */
const STEP = { high: 0, medium: 6, low: 12 };

function level(powers, preset) {
	const max = Math.max.apply(null, powers.map((p) => +p.dbm));
	const want = max - STEP[preset];
	const fit = powers.map((p) => +p.dbm).filter((d) => d <= want).sort((a, b) => b - a)[0];

	return fit ?? Math.min.apply(null, powers.map((p) => +p.dbm));
}

/* the preset a saved txpower matches, or 'custom' */
function presetOf(powers, d) {
	if (on(d.disabled)) return 'off';
	if (d.txpower == null || d.txpower === '') return 'auto';
	if (!powers.length) return 'custom';

	for (const k of [ 'high', 'medium', 'low' ])
		if (String(level(powers, k)) == String(d.txpower)) return k;

	return 'custom';
}

return baseclass.extend({
	BAND: BAND,

	/* every wifi-device with its band (wireless must be loaded) */
	devices(rinfo) {
		return uci.sections('wireless', 'wifi-device').map((d) => Object.assign({}, d, {
			band: d.band || rinfo?.[d['.name']]?.config?.band || (/^11a/.test(d.hwmode) ? '5g' : '2g')
		}));
	},

	/* -> Promise of { name: { freqs, powers } } for every radio */
	load(devs) {
		return Promise.all(devs.map((d) => Promise.all([ set.freqs(d['.name']), set.powers(d['.name']) ])))
			.then((r) => devs.reduce((o, d, i) => (o[d['.name']] = { freqs: r[i][0] || [], powers: r[i][1] || [] }, o), {}));
	},

	/*
	 * Adds one radio's rows to form f under a band heading; keys are
	 * prefixed with the radio name. -> a save(values) function that stages
	 * the changes (set.put leaves unchanged options alone).
	 * ctx: { rinfo (getWirelessDevices), ai (chanai.status()), lists ({ freqs, powers }) }
	 */
	rows(f, d, ctx) {
		const name = d['.name'];
		const k = (x) => `${name}.${x}`;
		const iw = ctx.rinfo?.[name]?.iwinfo || {};
		const modes = iw.htmodes || [ 'HT20' ];
		/* the mode it is set to (Wi-Fi Mode); widths offered: the newest mode's */
		const fam = set.famOfRadio(d.htmode, modes, d.band);
		const newest = set.famOf(modes, d.band);
		const mchoices = set.modeChoices(modes, d.band);
		const ai = chanai.radio(ctx.ai, name);
		const caps = chanai.caps(ai, iw, d.band, !!ctx.ai);
		const dfsOk = chanai.dfsOk(ai);
		const fl = (ctx.lists?.freqs || []).filter((c) => c.channel && !c.restricted);
		const powers = (ctx.lists?.powers || []).filter((p) => p.dbm != null);
		const curW = widthOf(d.htmode);
		const isDfs = (c) => d.band == '5g' && chanai.isDfs(ai, c.channel, c.mhz);

		/* widths: the radio's own family, 160 only when the phy check allows it */
		const widths = set.widthsOf(modes, newest, d.band)
			.filter((w) => +w <= 80 || (w == '160' && caps?.w160.available) || w == curW);
		if (curW && widths.indexOf(curW) < 0) widths.push(curW);
		widths.sort((a, b) => a - b);

		/* channels: DFS ones only with usable radar detection; the saved one stays */
		const chans = [ [ 'auto', _('Auto') ] ].concat(fl.filter((c) => dfsOk || !isDfs(c)).map((c) => [ String(c.channel), String(c.channel) ]));
		if (d.channel && d.channel != 'auto' && !chans.some((c) => c[0] == String(d.channel)))
			chans.push([ String(d.channel), String(d.channel) ]);

		const preset = presetOf(powers, d);
		const rssi = d.rssi_reject_assoc_rssi;

		f.head(BAND[d.band] || name, { cls: 'u-rad-band' });
		if (mchoices.length > 1)
			f.select(k('mode'), _('WiFi Mode'), fam, mchoices, { show: (v) => v[k('tx')] != 'off', helpPopover: true,
				help: _('Pick an older WiFi generation only for devices that fail to connect or misbehave on the newest: older ones are slower.') });
		if (widths.length > 1)
			f.chips(k('width'), _('Channel Width'), curW || widths[0], widths.map((w) => [ w, w ]), { cls: 'u-rad-w', show: (v) => v[k('tx')] != 'off',
				validate: (v, all) => {
					const m = all[k('mode')] || fam, mw = set.widthsOf(modes, m, d.band);
					return all[k('tx')] == 'off' || !mw.length || mw.indexOf(v) >= 0 ? null : _('%s goes up to %s MHz on this radio.').format(set.famLabel(m), mw[mw.length - 1]);
				} });
		f.select(k('channel'), _('Channel'), d.channel || 'auto', chans, { cls: widths.length > 1 ? 'u-rad-ch' : null, show: (v) => v[k('tx')] != 'off' });
		f.chips(k('tx'), _('Transmit Power'), preset, [
			[ 'auto', _('Auto') ], [ 'high', _('High') ], [ 'medium', _('Medium') ], [ 'low', _('Low') ], [ 'custom', _('Custom') ], [ 'off', _('Disabled') ]
		].filter(([ v ]) => powers.length || [ 'auto', 'custom', 'off' ].indexOf(v) >= 0), {
			cls: 'u-rad-tx',
			help: d.band == '5g' ? _('Auto uses the most the radio rules allow on the channel.') : null, helpPopover: true
		});
		f.input(k('dbm'), '', preset == 'custom' ? (d.txpower || '') : String(powers.length ? level(powers, 'high') : ''), {
			type: 'number', cls: 'u-rad-dbm', placeholder: 'dBm',
			show: (v) => v[k('tx')] == 'custom',
			validate: (v, all) => {
				if (all[k('tx')] != 'custom') return null;
				if (!/^\d+$/.test(v)) return _('Enter the power in dBm.');
				const max = powers.length ? Math.max.apply(null, powers.map((p) => +p.dbm)) : 30;
				return +v >= 1 && +v <= max ? null : _('Enter 1-%d dBm.').format(max);
			}
		});
		f.check(k('rssi'), '', rssi != null && rssi !== '', E('span', { 'data-tip': _('Devices with a weaker signal than this are refused, so they join a closer access point instead.') }, [ _('Minimum RSSI') ]), {
			show: (v) => v[k('tx')] != 'off'
		});
		f.input(k('rssiv'), '', rssi || String(RSSI_DEF), {
			type: 'number', cls: 'u-rad-dbm', placeholder: 'dBm',
			show: (v) => v[k('tx')] != 'off' && v[k('rssi')],
			validate: (v, all) => !all[k('rssi')] || all[k('tx')] == 'off' || (/^-\d+$/.test(v) && +v >= -94 && +v <= -40) ? null : _('Enter -94 to -40 dBm.')
		});

		return (v) => {
			const put = (o, val) => set.put('wireless', name, o, val);
			const tx = v[k('tx')];

			put('disabled', tx == 'off' ? '1' : (d.disabled == '0' ? '0' : null));
			if (tx == 'off')
				return;

			const m = v[k('mode')] || fam, w = v[k('width')] ?? curW;
			if (w != null)
				put('htmode', m == fam && w == curW ? d.htmode : `${m}${w}`);
			put('channel', v[k('channel')]);
			put('txpower', tx == 'auto' ? null : tx == 'custom' ? v[k('dbm')] : String(level(powers, tx)));
			put('rssi_reject_assoc_rssi', v[k('rssi')] ? v[k('rssiv')] : null);
		};
	}
});
