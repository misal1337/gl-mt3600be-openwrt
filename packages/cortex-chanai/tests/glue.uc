// Host-side tests of the router glue against stub modules (tests/stubs):
// cortex.chanai.sys (what it reads from nl80211 / ubus / uci and exactly
// what it sends: hostapd switch_channel, the scan, the uci commit), and the
// rpcd plugin (status, history, settings staging, request queueing,
// channel plan). Also writes $TMP/stub.json for the daemon run in run.sh.
'use strict';

import * as fs from 'fs';
import * as ai from 'cortex.chanai';
import * as sys from 'cortex.chanai.sys';
import * as stub from 'stub';
import { connect } from 'ubus';

const FX = global.FIXTURES, TMP = global.TMP, PKG = global.PKG;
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

function calls(kind, filt) {
	return filter(stub.data().log, (e) => e.kind == kind && (!filt || filt(e)));
}

const phy = json(fs.readfile(`${FX}/phy-mt7663-in.json`));
const phy2g = json(fs.readfile(`${FX}/phy-2g.json`));
const IF = 'phy1-ap0';
const PATH0 = 'platform/fake-pcie/pci0000:00/0000:01:00.0';
const PATH1 = 'platform/fake-pcie/pci0000:00/0000:02:00.0';
const SYSFS = `${TMP}/ieee80211`;

/* /sys/class/ieee80211 with phy0 and phy1 behind their PCI paths, for
 * finding the phy of a radio that is off */
for (let i, p in [ PATH0, PATH1 ]) {
	let d = `${TMP}/devices`;

	fs.mkdir(d);

	for (let part in split(p, '/')) {
		d = `${d}/${part}`;
		fs.mkdir(d);
	}

	fs.mkdir(SYSFS);
	fs.mkdir(`${SYSFS}/phy${i}`);
	fs.writefile(`${SYSFS}/phy${i}/index`, `${i}\n`);
	fs.symlink(d, `${SYSFS}/phy${i}/device`);
}

global.STUB = {
	nl: {
		/* feature_flags 256: NL80211_FEATURE_AP_SCAN (mt7603; mt7615 with
		 * the mt76 AP-scan patch) */
		wiphy: [ { wiphy: 0, wiphy_name: 'phy0', feature_flags: 256, wiphy_bands: [ { freqs: phy2g.freqs } ] },
			{ wiphy: 1, wiphy_name: 'phy1', feature_flags: 256, wiphy_bands: [ null, { freqs: phy.freqs } ], interface_combinations: phy.interface_combinations } ],
		interface: { [IF]: { ifname: IF, wiphy: 1, wiphy_freq: 5180, channel_width: 3, center_freq1: 5210, iftype: 3 } },
		reg: { reg_alpha2: 'IN', dfs_region: 0 },
		station: { [IF]: [ { mac: '00:00:5e:00:53:01', sta_info: { rx_bytes64: 1000, tx_bytes64: 2000 } } ] },
		survey: { [IF]: [
			{ survey_info: { frequency: 5180, in_use: true, time: 60000, busy: 30000, time_tx: 3000, time_rx: 20000, time_bss_rx: 2000, noise: -90 } },
			{ survey_info: { frequency: 5745, time: 120, busy: 10, noise: -95 } } ] },
		scan: { [IF]: [ { bss: { frequency: 5180, signal_mbm: -5500, information_elements: [
			{ type: 0, data: 'Neighbour-A' }, { type: 61, data: chr(36, 5, 0) }, { type: 192, data: chr(1, 42, 0) } ] } } ] }
	},
	ubus: {
		'network.wireless status': {
			radio0: { up: false, disabled: true, config: { band: '2g', channel: '1', htmode: 'HT20' }, interfaces: [] },
			radio1: { up: true, disabled: false, config: { band: '5g', channel: '36', htmode: 'VHT80' },
				interfaces: [ { ifname: IF, config: { mode: 'ap' } } ] }
		},
		[`hostapd.${IF} get_status`]: { status: 'ENABLED', phy: 'phy1', freq: 5180, channel: 36, beacon_interval: 100 }
	},
	uci: {
		wireless: {
			radio0: { '.type': 'wifi-device', band: '2g', channel: '1', htmode: 'HT20', disabled: '1', path: PATH0 },
			radio1: { '.type': 'wifi-device', band: '5g', channel: '36', htmode: 'VHT80', chanlist: [ '36' ], channels: [ '36 40 44 48', '149-161' ], path: PATH1 }
		},
		'cortex-chanai': { settings: { '.type': 'settings', enabled: '1', window_start: '03:00', window_end: '05:00' } }
	},
	uloop_ticks: 3,
	/* delivered to the daemon's nl80211 listener in run.sh: radar on 52
	 * (CAC started, not radar: ignored; then detected), a channel switch */
	nl_events: [
		{ cmd: 94, msg: { dev: IF, wiphy_freq: 5260, channel_width: 1, radar_event: 5 } },
		{ cmd: 94, msg: { dev: IF, wiphy_freq: 5260, channel_width: 1, radar_event: 0 } },
		{ cmd: 88, msg: { dev: IF, wiphy_freq: 5180, channel_width: 3 } }
	]
};

/* the daemon run in run.sh uses the same router, nightly off so the
 * result does not depend on the time the tests run at */
global.STUB.uci['cortex-chanai'].settings.nightly = '0';
fs.writefile(`${TMP}/stub.json`, sprintf('%J', global.STUB));
delete global.STUB.uci['cortex-chanai'].settings.nightly;

/* ------------------------------------------------------------------ */
section('sys');

const ubus = connect();
const env = sys.create({ ubus: ubus, run: `${TMP}/sys`, persist: `${TMP}/sys/persist.jsonl`, events: [], sysfs: SYSFS });
const radios = env.radios();
const r1 = filter(radios, (r) => r.name == 'radio1')[0];

eq(map(radios, (r) => [ r.name, r.up ]), [ [ 'radio0', false ], [ 'radio1', true ] ], 'radios: radio0 disabled, radio1 up');
eq(r1.ifnames, [ IF ], 'AP interfaces');
eq(r1.phy, 'phy1', 'phy name from hostapd get_status');
eq(filter(radios, (r) => r.name == 'radio0')[0].phy, 'phy0', 'a radio that is off: phy found from its device path');
eq(sys.phy_by_config({ path: PATH1 }, SYSFS), 'phy1', 'phy by path');
eq(sys.phy_by_config({ path: 'platform/other' }, SYSFS), null, 'unknown path: no phy');
eq(r1.plan, [ 36, 40, 44, 48, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161 ], 'plan from "channels" (alias wins over chanlist)');

const p = env.phy(r1);

eq([ p.band, p.country, p.dfs_region, p.radar_widths, p.ap_scan ], [ '5g', 'IN', 0, [], true ], 'phy: IN, DFS-UNSET, no radar widths, AP scan');
eq(length(p.freqs), length(phy.freqs), 'phy: freqs from wiphy 1 only');

/* a radio that is off still gets its phy readout (DFS, 160 MHz, channels) */
const p0 = env.phy(filter(radios, (r) => r.name == 'radio0')[0]);

eq([ p0?.name, p0?.band, length(p0?.freqs ?? []) > 0 ], [ 'phy0', '2g', true ], 'phy of a radio that is off, by name');

global.STUB.ubus['network.wireless status'].radio1.up = false;

const hs_n = length(calls('ubus', (e) => e.obj == `hostapd.${IF}`));
const r1off = filter(env.radios(), (r) => r.name == 'radio1')[0];
const p1off = env.phy(r1off);

eq([ r1off.up, r1off.phy, p1off?.name, p1off?.band, p1off?.radar_widths ], [ false, 'phy1', 'phy1', '5g', [] ], '5 GHz radio off: radar widths still read (none)');
eq(ai.dfs_state(p1off, 80, true).reason, 'no_radar_detection', 'and DFS is known to be unavailable while it is off');
eq(length(calls('ubus', (e) => e.obj == `hostapd.${IF}`)), hs_n, 'a radio that is off: hostapd is not asked');
global.STUB.ubus['network.wireless status'].radio1.up = true;

/* without NL80211_FEATURE_AP_SCAN (mt7615 without firmware offload, before
 * the mt76 patch) the phy says so */
global.STUB.nl.wiphy[1].feature_flags = 0;
eq(env.phy(r1).ap_scan, false, 'no AP_SCAN feature: ap_scan false');
global.STUB.nl.wiphy[1].feature_flags = 256;

const st = env.iface_state(r1);

eq([ st.status, st.freq, st.width, st.center_freq1 ], [ 'ENABLED', 5180, 80, 5210 ], 'iface state');
eq(st.stations, { [`${IF}/00:00:5e:00:53:01`]: { rx: 1000, tx: 2000 } }, 'stations (kept in RAM only)');

const sv = env.survey(r1);

eq(sv[0], { freq: 5180, in_use: true, time: 60000, busy: 30000, tx: 3000, rx: 20000, bss_rx: 2000, noise: -90 }, 'survey mapped');
eq(ai.round2(ai.survey_point(sv[0]).ext), 0.42, 'external busy (30000 - 3000 - 2000) / 60000');

const sc = env.scan(r1, [ 5180, 5745 ]);

ok(sc.ok, 'scan ok');
eq(sc.bss[0], { freq: 5180, channel: 36, width: 80, center1: 5210, signal: -55.0, ssid: 'Neighbour-A' }, 'scan result parsed');

const trig = calls('nl80211', (e) => e.cmd == 33)[0];

eq(trig.args, { dev: IF, scan_flags: 4, scan_ssids: [ '' ], scan_frequencies: [ 5180, 5745 ] }, 'scan: AP flag, only the asked frequencies');

/* mac80211 refuses a scan on a beaconing AP without AP_SCAN: EOPNOTSUPP */
global.STUB.nl.trigger_error = 'Operation not supported';

const sc_no = env.scan(r1, [ 5180 ]);

eq([ sc_no.ok, sc_no.unsupported, sc_no.error ], [ false, true, 'scan refused: Operation not supported' ], 'EOPNOTSUPP: scan unsupported');
global.STUB.nl.trigger_error = 'Device or resource busy';
eq(env.scan(r1, [ 5180 ]).unsupported, false, 'another refusal is a plain failure');
delete global.STUB.nl.trigger_error;

const b = ai.block_for('5g', 149, 80);
const res = env.csa(r1, ai.csa_args(r1.phy, b));

ok(res.ok, 'csa ok');

const cs = calls('ubus', (e) => e.obj == 'hostapd' && e.method == 'switch_channel');

eq(length(cs), 1, 'one hostapd switch_channel call');
eq(cs[0].args, { phy: 'phy1', frequency: 5745, center_freq1: 5775, center_freq2: 0, sec_channel: 1, oper_chwidth: 1, csa_count: 10 }, 'switch_channel args, exactly');

global.STUB.ubus_fail = { 'hostapd switch_channel': 'Not supported' };
eq(env.csa(r1, ai.csa_args(r1.phy, b)), { ok: false, error: 'Not supported' }, 'refused csa reported');
delete global.STUB.ubus_fail;

eq(length(calls('ubus', (e) => match(e.method, /restart|reload|down|up/) || match(e.obj, /^(network|service)$/) && e.method != 'status')), 0, 'never a restart / reload / ifdown call');

eq(env.remember(r1, 149), { ok: true }, 'remember: fixed channel written');
eq(calls('uci-set')[0], { kind: 'uci-set', config: 'wireless', section: 'radio1', option: 'channel', value: '149' }, 'wireless.radio1.channel = 149');
eq(length(calls('uci-commit')), 1, 'one commit (libuci, no ubus config event)');
eq(env.remember(r1, 149).skipped, 'already set', 'same channel: no write');
global.STUB.uci.wireless.radio1.channel = 'auto';
eq(env.remember(r1, 153).skipped, 'channel is auto', 'auto channel: never pinned');
eq(length(calls('uci-commit')), 1, 'still one commit');
global.STUB.uci.wireless.radio1.channel = '36';

eq(env.calls().active, false, 'no asterisk on the host: no call');

ok(env.persist_history([ { t: 1, radio: 'radio1', type: 'move' } ]), 'persist history');
eq(sys.history_read(`${TMP}/sys/persist.jsonl`), [ { t: 1, radio: 'radio1', type: 'move' } ], 'persisted JSON lines');

const tn = time();

fs.writefile(`${TMP}/sys/req/2.json`, sprintf('{"id":"b","cmd":"apply","t":%d}', tn - 1));
fs.writefile(`${TMP}/sys/req/1.json`, sprintf('{"id":"a","cmd":"optimize","t":%d}', tn - 2));
fs.writefile(`${TMP}/sys/req/0.json`, sprintf('{"id":"old","cmd":"optimize","t":%d}', tn - 300));
eq(map(env.requests(), (r) => r.id), [ 'a', 'b' ], 'requests in order; a 5 minute old one dropped');
eq(fs.lsdir(`${TMP}/sys/req`), [], 'and all consumed');

/* nl80211 radar / channel-switch events, no hostapd subscription */
const nq = [];
let woke = 0;

ok(sys.listen(nq, () => woke++), 'nl80211 listener');
eq(calls('nl-listener')[0].cmds, [ 94, 88 ], 'listens for RADAR_DETECT and CH_SWITCH_NOTIFY only');
stub.fire({ cmd: 94, msg: { dev: IF, wiphy_freq: 5260, channel_width: 1, radar_event: 5 } });
stub.fire({ cmd: 94, msg: { dev: IF, wiphy_freq: 5260, channel_width: 1, radar_event: 0 } });
stub.fire({ cmd: 88, msg: { dev: IF, wiphy_freq: 5745, channel_width: 3 } });
stub.fire({ cmd: 88, msg: { wiphy_freq: 5745 } });
eq(map(nq, (e) => [ e.type, e.ifname, e.freq, e.width ]), [ [ 'radar', IF, 5260, 20 ], [ 'csa', IF, 5745, 80 ] ],
	'radar (only NL80211_RADAR_DETECTED) and channel switch queued');
eq(woke, 1, 'radar wakes the daemon');
eq(length(calls('subscribe')), 0, 'no hostapd subscription');

/* ------------------------------------------------------------------ */
section('rpcd');

const RUN = `${TMP}/rpc`;

fs.mkdir(RUN);
global.CHANAI_RUN = RUN;
global.CHANAI_PERSIST = `${TMP}/rpc-persist.jsonl`;

const now = time();
const status = {
	updated: now, enabled: true, nightly: true, window: { start: '03:00', end: '05:00', slot: '03:41' },
	radios: [ { name: 'radio1', band: '5g', up: true, enabled_ai: true, state: 'proposed', channel: 36, width: 80,
		channels: [ { channel: 36, usable: true }, { channel: 149, usable: true }, { channel: 52, usable: false, reason: 'dfs' } ],
		plan: { id: 'radio1-1', expires: now + 3600, current: { channel: 36 }, proposed: { channel: 149 } },
		last_run: { t: now, neighbours: [ { ssid: 'Neighbour-A', channel: 36, width: 80, signal: -55 } ] } } ]
};

fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
fs.writefile(`${RUN}/history.json`, sprintf('%J', [
	{ t: now - 8 * 86400, radio: 'radio1', type: 'move', result: 'ok' },
	{ t: now - 2 * 86400, radio: 'radio1', type: 'move', result: 'ok' },
	{ t: now - 60, radio: 'radio1', type: 'scan', result: 'proposed' } ]));

const plugin = loadfile(`${PKG}/files/rpcd-cortex-chanai.uc`)()['cortex.chanai'];

function call(m, args) {
	let replied = null;
	const req = { args: { ubus_rpc_session: 'sess', ...(args ?? {}) }, reply: (v) => { replied = v; return v; } };
	const rv = plugin[m].call(req);

	return replied ?? rv;
}

const s = call('status');

eq([ s.running, s.radios[0].plan.id ], [ true, 'radio1-1' ], 'status from status.json');
eq(length(call('history', { range: '24h' }).events), 1, 'history 24h');
eq(length(call('history', { range: '7d' }).events), 2, 'history 7d');
eq(call('history', { range: '7d' }).events[0].type, 'scan', 'newest first');
eq(call('history', { range: '1y' }).ok, false, 'bad range');

const gs = call('get_settings');

eq([ gs.enabled, gs.nightly, gs.window_start, gs.remember_channel, gs.dfs, gs.defer_on_call ], [ true, true, '03:00', false, false, true ], 'get_settings defaults');
eq(sort(keys(gs.radios)), [ 'radio0', 'radio1' ], 'get_settings radios');

stub.data().log = [];

const ss = call('set_settings', { nightly: false, window_start: '02:00', window_end: '04:00', radios: { radio0: false }, min_gain: '0.3' });

eq(ss.ok, true, 'set_settings staged');

const d = calls('defer');

eq(d[0].args, { config: 'cortex-chanai', section: 'settings', values: { enabled: '1', nightly: '0', nightly_apply: '1', remember_channel: '0', window_start: '02:00', window_end: '04:00', min_gain: '0.3' }, ubus_rpc_session: 'sess' }, 'settings staged in the session');
eq([ d[1].method, d[1].args.type, d[1].args.name ], [ 'add', 'radio', 'radio0' ], 'radio section added');
eq(d[2].args.values, { enabled: '0' }, 'radio0 left out');
eq(call('set_settings', { window_start: '25:00' }).fields, { window_start: 'window_start must be HH:MM' }, 'bad window rejected');
eq(call('set_settings', { radios: { nope: true } }).ok, false, 'unknown radio rejected');

stub.data().log = [];

const q = call('optimize', { radio: 'radio1' });

ok(q.ok && q.queued, 'optimize queued');
eq(json(fs.readfile(`${RUN}/req/${q.id}.json`)).cmd, 'optimize', 'request file written');
eq(calls('event')[0].type, 'cortex.chanai.wake', 'daemon woken');
eq(call('optimize', { radio: 'radio0' }).error, 'radio_down', 'disabled radio refused');
eq(call('optimize', { radio: 'nope' }).error, 'no_radio', 'unknown radio refused');
eq(call('apply', { radio: 'radio1', plan_id: 'other' }).error, 'no_plan', 'apply needs the current plan id');
ok(call('apply', { radio: 'radio1', plan_id: 'radio1-1' }).queued, 'apply queued');
ok(call('dismiss', { radio: 'radio1', plan_id: 'radio1-1' }).queued, 'dismiss queued');

status.updated = now - 3600;
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
eq(call('optimize', { radio: 'radio1' }).error, 'not_running', 'stale status: daemon not running');

const stale = call('status');

eq([ stale.running, stale.radios[0].state, stale.radios[0].plan, stale.radios[0].channels[0].channel ], [ false, 'stopped', null, 36 ],
	'stopped daemon: neutral state, no plan, the phy readout stays');
ok(type(stale.tz_offset) == 'int', 'status carries the router time zone offset');
status.updated = now;
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));

/* rpcd forks nothing: a call the daemon saw recently refuses early */
stub.data().log = [];
status.call = { active: true, known: true, t: now - 30 };
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
eq(call('optimize', { radio: 'radio1' }).error, 'call_active', 'recent call in status: refused');
status.call.t = now - 600;
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
ok(call('optimize', { radio: 'radio1' }).queued, 'an old call reading does not block: the daemon checks again');
delete status.call;
status.radios[0].scan = { supported: false, reason: 'no_ap_scan' };
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
eq(call('optimize', { radio: 'radio1' }).error, 'scan_unsupported', 'radio that cannot scan: refused');
delete status.radios[0].scan;
fs.writefile(`${RUN}/status.json`, sprintf('%J', status));
ok(!match(fs.readfile(`${PKG}/files/rpcd-cortex-chanai.uc`), /popen\(/), 'rpcd forks nothing (no popen in the plugin)');

stub.data().log = [];
call('set_settings', { overlap_2g: true });
eq(calls('defer')[0].args.values.overlap_2g, '1', 'overlap_2g staged');
eq(call('get_settings').overlap_2g, false, 'overlap_2g default off');

stub.data().log = [];

const sp = call('set_plan', { radio: 'radio1', channels: [ 149, 36 ] });

eq(sp.channels, [ 36, 149 ], 'set_plan sorted');

const dp = calls('defer');

eq(map(dp, (x) => [ x.method, x.args.option ?? sort(keys(x.args.values ?? {}))[0] ]), [ [ 'delete', 'channels' ], [ 'delete', 'chanlist' ], [ 'set', 'chanlist' ] ], 'aliases removed, chanlist set');
eq(dp[2].args.values.chanlist, [ '36', '149' ], 'chanlist values');
eq(call('set_plan', { radio: 'radio1', channels: [ 52 ] }).ok, true, 'a known channel (52) can be listed even if unusable');
eq(call('set_plan', { radio: 'radio1', channels: [ 100 ] }).error, 'channel 100 is not available on this radio', 'unknown channel refused');

stub.data().log = [];
call('set_plan', { radio: 'radio1', channels: [] });
eq(map(calls('defer'), (x) => x.method), [ 'delete', 'delete' ], 'empty plan: options removed (all channels)');

eq(call('environment', { radio: 'radio1' }).neighbours[0].ssid, 'Neighbour-A', 'environment');

printf('%d passed, %d failed\n', passed, failed);
exit(failed ? 1 : 0);
