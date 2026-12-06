// Host-side tests for Channel AI: channel arithmetic, the allowed set,
// the scorer and planner, and the engine end to end on a fake router
// (tests/fixtures). Run with tests/run.sh. SSIDs in the fixtures are
// made up.
'use strict';

import * as fs from 'fs';
import * as ai from 'cortex.chanai';
import * as engine from 'cortex.chanai.engine';

const FX = global.FIXTURES;
let failed = 0, passed = 0, group = '';

function eq(got, want, what) {
	const g = sprintf('%J', got), w = sprintf('%J', want);

	if (g == w)
		passed++;
	else {
		failed++;
		warn(sprintf('FAIL [%s] %s\n   got:  %s\n   want: %s\n', group, what, g, w));
	}
}

function ok(cond, what) {
	eq(!!cond, true, what);
}

function section(n) {
	group = n;
}

function fixture(name) {
	return json(fs.readfile(`${FX}/${name}`));
}

function phy_of(name) {
	const f = fixture(name);

	return {
		band: f.band, freqs: f.freqs, radar_widths: ai.radar_widths(f.interface_combinations),
		dfs_region: f.dfs_region, country: f.country
	};
}

function absf(x) {
	return x < 0 ? -x : x;
}

function usable(c) {
	return map(filter(c.channels, (x) => x.usable), (x) => x.channel);
}

function ctx(phy, width, extra) {
	return { band: phy.band, width: width, freqs: phy.freqs, radar_widths: phy.radar_widths,
		dfs_region: phy.dfs_region, country: phy.country, plan: [], dfs: false, ...(extra ?? {}) };
}

const MT = phy_of('phy-mt7663-in.json');
const DFSC = phy_of('phy-dfs-capable.json');
const P2G = phy_of('phy-2g.json');
const P177 = phy_of('phy-149-177.json');
const ENV = fixture('env-5g.json');

/* ------------------------------------------------------------------ */
section('channels');

eq(ai.freq2chan(5180), 36, '5180 is 36');
eq(ai.freq2chan(2412), 1, '2412 is 1');
eq(ai.freq2chan(2484), 14, '2484 is 14');
eq(ai.chan2freq(149, '5g'), 5745, '149 is 5745');
eq(ai.block_for('5g', 44, 80).chans, [ 36, 40, 44, 48 ], '44@80 spans 36-48');
eq(ai.block_for('5g', 44, 80).center_freq1, 5210, '36-48 centre 5210 (42)');
eq(ai.block_for('5g', 44, 80).sec, 1, '44 is the lower half of 44/48');
eq(ai.block_for('5g', 48, 80).sec, -1, '48 is the upper half of 44/48');
eq(ai.block_for('5g', 157, 80).center_freq1, 5775, '149-161 centre 5775 (155)');
eq(ai.block_for('5g', 40, 40).chans, [ 36, 40 ], '40@40 pairs with 36');
eq(ai.block_for('5g', 40, 40).sec, -1, '40@40 has its secondary below');
eq(ai.block_for('5g', 157, 160).center_freq1, 5815, '149-177 at 160 is centre 163 arithmetically');
eq(ai.block_for('2g', 1, 40).chans, [ 1, 5 ], '2.4 GHz 1 HT40+');
eq(ai.block_for('2g', 11, 40).chans, [ 7, 11 ], '2.4 GHz 11 HT40-');
eq(ai.block_for('2g', 6, 40, -1).chans, [ 2, 6 ], 'sec hint keeps HT40- on 6');
eq(ai.block_for('5g', 165, 80).chans, [ 165, 169, 173, 177 ], '165@80 is the 165-177 block (the phy decides if it exists)');
eq(ai.htmode_width('VHT80'), 80, 'VHT80');
eq(ai.htmode_width('HE20'), 20, 'HE20');
eq(ai.htmode_width('auto'), null, 'auto');
eq(ai.nl_width(3), 80, 'nl80211 width 3 = 80');

eq(ai.parse_chanlist([ '36 40', '44-52', '149' ]), [ 36, 40, 44, 45, 46, 47, 48, 49, 50, 51, 52, 149 ], 'chanlist items, ranges are numeric');
eq(ai.plan_from_uci({ chanlist: [ '36' ], channels: [ '149 153' ] }), [ 149, 153 ], '"channels" (alias) wins over chanlist, as validate.uc does');
eq(ai.plan_from_uci({ channel_list: '1 6 11' }), [ 1, 6, 11 ], 'channel_list alias as a string');
eq(ai.plan_from_uci({}), [], 'no plan = all');

/* ------------------------------------------------------------------ */
section('phy / regdb gating');

eq(MT.radar_widths, [], 'MT7663 if_comb has no radar widths');
eq(DFSC.radar_widths, [ 20, 40, 80 ], 'capable phy: 20/40/80');
eq(ai.dfs_state(MT, 80, true).reason, 'no_radar_detection', 'MT7663: no DFS, even opted in');
eq(ai.dfs_state(DFSC, 160, true).reason, 'width_not_covered', '160 not covered');
eq(ai.dfs_state({ ...DFSC, dfs_region: 0 }, 80, true).reason, 'dfs_region_unset', 'DFS-UNSET blocks DFS');
eq(ai.dfs_state(DFSC, 80, false).reason, 'off', 'capable but not opted in');
eq(ai.dfs_state(DFSC, 80, true).available, true, 'capable, region set, opted in');
eq(ai.width160_state(MT).available, false, 'no 160 on MT7663');
eq(ai.width160_state(MT).reasons, [ 'no_radar_detection', 'not_verified' ], 'MT7663: both reasons, radar and no 160 MHz test');
eq(ai.width160_state(DFSC).reason, 'no_radar_detection', 'capable phy without 160 radar width: no 160');
eq(ai.width160_state({ ...DFSC, radar_widths: [ 20, 40, 80, 160 ] }).reason, 'not_verified', '160 also needs the box-test flag');
eq(ai.width160_state({ ...MT, freqs: map(MT.freqs, (f) => ({ ...f, no_160mhz: true })) }).reasons, [ 'regdb', 'not_verified' ], 'no regdb block: regdb first');
eq(ai.width160_state(P2G).reasons, [ 'band' ], '2.4 GHz: band');

/* never DFS without radar widths, at any width, opt-in or not */
for (let w in [ 20, 40, 80 ]) {
	for (let optin in [ false, true ]) {
		const c = ai.candidates(ctx(MT, w, { dfs: optin }));

		ok(!length(filter(c.channels, (x) => x.usable && (x.dfs || x.block_dfs))), `MT7663 @${w} dfs=${optin}: no DFS channel usable`);

		for (let b in c.blocks)
			for (let ch in b.chans)
				ok(!(ch >= 52 && ch <= 144), `MT7663 @${w}: block ${b.primary} stays off DFS (${ch})`);
	}
}

eq(usable(ai.candidates(ctx(MT, 80))), [ 36, 40, 44, 48, 149, 153, 157, 161 ], 'MT7663 IN @80: 36-48 and 149-161');
eq(usable(ai.candidates(ctx(MT, 20))), [ 36, 40, 44, 48, 149, 153, 157, 161, 165 ], 'MT7663 IN @20: plus 165');
eq(usable(ai.candidates(ctx(MT, 40))), [ 36, 40, 44, 48, 149, 153, 157, 161 ], 'MT7663 IN @40: 165 has no pair');
eq(usable(ai.candidates(ctx(MT, 160))), [], 'MT7663 IN @160: nothing (regdb no_160mhz, DFS)');

const reasons = {};

for (let x in ai.candidates(ctx(MT, 80)).channels)
	reasons[x.channel] = x.reason;

eq([ reasons[52], reasons[100], reasons[165] ], [ 'dfs', 'dfs', 'width' ], 'reasons: DFS and width');

/* DFS only with radar widths + region + opt-in */
eq(length(filter(ai.candidates(ctx(DFSC, 80, { dfs: false })).channels, (x) => x.usable && x.dfs)), 0, 'capable, not opted in: no DFS');
ok(52 in usable(ai.candidates(ctx(DFSC, 80, { dfs: true }))), 'capable, opted in: DFS 52 usable');
ok(!(52 in usable(ai.candidates(ctx({ ...DFSC, dfs_region: 0 }, 80, { dfs: true })))), 'DFS-UNSET: 52 not usable');

/* IN band edge: never 160 at 163, even when the phy claims 149-177 */
const e160 = ai.candidates(ctx(P177, 160));

eq(usable(e160), [], 'IN: no 160 MHz block at 163');
eq(e160.channels[0].reason, 'country_edge', 'reason country_edge');
eq(usable(ai.candidates(ctx({ ...P177, country: 'US' }, 160))), [ 149, 153, 157, 161, 165, 169, 173, 177 ], 'the edge rule is the IN one, not a hard-coded board');

/* the user's channel plan */
eq(usable(ai.candidates(ctx(MT, 80, { plan: [ 36, 40, 44, 48 ] }))), [ 36, 40, 44, 48 ], 'plan 36-48 only');
eq(usable(ai.candidates(ctx(MT, 80, { plan: [ 36, 40, 44, 149, 153, 157, 161 ] }))), [ 149, 153, 157, 161 ], 'omitting 48 drops the whole 36-48 block at 80');
eq(usable(ai.candidates(ctx(MT, 20, { plan: [ 44, 165 ] }))), [ 44, 165 ], 'plan at 20 MHz');

/* 2.4 GHz: 1/6/11 unless the user widens it; leaving channels out only
 * narrows the choice */
eq(usable(ai.candidates(ctx(P2G, 20))), [ 1, 6, 11 ], '2.4 GHz default 1/6/11');
eq(usable(ai.candidates(ctx(P2G, 20, { plan: [ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11 ] }))), [ 1, 6, 11 ], '2.4 GHz: 12 and 13 left out still means 1/6/11, never 3 or 9');
eq(usable(ai.candidates(ctx(P2G, 20, { plan: [ 1, 2, 3, 4 ] }))), [ 1 ], '2.4 GHz plan with 1: intersected with 1/6/11');
eq(ai.candidates(ctx(P2G, 20, { plan: [ 1, 2, 3 ] })).channels[1].reason, 'band_default', 'reason band_default for 2 in a plan');
eq(usable(ai.candidates(ctx(P2G, 20, { plan: [ 2, 3, 4 ] }))), [ 2, 3, 4 ], '2.4 GHz plan without any of 1/6/11: the plan is the choice');
eq(usable(ai.candidates(ctx(P2G, 20, { plan: [ 1, 2, 3, 4 ], overlap_2g: true }))), [ 1, 2, 3, 4 ], '2.4 GHz overlapping channels allowed: the whole plan');
eq(ai.candidates(ctx(P2G, 20, { plan: [ 1, 2 ] })).band_default, true, 'band_default reported');
eq(ai.candidates(ctx(MT, 80)).band_default, false, 'no band_default on 5 GHz');

/* radar ban */
eq(usable(ai.candidates(ctx(MT, 20, { banned: { '149': 2000 }, now: 1000 }))), [ 36, 40, 44, 48, 153, 157, 161, 165 ], 'radar-banned channel left out');

/* ------------------------------------------------------------------ */
section('survey / scan');

eq(ai.survey_point({ time: 1000, busy: 600, tx: 50, bss_rx: 50, noise: -90 }, null).ext, 0.5, 'ext = busy - tx - bss_rx');
eq(ai.survey_point({ time: 2000, busy: 700 }, { time: 1000, busy: 600 }).ext, 0.1, 'delta between readings');
eq(ai.survey_point({ time: 1000, busy: 600 }, { time: 1000, busy: 500 }), null, 'no time passed');
eq(ai.survey_delta([ { freq: 5180, time: 9000, busy: 900 } ], [ { freq: 5180, time: 100, busy: 30 } ])['5180'].ext, 0.3, 'counter reset: take the reading after the scan');
eq(ai.rssi_weight(-40), 1, '-40 dBm weight 1');
eq(ai.rssi_weight(-70), 0.5, '-70 dBm weight 0.5');
eq(ai.rssi_weight(-95), 0, '-95 dBm weight 0');

const b36 = ai.block_for('5g', 36, 80);

eq(ai.overlap({ freq: 5180, width: 20, center1: 5180 }, b36), 1, 'co-channel');
eq(ai.overlap({ freq: 5260, width: 160, center1: 5250 }, b36), 0.5, 'a 160 neighbour on 52 overlaps 36-48');
eq(ai.overlap({ freq: 5745, width: 80, center1: 5775 }, b36), 0, 'no overlap');

const vht = { bss: { frequency: 5745, signal_mbm: -6100, information_elements: [
	{ type: 0, data: 'Neighbour-X' }, { type: 61, data: chr(149, 5, 0, 0, 0) }, { type: 192, data: chr(1, 155, 0) } ] } };

eq(ai.parse_bss(vht), { freq: 5745, channel: 149, width: 80, center1: 5775, signal: -61.0, ssid: 'Neighbour-X' }, 'VHT80 neighbour');

const v160 = { bss: { frequency: 5180, signal_mbm: -7000, information_elements: [
	{ type: 61, data: chr(36, 5) }, { type: 192, data: chr(1, 42, 50) } ] } };

eq([ ai.parse_bss(v160).width, ai.parse_bss(v160).center1 ], [ 160, 5250 ], 'VHT160 neighbour (ccfs1 = 50)');
eq(ai.parse_bss({ bss: { frequency: 2437, signal_mbm: -5000, information_elements: [ { type: 61, data: chr(6, 7) } ] } }).width, 40, 'HT40- on 2.4 GHz');

eq(ai.parse_calls('0 active channels\n0 active calls\n3 calls processed\n').active, false, 'idle line');
eq(ai.parse_calls('1 active channel\n1 active call\n').active, true, 'a call');
eq(ai.parse_calls('0 active channels\n1 active call\n').active, true, 'a call counted by calls');
eq(ai.parse_calls(null).active, false, 'no asterisk');
eq(ai.parse_calls('Unable to connect to remote asterisk (does /var/run/asterisk/asterisk.ctl exist?)').active, false, 'asterisk not running');
eq(ai.parse_calls('garbage').active, true, 'unreadable counts as busy');

/* ------------------------------------------------------------------ */
section('scorer / planner');

function survey_map() {
	const sv = {};

	for (let f, b in ENV.busy)
		sv[f] = { ext: b, noise: ENV.noise[f] };

	return sv;
}

function plan_for(phy, width, cur, extra) {
	const c = ai.candidates(ctx(phy, width, extra?.ctx));

	return ai.plan({
		blocks: c.blocks, current: ai.block_for('5g', cur, width),
		survey: extra?.survey ?? survey_map(), neighbours: extra?.neighbours ?? ENV.neighbours,
		min_gain: extra?.min_gain ?? 0.2, stay_bonus: extra?.stay_bonus ?? 0.15
	});
}

let pl = plan_for(MT, 80, 36);

ok(pl.proposed, 'busy 36-48: a move is proposed');
ok(pl.proposed.primary >= 149 && pl.proposed.primary <= 161, `to 149-161 (got ${pl.proposed?.primary})`);
eq(pl.proposed.width, 80, 'width unchanged (80)');
ok(match(pl.reason, /^Ch 1(49|53|57|61) has [0-9]+ fewer overlapping networks?, [0-9]+% less outside airtime and [0-9]+ dB less noise\.$/), `reason line: ${pl.reason}`);
ok(!length(filter(pl.ranked, (r) => r.channel >= 52 && r.channel <= 144)), 'no DFS channel ranked');
ok(!length(filter(pl.ranked, (r) => r.width != 80)), 'every ranked block is 80 MHz');

/* never a width change, whatever the width */
for (let w in [ 20, 40, 80 ]) {
	const p = plan_for(MT, w, 36);

	ok(p.proposed && p.proposed.width == w, `@${w}: proposal keeps ${w}`);
	eq(ai.csa_args('phy1', p.proposed).oper_chwidth, w == 80 ? 1 : 0, `@${w}: CSA oper_chwidth`);
	eq(ai.csa_args('phy1', p.proposed).sec_channel, w == 20 ? 0 : p.proposed.sec, `@${w}: CSA sec_channel`);
}

/* blocks of another width given to plan() are dropped */
const mixed = ai.plan({ blocks: [ ai.block_for('5g', 149, 20), ai.block_for('5g', 149, 80) ], current: ai.block_for('5g', 36, 80),
	survey: survey_map(), neighbours: ENV.neighbours });

eq(mixed.proposed.width, 80, 'a 20 MHz block never replaces an 80 MHz radio');

/* hysteresis: a small gain stays put */
const flat = {};

for (let f, b in ENV.busy) flat[f] = { ext: 0.3, noise: -92 };

flat['5745'] = { ext: 0.26, noise: -92 };	/* 149 slightly better */

pl = plan_for(MT, 20, 36, { survey: flat, neighbours: [] });

eq(pl.proposed, null, 'small gain: no move (stay bonus + 20% margin)');

pl = plan_for(MT, 20, 36, { survey: flat, neighbours: [], min_gain: 0.05, stay_bonus: 0 });

eq(pl.proposed?.primary, 149, 'same data, no hysteresis: would move');

/* the current channel left out of the plan: forced proposal */
pl = plan_for(MT, 80, 36, { ctx: { plan: [ 149, 153, 157, 161 ] }, survey: flat, neighbours: [] });

ok(pl.forced && pl.proposed?.primary >= 149, 'current channel not in the plan: forced move into the plan');

/* the planner never proposes a DFS block, even when DFS is empty */
const dfs_quiet = survey_map();

for (let c = 52; c <= 144; c += 4) dfs_quiet['' + ai.chan2freq(c, '5g')] = { ext: 0, noise: -100 };

pl = plan_for(MT, 80, 36, { survey: dfs_quiet });
ok(!(pl.proposed.primary >= 52 && pl.proposed.primary <= 144), 'quiet DFS channels are still never proposed without radar widths');

pl = plan_for(DFSC, 80, 36, { survey: dfs_quiet, ctx: { dfs: true } });
ok(pl.proposed.primary >= 52 && pl.proposed.primary <= 144, 'with radar widths and opt-in they can be');

/* confirmation from samples */
const inp = { blocks: ai.candidates(ctx(MT, 80)).blocks, current: ai.block_for('5g', 36, 80), survey: survey_map(), neighbours: ENV.neighbours };
const p0 = ai.plan(inp);

eq(ai.confirm_samples(inp, p0, [ { freq: 5180, ext: 0.5 }, { freq: 5180, ext: 0.55 }, { freq: 5180, ext: 0.6 } ]), 3, '3 busy samples confirm');
const sv3 = {};

for (let f, b in ENV.busy) sv3[f] = { ext: f == '5180' ? 0.6 : (+f < 5300 ? 0.05 : 0.06), noise: -95 };

const inp2 = { ...inp, survey: sv3, neighbours: [] };
const p1 = ai.plan(inp2);

ok(p1.proposed, 'airtime alone proposes a move');
eq(ai.confirm_samples(inp2, p1, [ { freq: 5180, ext: 0.5 }, { freq: 5180, ext: 0.02 }, { freq: 5180, ext: 0.6 } ]), 1, 'a quiet sample breaks the run');

/* policy */
eq(ai.auto_allowed([ { radio: 'radio1', type: 'move', result: 'ok', t: 1000 } ], 'radio1', 1000 + 86399).allowed, false, 'second automatic move within 24 h refused');
eq(ai.auto_allowed([ { radio: 'radio1', type: 'move', result: 'ok', t: 1000 } ], 'radio1', 1000 + 86400).allowed, true, 'after 24 h allowed');
eq(ai.auto_allowed([ { radio: 'radio1', type: 'move', result: 'failed', t: 1000 } ], 'radio1', 2000).allowed, true, 'a failed switch is not a move');

const steady = {};
const a1 = ai.station_activity({ a: { rx: 0, tx: 0 } }, { a: { rx: 2000000, tx: 10 } }, 60, ai.DEFAULTS, steady);

eq([ a1.stations, a1.busy_sta ], [ 1, 1 ], '2 MB in a minute: busy');

ai.station_activity({ a: { rx: 0, tx: 0 } }, { a: { rx: 200000, tx: 200000 } }, 60, ai.DEFAULTS, steady);
const a2 = ai.station_activity({ a: { rx: 200000, tx: 200000 } }, { a: { rx: 400000, tx: 400000 } }, 60, ai.DEFAULTS, steady);

eq(a2.call_sta, 1, 'steady both-way traffic for 2 minutes: possible call');
eq(ai.clients_busy({ stations: 20, busy_sta: 0, call_sta: 0 }, ai.DEFAULTS, true).reason, 'many_clients', 'nightly: too many clients');
eq(ai.clients_busy({ stations: 20, busy_sta: 0, call_sta: 0 }, ai.DEFAULTS, false).busy, false, 'manual: client count alone does not block');

const w = ai.window_slot({ window_start: '03:00', window_end: '05:00' }, 'seed-a');

ok(w.slot >= 180 && w.slot < 270, `slot inside 03:00-04:30 (${w.slot})`);
eq(ai.window_pos({ start: 1380, end: 60, len: 120 }, 30), 90, 'window across midnight (23:00-01:00, at 00:30)');
eq(ai.window_pos({ start: 1380, end: 60, len: 120 }, 90), null, 'outside after 01:00');
eq(ai.check_settings({ window_start: '3am' }).error, 'window_start', 'bad time rejected');
eq(ai.check_settings({}).enabled, true, 'default on');

/* ------------------------------------------------------------------ */
section('engine');

const T0 = 1764730200;	/* 2025-12-03 02:50 UTC (the fake router runs on UTC) */
const SEED = 'test-seed';

function fake(o) {
	const F = {
		t: T0, phy: o?.phy ?? MT, up: o?.up ?? true, calls: false,
		cur: { freq: 5180, width: 80, center_freq1: 5210, status: 'ENABLED' },
		radio: { name: 'radio1', band: '5g', ifnames: [ 'phy1-ap0' ], phy: 'phy1', uci_channel: o?.uci_channel ?? '36', htmode: 'VHT80', plan: o?.plan ?? [] },
		settings: { window_start: '03:00', window_end: '05:00', ...(o?.settings ?? {}) },
		radios_cfg: o?.radios_cfg ?? {},
		counters: {}, sta: {}, rate: {}, busy: { ...ENV.busy }, neighbours: ENV.neighbours,
		csa_log: [], csa_mode: 'ok', after_csa: null, scans: 0, surveys: 0,
		persist_log: [], remember_log: [], req: [], ev: [], status: null, history_writes: 0
	};

	for (let i = 0; i < 5; i++) {
		F.sta[`s${i}`] = { rx: 0, tx: 0 };
		F.rate[`s${i}`] = 1000;	/* bytes/s, idle-ish */
	}

	function ctr(f) {
		F.counters[f] ??= { freq: +f, time: 0, busy: 0, tx: 0, bss_rx: 0, noise: ENV.noise['' + f] ?? -92 };

		return F.counters[f];
	}

	F.advance = function(dt) {
		F.t += dt;

		const c = ctr(F.cur.freq);
		const b = F.busy['' + F.cur.freq] ?? 0.1;

		c.time += dt * 1000;
		c.tx += dt * 1000 * 0.05;
		c.bss_rx += dt * 1000 * 0.05;
		c.busy += dt * 1000 * (b + 0.1);

		for (let k, r in F.rate)
			if (F.sta[k]) { F.sta[k].rx += r * dt; F.sta[k].tx += r * dt; }
	};

	F.env = {
		now: () => F.t,
		localtime: (t) => gmtime(t),
		seed: () => SEED,
		log: (m) => null,
		config: () => ({ settings: F.settings, radios: F.radios_cfg }),
		radios: () => [ { ...F.radio, up: F.up } ],
		phy: (r) => F.phy,
		iface_state: (r) => F.up ? { status: F.cur.status, freq: F.cur.freq, width: F.cur.width, center_freq1: F.cur.center_freq1, beacon_int: 100, stations: { ...F.sta } } : null,
		survey: (r) => { F.surveys++; return map(values(F.counters), (c) => ({ ...c })); },
		scan: function(r, freqs) {
			F.scans++;
			F.scan_freqs = freqs;

			for (let f in freqs) {
				if (f == F.cur.freq) continue;

				const c = ctr(f);

				c.time += 60;
				c.busy += 60 * (F.busy['' + f] ?? 0.1);
			}

			return { ok: true, bss: F.neighbours };
		},
		calls: () => ({ active: F.calls, known: true }),
		csa: function(r, args) {
			push(F.csa_log, { t: F.t, ...args });

			if (F.csa_mode == 'refuse') return { ok: false, error: 'Not supported' };

			if (F.csa_mode != 'stuck') {
				F.cur.freq = args.frequency;
				F.cur.center_freq1 = args.center_freq1;
			}

			F.after_csa?.(args);

			return { ok: true };
		},
		remember: (r, ch) => { push(F.remember_log, { t: F.t, ch: ch }); return { ok: true }; },
		persist_history: (h) => { push(F.persist_log, { t: F.t, n: length(h) }); return true; },
		events: () => { const e = F.ev; F.ev = []; return e; },
		requests: () => { const q = F.req; F.req = []; return q; },
		write_status: (s) => { F.status = s; },
		write_history: (h) => { F.history_writes++; },
		write_state: (s) => null
	};

	F.eng = engine.create(F.env, null);

	F.run_until = function(t) {
		while (F.t < t) {
			const dt = F.eng.tick();

			F.advance(min(dt, max(1, t - F.t)));
		}
	};

	F.hist = () => F.eng.state.history;
	F.rs = () => F.status.radios[0];

	return F;
}

function hist_of(F, type_, result) {
	return filter(F.hist(), (e) => e.type == type_ && (result == null || e.result == result));
}

const MIDNIGHT = T0 - (2 * 3600 + 50 * 60);
const slot = MIDNIGHT + ai.window_slot({ window_start: '03:00', window_end: '05:00' }, SEED).slot * 60;

/* a disabled radio: nothing at all */
let F = fake({ up: false });

F.run_until(T0 + 3 * 3600);
eq([ F.surveys, F.scans, length(F.csa_log) ], [ 0, 0, 0 ], 'radio down: no survey, scan or switch');
eq(F.rs().state, 'disabled', 'state disabled');

/* passive sampling before the window: survey only, never a scan */
F = fake();
F.run_until(T0 + 5 * 60);
ok(F.surveys >= 5 && F.scans == 0, `passive: ${F.surveys} surveys, no scan`);
ok(F.rs().ext_busy > 0.4, `current channel external busy ${F.rs().ext_busy}`);
eq(F.rs().dfs.reason, 'no_radar_detection', 'status: DFS not available, reason');
eq(F.rs().width160.available, false, 'status: no 160');
ok(!length(filter(F.rs().channels, (c) => c.usable && c.dfs)), 'status: no usable DFS chip');

/* the nightly run: scan, plan, CSA, post-checks, ok */
F = fake({ settings: { remember_channel: '1' } });
F.run_until(slot + 3600);
eq(F.scans, 1, 'one scan in the window');
eq(length(F.csa_log), 1, 'one channel switch');

const csa = F.csa_log[0];

eq([ csa.phy, csa.csa_count, csa.oper_chwidth, csa.center_freq2 ], [ 'phy1', 10, 1, 0 ], 'switch_channel args: phy, csa_count 10, 80 MHz, no seg1');
ok(csa.frequency >= 5745 && csa.frequency <= 5805 && csa.center_freq1 == 5775, `to 149-161, centre 155 (${csa.frequency}/${csa.center_freq1})`);
ok(csa.t >= slot && csa.t < slot + 600, 'at the router\'s slot');
eq(length(hist_of(F, 'move', 'ok')), 1, 'history: move ok');
eq(hist_of(F, 'move', 'ok')[0].trigger, 'nightly', 'trigger nightly');
eq(hist_of(F, 'move', 'ok')[0].to.width, 80, 'history: width unchanged');
eq(length(F.remember_log), 1, 'remember channel written once');
eq(F.remember_log[0].ch, ai.freq2chan(csa.frequency), 'remembered the new channel');
ok(length(F.persist_log) >= 1, 'history persisted');

let flash = sort([ ...map(F.persist_log, (x) => x.t), ...map(F.remember_log, (x) => x.t) ], (a, b) => a - b);

for (let i = 1; i < length(flash); i++)
	ok(flash[i] - flash[i - 1] >= 600, `flash writes ${flash[i] - flash[i - 1]} s apart`);

/* the next night: the gain holds again, but the next automatic move waits 24 h */
F.busy['5745'] = 0.7; F.busy['5765'] = 0.7; F.busy['5785'] = 0.7; F.busy['5805'] = 0.7;
F.busy['5180'] = 0.02; F.busy['5200'] = 0.02; F.busy['5220'] = 0.02; F.busy['5240'] = 0.02;
F.neighbours = [];

const moved_at = hist_of(F, 'move', 'ok')[0].t;

/* a manual move the same day resets the clock for automatic ones */
F.run_until(slot + 7 * 3600);
push(F.req, { id: 'm1', cmd: 'optimize', radio: 'radio1' });
F.run_until(F.t + 5);

const mp = F.rs().plan;

ok(mp && mp.proposed.channel <= 48, `manual optimize proposes 36-48 (${mp?.proposed?.channel})`);
eq(length(F.csa_log), 1, 'manual run only proposes');
push(F.req, { id: 'm2', cmd: 'apply', radio: 'radio1', plan_id: mp.id });
F.run_until(F.t + 400);
eq(length(F.csa_log), 2, 'manual apply switched');
eq(length(hist_of(F, 'move', 'ok')), 2, 'manual move ok');

const manual_t = F.t;

F.busy['5180'] = 0.7; F.busy['5200'] = 0.7; F.busy['5220'] = 0.7; F.busy['5240'] = 0.7;
F.busy['5745'] = 0.02; F.busy['5765'] = 0.02; F.busy['5785'] = 0.02; F.busy['5805'] = 0.02;
F.run_until(slot + 86400 + 3 * 3600);
eq(length(F.csa_log), 2, 'night 2: no automatic move within 24 h of the last move');
ok(length(filter(F.hist(), (e) => e.result == 'skipped' && e.reason == 'daily_limit')) == 1, 'night 2: skipped, daily_limit');

/* a night later the limit has passed */
F.run_until(slot + 2 * 86400 + 3600);
eq(length(F.csa_log), 3, 'night 3: moves again');
ok(F.csa_log[2].t - manual_t >= 86400, 'at least 24 h after the last move');

/* an active call: nightly run waits, nothing is scanned or switched */
F = fake();
F.calls = true;
F.run_until(slot + 30 * 60);
eq([ F.scans, length(F.csa_log) ], [ 0, 0 ], 'call active: no scan, no switch');
eq(F.rs().state, 'deferred', 'state deferred');
eq(F.rs().reason, 'call_active', 'reason call_active');
F.calls = false;
F.run_until(slot + 60 * 60);
eq(F.scans, 1, 'call over: the retry scans');
eq(length(F.csa_log), 1, 'and moves');

/* a call that never ends: skipped at the window end */
F = fake();
F.calls = true;
F.run_until(slot + 3 * 3600);
eq(length(filter(F.hist(), (e) => e.result == 'skipped' && e.reason == 'call_active')), 1, 'window over: skipped (call_active)');

/* manual optimize and apply refuse during a call, even forced */
F = fake();
F.run_until(T0 + 5 * 60);
F.calls = true;
eq(F.eng.request({ cmd: 'optimize', radio: 'radio1', force: true }).error, 'call_active', 'optimize refused during a call (force too)');
F.calls = false;
F.eng.request({ cmd: 'optimize', radio: 'radio1' });

const mp2 = F.eng.state.radios.radio1.plan;

ok(mp2, 'manual plan made');
F.calls = true;
eq(F.eng.request({ cmd: 'apply', radio: 'radio1', plan_id: mp2.id, force: true }).error, 'call_active', 'apply refused during a call (force too)');
eq(length(F.csa_log), 0, 'no switch during a call');

/* busy clients: nightly waits; manual can be forced */
F = fake();
F.rate.s0 = 50000;	/* 3 MB a minute */
F.run_until(slot + 30 * 60);
eq([ F.scans, F.rs().reason ], [ 0, 'clients_busy' ], 'busy client: nightly deferred');
eq(F.eng.request({ cmd: 'optimize', radio: 'radio1' }).error, 'clients_busy', 'manual: busy refused');
ok(F.eng.request({ cmd: 'optimize', radio: 'radio1', force: true }).ok, 'manual: forced');

/* a possible call (steady both-way traffic) defers too */
F = fake();
F.rate.s1 = 4000;	/* 240 KB/min each way */
F.run_until(slot + 20 * 60);
eq([ F.scans, F.rs().reason ], [ 0, 'possible_call' ], 'steady traffic: deferred (possible_call)');

/* post-check fails: devices did not follow -> rollback */
F = fake();
F.after_csa = (args) => { if (args.frequency != 5180) { delete F.sta.s0; delete F.sta.s1; delete F.sta.s2; } };
F.run_until(slot + 3600);
eq(length(F.csa_log), 2, 'switched and switched back');
eq(F.csa_log[1].frequency, 5180, 'rollback to 36');
eq(F.csa_log[1].center_freq1, 5210, 'rollback keeps the 36-48 block');
eq(F.csa_log[1].oper_chwidth, 1, 'rollback keeps the width');
eq(F.cur.freq, 5180, 'back on 36');
eq(length(hist_of(F, 'move', 'rolled_back')), 1, 'history: rolled_back');
eq(hist_of(F, 'move', 'rolled_back')[0].reason, '2 of 5 devices stayed', 'rollback reason');
eq(length(filter(F.hist(), (e) => e.trigger == 'rollback' && e.result == 'ok')), 1, 'history: rollback ok');

/* post-check fails late: hostapd not ENABLED at +5 min */
F = fake();
F.after_csa = (args) => { if (args.frequency != 5180) F.drop_at = F.t + 200; };
const orig_adv = F.advance;
F.advance = function(dt) { orig_adv(dt); if (F.drop_at && F.t >= F.drop_at && F.cur.freq != 5180) F.cur.status = 'DISABLED'; };
F.run_until(slot + 3600);
eq(length(F.csa_log), 2, 'late failure: rolled back');
ok(match(hist_of(F, 'move', 'rolled_back')[0]?.reason ?? '', /^hostapd/), 'reason: hostapd state');

/* CSA that never completes: failed, nothing to roll back */
F = fake();
F.csa_mode = 'stuck';
F.run_until(slot + 3600);
eq(length(F.csa_log), 1, 'stuck switch: one CSA, no rollback');
eq(hist_of(F, 'move', 'failed')[0]?.reason, 'the channel switch did not complete', 'history: failed');

/* hostapd refuses the CSA */
F = fake();
F.csa_mode = 'refuse';
F.run_until(slot + 3600);
eq(hist_of(F, 'move', 'failed')[0]?.reason, 'Not supported', 'refused switch logged');

/* nightly_apply off: only a proposal */
F = fake({ settings: { nightly_apply: '0' } });
F.run_until(slot + 3600);
eq([ F.scans, length(F.csa_log) ], [ 1, 0 ], 'nightly_apply 0: scan, no switch');
ok(F.rs().plan?.proposed?.channel >= 149, 'proposal waits for the user');
F.eng.request({ cmd: 'dismiss', radio: 'radio1', plan_id: F.rs().plan.id });
F.run_until(F.t + 61);
eq([ F.rs().plan, F.rs().state ], [ null, 'idle' ], 'dismissed');

/* a nightly proposal waits for the user for 24 h, a manual one 2 h */
F = fake({ settings: { nightly_apply: '0' } });
F.run_until(slot + 600);
ok(F.rs().plan, 'proposal made');
eq(F.rs().plan.expires - F.rs().plan.created, ai.NIGHT_PLAN_TTL, 'nightly proposal lasts 24 h');
eq(F.eng.request({ cmd: 'apply', radio: 'radio1', plan_id: 'radio1-0' }).error, 'no_plan', 'apply with a wrong plan id refused');
F.run_until(slot + 9 * 3600);
ok(F.rs().plan && F.rs().state == 'proposed', 'nightly proposal still there at breakfast');

const late = F.rs().plan.id;

F.cur.freq = 5200;	/* the user moved the radio meanwhile */
F.run_until(F.t + 61);
eq(F.eng.request({ cmd: 'apply', radio: 'radio1', plan_id: late }).error, 'stale_plan', 'a late apply on a moved radio is refused');
F.cur.freq = 5180;
F.run_until(slot + ai.NIGHT_PLAN_TTL + 900);
eq([ F.rs().plan?.id == late ? late : null, length(F.csa_log) ], [ null, 0 ], 'expired after 24 h; nothing switched');

F = fake();
F.run_until(T0 + 5 * 60);
F.eng.request({ cmd: 'optimize', radio: 'radio1', force: true });
F.run_until(F.t + 120);
ok(F.rs().plan, 'manual proposal');
eq(F.rs().plan.expires - F.rs().plan.created, ai.PLAN_TTL, 'manual proposal lasts 2 h');
F.run_until(F.t + ai.PLAN_TTL + 120);
eq([ F.rs().plan, F.rs().state ], [ null, 'idle' ], 'expired manual proposal cleared');

/* radio excluded / Channel AI off / nightly off */
F = fake({ radios_cfg: { radio1: { enabled: '0' } } });
F.run_until(slot + 3600);
eq([ F.surveys, F.scans, F.rs().state ], [ 0, 0, 'excluded' ], 'excluded radio untouched');

F = fake({ settings: { enabled: '0' } });
F.run_until(slot + 3600);
eq([ F.scans, length(F.csa_log) ], [ 0, 0 ], 'Channel AI off: nothing');

F = fake({ settings: { nightly: '0' } });
F.run_until(slot + 3600);
eq(F.scans, 0, 'nightly off: no scan');

/* the channel plan is honoured end to end */
F = fake({ plan: [ 36, 40, 44, 48 ] });
F.run_until(slot + 3600);
eq(length(F.csa_log), 0, 'plan 36-48 only: no move out of it');

/* history is persisted at most once per run and never twice in 600 s */
F = fake();
F.run_until(T0 + 5 * 60);
for (let i = 0; i < 5; i++) {
	F.eng.request({ cmd: 'optimize', radio: 'radio1', force: true });
	F.run_until(F.t + 61);
}
flash = map(F.persist_log, (x) => x.t);
ok(length(flash) >= 1 && length(flash) <= 2, `5 runs in 5 minutes: ${length(flash)} flash write(s)`);
for (let i = 1; i < length(flash); i++)
	ok(flash[i] - flash[i - 1] >= 600, 'persist spacing');

/* no remember without the setting, or when the channel is auto */
F = fake();
F.run_until(slot + 3600);
eq(length(F.remember_log), 0, 'remember_channel 0: wireless untouched');

/* a radar event bans the channel for 30 minutes */
F = fake();
F.run_until(T0 + 120);
push(F.ev, { type: 'radar', ifname: 'phy1-ap0', freq: 5745, t: F.t });
F.run_until(T0 + 240);
eq(length(hist_of(F, 'radar')), 1, 'radar event in history');
ok(!length(filter(F.rs().channels, (c) => c.channel == 149 && c.usable)), '149 banned after radar');

/* an outside channel change is logged, not fought */
F = fake();
F.run_until(T0 + 120);
F.cur.freq = 5200;
F.run_until(T0 + 240);
eq(hist_of(F, 'external')[0]?.to?.channel, 40, 'external change logged');
eq(length(F.csa_log), 0, 'and not reverted');

/* the 2.4 GHz radio keeps 1/6/11 and its width */
F = fake({ phy: P2G });
F.radio.band = '2g';
F.radio.htmode = 'HT20';
F.cur = { freq: 2412, width: 20, center_freq1: 2412, status: 'ENABLED' };
F.busy = { '2412': 0.7, '2417': 0.6, '2422': 0.6, '2437': 0.05, '2462': 0.3 };
F.neighbours = [ { freq: 2412, width: 20, center1: 2412, signal: -50 } ];
F.run_until(slot + 3600);
eq(length(F.csa_log), 1, '2.4 GHz: one move');
eq([ F.csa_log[0].frequency, F.csa_log[0].oper_chwidth, F.csa_log[0].sec_channel ], [ 2437, 0, 0 ], '2.4 GHz: to 6, still 20 MHz');
ok(!length(filter(F.scan_freqs, (f) => f > 3000)), '2.4 GHz scan stays in band');

/* a call that starts after a move: the switch-back waits for it */
F = fake();
F.after_csa = (args) => {
	if (args.frequency != 5180) {
		F.calls = true;
		delete F.sta.s0; delete F.sta.s1; delete F.sta.s2;
	}
};
F.run_until(slot + 600);
eq(length(F.csa_log), 1, 'moved; the post-check failed during a call: no switch-back yet');
eq([ F.rs().state, F.rs().reason, F.rs().job?.stage ], [ 'rollback', 'call_active', 'rollback_pending' ], 'status: switch-back waits for the call');
eq(length(hist_of(F, 'move', 'deferred')), 1, 'history: switch-back deferred (once)');
eq(hist_of(F, 'move', 'deferred')[0].reason, 'call_active', 'deferred because of the call');
eq(length(hist_of(F, 'move', 'rolled_back')), 0, 'not rolled back during the call');
F.run_until(F.t + 1800);
eq(length(F.csa_log), 1, 'half an hour of call: still no channel switch');
F.calls = false;
F.run_until(F.t + 120);
eq(length(F.csa_log), 2, 'call over: switched back');
eq(F.csa_log[1].frequency, 5180, 'back to 36');
eq(length(hist_of(F, 'move', 'rolled_back')), 1, 'history: rolled_back after the call');
eq(hist_of(F, 'move', 'rolled_back')[0].reason, '2 of 5 devices stayed', 'with the original reason');
eq(length(filter(F.hist(), (e) => e.trigger == 'rollback' && e.result == 'ok')), 1, 'rollback ok');

/* busy devices delay a switch-back for at most 30 minutes */
F = fake();
F.after_csa = (args) => {
	if (args.frequency != 5180) {
		delete F.sta.s0; delete F.sta.s1; delete F.sta.s2;
		F.rate.s3 = 50000;	/* 3 MB a minute */
	}
};
F.run_until(slot + 600);
eq([ length(F.csa_log), F.rs().reason ], [ 1, 'clients_busy' ], 'busy device: switch-back waits');
F.run_until(slot + 600 + ai.ROLLBACK_SOFT_MAX + 120);
eq(length(F.csa_log), 2, 'but not longer than 30 minutes');

/* flash: one history write per run, after it ends */
F = fake({ settings: { remember_channel: '1' } });
F.run_until(slot + 3600);

const mv = hist_of(F, 'move', 'ok')[0];

eq(length(F.persist_log), 1, 'nightly run with a move: one history write');
eq(length(F.remember_log), 1, 'and one remembered channel');
ok(mv && F.persist_log[0].t >= mv.t, 'history written after the run ended (post-checks done)');
ok(absf(F.persist_log[0].t - F.remember_log[0].t) >= 600, 'the two writes 600 s apart');

/* radar and outside changes reach flash too */
F = fake();
F.run_until(T0 + 120);
push(F.ev, { type: 'radar', ifname: 'phy1-ap0', freq: 5745, t: F.t });
F.run_until(T0 + 1500);
eq(length(F.persist_log), 1, 'a radar event is persisted');

/* the sample ring stays small */
F = fake();
F.run_until(T0 + 4 * 3600);
ok(length(F.eng.state.radios.radio1.samples) <= ai.SAMPLE_RING && ai.SAMPLE_RING <= 120, `sample ring ${length(F.eng.state.radios.radio1.samples)}`);
eq(length(F.rs().samples), 60, 'status: the last 60 minutes');

/* a radio that cannot scan while it beacons (no NL80211_FEATURE_AP_SCAN) */
F = fake({ phy: { ...MT, ap_scan: false } });
F.run_until(slot + 3600);
eq([ F.scans, length(F.csa_log), length(F.persist_log) ], [ 0, 0, 0 ], 'no AP_SCAN: no scan, no switch, no flash write');
eq(F.rs().scan, { supported: false, reason: 'no_ap_scan', detail: null }, 'status: scan unsupported');
eq(F.eng.request({ cmd: 'optimize', radio: 'radio1', force: true }).error, 'scan_unsupported', 'Optimize Now: scan_unsupported');
eq(F.scans, 0, 'still no scan');

/* the kernel refuses the scan as unsupported: tried once, then not again */
F = fake();
F.env.scan = function(r, freqs) { F.scans++; return { ok: false, error: 'scan refused: Operation not supported', unsupported: true, bss: [] }; };
F.run_until(slot + 3600);
eq(F.scans, 1, 'refused scan: tried once');
eq(F.rs().scan.reason, 'refused', 'status: refused');
eq(length(hist_of(F, 'scan', 'failed')), 1, 'logged once (RAM)');
F.run_until(slot + 2 * 86400 + 3600);
eq(F.scans, 1, 'not tried again on later nights');
eq(length(F.persist_log), 0, 'and no flash write for it');
eq(F.eng.request({ cmd: 'optimize', radio: 'radio1' }).error, 'scan_unsupported', 'Optimize Now refused without a scan');

/* a radio that is off: no sampling, but its phy limits are reported */
F = fake({ up: false });
F.run_until(T0 + 600);
eq(F.surveys, 0, 'off: no survey');
eq([ F.rs().state, F.rs().width, F.rs().dfs?.reason ], [ 'disabled', 80, 'no_radar_detection' ], 'off: DFS known from the phy');
eq(F.rs().width160?.reasons, [ 'no_radar_detection', 'not_verified' ], 'off: 160 MHz reasons');
eq(map(filter(F.rs().channels ?? [], (c) => c.usable), (c) => c.channel), [ 36, 40, 44, 48, 149, 153, 157, 161 ], 'off: channels at the configured width');

printf('%d passed, %d failed\n', passed, failed);
exit(failed ? 1 : 0);
