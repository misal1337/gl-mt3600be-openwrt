// Host test for the rpcd plugin cortex.setup
// (root/usr/share/rpcd/ucode/cortex-setup.uc) on a fixture tree.
// Run with tests/setup/run.sh, which sets CORTEX_SETUP_ROOT to a fresh
// temporary directory and passes the plugin path as ARGV[0].
'use strict';

import { writefile, readfile, mkdir, unlink } from 'fs';

const R = getenv('CORTEX_SETUP_ROOT');
const plugin = loadfile(ARGV[0])()['cortex.setup'];
let failed = 0, passed = 0;

function check(cond, what) {
	if (cond) {
		passed++;
	}
	else {
		failed++;
		warn(sprintf('FAIL %s\n', what));
	}
}

function put(p, data) {
	let d = '';

	for (let part in slice(split(p, '/'), 1, -1)) {
		d += `/${part}`;
		mkdir(R + d);
	}

	writefile(R + p, data);
}

const call = (m, args) => plugin[m].call({ args: args ?? {} });
const state = () => json(readfile(`${R}/etc/config/state.json`) ?? '{}');

/* a fresh release router: no password, no key, PPE driver loaded */
put('/etc/shadow', 'root::19000:0:99999:7:::\ndaemon:*:0:0:99999:7:::\n');
put('/lib/g2425g/flavour.sh', '# fixture\n');
put('/rom/etc/dropbear/authorized_keys', '');
put('/sys/module/econet_eth/parameters/en75_ppe', 'Y\n');
put('/etc/config/cortex-update', '');
put('/etc/config/dropbear', '');

let s = call('status');
check(s.done === false && s.how === null, 'fresh router is not done');
check(s.flavour == 'release', `release flavour (got ${s.flavour})`);
check(s.password_set === false, 'empty root password detected');
check(s.features.update === true && s.features.speedtest === false && s.features.chanai === false, 'features from installed configs');
check(s.features.dropbear === true && s.features.adblock === false, 'dropbear yes, adblock no');
check(s.ppe.driver === true && s.ppe.active === true && s.ppe.next === null && s.ppe.recovered === false, 'ppe state');

/* dev flavour: a key in the read-only image */
put('/rom/etc/dropbear/authorized_keys', 'ssh-ed25519 AAAA test\n');
check(call('status').flavour == 'dev', 'dev flavour from /rom key');
put('/rom/etc/dropbear/authorized_keys', '');

/* password set */
put('/etc/shadow', 'root:$5$abc$def:19000:0:99999:7:::\n');
check(call('status').password_set === true, 'hashed root password detected');

/* set_done: refuses unknown states, writes the marker */
check(call('set_done', { state: 'bogus' }).ok === false, 'set_done refuses an unknown state');
check(call('set_done', { state: 7 }).ok === false, 'set_done refuses a non-string');
check(call('set_done', { state: 'skipped' }).ok === true, 'set_done skipped');
let u = state();
check(u.cortex?.setup?.['.type'] == 'setup' && u.cortex.setup.done == '1' && u.cortex.setup.how == 'skipped', 'marker written');
s = call('status');
check(s.done === true && s.how == 'skipped', 'status reports done/skipped');
check(call('set_done', { state: 'completed' }).ok === true && call('status').how == 'completed', 'set_done completed');

/* set_ppe: only on/off, only with the driver, only the fixed file */
check(call('set_ppe', { enabled: 'on; reboot' }).ok === false, 'set_ppe refuses a string');
check(call('set_ppe', { enabled: false }).next == 'off', 'set_ppe off');
check(trim(readfile(`${R}/etc/econet-ppe`)) == 'off', 'econet-ppe says off');
check(call('status').ppe.next == 'off', 'status reports next boot off');
check(call('set_ppe', { enabled: true }).next == 'on', 'set_ppe on');
check(trim(readfile(`${R}/etc/econet-ppe`)) == 'on', 'econet-ppe says on');
check(readfile(`${R}/etc/.econet-ppe.cortex-setup`) == null, 'no temporary file left');
put('/etc/econet-ppe-recovery.log', 'boot: PPE disabled\n');
check(call('status').ppe.recovered === true, 'recovery log noticed');
unlink(`${R}/sys/module/econet_eth/parameters/en75_ppe`);
check(call('set_ppe', { enabled: true }).ok === false, 'set_ppe refused without the driver');
check(call('status').ppe.driver === false, 'no driver reported');

/* another board: no flavour */
unlink(`${R}/lib/g2425g/flavour.sh`);
check(call('status').flavour === null, 'no flavour off the G-2425G');

printf('cortex.setup plugin: %d passed, %d failed\n', passed, failed);
exit(failed ? 1 : 0);
