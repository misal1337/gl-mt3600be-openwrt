# cortex-chanai: Channel AI for Cortex

Channel AI picks a quieter channel for each Wi-Fi radio and moves the radio
there. It copies the behaviour of UniFi's Channel AI from its public
documentation (plan, then summary, then Apply; a nightly run; a channel plan;
DFS gating). It uses no UniFi text, code or assets.

On a single router it chooses one channel per radio. It does nothing while a
radio is disabled.

## What it will and will not do

- It changes the channel only. It never changes the width or the transmit
  power. Every candidate has the width the radio is running now.
- It moves a radio only with a channel switch announcement (CSA) on the
  running interface: `ubus call hostapd switch_channel`, with `csa_count` 10.
  It never restarts hostapd, netifd or Wi-Fi, and never touches econet_eth or
  the PPE.
- It works out the allowed channels at runtime from the phy, so it stays
  correct on other hardware:
  - channels that are enabled in the nl80211 frequency list, with their
    regdb flags (`disabled`, `no_ir`, `radar`, `no_ht40±`, `no_80mhz`,
    `no_160mhz`);
  - DFS only when the phy reports `radar_detect_widths` for the width (from
    the nl80211 interface combinations), the regulatory domain has a DFS
    region, and the user opts in. On the G-2425G's MT7663 the driver reports
    no radar widths and the IN regdb entry is DFS-UNSET, so DFS channels are
    never used;
  - under country IN, no block above 5875 MHz, so never 160 MHz at centre 163;
  - the user's channel plan (see below).

  On the G-2425G 5 GHz radio at 80 MHz this leaves 36-48 and 149-161. At
  20 MHz, 165 is also allowed.
- 2.4 GHz uses only 1, 6 and 11 (those left on in the channel plan), which do
  not overlap. Leaving channels out only narrows that choice: a plan of 1-11
  still means 1, 6 and 11. Overlapping channels are used only when the user
  turns on `overlap_2g`, or leaves none of 1, 6 and 11 on in the plan.
- Off-channel scans need the phy to support scanning from a beaconing AP
  (`NL80211_FEATURE_AP_SCAN`). mac80211 refuses the scan otherwise
  (`EOPNOTSUPP`). On MT7663 (mt7615) without scan-offload firmware mac80211
  leaves that feature out, because the driver drops `hw_scan` only after it
  registers. openwrt-patches/0040 adds mt76 patch 105, which sets the feature
  where the driver drops `hw_scan`. Without the patch, or on any other radio
  that refuses, Channel AI reports `scan.supported: false` and stops trying:
  - no nightly scan is attempted;
  - "Optimize now" is refused with `scan_unsupported`;
  - a refusal is logged once, in RAM only, and causes no flash write.
- Scans that take the radio off its channel happen only in the nightly window
  or after "Optimize now". The rest of the time it reads the survey of the
  current channel once a minute, in-process, through the nl80211 module. It
  forks nothing per sample.
- It waits while the phone line is in use. A run or a move goes ahead only
  when `asterisk -rx 'core show channels count'` reports no active channel and
  no active call, the same check g2425g-voice uses. Even a forced request is
  refused during a call.
- It also waits while Wi-Fi clients are busy:
  - any station moved more than `busy_bytes` (default 1 MB) in the last
    minute;
  - any station has had steady two-way traffic of more than 150 KB a minute
    for two minutes, which looks like a call (a heuristic);
  - nightly runs only: more than 16 stations are associated.

  "Optimize now" and "Apply" may override the busy check with `force`.
- At most one automatic move per radio per 24 hours. A manual move also
  starts the 24 hours.
- Hysteresis:
  - the current channel's cost counts 15% lower;
  - a move is proposed only when the best channel costs less than 80% of
    that;
  - the gain must hold over the last three per-minute samples or over two
    scans.
- Every move is checked:
  - when the switch should have completed, the radio must be on the new
    channel;
  - at +60 s and again at +5 min, hostapd must be `ENABLED` on the new
    channel, at least 70% of the devices must still be connected, and the
    radio must still be sending (the survey's transmit time grows).

  If a check fails, it switches back to the previous channel by CSA and logs
  a rollback. The switch-back follows the same rules as any switch:
  - while a phone call is active it waits, for as long as the call lasts,
    retrying every 30 s (job stage `rollback_pending`, `reason`
    `call_active`, and a `move` / `deferred` history event);
  - while devices are busy or look like they are on a WiFi call, it waits
    for at most 30 minutes.
- Flash writes are rate-limited:
  - history is kept in RAM;
  - it is copied to `/etc/cortex/chanai-history.jsonl` at most once per run:
    nothing is written while a run is going on (a confirming scan, a move,
    its post-checks, or a switch-back), and the whole run goes out in one
    write when it ends;
  - every event marks the history for that write, including radar and
    outside channel changes;
  - no two flash writes happen within 600 s;
  - a move is written to `/etc/config/wireless` only with "Remember channel"
    on, and only when the radio has a fixed channel (an `auto` radio is never
    pinned);
  - that write uses libuci directly, so it triggers no Wi-Fi reload;
  - it shares the same 600 s limit as the history copy.

## Files

| Path | What |
|---|---|
| `/usr/sbin/cortex-chanai` | daemon and CLI |
| `/usr/share/ucode/cortex/chanai.uc` | pure logic: channels, allowed set, scorer, planner, policy |
| `/usr/share/ucode/cortex/chanai/engine.uc` | state machine (samples, window, run, apply, post-checks, rollback, history) |
| `/usr/share/ucode/cortex/chanai/sys.uc` | the router side: nl80211, ubus, uci |
| `/usr/share/rpcd/ucode/cortex-chanai.uc` | rpcd object `cortex.chanai` |
| `/usr/share/rpcd/acl.d/cortex-chanai.json` | ACL `cortex-chanai` |
| `/etc/config/cortex-chanai` | settings |
| `/var/run/cortex-chanai/status.json` | status, rewritten every tick (RAM) |
| `/var/run/cortex-chanai/history.json` | history, up to 7 days or 500 events (RAM) |
| `/var/run/cortex-chanai/req/` | requests from rpcd to the daemon; one older than 120 s is dropped, not run |
| `/etc/cortex/chanai-history.jsonl` | persisted history, the last 200 events; kept over sysupgrade |

The daemon runs under procd at nice 10. The tick is every 60 s, sooner while
a move is being checked. Each radio keeps the last 120 one-minute samples in
RAM.

The daemon subscribes to no hostapd object, because a subscriber makes
hostapd send a ubus notification for every probe request. Radar and
channel-switch events come in-process from an nl80211 listener instead:
- `NL80211_CMD_RADAR_DETECT` with `NL80211_RADAR_DETECTED`;
- `NL80211_CMD_CH_SWITCH_NOTIFY`.

Both arrive on the mlme multicast group and are matched to a radio by
interface name. Channel changes made outside Channel AI also show up in the
next per-minute sample.

A radio that is off still has its phy:
- its phy is found from the wireless device `path`, then `macaddr`, then
  `phy`, the way wifi-scripts match it, but read-only;
- the wiphy (frequencies, regdb flags, interface combinations with
  `radar_detect_widths`) needs no interface.

So DFS, 160 MHz and the channel list are reported for it too, at the
configured width. Nothing else runs for a radio that is off: no survey, no
scan and no switch. It rereads its settings every tick, so a settings
change does not restart it or lose the RAM samples. `enabled=0` stops it.

### Schedule helpers

The window start uses `spread()` and `parse_time()` from cortex-speedtest's
`cortex.speedtest` module, through thin wrappers in `cortex.chanai`, so the
package depends on cortex-speedtest. Channel AI keeps no crontab line:
- the resident daemon starts the nightly run itself;
- writing `/etc/crontabs/root` would be a flash write on every settings
  change.

If the cron and schedule helpers are later consolidated in cortex-update,
only the two wrappers in `chanai.uc` need to change.

## UCI: `/etc/config/cortex-chanai`

```
config settings 'settings'
	option enabled '1'            # master switch (default on)
	option nightly '1'            # nightly optimisation in the window
	option nightly_apply '1'      # nightly runs apply their plan (else only propose)
	option window_start '03:00'
	option window_end '05:00'     # may cross midnight; must differ from start
	option remember_channel '0'   # write moves to /etc/config/wireless
	option overlap_2g '0'         # 2.4 GHz: also channels other than 1, 6, 11
	# optional thresholds
	option min_gain '0.20'        # 0.05..0.9
	option stay_bonus '0.15'      # 0..0.5
	option busy_bytes '1000000'   # bytes/min per station = busy
	option call_bytes '150000'    # bytes/min each way, 2 min = possible call
	option max_stations '16'      # nightly runs wait above this
	option min_sta_ratio '0.7'    # post-check: devices that must stay

config radio 'radio1'             # section name = wireless radio name
	option enabled '0'            # leave this radio out (default: included)
```

Each router starts its nightly run at its own minute: the window start plus
`spread(MAC, window length - 30 min)`. Status reports this as `window.slot`.
If a run is deferred, it is retried every 10 minutes. If the window ends
first, the night is logged as `skipped` with the reason.

## Channel plan (wireless UCI)

The channel plan is the radio's hostapd chanlist in `/etc/config/wireless`,
as wifi-scripts reads it:
- the options are `channels` and `channel_list`, which are aliases that win
  over `chanlist`, and `chanlist`;
- items are `"36"`, `"36 40"` or `"36-48"`.

An empty or missing plan means all channels. Channel AI uses a block only
when every 20 MHz piece of it is in the plan. For example, leaving out 48 at
80 MHz drops the whole 36-48 block.

hostapd itself uses the chanlist only for `channel auto` (ACS at start-up).
`set_plan` writes `chanlist` and removes the two aliases, so only one option
is left.

## rpcd object `cortex.chanai`

All times are Unix seconds and widths are MHz. "Radio" means the wireless
radio section name, for example `radio1`. On failure every method returns
`{ ok: false, error }`; `error` is one of the codes listed in "Error codes"
below.

rpcd checks argument types strictly:
- booleans are JSON `true` or `false`;
- `busy_bytes`, `call_bytes` and `max_stations` are integers;
- `min_gain`, `stay_bonus` and `min_sta_ratio` are strings such as `"0.2"`,
  because JSON `1.0` would arrive as an integer.

### `status { radio? }`

This is the daemon's `status.json`, plus `running`. `running` is false when
the status is older than 300 s or missing; `enabled` always comes from UCI.
While the daemon is not running, or Channel AI is off, rpcd reports each
radio that is up with `state` `stopped` or `off`, with no `plan`, `job` or
`reason`. The phy readout (channels, DFS, 160 MHz) stays.

```
{
  running, updated, enabled, nightly, nightly_apply, remember_channel,
  overlap_2g, busy_bytes, max_stations,
  tz_offset: 19800,                        // router time, seconds east of UTC
  window: { start: "03:00", end: "05:00", slot: "03:41" },
  call: { active, known, t } | null,       // last phone-line check
  last_flash: t | null,
  radios: [ {
    name, band: "2g"|"5g", up, enabled_ai,
    state: "disabled" | "excluded" | "idle" | "deferred" | "scanning" |
           "confirming" | "proposed" | "applying" | "checking" | "rollback" |
           "off" | "stopped",      // set by rpcd: Channel AI off / daemon not running
    reason: null | "call_active" | "clients_busy" | "possible_call" |
            "many_clients" | "daily_limit",
    ifname, phy, channel, freq, width, center_freq1,
    htmode, uci_channel ("auto" | "36" ...), country ("IN"),
    dfs: { available, capable?, reason: null | "no_radar_detection" |
           "width_not_covered" | "dfs_region_unset" | "off" },
    dfs_region: "unset" | "fcc" | "etsi" | "jp",
    radar_widths: [ MHz... ],                 // [] on MT7663
    phy_name: "phy1",                         // also while the radio is off
    band_default: bool | null,                // 2.4 GHz: the 1/6/11 rule applies
    scan: null | { supported: true | false | null, reason: null |
                   "no_ap_scan" | "refused", detail },
    width160: { available, blocks: [ "36-64", ... ], reasons: [ ... ],
                reason: null | "band" | "regdb" |
                "no_radar_detection" | "not_verified" },
    score: 0.31 | null,                       // current channel cost, lower is better
    score_basis: "scan" | "sample",
    ext_busy: 0..1 | null, noise: dBm | null, stations: n | null,
    last_sample: t, last_scan: t,
    plan: null | {                            // a proposal waiting for Apply
      id, trigger: "manual"|"nightly", created, expires,
      current:  { channel, freq, width, center_freq1, score, ext_busy,
                  neighbours, cochannel, noise },
      proposed: { same fields },              // width is always the current width
      gain: 0..1, reason: "Ch 149 has 3 fewer overlapping networks and 22% less outside airtime.",
      forced: bool,                           // current channel no longer allowed
      confirmed_by: "samples" | "scans"
    },
    job: null | { kind: "move"|"confirm",
                  stage: "switch"|"check1"|"check2"|"rollback_pending"|"rollback",
                  trigger, from: { channel, width, freq }, to: {...}, since, next },
    last_run: null | { t, trigger, current, best, proposed, ranked: [ up to 12
                  of the current/proposed shape ], neighbours: [ { ssid, channel,
                  width, signal } ], reason, confirmed_by, scanned },
    last_request: null | { id, cmd, t, ok, error?, result? },
    channels: [ { channel, freq, dfs, block_dfs, in_plan, usable,
                  reason: null | "width" | "dfs" | "no_ir" | "plan" |
                          "country_edge" | "band_default" | "radar_ban" } ],
    plan_channels: [ 36, 40, ... ],           // the user's plan as real channels; [] = all
    samples: [ [ t, ext_busy, noise, stations ], ... ],   // the last 60 minutes
    last_move: t | null, next_auto_move: t | null
  } ]
}
```

What the `channels[].reason` codes mean:
- `width`: the radio's width has no block for this channel here, or a regdb
  flag forbids it.
- `dfs`: the block touches a DFS channel and DFS is not available.
- `no_ir`: the kernel does not allow transmitting here.
- `plan`: the user left this channel, or part of its block, out.
- `country_edge`: under IN the block would end above 5875 MHz.
- `band_default`: 2.4 GHz outside 1, 6 and 11 while that rule applies (see
  `overlap_2g`).
- `radar_ban`: radar was seen here less than 30 minutes ago.

`dfs` is the channel's own DFS flag, for the grid chip. `block_dfs` is true
when the block at the current width touches DFS.

### `history { range?: "24h"|"7d", radio?, limit?: 0..500 }`

Returns `{ range, events: [ newest first ] }`. Each event is
`{ t, radio, band, type, trigger, from?: { channel, width, freq? }, to?, result, reason?, score?, proposed_score?, plan_id? }`.

| type | result | meaning |
|---|---|---|
| `scan` | `no_change`, `proposed`, `deferred`, `skipped`, `failed`, `dismissed` | an optimisation run |
| `move` | `ok`, `rolled_back`, `failed`, `skipped`, `deferred` | a channel change by Channel AI; `deferred` is a switch-back that waits (call or busy devices) |
| `radar` | `detected` or `ok` | a radar event, or a move made by hostapd because of radar |
| `external` | `ok` | the channel changed outside Channel AI |

`trigger` is one of `nightly`, `manual`, `radar`, `rollback` or `external`.
A rollback is logged as two events:
- the `move` with result `rolled_back`, whose reason is the failed check,
  for example "2 of 5 devices stayed";
- a `move` with trigger `rollback`, from the new channel back to the old one.

### `get_settings`

```
{ enabled, nightly, nightly_apply, window_start, window_end, remember_channel,
  overlap_2g, min_gain, stay_bonus, busy_bytes, call_bytes, max_stations, min_sta_ratio,
  survey_interval,
  radios: { radio0: { enabled, band, up, dfs, width160 }, ... },
  dfs: false, dfs_locked: true,            // no opt-in offered on this firmware
  defer_on_call: true, defer_on_busy: true, // always on: show as locked info
  slot: "03:41" | null, window_minutes: 120 }
```

### `set_settings { enabled?, nightly?, nightly_apply?, window_start?, window_end?, remember_channel?, overlap_2g?, radios?: { name: bool }, min_gain?, stay_bonus?, busy_bytes?, call_bytes?, max_stations?, min_sta_ratio? }`

This stages UCI `cortex-chanai` in the caller's session. Apply it with LuCI's
Save & Apply (`ui.changes.apply`). Options you leave out keep their current
value.

It returns `{ ok: true, staged: true, session }`, or
`{ ok: false, error, fields: { option: message } }`.

### `optimize { radio, force? }`

This queues "Optimize now" and wakes the daemon. The result appears in
status within a second or two:
- `radio.state` passes through `scanning`;
- it ends at `proposed` (with `radio.plan`), or at `idle` with
  `last_run.proposed` null for "no change";
- it may stop at `confirming` for about a minute if a second scan is needed.

`radio.last_request.id` matches the returned `id`.

Before queueing, rpcd checks that:
- the radio exists, is up and is included;
- Channel AI is on and the daemon is running;
- no run or move is in progress;
- the radio can scan (`scan.supported` is not false);
- the daemon did not see an active call in the last two minutes
  (`status.call`).

rpcd forks nothing: a slow asterisk would stall every call rpcd serves. The
daemon checks the phone line itself right before any scan or switch, and a
refusal shows up as `radio.last_request.error` `call_active`. Busy clients refuse the run unless `force` is
true. Show the UI warning before calling this.

It returns `{ ok: true, queued: true, id }`.

### `apply { radio, plan_id, force? }`

This applies the proposal whose `id` is `plan_id`. The plan must not be
expired: a manual plan lasts 2 h, a nightly one that waits for the user
24 h. The radio must also still be on the channel the plan started
from. The daemon then switches, and status shows `state` as `applying`,
then `checking` until +5 min, then `idle`. The history records the result.
It is refused during a call; busy clients are allowed only with `force`.

It returns `{ ok: true, queued: true, id }`.

### `dismiss { radio, plan_id }`

"Keep current". It drops the proposal and logs `scan` / `dismissed`.

### `set_plan { radio, channels: [ int ] }`

This stages the channel plan in the caller's session:
- it deletes `channels`, `channel_list` and `chanlist`;
- unless the list is empty, it sets `chanlist`.

`[]` means all channels. Each channel must be one of the radio's channels in
`status.radios[].channels`; usable is not required, so a DFS chip may stay
"on".

It returns `{ ok: true, staged, channels: [ sorted ] }`.

Applying this through Save & Apply reloads the Wi-Fi configuration. That is
the user's action, not Channel AI's.

### `environment { radio }`

Returns `{ radio, t, neighbours: [ { ssid, channel, width, signal } ] }`,
the neighbours from the last scan (RAM only), strongest first, at most 64.

### Error codes

| code | meaning |
|---|---|
| `no_radio` | the radio is unknown |
| `disabled` | Channel AI is off |
| `not_running` | the daemon is not running |
| `radio_down` | the radio is down |
| `radio_excluded` | the radio is excluded from Channel AI |
| `busy` | a run or move is already in progress |
| `call_active` | a phone call is in progress |
| `clients_busy` | a station moved more than `busy_bytes` in the last minute |
| `possible_call` | a station's steady two-way traffic looks like a call |
| `no_plan` | there is no proposal with that id |
| `plan_expired` | the proposal has expired (manual: 2 h, nightly: 24 h) |
| `stale_plan` | the radio is no longer on the channel the plan started from |
| `csa_failed` | hostapd refused the channel switch |
| `scan_failed` | the scan failed |
| `scan_unsupported` | the radio cannot scan off-channel while it beacons (no `NL80211_FEATURE_AP_SCAN`, or the kernel refused with `EOPNOTSUPP`) |
| `width_unsupported` | the radio runs 80+80 |
| `radio_not_ready` | hostapd is not `ENABLED` |
| `dfs_target` | the target is a DFS channel (never sent) |
| `queue_failed` | the request could not be queued for the daemon |

`daily_limit` appears only in `radio.reason`, as the reason the nightly
apply is waiting.

### ACL

Grant the `cortex-chanai` ACL (in `/usr/share/rpcd/acl.d/cortex-chanai.json`)
to the page:
- read: `status`, `history`, `get_settings`, `environment`, plus UCI
  `cortex-chanai` and `wireless`;
- write: `set_settings`, `optimize`, `apply`, `dismiss`, `set_plan`, plus
  UCI `cortex-chanai` and `wireless`.

## Scoring

Costs are on a 0-1 scale, and lower is better. Each block at the radio's
width is scored as:

```
0.45 ext_busy + 0.25 n/(n+2) + 0.15 noise + 0.10 client caps + 0.05 radar (DFS blocks only)
```

- **ext_busy** is the share of channel time the radio heard busy that was not
  its own transmit or BSS receive: `busy - tx - bss_rx`. It is the mean over
  the 20 MHz pieces, with the primary counted twice. A piece without survey
  data takes the band mean. The current primary uses the latest per-minute
  sample.
- **n** is the sum, over neighbours, of `w(rssi) × overlap`:
  - `w` is 1 at -50 dBm or stronger, falling linearly to 0 at -90 dBm;
  - overlap is 1 when the neighbour's primary is one of the block's pieces,
    and 0.5 when the spans only overlap.

  Neighbour widths come from the HT and VHT operation elements in the scan.
- **noise** is the dB above the band's lowest reported noise, divided by 20
  and capped at 1.
- **client caps** is the share of recent clients that cannot use the
  channel. Nothing feeds it yet.
- **radar** counts radar events on the channel, decaying over 7 days. It
  only applies when DFS is usable.

The weights are starting values, to be tuned from box data. UniFi does not
publish its own weights.

## Tests

`tests/run.sh` runs on the build host with the OpenWrt host ucode. No router
is needed. It runs in three stages:
1. **`test.uc`**: the channel arithmetic, the allowed set (on fixture phys:
   MT7663 under IN, a DFS-capable phy, 2.4 GHz, and a phy that claims
   149-177), the scorer and planner, and the engine end to end on a fake
   router with a clock.
2. **`glue.uc`**: `sys.uc` and the rpcd plugin against stub nl80211, ubus,
   uci and uloop modules, including the exact `hostapd switch_channel`
   arguments.
3. **Daemon**: the daemon CLI runs on the same stub router.

The engine tests check:
- never DFS without radar widths;
- never a width change;
- the channel plan is honoured;
- hysteresis;
- one automatic move per 24 h;
- deferral on an active call and on busy clients;
- rollback when a post-check fails, and a switch-back that waits for a
  phone call (no channel switch until the call count is 0);
- one history write per run, after the run, and the flash write spacing;
- a radio that cannot scan (`ap_scan` false, or a scan refused with
  `EOPNOTSUPP`): no scan, no flash write, `scan_unsupported`;
- a nightly proposal lasting 24 h, a manual one 2 h;
- the 2.4 GHz 1/6/11 rule with a narrowed plan;
- the phy readout of a radio that is off.

The glue tests also check:
- the nl80211 radar and channel-switch listener, and that the daemon
  subscribes to no hostapd object;
- finding the phy of a radio that is off from its device path;
- dropping stale requests;
- that rpcd forks nothing.

## Box test (test image, one-shot trial)

The host tests cannot show what the driver does. On the box, with the owner's
`/etc/config/wireless` never written, and with a guard that reverts and ends
in `reboot -f`:
1. Run the passive sampler for 24 h. Record the CPU use of `cortex-chanai`
   and the flash writes.
2. Check that no hostapd subscriber exists:
   `ubus -v list hostapd.*` shows no subscriber.
3. Scan path on the MT7663 (phy1), on a temporary AP vif:
   - `iw phy phy1 info | grep -i 'AP scan'`, or the `ap_scan` field of the
     daemon's phy readout: it must be true with mt76 patch 105;
   - `iw dev <tmp-ap> scan ap-force` succeeds and returns BSSes;
   - "Optimize now" ends in `proposed` or `no_change`, never `scan_failed`;
   - without the patch: status shows `scan.supported: false` and no nightly
     scan or flash write happens.
4. Apply a CSA with clients attached. Force a rollback, once with a live
   asterisk call in progress: no channel switch may happen until the call
   ends.
