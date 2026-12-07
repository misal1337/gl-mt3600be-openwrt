// cortex.chanai: Channel AI for the Cortex UI, the pure part.
//
// Channel arithmetic, the allowed-channel set of a radio, the scorer, the
// planner and the small policy checks (hysteresis, one automatic move per
// day, phone line, busy clients, nightly window). Nothing here touches the
// system: the engine (cortex.chanai.engine) feeds it what the phy, the
// survey and the scan report, so all of it runs in host tests.
//
// Rules this module enforces on its own, whatever the caller passes:
//  - the width is never changed: every candidate has the radio's width;
//  - a DFS channel is a candidate only if the phy reports radar detection
//    (radar_detect_widths) for that width, the regulatory domain has a
//    DFS region, and the user opted in;
//  - no block above 5875 MHz under country IN (so never 160 MHz at 163);
//  - every 20 MHz piece of a block must be in the user's channel plan.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as st from 'cortex.speedtest';

/* the per-router spread and the HH:MM parser of cortex-speedtest */
export function spread(seed, n) {
	return st.spread(seed, n);
};

export function parse_time(t) {
	return st.parse_time(t);
};

/* scorer weights (lower cost is better); starting values, not UniFi's */
export const W_EXT = 0.45, W_NEIGH = 0.25, W_NOISE = 0.15, W_CAP = 0.10, W_RADAR = 0.05;

export const DEFAULTS = {
	enabled: true,
	nightly: true,
	nightly_apply: true,
	window_start: '03:00',
	window_end: '05:00',
	remember_channel: false,
	dfs: true,		/* Extended 5 GHz Spectrum: DFS channels when the radio and regdb allow */
	overlap_2g: false,	/* 2.4 GHz: also the channels between 1, 6 and 11 */
	min_gain: 0.20,		/* propose only if best < (1 - min_gain) * current */
	stay_bonus: 0.15,	/* the current channel's cost counts 15% lower */
	busy_bytes: 1000000,	/* a station moving more per minute is busy */
	call_bytes: 150000,	/* steady both ways per minute: maybe a call */
	max_stations: 16,	/* nightly runs wait while more are associated */
	min_sta_ratio: 0.7,	/* post-check: stations kept after a move */
	survey_interval: 60
};

export const CSA_COUNT = 10;		/* beacons before the switch */
export const CHECK_1 = 60;		/* post-checks after a move, s */
export const CHECK_2 = 300;
export const AUTO_GAP = 86400;		/* one automatic move per radio per day */
export const RETRY = 600;		/* deferred nightly run: try again in 10 min */
export const PLAN_TTL = 7200;		/* a proposal can be applied for 2 h */
export const NIGHT_PLAN_TTL = 86400;	/* a nightly one that waits for the user: 24 h */
export const FLASH_GAP = 600;		/* at most one flash write per 10 min */
export const RADAR_BAN = 1800;		/* radar on a channel: 30 min ban */
export const RADAR_DECAY = 7 * 86400;
export const CONFIRM_SAMPLES = 3;
export const CONFIRM_SCANS = 2;
export const SAMPLE_RING = 120;		/* 2 h of one-minute samples (status shows 60) */
export const REQ_MAX_AGE = 120;		/* an older queued request is dropped, not run */
export const ROLLBACK_RETRY = 30;	/* a switch-back waiting for a call: retry every 30 s */
export const ROLLBACK_SOFT_MAX = 1800;	/* busy devices delay a switch-back at most 30 min */
export const HISTORY_CAP = 500;
export const HISTORY_AGE = 7 * 86400;
export const PERSIST_CAP = 200;

/* 160 MHz needs, besides a regdb block and radar detection at 160 MHz
 * (both checked from the phy), a radio known to work at 160 MHz on this
 * firmware. The Beryl 7's MT7990 (mt7996e) does: 2x2 at 160 MHz is its
 * rated 2882 Mbps on 5 GHz, and mt7996 detects radar at 20-160 MHz. The
 * check stays for phys whose driver lists 160 MHz but cannot use it
 * (the MT7663 of the G-2425G port: no radar widths, so no block passes). */
export const VERIFIED_160 = true;

/* IN (G.S.R. 1048(E)): licence-exempt 5 GHz ends at 5875 MHz */
const BAND_EDGE = { IN: 5875 };

const BLOCKS_5G = {
	'40': [ 36, 44, 52, 60, 100, 108, 116, 124, 132, 140, 149, 157, 165, 173 ],
	'80': [ 36, 52, 100, 116, 132, 149, 165 ],
	'160': [ 36, 100, 149 ]
};

/* nl80211_chan_width -> MHz */
const NL_WIDTH = [ 20, 20, 40, 80, 8080, 160 ];

export function num(v, dflt) {
	const n = +v;

	return (v == null || v === '' || n != n) ? dflt : n;
};

function absf(x) {
	return x < 0 ? -x : x;
}

function clamp(x, lo, hi) {
	return x < lo ? lo : (x > hi ? hi : x);
}

export function round2(v) {
	return v == null ? null : int(v * 100 + (v < 0 ? -0.5 : 0.5)) / 100.0;
};

/* ---------------------------------------------------------------------
 * channels and frequencies
 * ------------------------------------------------------------------ */

export function freq2chan(f) {
	f = +f;

	if (f == 2484) return 14;
	if (f >= 2407 && f < 2484) return int((f - 2407) / 5);
	if (f == 5935) return 2;
	if (f > 5000 && f < 5930) return int((f - 5000) / 5);
	if (f > 5950 && f <= 7125) return int((f - 5950) / 5);

	return null;
};

export function band_of(f) {
	f = +f;

	return f < 3000 ? '2g' : (f < 5930 ? '5g' : '6g');
};

export function chan2freq(ch, band) {
	ch = +ch;

	if (band == '2g') return ch == 14 ? 2484 : 2407 + 5 * ch;
	if (band == '5g') return 5000 + 5 * ch;
	if (band == '6g') return ch == 2 ? 5935 : 5950 + 5 * ch;

	return null;
};

export function nl_width(v) {
	return NL_WIDTH[+v] ?? null;
};

/* UCI htmode -> MHz, or null for "auto"/unknown */
export function htmode_width(h) {
	const m = match(h ?? '', /^(HT|VHT|HE|EHT)(20|40|80|160|320)$/);

	return m ? +m[2] : (h == 'NOHT' ? 20 : null);
};

/*
 * The block a primary channel spans at a width:
 * { primary, freq, width, band, chans, freqs, center_freq1, sec, low, high }
 * or null when the width has no block for that primary. 2.4 GHz HT40 takes
 * the secondary above for channels 1-7 and below for 8-13, unless sec_hint
 * (1 above, -1 below: what the radio runs now) says otherwise.
 */
export function block_for(band, p, w, sec_hint) {
	p = +p;
	w = +w;

	let chans, cf, sec = 0;

	if (band == '2g') {
		if (w == 20)
			chans = [ p ];
		else if (w == 40) {
			sec = (sec_hint == 1 || sec_hint == -1) ? sec_hint : (p <= 7 ? 1 : -1);

			const o = p + 4 * sec;

			if (o < 1 || o > 13 || p < 1 || p > 13) return null;

			chans = sec > 0 ? [ p, o ] : [ o, p ];
		}
		else
			return null;

		cf = (chan2freq(chans[0], band) + chan2freq(chans[length(chans) - 1], band)) / 2;
	}
	else if (band == '5g') {
		if (w == 20) {
			chans = [ p ];
			cf = chan2freq(p, band);
		}
		else {
			const starts = BLOCKS_5G['' + w];
			const n = int(w / 20);

			for (let s in starts ?? []) {
				if (p >= s && p <= s + 4 * (n - 1) && (p - s) % 4 == 0) {
					chans = [];

					for (let i = 0; i < n; i++)
						push(chans, s + 4 * i);

					cf = chan2freq(s + 2 * (n - 1), band);
					sec = int((p - s) / 4) % 2 == 0 ? 1 : -1;
					break;
				}
			}

			if (!chans) return null;
		}
	}
	else
		return null;

	return {
		primary: p, freq: chan2freq(p, band), width: w, band: band,
		chans: chans, freqs: map(chans, (c) => chan2freq(c, band)),
		center_freq1: cf, sec: w == 20 ? 0 : sec,
		low: cf - w / 2, high: cf + w / 2
	};
};

/* arguments for "ubus call hostapd switch_channel" (hostapd.uc) */
export function csa_args(phy, b, count) {
	return {
		phy: phy,
		frequency: b.freq,
		center_freq1: b.center_freq1,
		center_freq2: 0,
		sec_channel: b.sec,
		oper_chwidth: b.width >= 160 ? 2 : (b.width == 80 ? 1 : 0),
		csa_count: count ?? CSA_COUNT
	};
};

/* hostapd chanlist items ("36", "36 40", "36-48") -> sorted ints */
export function parse_chanlist(v) {
	const out = {};

	for (let item in (type(v) == 'array' ? v : (v == null ? [] : [ v ]))) {
		for (let tok in split(trim('' + item), /[ ,]+/)) {
			let m = match(tok, /^([0-9]+)-([0-9]+)$/);

			if (m) {
				for (let c = +m[1]; c <= +m[2] && c - +m[1] < 250; c++)
					out[c] = true;
			}
			else if (match(tok, /^[0-9]+$/))
				out[+tok] = true;
		}
	}

	return sort(map(keys(out), (k) => +k), (a, b) => a - b);
};

/*
 * The user's channel plan: wireless.<radio> "channels" / "channel_list"
 * (aliases, which win, as wifi-scripts' validate.uc resolves them) or
 * "chanlist". Items are "36", "36 40" or "36-48". -> sorted ints, [] = all.
 */
export function plan_from_uci(sec) {
	const v = sec?.channels ?? sec?.channel_list ?? sec?.chanlist;

	return parse_chanlist(v);
};

/* ---------------------------------------------------------------------
 * what the phy and the regulatory domain allow
 * ------------------------------------------------------------------ */

/* MHz widths with radar detection in an interface combination that has AP */
export function radar_widths(combos) {
	const bits = { '20': [ 0, 1 ], '40': [ 2 ], '80': [ 3 ], '160': [ 5 ] };
	const out = {};

	for (let c in combos ?? []) {
		const r = +(c?.radar_detect_widths ?? 0);

		if (!r) continue;

		let ap = false;

		for (let l in c.limits ?? [])
			if (l?.types?.ap) ap = true;

		if (!ap) continue;

		for (let w, bl in bits)
			for (let b in bl)
				if (r & (1 << b)) out[w] = true;
	}

	return sort(map(keys(out), (k) => +k), (a, b) => a - b);
};

export const DFS_REGIONS = [ 'unset', 'fcc', 'etsi', 'jp' ];

/*
 * Can this radio use DFS channels at this width? -> { available, reason }
 * reason: no_radar_detection (driver gives no radar widths at all),
 * width_not_covered, dfs_region_unset (regdb), off (user opt-in).
 */
export function dfs_state(phy, width, opt_in) {
	const rw = phy?.radar_widths ?? [];

	if (!length(rw))
		return { available: false, reason: 'no_radar_detection' };
	if (!(+width in rw))
		return { available: false, reason: 'width_not_covered' };
	if (!+(phy?.dfs_region ?? 0))
		return { available: false, reason: 'dfs_region_unset' };
	if (!opt_in)
		return { available: false, capable: true, reason: 'off' };

	return { available: true, capable: true, reason: null };
};

/*
 * Is 160 MHz possible on this radio? Informational only (Channel AI never
 * changes the width).
 * -> { available, reason, reasons: [ every reason that holds ], blocks }
 * reasons, in this order:
 *  - band: not 5 GHz;
 *  - regdb: no 160 MHz block that the regdb allows inside the band edge;
 *  - no_radar_detection: every allowed block touches DFS channels and the
 *    phy reports no radar detection at 160 MHz;
 *  - not_verified: no box test of 160 MHz on this radio is recorded in the
 *    build (VERIFIED_160).
 * reason is the first of them. blocks ("36-64", ...) are the blocks the
 * radio could use, filled only when available.
 */
export function width160_state(phy) {
	if (phy?.band != '5g')
		return { available: false, reason: 'band', reasons: [ 'band' ], blocks: [] };

	const fl = {};
	const rw160 = 160 in (phy?.radar_widths ?? []);
	const edge = BAND_EDGE[phy?.country] ?? 99999;
	const reasons = [], blocks = [];
	let legal = 0;

	for (let f in phy?.freqs ?? [])
		fl[f.freq] = f;

	for (let s in BLOCKS_5G['160']) {
		const b = block_for('5g', s, 160);
		let okb = true, radar = false;

		for (let f in b.freqs) {
			if (!fl[f] || fl[f].disabled || fl[f].no_160mhz) okb = false;
			if (fl[f]?.radar) radar = true;
		}

		if (!okb || b.high > edge) continue;

		legal++;

		if (!radar || rw160)
			push(blocks, `${b.chans[0]}-${b.chans[length(b.chans) - 1]}`);
	}

	if (!legal)
		push(reasons, 'regdb');
	else if (!length(blocks))
		push(reasons, 'no_radar_detection');

	if (!VERIFIED_160)
		push(reasons, 'not_verified');

	return {
		available: !length(reasons), reason: reasons[0] ?? null, reasons: reasons,
		blocks: length(reasons) ? [] : blocks
	};
};

const DEFAULT_2G = [ 1, 6, 11 ];

/*
 * Does the 2.4 GHz 1/6/11 rule apply? Yes, unless the user allowed
 * overlapping channels (overlap_2g) or left none of 1, 6 and 11 on in the
 * channel plan (then the plan itself is the user's choice). Leaving
 * channels out only narrows the choice: a plan of 1-11 still means 1, 6
 * and 11.
 */
export function band_default_2g(plan, overlap) {
	if (overlap) return false;
	if (!length(plan ?? [])) return true;

	for (let c in DEFAULT_2G)
		if (c in plan) return true;

	return false;
};

/*
 * The channels of a radio for the UI and the candidate blocks for the
 * planner. ctx: { band, width, freqs: [{ freq, disabled, no_ir, radar,
 * no_ht40_minus, no_ht40_plus, no_80mhz, no_160mhz }], radar_widths,
 * dfs_region, country, plan: [ints], dfs: opt-in, overlap_2g,
 * banned: { chan: until }, now }.
 * -> { channels: [{ channel, freq, dfs, in_plan, usable, reason }],
 *      blocks: [ block ], dfs: dfs_state, band_default: bool }
 * reason: width (no block for this width or a flag forbids it), dfs,
 * no_ir, plan, country_edge, band_default (2.4 GHz outside 1/6/11 while
 * band_default_2g() holds), radar_ban.
 */
export function candidates(ctx) {
	const band = ctx.band, w = +ctx.width;
	const fl = {};
	const plan = ctx.plan ?? [];
	const ds = dfs_state(ctx, w, ctx.dfs);
	const edge = BAND_EDGE[ctx.country] ?? 99999;
	const channels = [], blocks = [];
	const bd = band == '2g' && band_default_2g(plan, ctx.overlap_2g);

	for (let f in ctx.freqs ?? [])
		if (band_of(f.freq) == band && !f.disabled)
			fl[f.freq] = f;

	for (let fk in sort(map(keys(fl), (k) => +k), (a, b) => a - b)) {
		const f = fl[fk];
		const ch = freq2chan(f.freq);
		const b = block_for(band, ch, w);
		let reason = null, dfs = false;

		if (!b)
			reason = 'width';
		else {
			for (let sf in b.freqs) {
				const s = fl[sf];

				if (!s) { reason = 'width'; break; }
				if (s.radar) dfs = true;
			}

			if (!reason) {
				if (w == 40 && ((b.sec > 0 && f.no_ht40_plus) || (b.sec < 0 && f.no_ht40_minus)))
					reason = 'width';

				for (let sf in b.freqs) {
					const s = fl[sf];

					if ((w == 80 && s.no_80mhz) || (w == 160 && s.no_160mhz))
						reason = 'width';
				}
			}

			if (!reason && b.high > edge)
				reason = 'country_edge';

			if (!reason && dfs && !ds.available)
				reason = 'dfs';

			if (!reason)
				for (let sf in b.freqs)
					if (fl[sf].no_ir && !fl[sf].radar)
						reason = 'no_ir';

			if (!reason && length(plan))
				for (let c in b.chans)
					if (!(c in plan))
						reason = 'plan';

			if (!reason && bd && !(ch in DEFAULT_2G))
				reason = 'band_default';

			if (!reason && ctx.banned)
				for (let c in b.chans)
					if ((ctx.banned['' + c] ?? 0) > (ctx.now ?? 0))
						reason = 'radar_ban';
		}

		push(channels, {
			channel: ch, freq: f.freq, dfs: !!f.radar, block_dfs: dfs || !!f.radar,
			in_plan: !length(plan) || (ch in plan),
			usable: !reason, reason: reason
		});

		if (!reason)
			push(blocks, b);
	}

	return { channels: channels, blocks: blocks, dfs: ds, band_default: bd };
};

/* ---------------------------------------------------------------------
 * survey and scan input
 * ------------------------------------------------------------------ */

/*
 * One survey entry from counters (ms): external busy = busy - tx - bss_rx
 * over the channel time, 0..1. prev: an earlier reading of the same
 * channel, for the delta. -> { ext, busy, tx, time, noise } or null.
 */
export function survey_point(cur, prev) {
	if (!cur) return null;

	const d = (k) => num(cur[k], 0) - (prev ? num(prev[k], 0) : 0);
	const t = d('time');

	if (!(t > 0)) return null;

	const busy = d('busy');
	const own = (cur.tx != null ? d('tx') : 0) + (cur.bss_rx != null ? d('bss_rx') : 0);

	return {
		ext: clamp((busy - own) * 1.0 / t, 0, 1),
		busy: clamp(busy * 1.0 / t, 0, 1),
		tx: cur.tx != null ? d('tx') : null,
		time: t,
		noise: cur.noise != null && +cur.noise != 0 ? +cur.noise : null
	};
};

/* per-frequency survey points from two survey dumps around a scan */
export function survey_delta(before, after) {
	const pb = {}, out = {};

	for (let s in before ?? [])
		pb[s.freq] = s;

	for (let s in after ?? []) {
		let prev = pb[s.freq];

		/* counters that went backwards were reset by the driver: the
		 * reading after the scan is then the scan's own dwell */
		if (prev && num(s.time, 0) < num(prev.time, 0))
			prev = null;

		const p = survey_point(s, prev);

		if (p) out[s.freq] = p;
	}

	return out;
};

/* merge several survey maps (several scans): mean ext, min noise */
export function survey_merge(maps) {
	const acc = {};

	for (let m in maps)
		for (let f, p in m) {
			acc[f] ??= { ext: 0, n: 0, noise: null };
			acc[f].ext += p.ext;
			acc[f].n++;

			if (p.noise != null && (acc[f].noise == null || p.noise < acc[f].noise))
				acc[f].noise = p.noise;
		}

	const out = {};

	for (let f, a in acc)
		out[f] = { ext: a.ext / a.n, noise: a.noise };

	return out;
};

/* ---------------------------------------------------------------------
 * scoring
 * ------------------------------------------------------------------ */

/* 1 at -50 dBm or stronger, linear down to 0 at -90 */
export function rssi_weight(dbm) {
	return clamp((num(dbm, -100) + 90) / 40.0, 0, 1);
};

/* a neighbour's span in MHz from its primary, width and centre */
function bss_span(n) {
	const w = num(n.width, 20);
	const c = num(n.center1, 0) || num(n.freq, 0);

	return [ c - w / 2.0, c + w / 2.0 ];
}

/* 1 co-channel (its primary is one of our 20 MHz pieces), 0.5 when the
 * spans overlap, else 0 */
export function overlap(n, b) {
	if (num(n.freq, 0) in b.freqs) return 1;

	const s = bss_span(n);

	return (s[0] < b.high && s[1] > b.low) ? 0.5 : 0;
};

/* the lowest noise reported in the band, the floor others are compared to */
export function noise_floor(survey) {
	let f = null;

	for (let k, p in survey)
		if (p.noise != null && (f == null || p.noise < f)) f = p.noise;

	return f;
};

/*
 * Cost of a block (lower is better):
 *   0.45 ext_busy + 0.25 neighbours + 0.15 noise + 0.10 client caps
 *   + 0.05 radar history (DFS blocks only)
 * ext_busy: mean over the 20 MHz pieces, the primary counted twice; a
 * piece without survey data takes the band mean. neighbours: sum of
 * rssi_weight * overlap, saturated as x / (x + 2). noise: dB above the
 * band floor / 20, capped at 1. caps: share of recent clients that cannot
 * use the block (0..1, given by the caller). radar: decayed radar events.
 * input: { survey: {freq: {ext, noise}}, neighbours: [{freq, width,
 * center1, signal}], floor, caps: {chan: share}, radar: {chan: weight},
 * dfs: bool }
 */
export function score(b, input) {
	const sv = input.survey ?? {};
	let known = 0, ksum = 0;

	for (let f, p in sv)
		if (band_of(f) == b.band) { known++; ksum += p.ext; }

	const mean = known ? ksum / known : 0;
	let es = 0, en = 0, ns = 0, nn = 0, unknown = 0;

	for (let f in b.freqs) {
		const p = sv[f];
		const wt = f == b.freq ? 2 : 1;

		if (p) es += wt * p.ext;
		else { es += wt * mean; unknown++; }

		en += wt;

		if (p?.noise != null) { ns += p.noise; nn++; }
	}

	const ext = es / en;
	const noise = nn ? ns / nn : null;
	const floor = input.floor;
	let nsum = 0, ncount = 0, cochan = 0;

	for (let n in input.neighbours ?? []) {
		const o = overlap(n, b);

		if (!o) continue;

		const wgt = rssi_weight(n.signal);

		nsum += wgt * o;

		if (num(n.signal, -100) > -90) {
			ncount++;
			if (o == 1) cochan++;
		}
	}

	const nterm = nsum / (nsum + 2.0);
	const zterm = (noise != null && floor != null) ? clamp((noise - floor) / 20.0, 0, 1) : 0;
	let cap = 0, radar = 0;

	for (let c in b.chans) {
		cap = max(cap, num(input.caps?.['' + c], 0));
		radar += num(input.radar?.['' + c], 0);
	}

	const dfs = input.dfs ?? false;
	const cost = W_EXT * ext + W_NEIGH * nterm + W_NOISE * zterm + W_CAP * cap + (dfs ? W_RADAR * min(1, radar) : 0);

	return {
		channel: b.primary, freq: b.freq, width: b.width, center_freq1: b.center_freq1,
		cost: cost, ext_busy: ext, neighbours: ncount, cochannel: cochan,
		noise: noise, unknown: unknown,
		terms: { ext: ext, neighbours: nterm, noise: zterm, caps: cap, radar: dfs ? radar : 0 }
	};
};

function pub(s) {
	return s ? {
		channel: s.channel, freq: s.freq, width: s.width, center_freq1: s.center_freq1,
		score: round2(s.cost), ext_busy: round2(s.ext_busy), neighbours: s.neighbours,
		cochannel: s.cochannel, noise: s.noise != null ? int(s.noise) : null
	} : null;
}

/* the plain-English reason line for a proposal */
export function reason_line(cur, best) {
	const bits = [];
	const dn = cur.neighbours - best.neighbours;
	const de = int((cur.ext_busy - best.ext_busy) * 100 + 0.5);

	if (dn > 0) push(bits, `${dn} fewer overlapping network${dn == 1 ? '' : 's'}`);
	if (de > 0) push(bits, `${de}% less outside airtime`);
	if (cur.noise != null && best.noise != null && cur.noise - best.noise >= 2)
		push(bits, `${int(cur.noise - best.noise)} dB less noise`);

	if (!length(bits))
		return `Ch ${best.channel} scores ${int((1 - best.cost / max(cur.cost, 0.0001)) * 100 + 0.5)}% better overall.`;

	const last = pop(bits);

	return `Ch ${best.channel} has ${length(bits) ? join(', ', bits) + ' and ' : ''}${last}.`;
};

/*
 * Plan one radio. input: { blocks (candidates().blocks), current: block of
 * the running channel, survey, neighbours, floor?, caps?, radar?, dfs_of:
 * {chan: true}, min_gain, stay_bonus }.
 * -> { current, best, proposed (block or null), gain, reason, forced,
 *      ranked: [ pub score ] }
 * The current channel counts stay_bonus cheaper. A move is proposed only
 * when the best block costs less than (1 - min_gain) times that, or when
 * the current channel is no longer allowed (forced). The width is the
 * running width; blocks of another width are dropped.
 */
export function plan(input) {
	const curb = input.current;
	const floor = input.floor ?? noise_floor(input.survey);
	const mg = num(input.min_gain, DEFAULTS.min_gain), sb = num(input.stay_bonus, DEFAULTS.stay_bonus);
	const sc = (b) => score(b, {
		survey: input.survey, neighbours: input.neighbours, floor: floor,
		caps: input.caps, radar: input.radar, dfs: !!input.dfs_of?.['' + b.primary]
	});
	const cur = sc(curb);
	const ranked = [];
	let allowed = false;

	for (let b in input.blocks ?? []) {
		if (b.width != curb.width) continue;

		if (b.primary == curb.primary) allowed = true;

		push(ranked, sc(b));
	}

	sort(ranked, (a, b) => a.cost - b.cost || a.channel - b.channel);

	const eff = cur.cost * (1 - sb);
	let best = null;

	for (let r in ranked)
		if (r.channel != curb.primary) { best = r; break; }

	let proposed = null, forced = false;

	if (best && !allowed) {
		forced = true;
		proposed = best;
	}
	else if (best && best.cost < (1 - mg) * eff)
		proposed = best;

	return {
		current: cur, best: best, eff: eff,
		proposed: proposed ? block_for(curb.band, proposed.channel, curb.width) : null,
		proposed_score: proposed,
		gain: proposed ? (eff > 0 ? 1 - proposed.cost / eff : 1) : 0,
		forced: forced, allowed: allowed,
		reason: proposed ? (forced ? `Ch ${curb.primary} is no longer allowed; ch ${proposed.channel} is the best allowed channel.` : reason_line(cur, proposed)) : null,
		ranked: map(slice(ranked, 0, 12), pub),
		pub_current: pub(cur), pub_proposed: pub(proposed), pub_best: pub(best)
	};
};

/*
 * Does the gain hold over the last passive samples of the current
 * channel? Each sample's ext/noise replaces the current channel's primary
 * survey point; the count of the newest consecutive samples where the
 * proposal still wins is returned.
 */
export function confirm_samples(input, pl, samples) {
	if (!pl.proposed) return 0;
	if (pl.forced) return CONFIRM_SAMPLES;

	let n = 0;
	const mg = num(input.min_gain, DEFAULTS.min_gain), sb = num(input.stay_bonus, DEFAULTS.stay_bonus);

	for (let i = length(samples) - 1; i >= 0; i--) {
		const s = samples[i];

		if (s.freq != input.current.freq || s.ext == null) break;

		const sv = { ...input.survey };

		sv[input.current.freq] = { ext: s.ext, noise: s.noise ?? sv[input.current.freq]?.noise };

		const c = score(input.current, { survey: sv, neighbours: input.neighbours, floor: input.floor ?? noise_floor(sv), caps: input.caps });

		if (pl.proposed_score.cost < (1 - mg) * c.cost * (1 - sb)) n++;
		else break;
	}

	return n;
};

/* ---------------------------------------------------------------------
 * policy
 * ------------------------------------------------------------------ */

/*
 * "asterisk -rx 'core show channels count'" -> { active, known }.
 * Busy when it reports any active channel or call. No asterisk, or one
 * that is not running, means no phone call is possible. Anything else
 * unreadable counts as busy, to be safe.
 */
export function parse_calls(text, rc) {
	if (text == null)
		return { active: false, known: true, calls: 0, why: 'no asterisk' };

	const ch = match(text, /([0-9]+) active channels?/);
	const ca = match(text, /([0-9]+) active calls?/);

	if (ch || ca) {
		const n = max(ch ? +ch[1] : 0, ca ? +ca[1] : 0);

		return { active: n > 0, known: true, calls: n };
	}

	if (match(text, /Unable to connect|No such file|not found/i))
		return { active: false, known: true, calls: 0, why: 'asterisk not running' };

	return { active: true, known: false, calls: null, why: 'unreadable' };
};

/*
 * Are the radio's clients busy? stations: [{ rx, tx }] byte deltas per
 * minute (already normalised), calls: per-station steady counts.
 * -> { busy, reason: clients_busy | possible_call | many_clients | null }
 */
export function clients_busy(sample, cfg, nightly) {
	if (!sample)
		return { busy: false, reason: null };
	if (sample.busy_sta > 0)
		return { busy: true, reason: 'clients_busy' };
	if (sample.call_sta > 0)
		return { busy: true, reason: 'possible_call' };
	if (nightly && sample.stations > num(cfg.max_stations, DEFAULTS.max_stations))
		return { busy: true, reason: 'many_clients' };

	return { busy: false, reason: null };
};

/*
 * Station activity from two readings { key: { rx, tx } } dt seconds
 * apart, scaled to one minute. steady: { key: n } is updated in place,
 * counting consecutive minutes with call-like traffic both ways.
 */
export function station_activity(prev, cur, dt, cfg, steady) {
	const bb = num(cfg.busy_bytes, DEFAULTS.busy_bytes), cb = num(cfg.call_bytes, DEFAULTS.call_bytes);
	let busy = 0, calls = 0, n = 0, maxb = 0;
	const sc = dt > 0 ? 60.0 / dt : 1;

	for (let k, s in cur) {
		n++;

		const p = prev?.[k];

		if (!p || dt <= 0) { if (steady) delete steady[k]; continue; }

		const rx = max(0, s.rx - p.rx) * sc, tx = max(0, s.tx - p.tx) * sc;

		maxb = max(maxb, rx + tx);

		if (rx + tx > bb) busy++;

		if (steady) {
			if (rx > cb && tx > cb) steady[k] = (steady[k] ?? 0) + 1;
			else delete steady[k];

			if ((steady[k] ?? 0) >= 2) calls++;
		}
	}

	if (steady)
		for (let k in keys(steady))
			if (!(k in cur)) delete steady[k];

	return { stations: n, busy_sta: busy, call_sta: calls, max_bytes: int(maxb) };
};

/* last move of any kind on a radio, and when an automatic one is allowed */
export function auto_allowed(history, radio, now) {
	let last = null;

	for (let e in history ?? [])
		if (e.radio == radio && e.type == 'move' && (e.result == 'ok' || e.result == 'rolled_back') && (last == null || e.t > last))
			last = e.t;

	const next = last != null ? last + AUTO_GAP : null;

	return { allowed: next == null || now >= next, last: last, next: next };
};

/* "HH:MM" -> minutes */
export function minutes(t) {
	const p = parse_time(t);

	return p ? p[0] * 60 + p[1] : null;
};

/* window settings -> { start, end, len, slot } in minutes since midnight;
 * the slot is the per-router start (spread over the window, leaving 30
 * minutes for retries) */
export function window_slot(cfg, seed) {
	const s = minutes(cfg.window_start) ?? 180, e = minutes(cfg.window_end) ?? 300;
	let len = (e - s + 1440) % 1440;

	if (len == 0) len = 1440;

	const room = max(1, len - 30);

	return { start: s, end: e, len: len, slot: (s + spread(seed ?? '', room)) % 1440, offset: spread(seed ?? '', room) };
};

/* minutes into the window (0..len-1) or null when outside */
export function window_pos(w, mnow) {
	const d = (mnow - w.start + 1440) % 1440;

	return d < w.len ? d : null;
};

/* radar history weight of a channel: +1 per event, decaying over 7 days */
export function radar_weight(events, ch, now) {
	let w = 0;

	for (let e in events ?? [])
		if (e.type == 'radar' && e.to?.channel == ch && now - e.t < RADAR_DECAY)
			w += 1 - (now - e.t) * 1.0 / RADAR_DECAY;

	return w;
};

/* validated settings from uci strings (or JSON), with the defaults */
export function check_settings(s) {
	const yes = (v, d) => v == null ? d : (v === true || v == '1' || v == 'true' || v == 'on');
	const out = {
		enabled: yes(s?.enabled, DEFAULTS.enabled),
		nightly: yes(s?.nightly, DEFAULTS.nightly),
		nightly_apply: yes(s?.nightly_apply, DEFAULTS.nightly_apply),
		window_start: s?.window_start ?? DEFAULTS.window_start,
		window_end: s?.window_end ?? DEFAULTS.window_end,
		remember_channel: yes(s?.remember_channel, DEFAULTS.remember_channel),
		dfs: yes(s?.dfs, DEFAULTS.dfs),
		overlap_2g: yes(s?.overlap_2g, DEFAULTS.overlap_2g),
		min_gain: num(s?.min_gain, DEFAULTS.min_gain),
		stay_bonus: num(s?.stay_bonus, DEFAULTS.stay_bonus),
		busy_bytes: num(s?.busy_bytes, DEFAULTS.busy_bytes),
		call_bytes: num(s?.call_bytes, DEFAULTS.call_bytes),
		max_stations: num(s?.max_stations, DEFAULTS.max_stations),
		min_sta_ratio: num(s?.min_sta_ratio, DEFAULTS.min_sta_ratio),
		survey_interval: num(s?.survey_interval, DEFAULTS.survey_interval)
	};

	if (!parse_time(out.window_start))
		return { error: 'window_start', message: 'window_start must be HH:MM' };
	if (!parse_time(out.window_end))
		return { error: 'window_end', message: 'window_end must be HH:MM' };
	if (out.window_start == out.window_end)
		return { error: 'window_end', message: 'the window must not be empty' };
	if (!(out.min_gain >= 0.05 && out.min_gain <= 0.9))
		return { error: 'min_gain', message: 'min_gain must be 0.05 to 0.9' };
	if (!(out.stay_bonus >= 0 && out.stay_bonus <= 0.5))
		return { error: 'stay_bonus', message: 'stay_bonus must be 0 to 0.5' };
	if (!(out.busy_bytes >= 10000))
		return { error: 'busy_bytes', message: 'busy_bytes must be at least 10000' };
	if (!(out.call_bytes >= 1000))
		return { error: 'call_bytes', message: 'call_bytes must be at least 1000' };
	if (!(out.max_stations >= 0 && out.max_stations <= 512))
		return { error: 'max_stations', message: 'max_stations must be 0 to 512' };
	if (!(out.min_sta_ratio >= 0 && out.min_sta_ratio <= 1))
		return { error: 'min_sta_ratio', message: 'min_sta_ratio must be 0 to 1' };

	out.survey_interval = clamp(int(out.survey_interval), 30, 600);

	return out;
};

/* ---------------------------------------------------------------------
 * scan results
 * ------------------------------------------------------------------ */

/*
 * One BSS from an nl80211 scan dump entry ({ bss: { frequency,
 * signal_mbm, bssid, information_elements: [{ type, data }] } }) ->
 * { freq, channel, width, center1, signal, ssid }. Width and centre come
 * from the HT (61) and VHT (192) operation elements.
 */
export function parse_bss(e) {
	const b = e?.bss ?? e;

	if (!b?.frequency) return null;

	const f = +b.frequency;
	const out = {
		freq: f, channel: freq2chan(f), width: 20, center1: f,
		signal: b.signal_mbm != null ? b.signal_mbm / 100.0 : null, ssid: null
	};
	let ht = null, vht = null;

	for (let ie in b.information_elements ?? b.beacon_ies ?? []) {
		if (ie.type == 0) out.ssid = ie.data;
		else if (ie.type == 61 && length(ie.data) >= 2) ht = ie.data;
		else if (ie.type == 192 && length(ie.data) >= 3) vht = ie.data;
	}

	if (ht) {
		const off = ord(ht, 1) & 3;

		if ((ord(ht, 1) & 4) && (off == 1 || off == 3)) {
			out.width = 40;
			out.center1 = f + (off == 1 ? 10 : -10);
		}
	}

	if (vht && ord(vht, 0) == 1 && band_of(f) == '5g') {
		const c0 = ord(vht, 1), c1 = ord(vht, 2);

		if (c1 && absf(c1 - c0) == 8) {
			out.width = 160;
			out.center1 = chan2freq(c1, '5g');
		}
		else if (c1) {
			out.width = 8080;	/* 80+80: count the primary 80 */
			out.center1 = chan2freq(c0, '5g');
		}
		else {
			out.width = 80;
			out.center1 = chan2freq(c0, '5g');
		}
	}

	if (out.width == 8080) out.width = 80;

	return out;
};
