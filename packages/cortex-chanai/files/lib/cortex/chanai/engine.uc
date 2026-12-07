// cortex.chanai.engine: the Channel AI state machine.
//
// One engine per daemon. Everything it does to the system goes through an
// `env` object (cortex.chanai.sys on the router, a fake in the host
// tests), so the whole flow (passive samples, nightly window, deferral,
// scan, plan, channel switch, post-checks, rollback, history, flash
// rate limit) runs on fixtures.
//
// env: now(), localtime(t), seed(), config() -> { settings, radios },
//   radios() -> [{ name, up, band, ifnames, phy, uci_channel, htmode, plan }],
//   phy(r) -> { band, name, freqs, radar_widths, dfs_region, country,
//               ap_scan } (also for a radio that is off),
//   iface_state(r) -> { status, freq, width, center_freq1, beacon_int,
//                       stations: { key: { rx, tx } } } | null,
//   survey(r) -> [{ freq, in_use, time, busy, tx, rx, bss_rx, noise }],
//   scan(r, freqs) -> { ok, error, unsupported, bss: [ parse_bss() ] },
//   tz_offset() -> seconds east of UTC (optional),
//   calls() -> parse_calls(), csa(r, args) -> { ok, error },
//   remember(r, channel) -> { ok, skipped, error },
//   persist_history(events) -> bool, events() -> [{ type, ifname, freq, t }],
//   requests() -> [{ id, cmd, radio, plan_id, force }],
//   write_status(obj), write_history(events), write_state(obj), log(msg)
//
// The engine never restarts anything: a channel only moves by the CSA the
// env's csa() sends (hostapd ubus switch_channel), and only to a block of
// the radio's running width.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as ai from 'cortex.chanai';

const ACTIVE = [ 'scanning', 'confirming', 'applying', 'checking', 'rollback' ];

export function create(env, saved) {
	const S = {
		radios: {},
		history: [],
		last_flash: saved?.last_flash ?? 0,
		dirty: false,
		pending_remember: saved?.pending_remember ?? {},
		night: saved?.night ?? { key: null, done: {}, retry: {}, pending: {} },
		requests: [],
		calls: null,
		cfg: null
	};

	let hist_changed = false;

	/* run() and apply() call each other (a nightly run applies its plan) */
	let apply_fn;

	function log(m) {
		env.log?.(m);
	}

	function R(name) {
		S.radios[name] ??= {
			name: name, state: 'idle', reason: null, samples: [], last_survey: null,
			last_sta: null, last_sta_t: 0, steady: {}, plan: null, job: null,
			last_run: null, last_request: null, phy: null, phy_t: 0, next_sample: 0,
			cur: null, info: null, scan: null, banned: {}, radar_t: 0,
			scan_refused: null
		};

		return S.radios[name];
	}

	/* every event goes to flash with the next persist() (which waits for
	 * the run to end and for FLASH_GAP); ram_only events never cause a
	 * flash write by themselves */
	function event(e, ram_only) {
		push(S.history, e);
		hist_changed = true;

		if (!ram_only)
			S.dirty = true;

		const cut = env.now() - ai.HISTORY_AGE;

		S.history = slice(filter(S.history, (x) => x.t >= cut), -ai.HISTORY_CAP);
	}

	function brief(b) {
		return b ? { channel: b.primary ?? b.channel, width: b.width, freq: b.freq } : null;
	}

	function phy_of(r, info, force) {
		const now = env.now();

		/* also at once when the radio's country changed (the regulatory
		 * rules, so DFS and 160 MHz, change with it) */
		const cc = info?.country ? uc(info.country) : null;

		if (force || !r.phy || now - r.phy_t > 900 || (cc && r.phy.country != cc && now - r.phy_t > 10)) {
			const p = env.phy(info);

			if (p) {
				r.phy = p;
				r.phy_t = now;
			}
		}

		return r.phy;
	}

	function cur_block(r, info) {
		const c = r.cur;

		if (!c?.freq) return null;

		const band = ai.band_of(c.freq);
		const w = c.width ?? ai.htmode_width(info.htmode);

		if (w == null || w == 8080) return null;

		const hint = c.center_freq1 ? (c.center_freq1 > c.freq ? 1 : (c.center_freq1 < c.freq ? -1 : 0)) : null;

		return ai.block_for(band, ai.freq2chan(c.freq), w, hint);
	}

	function cand_ctx(r, info, block) {
		const p = phy_of(r, info) ?? {};

		return {
			band: block.band, width: block.width, freqs: p.freqs ?? [],
			radar_widths: p.radar_widths ?? [], dfs_region: p.dfs_region ?? 0,
			country: p.country, plan: info.plan ?? [], dfs: S.cfg.dfs,
			overlap_2g: S.cfg.overlap_2g, banned: r.banned, now: env.now()
		};
	}

	/*
	 * Can this radio scan off-channel while it beacons? mac80211 refuses
	 * (EOPNOTSUPP) unless the phy has NL80211_FEATURE_AP_SCAN: on MT7663
	 * (mt7615) without firmware offload, mac80211 leaves it out because
	 * the driver drops hw_scan only after registering. -> { supported:
	 * true | false | null (unknown), reason: null | "no_ap_scan" (the phy
	 * says so) | "refused" (a scan was refused as unsupported), detail }
	 */
	function scan_cap(r, info) {
		if (r.scan_refused)
			return { supported: false, reason: 'refused', detail: r.scan_refused.error, t: r.scan_refused.t };

		const p = r.phy ?? (info ? phy_of(r, info) : null);

		if (p?.ap_scan === false)
			return { supported: false, reason: 'no_ap_scan', detail: null };

		return { supported: p?.ap_scan === true ? true : null, reason: null, detail: null };
	}

	/* --------------------------------------------------------------
	 * passive sampling: current channel only, nothing off-channel
	 * ----------------------------------------------------------- */

	function sample(r, info) {
		const now = env.now();
		const st = env.iface_state(info);

		r.next_sample = now + S.cfg.survey_interval;

		if (!st?.freq) return null;

		const sv = env.survey(info) ?? [];
		let cur = null;

		for (let s in sv)
			if (s.freq == st.freq) cur = s;

		const prev = (r.last_survey?.freq == st.freq && cur && ai.num(cur.time, 0) >= ai.num(r.last_survey.time, 0)) ? r.last_survey : null;
		const p = ai.survey_point(cur, prev);
		const act = ai.station_activity(r.last_sta, st.stations ?? {}, r.last_sta_t ? now - r.last_sta_t : 0, S.cfg, r.steady);

		r.last_survey = cur ? { ...cur } : null;
		r.last_sta = {};

		for (let k, v in st.stations ?? {})
			r.last_sta[k] = { rx: v.rx, tx: v.tx };

		r.last_sta_t = now;

		/* a channel change we did not make: a radar move by hostapd, or
		 * the user's own change */
		if (r.cur?.freq && st.freq != r.cur.freq && !(r.job && (st.freq == r.job.to?.freq || st.freq == r.job.from?.freq))) {
			const radar = now - r.radar_t < 600;

			event({
				t: now, radio: r.name, band: ai.band_of(st.freq), type: radar ? 'radar' : 'external',
				trigger: radar ? 'radar' : 'external',
				from: { channel: ai.freq2chan(r.cur.freq), width: r.cur.width },
				to: { channel: ai.freq2chan(st.freq), width: st.width },
				result: 'ok', reason: radar ? 'radar detected' : 'changed outside Channel AI'
			});
		}

		r.cur = {
			freq: st.freq, channel: ai.freq2chan(st.freq), width: st.width,
			center_freq1: st.center_freq1, status: st.status, beacon_int: st.beacon_int ?? 100
		};

		const smp = {
			t: now, freq: st.freq, channel: ai.freq2chan(st.freq),
			ext: p ? ai.round2(p.ext) : null, noise: p?.noise ?? (cur?.noise ? +cur.noise : null),
			tx: p?.tx, stations: act.stations, busy_sta: act.busy_sta, call_sta: act.call_sta
		};

		push(r.samples, smp);

		if (length(r.samples) > ai.SAMPLE_RING)
			r.samples = slice(r.samples, -ai.SAMPLE_RING);

		return smp;
	}

	function last_sample(r) {
		return length(r.samples) ? r.samples[length(r.samples) - 1] : null;
	}

	/* the current channel's score from the last scan and the last sample */
	function cur_score(r, info) {
		const b = cur_block(r, info);
		const s = last_sample(r);

		if (!b) return null;

		const sv = { ...(r.scan?.survey ?? {}) };

		if (s?.ext != null)
			sv[b.freq] = { ext: s.ext, noise: s.noise };

		if (!length(sv)) return null;

		return ai.score(b, { survey: sv, neighbours: r.scan?.neighbours ?? [], floor: ai.noise_floor(sv) });
	}

	/* --------------------------------------------------------------
	 * deferral
	 * ----------------------------------------------------------- */

	function call_check() {
		S.calls = env.calls() ?? { active: true, known: false };
		S.calls.t = env.now();

		return S.calls;
	}

	/* null when clear to go, else the reason */
	function blocked(r, nightly, force) {
		if (call_check().active)
			return 'call_active';

		const b = ai.clients_busy(last_sample(r), S.cfg, nightly);

		if (b.busy && !(force && !nightly))
			return b.reason;

		return null;
	}

	/* --------------------------------------------------------------
	 * optimisation run: scan, score, plan
	 * ----------------------------------------------------------- */

	function do_scan(r, info, block, cands) {
		const fs = {};

		if (block.band == '2g')
			for (let f in r.phy?.freqs ?? [])
				if (!f.disabled && ai.band_of(f.freq) == '2g') fs[f.freq] = true;

		for (let b in [ block, ...cands.blocks ])
			for (let f in b.freqs) fs[f] = true;

		const freqs = sort(map(keys(fs), (k) => +k), (a, b) => a - b);
		const before = env.survey(info) ?? [];
		const res = env.scan(info, freqs);
		const after = env.survey(info) ?? [];

		if (!res?.ok)
			return { ok: false, error: res?.error ?? 'scan failed', unsupported: !!res?.unsupported };

		return {
			ok: true, t: env.now(), freqs: freqs,
			survey: ai.survey_delta(before, after),
			neighbours: filter(res.bss ?? [], (n) => n && ai.band_of(n.freq) == block.band)
		};
	}

	function plan_input(r, info, block, cands, survey, neighbours) {
		const s = last_sample(r);
		const sv = { ...survey };
		const dfs_of = {}, radar = {};

		/* the passive sample is the better reading of the channel we are on */
		if (s?.ext != null && s.freq == block.freq)
			sv[block.freq] = { ext: s.ext, noise: s.noise ?? sv[block.freq]?.noise };

		for (let c in cands.channels) {
			if (c.block_dfs) dfs_of['' + c.channel] = true;

			const w = ai.radar_weight(S.history, c.channel, env.now());

			if (w) radar['' + c.channel] = w;
		}

		return {
			blocks: cands.blocks, current: block, survey: sv, neighbours: neighbours,
			floor: ai.noise_floor(sv), dfs_of: dfs_of, radar: radar,
			min_gain: S.cfg.min_gain, stay_bonus: S.cfg.stay_bonus
		};
	}

	function neighbours_pub(list) {
		const out = map(list, (n) => ({ ssid: n.ssid, channel: n.channel, width: n.width, signal: n.signal }));

		return slice(sort(out, (a, b) => (b.signal ?? -200) - (a.signal ?? -200)), 0, 64);
	}

	function finish_run(r, trigger, result, extra) {
		const now = env.now();

		r.state = r.plan ? 'proposed' : 'idle';
		r.job = null;

		const e = {
			t: now, radio: r.name, band: r.cur ? ai.band_of(r.cur.freq) : null, type: 'scan',
			trigger: trigger, result: result, ...(extra ?? {})
		};

		event(e);

		return e;
	}

	/*
	 * Start (or continue, for the confirming scan) an optimisation run.
	 * Returns { ok, error?, result? }.
	 */
	function run(r, info, trigger, force) {
		const now = env.now();
		const nightly = trigger == 'nightly';

		if (r.job && r.job.kind != 'confirm')
			return { ok: false, error: 'busy' };

		if (!r.cur) sample(r, info);

		const block = cur_block(r, info);

		if (!block)
			return { ok: false, error: r.cur?.width == 8080 ? 'width_unsupported' : 'radio_down' };

		if (r.cur.status && r.cur.status != 'ENABLED')
			return { ok: false, error: 'radio_not_ready' };

		/* a radio that cannot scan while it beacons: do not try (no call
		 * check, no failed run in the history, no flash write) */
		phy_of(r, info, !r.job);

		if (scan_cap(r, info).supported === false) {
			r.job = null;
			r.state = r.plan ? 'proposed' : 'idle';

			return { ok: false, error: 'scan_unsupported' };
		}

		const why = blocked(r, nightly, force);

		if (why) {
			if (r.job?.kind == 'confirm')
				r.job = null;

			if (nightly)
				r.state = 'deferred';
			else
				finish_run(r, trigger, 'deferred', { reason: why, from: brief(block) });

			r.reason = why;

			return { ok: false, error: why, deferred: true };
		}

		const cands = ai.candidates(cand_ctx(r, info, block));

		r.state = 'scanning';
		r.reason = null;

		const sc = do_scan(r, info, block, cands);

		if (!sc.ok && sc.unsupported) {
			/* remembered until the daemon restarts: logged once, in RAM */
			r.scan_refused = { t: now, error: sc.error };
			r.job = null;
			r.state = r.plan ? 'proposed' : 'idle';
			log(`${r.name}: off-channel scans are not supported while the radio beacons (${sc.error}); not trying again`);
			event({
				t: now, radio: r.name, band: block.band, type: 'scan', trigger: trigger, result: 'failed',
				reason: 'scan_unsupported', from: brief(block)
			}, true);

			return { ok: false, error: 'scan_unsupported' };
		}

		if (!sc.ok) {
			r.plan = null;
			finish_run(r, trigger, 'failed', { reason: sc.error, from: brief(block) });

			return { ok: false, error: 'scan_failed' };
		}

		const first = r.job?.kind == 'confirm' ? r.job.scan : null;

		r.scan = { t: sc.t, survey: sc.survey, neighbours: sc.neighbours };

		const input = plan_input(r, info, block, cands, sc.survey, sc.neighbours);
		let pl = ai.plan(input);
		let confirmed = false, how = null;

		if (pl.proposed) {
			if (first) {
				/* second scan: the gain must hold in both, then plan on
				 * the merged survey */
				const merged = ai.survey_merge([ first.survey, sc.survey ]);
				const p2 = ai.plan(plan_input(r, info, block, cands, merged, sc.neighbours));

				confirmed = !!p2.proposed;
				how = 'scans';

				if (confirmed) pl = p2;
			}
			else if (ai.confirm_samples(input, pl, r.samples) >= ai.CONFIRM_SAMPLES) {
				confirmed = true;
				how = 'samples';
			}
			else {
				/* not enough samples yet: one more scan in a minute */
				r.job = { kind: 'confirm', trigger: trigger, force: force, next: now + 60, scan: sc };
				r.state = 'confirming';

				return { ok: true, pending: true };
			}
		}

		r.job = null;

		r.last_run = {
			t: now, trigger: trigger, current: pl.pub_current, best: pl.pub_best,
			proposed: confirmed ? pl.pub_proposed : null, ranked: pl.ranked,
			neighbours: neighbours_pub(sc.neighbours), reason: confirmed ? pl.reason : null,
			confirmed_by: how, scanned: length(sc.freqs)
		};

		if (!confirmed) {
			r.plan = null;
			finish_run(r, trigger, 'no_change', {
				from: brief(block), score: ai.round2(pl.current.cost),
				reason: pl.proposed ? 'the gain did not hold on a second scan' : `ch ${block.primary} is still the best choice`
			});

			return { ok: true, result: 'no_change' };
		}

		/* a nightly proposal waits for a user who is asleep at 03:00: it
		 * lasts 24 h (apply still refuses it once the radio has left
		 * plan.from); a manual one 2 h */
		r.plan = {
			id: `${r.name}-${now}`, radio: r.name, trigger: trigger, created: now,
			expires: now + (nightly ? ai.NIGHT_PLAN_TTL : ai.PLAN_TTL),
			from: block, to: pl.proposed, current: pl.pub_current, proposed: pl.pub_proposed,
			gain: ai.round2(pl.gain), reason: pl.reason, forced: pl.forced, confirmed_by: how
		};

		finish_run(r, trigger, 'proposed', {
			from: brief(block), to: brief(pl.proposed), score: ai.round2(pl.current.cost),
			proposed_score: ai.round2(pl.proposed_score.cost), reason: pl.reason, plan_id: r.plan.id
		});

		if (nightly && S.cfg.nightly_apply) {
			const a = apply_fn(r, info, r.plan.id, 'nightly', false);

			return { ok: true, result: a.ok ? 'applying' : 'proposed', apply: a };
		}

		return { ok: true, result: 'proposed', plan_id: r.plan.id };
	}

	/* --------------------------------------------------------------
	 * apply: CSA, post-checks, rollback
	 * ----------------------------------------------------------- */

	function wait_s(r) {
		return int(ai.CSA_COUNT * (r.cur?.beacon_int ?? 100) * 1.024 / 1000 + 0.999) + 2;
	}

	function apply(r, info, plan_id, trigger, force) {
		const now = env.now();
		const auto = trigger == 'nightly';
		const pl = r.plan;

		if (!pl || pl.id != plan_id)
			return { ok: false, error: 'no_plan' };
		if (now > pl.expires)
			return { ok: false, error: 'plan_expired' };
		if (r.job)
			return { ok: false, error: 'busy' };
		if (!r.cur || r.cur.freq != pl.from.freq || r.cur.width != pl.from.width)
			return { ok: false, error: 'stale_plan' };
		if (pl.to.width != pl.from.width)
			return { ok: false, error: 'width_change' };	/* never: plan() keeps the width */

		if (auto) {
			const aa = ai.auto_allowed(S.history, r.name, now);

			if (!aa.allowed) {
				r.state = 'proposed';
				r.reason = 'daily_limit';
				event({ t: now, radio: r.name, band: pl.from.band, type: 'move', trigger: trigger,
					from: brief(pl.from), to: brief(pl.to), result: 'skipped', reason: 'one automatic move per day' });

				return { ok: false, error: 'daily_limit', next: aa.next };
			}
		}

		const why = blocked(r, auto, force);

		if (why) {
			r.reason = why;

			return { ok: false, error: why };
		}

		/* a DFS target needs CAC, which a CSA does not do; plan() only
		 * offers one when the phy has radar detection, and even then
		 * hostapd.uc refuses DFS switches, so never send one */
		for (let c in ai.candidates(cand_ctx(r, info, pl.from)).channels)
			if (c.channel == pl.to.primary && c.block_dfs)
				return { ok: false, error: 'dfs_target' };

		const s = last_sample(r);
		const args = ai.csa_args(info.phy, pl.to);
		const res = env.csa(info, args);

		if (!res?.ok) {
			event({ t: now, radio: r.name, band: pl.from.band, type: 'move', trigger: trigger,
				from: brief(pl.from), to: brief(pl.to), result: 'failed', reason: res?.error ?? 'channel switch refused' });

			return { ok: false, error: 'csa_failed', detail: res?.error };
		}

		log(`${r.name}: channel switch ${pl.from.primary} -> ${pl.to.primary} (${trigger})`);

		r.job = {
			kind: 'move', plan_id: pl.id, trigger: trigger, reason: pl.reason,
			from: pl.from, to: pl.to, before_sta: s?.stations ?? 0,
			tx_ok: (s?.tx ?? 0) > 0, t0: now, stage: 'switch', next: now + wait_s(r),
			tx_base: null
		};
		r.plan = null;
		r.state = 'applying';
		r.reason = null;

		return { ok: true };
	}

	apply_fn = apply;

	function survey_of(info, freq) {
		for (let s in env.survey(info) ?? [])
			if (s.freq == freq) return s;

		return null;
	}

	function move_done(r, result, reason) {
		const j = r.job, now = env.now();

		event({ t: now, radio: r.name, band: j.from.band, type: 'move', trigger: j.trigger,
			from: brief(j.from), to: brief(j.to), result: result, reason: reason ?? j.reason });
	}

	/*
	 * A post-check failed: switch back by CSA. The switch-back is a channel
	 * switch like any other, so it waits (stage rollback_pending, retried
	 * every ROLLBACK_RETRY s) while a phone call is active, for as long as
	 * the call lasts, and while devices are busy or look like they are on
	 * a WiFi call, for at most ROLLBACK_SOFT_MAX s.
	 */
	function rollback(r, info, why) {
		const j = r.job, now = env.now();
		const first = j.stage != 'rollback_pending';

		if (first) {
			j.why = why;
			j.pending_since = now;
		}

		const block = blocked(r, false, false);

		if (block && (block == 'call_active' || now - j.pending_since < ai.ROLLBACK_SOFT_MAX)) {
			if (first || j.wait_reason != block) {
				log(`${r.name}: post-check failed (${j.why}); switching back to ${j.from.primary} waits (${block})`);
				event({ t: now, radio: r.name, band: j.from.band, type: 'move', trigger: 'rollback',
					from: brief(j.to), to: brief(j.from), result: 'deferred', reason: block });
			}

			j.wait_reason = block;
			j.stage = 'rollback_pending';
			j.next = now + ai.ROLLBACK_RETRY;
			r.state = 'rollback';
			r.reason = block;

			return;
		}

		log(`${r.name}: post-check failed (${j.why}), switching back to ${j.from.primary}`);
		move_done(r, 'rolled_back', j.why);

		const res = env.csa(info, ai.csa_args(info.phy, j.from));

		j.stage = 'rollback';
		j.next = now + wait_s(r);
		r.state = 'rollback';
		r.reason = null;

		if (!res?.ok) {
			event({ t: now, radio: r.name, band: j.from.band, type: 'move', trigger: 'rollback',
				from: brief(j.to), to: brief(j.from), result: 'failed', reason: res?.error ?? 'channel switch refused' });
			r.job = null;
			r.state = 'idle';
		}
	}

	function verify(r, info) {
		const j = r.job;
		const st = env.iface_state(info);

		if (!st) return 'interface gone';
		if (st.status != 'ENABLED') return `hostapd ${st.status ?? 'down'}`;
		if (st.freq != j.to.freq) return `running on ${ai.freq2chan(st.freq)}`;

		const n = length(keys(st.stations ?? {}));
		const need = int(j.before_sta * S.cfg.min_sta_ratio + 0.999);

		if (j.before_sta > 0 && n < need) return `${n} of ${j.before_sta} devices stayed`;

		if (j.tx_ok) {
			const s = survey_of(info, j.to.freq);

			if (s && j.tx_base && s.tx != null && j.tx_base.tx != null &&
			    ai.num(s.time, 0) >= ai.num(j.tx_base.time, 0) && !(s.tx > j.tx_base.tx))
				return 'no beacons sent';
		}

		return null;
	}

	function advance(r, info) {
		const j = r.job, now = env.now();

		if (!j || now < j.next) return;

		if (j.kind == 'confirm') {
			run(r, info, j.trigger, j.force);

			return;
		}

		if (j.stage == 'switch') {
			const st = env.iface_state(info);

			if (st?.freq == j.to.freq) {
				r.cur = { ...r.cur, freq: st.freq, channel: ai.freq2chan(st.freq), width: st.width, center_freq1: st.center_freq1, status: st.status };
				j.tx_base = survey_of(info, j.to.freq);
				j.stage = 'check1';
				j.next = j.t0 + ai.CHECK_1;
				r.state = 'checking';
			}
			else if (now - j.t0 < 30)
				j.next = now + 5;
			else {
				move_done(r, 'failed', 'the channel switch did not complete');
				r.job = null;
				r.state = 'idle';
			}

			return;
		}

		if (j.stage == 'rollback_pending') {
			rollback(r, info, j.why);

			return;
		}

		if (j.stage == 'check1' || j.stage == 'check2') {
			const bad = verify(r, info);

			if (bad) {
				rollback(r, info, bad);

				return;
			}

			if (j.stage == 'check1') {
				j.stage = 'check2';
				j.next = j.t0 + ai.CHECK_2;

				return;
			}

			move_done(r, 'ok');

			if (S.cfg.remember_channel)
				S.pending_remember[r.name] = j.to.primary;

			r.job = null;
			r.state = 'idle';

			return;
		}

		if (j.stage == 'rollback') {
			const st = env.iface_state(info);
			const okb = st?.freq == j.from.freq;

			event({ t: now, radio: r.name, band: j.from.band, type: 'move', trigger: 'rollback',
				from: brief(j.to), to: brief(j.from), result: okb ? 'ok' : 'failed', reason: j.why });
			r.job = null;
			r.state = 'idle';
		}
	}

	/* --------------------------------------------------------------
	 * requests from rpcd
	 * ----------------------------------------------------------- */

	function handle(req, infos) {
		const info = infos[req.radio];
		const r = req.radio ? R(req.radio) : null;
		let res;

		if (!S.cfg.enabled)
			res = { ok: false, error: 'disabled' };
		else if (!info || !r)
			res = { ok: false, error: 'no_radio' };
		else if (!info.up)
			res = { ok: false, error: 'radio_down' };
		else if (!info.enabled_ai)
			res = { ok: false, error: 'radio_excluded' };
		else if (req.cmd == 'optimize')
			res = run(r, info, 'manual', !!req.force);
		else if (req.cmd == 'apply')
			res = apply(r, info, req.plan_id, 'manual', !!req.force);
		else if (req.cmd == 'dismiss') {
			if (r.plan && r.plan.id == req.plan_id) {
				event({ t: env.now(), radio: r.name, band: r.plan.from.band, type: 'scan', trigger: 'manual',
					from: brief(r.plan.from), to: brief(r.plan.to), result: 'dismissed', plan_id: r.plan.id });
				r.plan = null;
				r.state = r.job ? r.state : 'idle';
				res = { ok: true };
			}
			else
				res = { ok: false, error: 'no_plan' };
		}
		else
			res = { ok: false, error: 'bad_command' };

		if (r)
			r.last_request = { id: req.id, cmd: req.cmd, t: env.now(), ...res };

		return res;
	}

	/* --------------------------------------------------------------
	 * nightly window
	 * ----------------------------------------------------------- */

	function date_key(t) {
		const l = env.localtime(t);

		return sprintf('%04d-%02d-%02d', l.year, l.mon, l.mday);
	}

	function nightly(infos) {
		const now = env.now();
		const N = S.night;
		const w = ai.window_slot(S.cfg, env.seed());
		const l = env.localtime(now);
		const pos = ai.window_pos(w, l.hour * 60 + l.min);

		if (pos == null) {
			/* window over: whatever is still deferred is skipped tonight */
			for (let name, why in N.pending) {
				event({ t: now, radio: name, band: S.radios[name]?.cur ? ai.band_of(S.radios[name].cur.freq) : null,
					type: 'scan', trigger: 'nightly', result: 'skipped', reason: why });

				if (S.radios[name]?.state == 'deferred') S.radios[name].state = 'idle';
			}

			N.pending = {};

			return;
		}

		const key = date_key(now - pos * 60);

		if (N.key != key) {
			N.key = key;
			N.done = {};
			N.retry = {};
			N.pending = {};
		}

		if (!S.cfg.nightly || pos < w.offset) return;

		for (let name, info in infos) {
			const r = R(name);

			if (!info.up || !info.enabled_ai || N.done[name]) continue;
			if (r.job) return;	/* one radio at a time */
			if ((N.retry[name] ?? 0) > now) continue;

			/* a run that could not act would only disrupt: while the
			 * daily limit holds, wait (inside the window) instead of
			 * scanning */
			if (S.cfg.nightly_apply) {
				const aa = ai.auto_allowed(S.history, name, now);

				if (!aa.allowed) {
					N.retry[name] = aa.next;
					N.pending[name] = 'daily_limit';
					continue;
				}
			}

			const res = run(r, info, 'nightly', false);

			if (res.deferred) {
				N.retry[name] = now + ai.RETRY;
				N.pending[name] = res.error;
			}
			else {
				N.done[name] = true;
				delete N.pending[name];
			}

			return;
		}
	}

	/* --------------------------------------------------------------
	 * flash: remembered channel and history, one write per 10 min
	 * ----------------------------------------------------------- */

	/* a run (confirming scan, move, post-checks, switch-back) is going on */
	function run_active() {
		for (let name, r in S.radios)
			if (r.job) return true;

		return false;
	}

	/* one write when a run has ended, never two within FLASH_GAP: the
	 * history of a whole run (scan, move, checks, rollback) goes out in
	 * one write; "Remember channel" is the only other write */
	function persist(infos) {
		const now = env.now();

		if (now - S.last_flash < ai.FLASH_GAP || run_active()) return;

		for (let name, ch in S.pending_remember) {
			delete S.pending_remember[name];

			if (!infos[name]) continue;

			const res = env.remember(infos[name], ch);

			if (res?.ok) {
				S.last_flash = now;

				return;
			}

			log(`${name}: channel ${ch} not remembered (${res?.skipped ?? res?.error ?? 'error'})`);
		}

		if (S.dirty) {
			if (env.persist_history(slice(S.history, -ai.PERSIST_CAP)))
				S.last_flash = now;

			S.dirty = false;
		}
	}

	/* --------------------------------------------------------------
	 * status for rpcd (status.json)
	 * ----------------------------------------------------------- */

	function radio_status(name, info) {
		const r = R(name);
		/* a radio that is off still has its phy: the wiphy (frequencies,
		 * regdb flags, interface combinations with radar_detect_widths)
		 * needs no interface, so DFS, 160 MHz and the channel list are
		 * reported for it too, at the configured width */
		const p = info ? phy_of(r, info) : r.phy;
		let b = info?.up ? cur_block(r, info) : null;
		let chans = null, dfs = null, bd = null;

		if (!b && info && !info.up && p) {
			const band = info.band ?? p.band;

			b = { band: band, width: ai.htmode_width(info.htmode) ?? (band == '2g' ? 20 : 80) };
		}

		if (b && p) {
			const c = ai.candidates(cand_ctx(r, info, b));

			chans = c.channels;
			dfs = c.dfs;
			bd = c.band_default;
		}

		const sc = info?.up ? cur_score(r, info) : null;
		const s = last_sample(r);
		const aa = ai.auto_allowed(S.history, name, env.now());
		const pl = r.plan && r.plan.expires >= env.now() ? r.plan : null;

		return {
			name: name, band: info?.band ?? (p?.band), up: !!info?.up, enabled_ai: !!info?.enabled_ai,
			state: !info?.up ? 'disabled' : (!info.enabled_ai ? 'excluded' : (pl && r.state == 'idle' ? 'proposed' : r.state)),
			reason: r.reason, ifname: info?.ifnames?.[0], phy: info?.phy,
			channel: r.cur?.channel, freq: r.cur?.freq, center_freq1: r.cur?.center_freq1,
			/* a radio that is off: its configured width */
			width: r.cur?.width ?? (info?.up ? null : b?.width),
			htmode: info?.htmode, uci_channel: info?.uci_channel, country: p?.country,
			phy_name: p?.name,
			dfs: dfs ?? (p ? ai.dfs_state(p, r.cur?.width ?? 80, S.cfg.dfs) : null),
			band_default: bd,
			scan: info?.up ? scan_cap(r, info) : null,
			dfs_region: p ? ai.DFS_REGIONS[+(p.dfs_region ?? 0)] ?? 'unset' : null,
			radar_widths: p?.radar_widths,
			width160: p ? ai.width160_state(p) : null,
			score: sc ? ai.round2(sc.cost) : null, score_basis: r.scan ? 'scan' : 'sample',
			ext_busy: s?.ext, noise: s?.noise, stations: s?.stations,
			last_sample: s?.t, last_scan: r.scan?.t,
			plan: pl ? {
				id: pl.id, trigger: pl.trigger, created: pl.created, expires: pl.expires,
				current: pl.current, proposed: pl.proposed, gain: pl.gain, reason: pl.reason,
				forced: pl.forced, confirmed_by: pl.confirmed_by
			} : null,
			job: r.job ? { kind: r.job.kind, stage: r.job.stage, trigger: r.job.trigger,
				from: brief(r.job.from), to: brief(r.job.to), since: r.job.t0, next: r.job.next } : null,
			last_run: r.last_run, last_request: r.last_request,
			channels: chans,
			/* the plan as real channels of this radio ("149-161" -> 149 153 157 161) */
			plan_channels: chans ? filter(map(chans, (c) => c.channel), (c) => c in (info?.plan ?? [])) : (info?.plan ?? []),
			samples: map(slice(r.samples, -60), (x) => [ x.t, x.ext, x.noise, x.stations ]),
			last_move: aa.last, next_auto_move: aa.next
		};
	}

	function status(infos) {
		const w = ai.window_slot(S.cfg, env.seed());
		const out = [];

		for (let name, info in infos)
			push(out, radio_status(name, info));

		return {
			updated: env.now(), enabled: S.cfg.enabled, nightly: S.cfg.nightly,
			nightly_apply: S.cfg.nightly_apply, remember_channel: S.cfg.remember_channel,
			overlap_2g: S.cfg.overlap_2g, busy_bytes: S.cfg.busy_bytes, max_stations: S.cfg.max_stations,
			/* seconds east of UTC: the UI shows times in router time, like the window */
			tz_offset: env.tz_offset?.() ?? null,
			window: { start: S.cfg.window_start, end: S.cfg.window_end,
				slot: sprintf('%02d:%02d', int(w.slot / 60), w.slot % 60) },
			call: S.calls ? { active: S.calls.active, known: S.calls.known, t: S.calls.t } : null,
			last_flash: S.last_flash || null,
			radios: out
		};
	}

	/* --------------------------------------------------------------
	 * tick
	 * ----------------------------------------------------------- */

	function load_cfg() {
		const c = env.config() ?? {};
		let s = ai.check_settings(c.settings ?? {});

		if (s.error) {
			log(`bad settings (${s.message}), using the defaults`);
			s = ai.check_settings({});
		}

		S.cfg = s;
		S.radio_cfg = c.radios ?? {};
	}

	function infos_now() {
		const out = {};

		for (let ri in env.radios() ?? []) {
			ri.enabled_ai = S.radio_cfg[ri.name]?.enabled != '0' && S.radio_cfg[ri.name]?.enabled !== false;
			out[ri.name] = ri;
		}

		return out;
	}

	function dump() {
		return { last_flash: S.last_flash, pending_remember: S.pending_remember, night: S.night };
	}

	function tick() {
		const now = env.now();

		hist_changed = false;
		load_cfg();

		const infos = infos_now();

		for (let e in env.events() ?? []) {
			for (let name, info in infos) {
				if (!(e.ifname in (info.ifnames ?? []))) continue;

				const r = R(name);

				if (e.type == 'radar') {
					r.radar_t = e.t ?? now;

					const ch = ai.freq2chan(e.freq);

					if (ch) r.banned['' + ch] = now + ai.RADAR_BAN;

					event({ t: now, radio: name, band: ai.band_of(e.freq), type: 'radar', trigger: 'radar',
						to: { channel: ch, width: e.width }, result: 'detected', reason: 'radar detected' });
				}
			}
		}

		for (let name, info in infos) {
			const r = R(name);

			r.info = info;

			if (!S.cfg.enabled || !info.up || !info.enabled_ai) {
				if (r.job) {
					if (r.job.kind == 'move')
						move_done(r, 'failed', info.up ? 'Channel AI turned off' : 'radio went down');
					r.job = null;
				}

				r.state = !info.up ? 'disabled' : 'idle';
				r.plan = info.up ? r.plan : null;
				r.cur = info.up ? r.cur : null;
				r.last_survey = info.up ? r.last_survey : null;
				continue;
			}

			/* the radio is up and in scope again: drop the state left by the skip above */
			if (r.state == 'disabled') r.state = 'idle';

			if (r.plan && now > r.plan.expires) {
				r.plan = null;

				if (r.state == 'proposed') r.state = 'idle';
			}

			if (now >= r.next_sample) sample(r, info);
			if (r.job) advance(r, info);
		}

		for (let req in env.requests() ?? [])
			handle(req, infos);

		if (S.cfg.enabled)
			nightly(infos);

		persist(infos);

		env.write_status?.(status(infos));

		if (hist_changed)
			env.write_history?.(S.history);

		env.write_state?.(dump());

		/* next wake */
		let next = now + 60;

		for (let name, r in S.radios) {
			if (!infos[name]?.up) continue;
			if (r.next_sample && r.next_sample < next) next = r.next_sample;
			if (r.job?.next && r.job.next < next) next = r.job.next;
		}

		return max(1, next - now);
	}

	return {
		tick: tick,
		dump: dump,
		state: S,
		load_history: function(list) {
			S.history = slice(filter(list ?? [], (e) => type(e) == 'object' && e.t), -ai.HISTORY_CAP);
		},
		/* for tests: run a request immediately */
		request: function(req) {
			load_cfg();

			return handle(req, infos_now());
		}
	};
};
