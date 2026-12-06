'use strict';
'require baseclass';
'require rpc';
'require cortex.data as data';

/*
 * Fibre (GPON), phone (FXS) and flow offloading status for the Cortex
 * pages, from the read-only rpcd object cortex.hw
 * (root/usr/share/rpcd/ucode/cortex-hw.uc), plus the bring-up checklists.
 * Nothing here changes the router. Licensed to the public under the Apache
 * License 2.0.
 */

const callGpon = rpc.declare({ object: 'cortex.hw', method: 'gpon', expect: { '': {} } });
const callSerial = rpc.declare({ object: 'cortex.hw', method: 'gpon_serial', expect: { 'serial': '' } });
const callFxs = rpc.declare({ object: 'cortex.hw', method: 'fxs', expect: { '': {} } });
const callOffload = rpc.declare({ object: 'cortex.hw', method: 'offload', expect: { '': {} } });
/* receive-only GPON monitor (package g2425g-gpon); absent on other builds */
const callGponStatus = rpc.declare({ object: 'cortex.gpon', method: 'status', expect: { '': {} } });

const SYNC = { locked: _('Locked'), searching: _('Searching'), 'no-signal': _('No signal'), 'not-running': _('Monitor not running') };
const dash = '—';

const NOTES = 'https://github.com/dtechterminal/g2425g-openwrt/blob/main/notes/research/';

/* state -> [ icon, chip text ] */
const STATE = {
	done: [ 'circle-check', _('Done') ],
	next: [ 'circle-dashed', _('Next') ],
	owner: [ 'lock', _('Needs the owner') ],
	fibre: [ 'clock', _('Needs a fibre line') ]
};

function quiet(p) {
	return Promise.resolve(p).then((r) => r && Object.keys(r).length ? r : null).catch(() => null);
}

return baseclass.extend({
	NOTES: NOTES,

	gpon: () => quiet(callGpon()),
	gponSerial: () => Promise.resolve(callSerial()).then((s) => s || null).catch(() => null),
	fxs: () => quiet(callFxs()),
	offload: () => quiet(callOffload()),
	gponStatus: () => quiet(callGponStatus()),

	/* cortex.gpon status -> display strings; missing or zero readings are "—" */
	gponText(st) {
		const n = (v) => v != null && v !== '' && isFinite(+v) ? +v : null;
		const rx = n(st?.rx_power_dbm);
		const cal = st?.ddm_calibrated ? '' : ` (${_('uncalibrated')})`;
		const up = st?.upstream || {};
		const sent = Object.keys(up).reduce((a, k) => a + (+up[k] || 0), 0);

		const onu = st?.onu;

		return {
			tx: !!onu,
			registered: onu?.state == 'O5',
			laser: st?.build == 'rx-only' ? _('Laser: off (receive-only build)') :
				onu ? (onu.laser ? _('Laser: on (registered with the provider)') : _('Laser: off')) :
				st?.laser ? _('Laser: %s').format(st.laser) : null,
			txpower: onu?.tx_power_uw ? `${(10 * Math.log10(onu.tx_power_uw / 1000)).toFixed(1)} dBm` : dash,
			onuId: onu?.onu_id != null ? String(onu.onu_id) : dash,
			traffic: onu ? _('OMCI %d in / %d out · data %d in / %d out').format(onu.omci?.rx || 0, onu.omci?.tx || 0, onu.data?.rx || 0, onu.data?.tx || 0) : dash,
			txdis: st?.tx_disable?.gpio21 == 'asserted' ? _('Asserted (laser held off)') : st?.tx_disable?.gpio21 == 'not-asserted' ? _('Not asserted') : dash,
			rx: rx == null || rx === 0 ? dash : `${rx.toFixed(1)} dBm${cal}`,
			los: st?.los === true ? _('No light (LOS)') : st?.los === false ? _('Light detected') : dash,
			sync: st?.sync ? `${SYNC[st.sync] || st.sync}${st.sync == 'locked' && +st.sync_seconds ? ` · ${'%t'.format(+st.sync_seconds)}` : ''}` : dash,
			onu: st?.onu_state ? `${st.onu_state}${st.mac_state ? ` · MAC ${st.mac_state}` : ''}` : dash,
			temp: n(st?.temperature_c) == null ? dash : `${n(st.temperature_c).toFixed(1)} °C${cal}`,
			volt: n(st?.voltage_v) == null ? dash : `${n(st.voltage_v).toFixed(2)} V${cal}`,
			loaded: Object.keys(st?.loaded || {}).filter((k) => st.loaded[k]).map((k) => k.toUpperCase()).join(', ') || _('None'),
			upstream: !st?.upstream ? dash : sent ? _('%d sent (should be 0)').format(sent) : _('None sent'),
			upBad: sent > 0,
			short: !st ? null : onu?.state == 'O5' ? _('Registered (O5)') :
				`${SYNC[st.sync] || st.sync || dash} · ${onu?.laser ? _('laser on') : _('laser off')}`
		};
	},

	/* items: [{ state, title, text, href }] */
	steps(items) {
		return E('ol', { 'class': 'u-steps' }, items.map((s) => E('li', { 'class': s.state }, [
			data.icon(STATE[s.state][0]),
			E('div', {}, [
				E('strong', {}, [
					s.href ? E('a', { 'href': s.href, 'target': '_blank', 'rel': 'noopener' }, [ s.title ]) : s.title,
					E('span', { 'class': `u-chip${s.state == 'done' ? '' : ' off'}` }, [ STATE[s.state][1] ])
				]),
				s.text ? E('span', {}, [ s.text ]) : ''
			])
		])));
	},

	/* st: cortex.gpon status, when the monitor package is installed */
	gponSteps(st) {
		const g = (a) => `${NOTES}gpon.md${a ? `#${a}` : ''}`;
		const plan = g('93-order-of-work-maps-onto-port_plan-m9');

		return [
			{ state: 'done', title: _('Hardware surveyed'), href: g('3-register-map'),
				text: _('The fibre MAC, PHY and optics of this board are mapped from the stock firmware.') },
			{ state: 'done', title: _('Driver base chosen'), href: g('91-recommended-path-adopt-the-gpl-sirherobrine-stack-path-a'),
				text: _('An open-source (GPL-2.0) xPON stack for this chip family.') },
			{ state: 'done', title: _('Identity and calibration data understood'), href: g('41-where-they-are-stored-ri-partition'),
				text: _('The ONT identity and the optics calibration are read from this unit\'s own flash.') },
			{ state: 'done', title: _('Optics calibration tool'), href: g('75-offline-register-image-generator-gpontoolsux3320_emupy'),
				text: _('Builds the laser driver settings from the calibration data, offline (prototype).') },
			{ state: st ? 'done' : 'next', title: _('Driver package for this firmware'), href: plan,
				text: _('Build the optics and I2C drivers for the OpenWrt kernel.') },
			{ state: 'done', title: _('Read-only optics check on a test firmware'), href: plan,
				text: _('First access to the optics chip.') },
			{ state: 'done', title: _('Laser-off check'), href: plan,
				text: _('The laser stays off until the provider\'s equipment grants a burst.') },
			{ state: 'done', title: _('Receive-only test on the fibre'), href: plan,
				text: _('Downstream sync with the provider, laser still off.') },
			{ state: 'done', title: _('Registration and Internet over fibre'), href: plan,
				text: _('Laser on, registration with the provider\'s equipment (PLOAM, OMCI), then PPPoE traffic.') },
			{ state: 'next', title: _('Fibre at boot'), href: plan,
				text: _('Bring the fibre link up automatically at boot, without a time limit on the laser.') }
		];
	},

	/* f: the cortex.hw fxs result */
	fxsSteps(f) {
		const n = (a) => `${NOTES}fxs.md#${a}`;
		const run = n('85-bring-up-stages-each-one-needs-the-owners-go-ahead-at-that-moment');
		const dtOn = !!f && Object.values(f.dt || {}).every((s) => s == 'okay');
		const fwOk = !!f && Array.isArray(f.firmware_missing) && f.firmware_missing.length === 0;
		const or = (ok, st) => ok ? 'done' : st;

		return [
			{ state: or(f?.installed, 'next'), title: _('Phone port software'), href: n('81-what-ships'),
				text: _('Drivers, the g2425g-fxs service and a test tool, off by default. Part of the next firmware.') },
			{ state: or(dtOn, f?.installed ? 'next' : 'owner'), title: _('Firmware with the phone port enabled'), href: n('84-build-an-fxs-capable-image-step-1-build-host-only'),
				text: _('A private build with the PCM, CSI and SLIC device-tree nodes switched on.') },
			{ state: or(fwOk, 'owner'), title: _('Voice chip firmware files'), href: n('83-firmware-never-committed-never-downloaded'),
				text: _('Copied from the owner\'s own backup; never downloaded or published.') },
			{ state: or(f?.modules?.drv_tapi_dxs, 'owner'), title: _('Read-only pre-check'), href: run,
				text: _('Device tree, firmware and module state; the reset line level.') },
			{ state: or(f?.modules?.drv_tapi_dxs, 'owner'), title: _('Identify test'), href: run,
				text: _('Talks to the SLIC over CSI only: no firmware, no line voltage.') },
			{ state: 'done', title: _('SLIC reset line (GPIO2)'), href: run,
				text: _('Not needed: the SLIC works with GPIO2 as it is (it reads high), so nothing drives it.') },
			{ state: or(f?.devices?.length, 'owner'), title: _('Staged start up to voice'), href: run,
				text: _('Firmware, start, BBD, calibration (puts voltage on the line), then the voice device.') },
			{ state: 'owner', title: _('Line checks and PCM slots'), href: run,
				text: _('With en75xx-test, before a phone is connected.') },
			{ state: or(f?.boot, 'owner'), title: _('Start at boot'), href: run,
				text: _('Only once every stage above works.') },
			{ state: or(f?.asterisk, 'owner'), title: _('Asterisk and SIP'), href: run,
				text: _('Installed from the same build, then the line and SIP account are configured.') }
		];
	}
});
