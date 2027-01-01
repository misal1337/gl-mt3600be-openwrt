#!/bin/sh
# One network saved for all its bands: the repeater's rpcd methods on settings
# of their own (sh tests/bands.sh, on a router or the test VM). Nothing real is
# touched: the folder, the commands and the pick file are replaced.
cd "$(dirname "$0")" || exit 1
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir "$W/c" "$W/d"
for b in 2 5 6; do printf "config wifi-device 'radio%s'\n\toption band '%sg'\n\n" $b $b; done > "$W/c/wireless"
printf "config travelmate 'global'\n" > "$W/c/travelmate"; : > "$W/c/network"
sed "s|cursor()|cursor('$W/c', '$W/d')|g; s|^const PICK = .*|const PICK = '$W/pick';|; s|^function bg(cmd) {|function bg(cmd) { return;|" ../files/rpcd-cortex-repeater.uc > "$W/r.uc"
cat > "$W/t.uc" <<X
import { readfile } from 'fs';
import { cursor } from 'uci';
const o = loadfile('$W/r.uc')()['cortex.repeater'];
let bad = 0;
const call = (m, a) => o[m].call({ args: a });
const is = (name, got, want) => { const g = sprintf('%J', got), w = sprintf('%J', want); if (g == w) print('ok   ', name, '\n'); else { bad = 1; print('FAIL ', name, ': ', g, ' not ', w, '\n'); } };
const secs = () => { const c = cursor('$W/c', '$W/d'), l = []; c.load('wireless'); c.foreach('wireless', 'wifi-iface', (s) => { push(l, s['.name'] + ':' + s.encryption + ':' + (s.key ?? '')); }); return l; };
const ups = () => { const c = cursor('$W/c', '$W/d'), l = []; c.load('travelmate'); c.foreach('travelmate', 'uplink', (s) => { push(l, s.device + ':' + s.ssid + ':' + (s.cortex_prio ?? '') + ':' + (s.macaddr ?? '')); }); return l; };
const page = () => map(call('status').uplinks, (u) => [ u.id, u.radio, u.active, u.prio, length(u.bands ?? []) ]);
const pick = () => trim(readfile('$W/pick') ?? '');
const all = [ { radio: 'radio6', encryption: 'sae' }, { radio: 'radio5', encryption: 'sae-mixed' }, { radio: 'radio2', encryption: 'psk2' } ];
const add = (ssid, more) => call('add', { radio: 'radio5', ssid, encryption: 'psk2', key: 'password1', ...(more ?? {}) });

is('one band, as before', add('Hotel'), { ok: true, id: 'trm_uplink1' });
is('the same again is refused', add('Hotel').ok, false);
call('priority', { id: 'trm_uplink1', prio: 2 });
is('all bands', add('Hotel', { bands: all, macaddr: '02:00:00:00:00:0A' }), { ok: true, id: 'trm_uplink1' });
is('a section a band, own security', sort(secs()), [ 'trm_uplink1_2g:psk2:password1', 'trm_uplink1_5g:sae-mixed:password1', 'trm_uplink1_6g:sae:password1' ]);
is('the priority stays', sort(ups()), [ 'radio2:Hotel:2:02:00:00:00:00:0a', 'radio5:Hotel:2:02:00:00:00:00:0a', 'radio6:Hotel:2:02:00:00:00:00:0a' ]);
is('one row on the page', page(), [ [ 'trm_uplink1', 'radio6', false, 2, 3 ] ]);
is('it goes first', pick(), 'trm_uplink1');
is('a second network', add('Cafe'), { ok: true, id: 'trm_uplink2' });
is('priority 2 for it: swapped', [ call('priority', { id: 'trm_uplink2', prio: 2 }).ok, sort(map(page(), (p) => [ p[0], p[3] ]), (a, b) => a[0] > b[0] ? 1 : -1) ], [ true, [ [ 'trm_uplink1', 0 ], [ 'trm_uplink2', 2 ] ] ]);
is('a new password for every band', [ call('update', { id: 'trm_uplink1', key: 'password2', macaddr: '' }).ok, length(filter(secs(), (s) => index(s, 'password2') > 0)), length(filter(ups(), (s) => index(s, '0a') > 0)) ], [ true, 3, 0 ]);
let c = cursor('$W/c', '$W/d'); c.load('wireless'); c.set('wireless', 'trm_uplink1_5g', 'disabled', '0'); c.commit('wireless');
is('the page shows the band in use', filter(page(), (p) => p[0] == 'trm_uplink1')[0], [ 'trm_uplink1', 'radio5', true, 0, 3 ]);
is('switch to the other one', [ call('prefer', { id: 'trm_uplink2' }).ok, pick(), filter(page(), (p) => p[2]) ], [ true, 'trm_uplink2', [] ]);
is('and back', [ call('prefer', { id: 'trm_uplink1' }).ok, pick() ], [ true, 'trm_uplink1' ]);
is('6 GHz with WPA2 is refused', add('X', { bands: [ { radio: 'radio6', encryption: 'psk2' }, all[1] ] }).ok, false);
is('a band twice is refused', add('X', { bands: [ all[1], all[1] ] }).ok, false);
is('a bad radio is refused', add('X', { bands: [ all[1], { radio: 'global', encryption: 'sae' } ] }).ok, false);
is('a short password is refused', add('X', { bands: all, key: 'short' }).ok, false);
is('forget: every band', [ call('remove', { id: 'trm_uplink1' }).ok, secs(), length(ups()) ], [ true, [ 'trm_uplink2:psk2:password1' ], 1 ]);
is('and it is not tried first any more', pick(), '');
is('one band of it is no network of its own', call('remove', { id: 'trm_uplink2_5g' }).ok, false);
exit(bad);
X
ucode "$W/t.uc"
