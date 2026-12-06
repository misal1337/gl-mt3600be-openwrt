// rpcd ucode plugin: object "cortex.setup", the parts of the Cortex setup
// wizard (view cortex/setup) that LuCI's own calls do not cover.
//
//   status   -> { done, how, reason, flavour, password_set,
//                 features: { chanai, update, speedtest, adblock, upnp, dropbear },
//                 ppe: { driver, active, next, recovered } }
//     done:         setup is finished (cortex.setup.done = 1)
//     how:          completed | skipped (set by set_done), else null
//     reason:       why /etc/uci-defaults/82_luci-cortex-setup marked an
//                   existing router as set up (password, customised, dev)
//     flavour:      dev | release on the G-2425G (/lib/g2425g/flavour.sh),
//                   null on other boards
//     password_set: root has a password (the same test as the theme's
//                   "No password set" banner: an empty shadow field)
//     features:     optional packages the wizard may offer
//     ppe:          the EN7528 packet engine (hardware NAT): driver: the
//                   econet_eth driver has the en75_ppe parameter; active:
//                   it is on for this boot; next: /etc/econet-ppe (on | off,
//                   null when absent) for the next boot; recovered: the
//                   automatic recovery log is not empty
//   set_done { state: completed | skipped } -> { ok }
//     writes and commits cortex.setup.done = 1 at once (no Save & Apply):
//     used by "Skip setup". Finishing the wizard stages the same option in
//     the caller's session with everything else instead, so a rollback
//     also undoes it.
//   set_ppe { enabled: bool } -> { ok, next } | { ok: false, error }
//     writes "on" or "off" to /etc/econet-ppe, which 05_wait_lan reads at
//     the next boot. The driver is never reloaded here: changing the PPE
//     at runtime has wedged the box, so the change waits for a reboot.
//     The file names must stay in step with /lib/preinit/05_wait_lan and
//     /usr/sbin/g2425g-ppe-watchdog.
//
// No shell command is run, and no argument becomes part of a path or a
// file's contents except through the fixed choices above.
'use strict';

import { readfile, writefile, rename, unlink, access, stat } from 'fs';
import { cursor } from 'uci';

/* the host tests point this at a fixture tree; rpcd never sets it */
const ROOT = getenv('CORTEX_SETUP_ROOT') ?? '';
const P = (p) => ROOT + p;

const PPE_PARAM = '/sys/module/econet_eth/parameters/en75_ppe';
const PPE_STATE = '/etc/econet-ppe';
const PPE_LOG = '/etc/econet-ppe-recovery.log';
const STATES = { completed: true, skipped: true };

function uci_cursor() {
	return ROOT ? cursor(P('/etc/config'), P('/tmp/.uci')) : cursor();
}

function size(p) {
	return stat(P(p))?.size ?? 0;
}

/* the rule of /lib/g2425g/flavour.sh: an SSH key in the read-only image */
function flavour() {
	if (!access(P('/lib/g2425g/flavour.sh')))
		return null;

	const k = stat(P('/rom/etc'))?.type == 'directory' ? '/rom/etc/dropbear/authorized_keys' : '/etc/dropbear/authorized_keys';

	return size(k) > 0 ? 'dev' : 'release';
}

function password_set() {
	for (let l in split(readfile(P('/etc/shadow')) ?? '', '\n')) {
		const f = split(l, ':');

		if (f[0] == 'root')
			return length(f) > 1 && f[1] != '';
	}

	return false;
}

function ppe() {
	const param = readfile(P(PPE_PARAM));
	const next = trim(readfile(P(PPE_STATE)) ?? '');

	return {
		driver: param != null,
		active: trim(param ?? '') == 'Y',
		next: (next == 'on' || next == 'off') ? next : null,
		recovered: size(PPE_LOG) > 0
	};
}

const methods = {
	status: {
		call: function() {
			const c = uci_cursor();
			const s = c.get_all('cortex', 'setup') ?? {};

			return {
				done: s.done == '1',
				how: STATES[s.how] ? s.how : null,
				reason: s.reason ?? null,
				flavour: flavour(),
				password_set: password_set(),
				features: {
					chanai: access(P('/usr/sbin/cortex-chanai'), 'x') == true,
					update: access(P('/etc/config/cortex-update')) == true,
					speedtest: access(P('/etc/config/cortex-speedtest')) == true,
					adblock: access(P('/etc/config/adblock-fast')) == true,
					upnp: access(P('/etc/config/upnpd')) == true,
					dropbear: access(P('/etc/config/dropbear')) == true
				},
				ppe: ppe()
			};
		}
	},

	set_done: {
		args: { state: 'completed' },
		call: function(req) {
			const state = req.args?.state;

			if (type(state) != 'string' || !STATES[state])
				return { ok: false, error: 'state must be completed or skipped' };

			/* writefile returns the bytes written (0 here), null on error */
			if (!access(P('/etc/config/cortex')) && writefile(P('/etc/config/cortex'), '') == null)
				return { ok: false, error: 'Could not create /etc/config/cortex.' };

			const c = uci_cursor();

			if (c.get('cortex', 'setup') != 'setup')
				c.set('cortex', 'setup', 'setup');

			c.set('cortex', 'setup', 'done', '1');
			c.set('cortex', 'setup', 'how', state);

			return c.commit('cortex') ? { ok: true } : { ok: false, error: 'Could not save the setting.' };
		}
	},

	set_ppe: {
		args: { enabled: true },
		call: function(req) {
			const on = req.args?.enabled;

			if (type(on) != 'bool' && on !== 0 && on !== 1)
				return { ok: false, error: 'enabled must be true or false' };

			if (!ppe().driver)
				return { ok: false, error: 'This firmware has no packet engine.' };

			const value = on ? 'on' : 'off';
			const tmp = P('/etc/.econet-ppe.cortex-setup');

			if (!writefile(tmp, `${value}\n`) || !rename(tmp, P(PPE_STATE))) {
				unlink(tmp);

				return { ok: false, error: 'Could not save the setting.' };
			}

			return { ok: true, next: value };
		}
	}
};

return { 'cortex.setup': methods };
