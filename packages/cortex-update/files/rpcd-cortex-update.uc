// rpcd ucode plugin: object "cortex.update" (firmware updates from the
// project's GitHub releases; the work is done by /usr/sbin/cortex-update).
//
//   status                  -> { installed: { release, flavour },
//                                latest: { tag, name, published, body, html_url, size } | null,
//                                compare: upgrade|current|newer|unknown|none,
//                                available, dismissed, last_check, last_attempt, error,
//                                checking, progress: { phase, percent, ... } | null,
//                                settings: { enabled, auto_install, time }, cron, auto_allowed }
//   check     { force }     -> status (starts a check in the background when
//                                the cache is older than an hour, or force)
//   download                -> { ok, started|ready } | { ok: false, error }
//   install { force_flavour }
//                           -> { ok, started } | { ok: false, error, message }
//   dismiss   { tag }       -> { ok }       "Later": no popup for this tag
//   file_check              -> { ok, error, size, sha256, version, devices, installed }
//                                for /tmp/firmware.bin (LuCI's upload path)
//   file_install { sha256, keep, mode }
//                           mode: all (keep, the default), essentials (only
//                           Tailscale, ZeroTier, SSL and Dynamic DNS) or none
//                           -> { ok, started } | { ok: false, error }
//   factory_reset { mode, keep }
//                           all | essentials (keeps what is in keep: a list of
//                           tailscale, ssl (with Dynamic DNS) and zerotier;
//                           none given: all three); restarts the router
//                           -> { ok } | { ok: false, error }
//   resume_pass             -> { ok, token }: a one-time pass, saved through
//                                the update, to be signed in again after it
//   resume { token }        -> { ok, sid }: open without a login; the pass
//                                for a new session with the same rights
//   get_settings            -> { enabled, auto_install, time, minute, hour, flavour }
//   set_settings { enabled, auto_install, time }
//                           -> { ok, staged } | { ok: false, error, fields }
//
// set_settings and dismiss stage uci "cortex-update" in the caller's
// session; set_settings is applied with LuCI's Save & Apply (the init
// script then rewrites the crontab line), dismiss is committed at once.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import { readfile, popen, access, open, mkdir, chmod, rename, unlink } from 'fs';
import { connect } from 'ubus';
import { cursor } from 'uci';
import * as up from 'cortex.update';

const ubus = connect();
const CONF = 'cortex-update';
const RUN = '/var/run/cortex-update';
const CLI = '/usr/sbin/cortex-update';

function read_json(path) {
	let v;

	try { v = json(readfile(path) ?? ''); } catch (e) { v = null; }

	return type(v) == 'object' ? v : null;
}

function cli(args) {
	const p = popen(`${CLI} ${args} 2>/dev/null`);
	const out = p ? p.read('all') : '';

	p?.close();

	let r;

	try { r = json(out); } catch (e) { r = null; }

	return type(r) == 'object' ? r : { ok: false, error: 'cortex-update did not answer' };
}

function settings(c) {
	const s = up.check_settings(c.get_all(CONF, 'settings') ?? {});

	return s.error ? up.check_settings({}) : s;
}

function progress() {
	const p = read_json(`${RUN}/progress.json`);

	if (!p) return null;

	/* a worker that died leaves its last phase behind */
	if (p.phase in [ 'downloading', 'verifying', 'installing' ] && !up.busy(RUN, 'download') && !up.busy(RUN, 'install') &&
	    time() - (p.updated ?? 0) > 30) {
		p.phase = 'failed';
		p.error ??= 'the update process stopped unexpectedly';
	}

	/* "ready" only while the verified image is still there (/tmp is
	   cleared by a reboot or by hand) */
	if (p.phase == 'ready' && !(p.file && access(p.file)))
		return null;

	return p;
}

function status() {
	const c = cursor();
	const s = settings(c);
	const i = up.installed();
	const st = read_json(`${RUN}/state.json`) ?? {};
	const r = st.release;
	const cmp = up.classify(i.release, r?.tag);
	const e = up.cron_entry({ ...s, enabled: true }, up.router_seed());

	return {
		installed: i,
		latest: r ? { tag: r.tag, name: r.name, published: r.published, body: r.body, html_url: r.html_url, size: r.asset?.size } : null,
		compare: cmp,
		/* the popup and the Update button: a newer v-tag, or any release on a dev/unknown build */
		available: cmp == 'upgrade' || cmp == 'unknown',
		dismissed: s.dismissed,
		last_check: st.last_check,
		last_attempt: st.last_attempt,
		error: st.error,
		checking: up.busy(RUN, 'check'),
		progress: progress(),
		settings: { enabled: s.enabled, auto_install: s.auto_install, time: s.time },
		cron: s.enabled ? { minute: e?.minute, hour: e?.hour } : null,
		auto_allowed: i.flavour == 'release'
	};
}

/* stage values in the session's uci delta, then optionally commit */
function stage(req, values, commit) {
	const sid = req.args?.ubus_rpc_session;
	const c = cursor();
	const calls = c.get(CONF, 'settings') != null ? [] :
		[ [ 'add', { config: CONF, type: 'settings', name: 'settings' } ] ];

	push(calls, [ 'set', { config: CONF, section: 'settings', values: values } ]);

	if (commit)
		push(calls, [ 'commit', { config: CONF } ]);

	let i = 0;

	function step(rc) {
		if (rc != null && rc != 0)
			return req.reply({ ok: false, error: `uci ${calls[i - 1][0]} failed (${rc})` });

		if (i >= length(calls))
			return req.reply({ ok: true, staged: !commit, session: sid != null });

		const c2 = calls[i++];

		return ubus.defer('uci', c2[0], sid ? { ...c2[1], ubus_rpc_session: sid } : c2[1], (rc2) => step(rc2));
	}

	return step(null);
}

/*
 * Signed in again after an update. rpcd keeps login sessions in RAM, so
 * the restart after sysupgrade ends them and the page would land on the
 * login form. Just before an install that keeps the settings, the page
 * asks for a one-time pass (resume_pass): a random 256-bit token, saved
 * with the caller's user name and rights in /etc (kept through
 * sysupgrade, mode 600). After the restart the page trades it (resume,
 * the one method open without a login) for a new session with the same
 * rights. A pass works once and only for 20 minutes; a wrong or expired
 * token gets nothing back and an expired pass is deleted. Before the restart
 * (same boot id) it is left alone: the install is still packing the settings,
 * this file among them, and stops when it goes away.
 */
const RESUME = '/etc/cortex-update/resume.json';
const RESUME_AGE = 1200;

function boot_id() {
	return trim(readfile('/proc/sys/kernel/random/boot_id') ?? '');
}

function rand_hex(n) {
	const f = open('/dev/urandom', 'r');
	const b = f?.read(n);

	f?.close();
	if (length(b ?? '') != n) return null;

	let s = '';
	for (let i = 0; i < n; i++) s += sprintf('%02x', ord(b, i));

	return s;
}

function resume_pass(req) {
	const sid = req.args?.ubus_rpc_session;

	if (!sid)
		return { ok: false, error: 'no session' };

	return ubus.defer('session', 'list', { ubus_rpc_session: sid }, (rc, s) => {
		const user = s?.data?.username;
		const token = rand_hex(32);

		if (rc != 0 || !user || type(s?.acls) != 'object' || !token)
			return req.reply({ ok: false, error: 'could not read the session' });

		mkdir('/etc/cortex-update', 0700);
		const tmp = `${RESUME}.tmp`;
		const f = open(tmp, 'w');
		if (!f || !chmod(tmp, 0600))
			return req.reply({ ok: false, error: 'could not save the pass' });
		f.write(sprintf('%J', { token, username: user, acls: s.acls, t: time(), boot: boot_id() }));
		f.close();
		rename(tmp, RESUME);

		return req.reply({ ok: true, token });
	});
}

function resume(req) {
	const token = req.args?.token;
	const p = read_json(RESUME);
	const no = { ok: false, error: 'no pass' };

	if (!p)
		return no;
	if (p.boot && p.boot == boot_id())
		return { ok: false, error: 'not restarted yet' };
	if (time() - +(p.t ?? 0) > RESUME_AGE || time() < +(p.t ?? 0)) {
		unlink(RESUME);
		return no;
	}
	if (type(token) != 'string' || !match(token, /^[0-9a-f]{64}$/) || token != p.token || !p.username)
		return no;

	/* used up before anything else, so it cannot be replayed */
	unlink(RESUME);

	const grants = [];
	for (let scope, objs in p.acls ?? {}) {
		const list = [];
		for (let obj, perms in objs)
			for (let perm in perms)
				push(list, [ obj, perm ]);
		if (length(list)) push(grants, { scope, objects: list });
	}

	return ubus.defer('session', 'create', { timeout: 3600 }, (rc, c) => {
		const nsid = c?.ubus_rpc_session;
		let i = 0;

		if (rc != 0 || !nsid)
			return req.reply({ ok: false, error: 'could not start a session' });

		function step(rc2) {
			if (rc2 != null && rc2 != 0)
				return ubus.defer('session', 'destroy', { ubus_rpc_session: nsid }, () => req.reply({ ok: false, error: 'could not set the rights' }));
			if (i < length(grants))
				return ubus.defer('session', 'grant', { ubus_rpc_session: nsid, ...grants[i++] }, (r) => step(r));

			return ubus.defer('session', 'set', { ubus_rpc_session: nsid, values: { username: p.username, token: rand_hex(16) } },
				(r) => r != 0 ? req.reply({ ok: false, error: 'could not set the session' }) : req.reply({ ok: true, sid: nsid }));
		}

		return step(null);
	});
}

const methods = {
	status: {
		call: function() {
			return status();
		}
	},

	check: {
		args: { force: false },
		call: function(req) {
			const force = req.args?.force === true || req.args?.force == 1;

			cli(`check --background${force ? ' --force' : ' --max-age 3600'}`);

			return status();
		}
	},

	download: {
		call: function() {
			return cli('download');
		}
	},

	/* stops a running download; nothing was written yet */
	cancel: {
		call: function() {
			return cli('cancel');
		}
	},

	install: {
		args: { force_flavour: false },
		call: function(req) {
			const f = req.args?.force_flavour === true || req.args?.force_flavour == 1;

			return cli(`install${f ? ' --force-flavour' : ''}`);
		}
	},

	file_check: {
		call: function() {
			return cli('file check');
		}
	},

	file_install: {
		args: { sha256: '', keep: true, mode: '' },
		call: function(req) {
			const sha = req.args?.sha256 ?? '';
			const m = req.args?.mode ?? '';
			const keep = m == 'essentials' ? 'essentials' : m == 'none' || req.args?.keep === false || req.args?.keep == 0 ? '0' : '1';

			if (!match(sha, /^[0-9a-f]{64}$/))
				return { ok: false, error: 'check the image first' };
			if (m != '' && !(m in [ 'all', 'essentials', 'none' ]))
				return { ok: false, error: 'mode must be all, essentials or none' };

			return cli(`file install --sha256 ${sha} --keep ${keep}`);
		}
	},

	factory_reset: {
		args: { mode: '', keep: [] },
		call: function(req) {
			const m = req.args?.mode ?? '', k = req.args?.keep ?? [];

			if (!(m in [ 'all', 'essentials' ]))
				return { ok: false, error: 'mode must be all or essentials' };
			if (type(k) != 'array' || length(filter(k, (x) => !(x in [ 'tailscale', 'ssl', 'zerotier' ]))))
				return { ok: false, error: 'keep takes tailscale, ssl and zerotier' };
			if (!access('/usr/libexec/neophoenix-reset', 'x'))
				return { ok: false, error: 'neophoenix-reset is missing' };

			/* detached: the answer reaches the page before the router goes down */
			system(`setsid /usr/libexec/neophoenix-reset ${m}${m == 'essentials' && length(k) ? ` ${join(',', k)}` : ''} </dev/null >/dev/null 2>&1 &`);

			return { ok: true };
		}
	},

	dismiss: {
		args: { tag: '' },
		call: function(req) {
			const tag = req.args?.tag;

			if (!up.parse_version(tag))
				return { ok: false, error: 'tag must be a release tag (vX.Y.Z)' };

			return stage(req, { dismissed: tag }, true);
		}
	},

	/* a one-time pass to be signed in again after the restart (see above) */
	resume_pass: {
		call: function(req) {
			return resume_pass(req);
		}
	},

	/* open without a login: the pass for a new session */
	resume: {
		args: { token: '' },
		call: function(req) {
			return resume(req);
		}
	},

	get_settings: {
		call: function() {
			const s = settings(cursor());
			const e = up.cron_entry({ ...s, enabled: true }, up.router_seed());

			return { enabled: s.enabled, auto_install: s.auto_install, time: s.time,
				minute: e?.minute, hour: e?.hour, flavour: up.installed().flavour };
		}
	},

	set_settings: {
		args: { enabled: false, auto_install: false, time: '' },
		call: function(req) {
			const a = req.args ?? {};
			const yes = (v) => v === true || v == 1 || v == '1';
			const v = up.check_settings({ enabled: yes(a.enabled) ? '1' : '0', auto_install: yes(a.auto_install) ? '1' : '0', time: a.time || null });

			if (v.error)
				return { ok: false, error: v.message, fields: { [v.error]: v.message } };

			/* dev builds never install by themselves */
			if (v.auto_install && up.installed().flavour != 'release')
				return { ok: false, error: 'automatic installation is only for release builds', fields: { auto_install: 'release builds only' } };

			return stage(req, { enabled: v.enabled ? '1' : '0', auto_install: v.auto_install ? '1' : '0', time: v.time }, false);
		}
	}
};

return { 'cortex.update': methods };
