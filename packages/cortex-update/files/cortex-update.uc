#!/usr/bin/ucode -S
// cortex-update: firmware updates from the project's GitHub releases.
//
//   cortex-update check [--force] [--max-age S] [--background]
//       ask GitHub for the latest release (cached: ETag, at most one
//       request a minute even with --force, and none while rate-limited)
//       and write /var/run/cortex-update/state.json
//   cortex-update download [--wait]
//       fetch the latest release's sysupgrade image into the run dir
//       (/var/run is in /tmp), check its SHA-256 against SHA256SUMS and run
//       sysupgrade -T; progress in /var/run/cortex-update/progress.json
//       (in the background unless --wait)
//   cortex-update install [--force-flavour] [--wait]
//       check the downloaded image again and start sysupgrade (settings
//       kept) detached; refused on a dev build without --force-flavour.
//       The checks run in the background unless --wait; the phases
//       (verifying, installing, failed) go to progress.json
//   cortex-update file check
//       an image uploaded by hand (/tmp/firmware.bin, where LuCI's own
//       upload puts it, so every page installs the same file): size,
//       SHA-256, firmware metadata, board check and sysupgrade -T
//   cortex-update file install --sha256 H [--keep 1|essentials|0] [--wait]
//       check that file again (the same SHA-256 as when it was checked)
//       and start sysupgrade: --keep 1 (default) keeps all settings,
//       essentials only the Tailscale, ZeroTier and the SSL certificates
//       (neophoenix-essentials), 0 none (the saved Tailscale copy in the
//       "log" partition is erased too); progress as for install (tag "file")
//   cortex-update auto         the daily cron run: check, and install
//                              only when auto_install allows it
//   cortex-update cron         write the crontab entry from uci (init script)
//   cortex-update status       print the summary rpcd's status returns
//
// Test options: --state DIR --release-file F --rom-key F --api URL
// --sysupgrade CMD --settle SECONDS --retry-wait SECONDS --fwtool CMD --cacert F --allow-http
// --board NAME --meminfo F --self CMD (how to run this script again)
// --file F (instead of /tmp/firmware.bin)
// --settings JSON (instead of uci) --no-log
//
// The run dir decides which image is fetched and the hash it must have:
// it is made 0700, and every command but cron refuses to run unless it is
// a real directory of ours that no one else can write.
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';
import * as up from 'cortex.update';

const CONF = 'cortex-update';
const UA = 'cortex-update/1.0 (OpenWrt)';
/* the Tailscale, ZeroTier and SSL certificates for an upgrade that keeps only them */
const ESS_TGZ = '/tmp/neophoenix-essentials.tgz';

let RUN = '/var/run/cortex-update';
let O = {};

function opts(args) {
	const o = { _: [] };
	const flags = [ 'force', 'background', 'wait', 'force-flavour', 'allow-http', 'no-log' ];

	for (let i = 0; i < length(args); i++) {
		if (substr(args[i], 0, 2) != '--')
			push(o._, args[i]);
		else if (substr(args[i], 2) in flags)
			o[substr(args[i], 2)] = true;
		else
			o[substr(args[i], 2)] = args[++i];
	}

	return o;
}

function shq(s) {
	return "'" + replace('' + s, "'", "'\\''") + "'";
}

function log(msg) {
	if (O['no-log']) return;
	system(`logger -t cortex-update ${shq(msg)} 2>/dev/null`);
}

function read_json(path) {
	let v;

	try { v = json(fs.readfile(path) ?? ''); } catch (e) { v = null; }

	return type(v) == 'object' ? v : null;
}

function write_json(path, v) {
	fs.mkdir(RUN, 0700);
	fs.writefile(`${path}.tmp`, sprintf('%J', v));
	fs.rename(`${path}.tmp`, path);
}

function settings() {
	if (O.settings) {
		let t;

		try { t = json(O.settings); } catch (e) { t = {}; }

		return up.check_settings(t);
	}

	let uci;

	try { uci = require('uci'); } catch (e) { return up.check_settings({}); }

	const s = up.check_settings(uci.cursor().get_all(CONF, 'settings') ?? {});

	return s.error ? up.check_settings({}) : s;
}

function inst() {
	return up.installed(O['release-file'], O['rom-key']);
}

function run(cmd) {
	const p = fs.popen(`${cmd} 2>&1`);
	const out = p ? p.read('all') : '';

	return { rc: p ? p.close() : -1, out: trim(out ?? '') };
}

function self_pid() {
	return +split(fs.readfile('/proc/self/stat') ?? '0', ' ')[0];
}

/* lock directory with a pid file; a dead holder's lock is taken over */
function lock(name) {
	const d = `${RUN}/${name}.lock`;

	fs.mkdir(RUN, 0700);

	if (!fs.mkdir(d)) {
		const pid = +(fs.readfile(`${d}/pid`) ?? 0);
		const age = time() - (fs.stat(d)?.mtime ?? 0);

		if (up.alive(pid) || (!pid && age < 15))
			return false;

		fs.unlink(`${d}/pid`);
		fs.rmdir(d);

		if (!fs.mkdir(d))
			return false;
	}

	fs.writefile(`${d}/pid`, '' + self_pid());

	return true;
}

function unlock(name) {
	fs.unlink(`${RUN}/${name}.lock/pid`);
	fs.rmdir(`${RUN}/${name}.lock`);
}

function busy(name) {
	return up.busy(RUN, name);
}

function spawn(args) {
	system(`setsid ${O.self ?? "/usr/sbin/cortex-update"} ${args} </dev/null >${O["spawn-log"] ?? "/dev/null"} 2>&1 &`);
}

/* passthrough of the test options to a background run of ourselves */
function passthrough() {
	let a = '';

	for (let k in [ 'state', 'release-file', 'rom-key', 'api', 'sysupgrade', 'settle', 'retry-wait', 'fwtool', 'cacert', 'board', 'meminfo', 'self', 'settings', 'spawn-log' ])
		if (O[k] != null) a += ` --${k} ${shq(O[k])}`;
	for (let k in [ 'allow-http', 'no-log' ])
		if (O[k]) a += ` --${k}`;

	return a;
}

function curl_base() {
	const ca = O.cacert ?? '/etc/ssl/certs/ca-certificates.crt';
	let c = `curl -sS -A ${shq(UA)}`;

	if (!O['allow-http'])
		c += " --proto '=https' --proto-redir '=https'";
	if (fs.access(ca))
		c += ` --cacert ${shq(ca)}`;

	return c;
}

/* ------------------------------------------------------------------ */

function api_url(s) {
	return O.api ?? `https://api.github.com/repos/${s.repo}/releases/latest`;
}

function cmd_check(o) {
	const s = settings();
	const st = read_json(`${RUN}/state.json`) ?? {};
	const now = time();
	const age = now - (st.last_check ?? 0);

	if (o['max-age'] != null && st.release && st.last_check && age < +o['max-age'] && !st.error)
		return { ok: true, cached: true, state: st };

	/* GitHub allows 60 unauthenticated requests an hour per address */
	if (st.rate_reset && now < st.rate_reset)
		return { ok: false, error: st.error ?? 'GitHub rate limit', state: st };
	if (st.last_attempt && now - st.last_attempt < 60 && !(o.force && now - st.last_attempt >= 30))
		return { ok: true, cached: true, state: st };

	if (o.background) {
		if (busy('check'))
			return { ok: true, running: true };

		spawn(`check${o.force ? ' --force' : ''}${passthrough()}`);

		return { ok: true, started: true };
	}

	if (!lock('check'))
		return { ok: true, running: true };

	const hdr = `${RUN}/check.hdr`, body = `${RUN}/check.body`;
	let c = `${curl_base()} -L --max-redirs 3 --max-time 15 --connect-timeout 10 -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28'`;

	if (st.etag && st.release && st.repo == s.repo)
		c += ` -H ${shq('If-None-Match: ' + st.etag)}`;

	fs.unlink(hdr);
	fs.unlink(body);

	const r = run(`${c} -D ${shq(hdr)} -o ${shq(body)} ${shq(api_url(s))}`);
	const h = up.parse_headers(fs.readfile(hdr));
	const text = fs.readfile(body);

	fs.unlink(hdr);
	fs.unlink(body);

	st.last_attempt = now;
	st.repo = s.repo;
	delete st.rate_reset;

	if (h.status == 304 && st.release) {
		st.last_check = now;
		st.error = null;
	}
	else if (h.status == 200) {
		const rel = up.parse_release(text, !!O['allow-http']);

		if (rel.error) {
			st.error = rel.error;
		}
		else {
			if (st.release?.tag != rel.tag)
				log(`release ${rel.tag} published ${rel.published}`);

			st.release = rel;
			st.etag = h.etag;
			st.last_check = now;
			st.error = null;
		}
	}
	else if ((h.status == 403 || h.status == 429) && (h.remaining == 0 || h.status == 429)) {
		st.rate_reset = h.reset > now ? h.reset : now + 3600;
		st.error = 'GitHub rate limit reached; the next check waits until it resets';
	}
	else if (h.status == 404) {
		/* no release on GitHub (or the repo is not public): nothing newer
		 * to install, so the check counts as done, not failed */
		if (st.release) log(`no published release found for ${s.repo}`);
		st.release = null;
		st.etag = null;
		st.last_check = now;
		st.error = null;
	}
	else {
		st.error = h.status ? `GitHub answered HTTP ${h.status}` :
			`could not reach GitHub${r.out ? ': ' + substr(replace(r.out, /^curl: \([0-9]+\) /, ''), 0, 160) : ''}`;
	}

	write_json(`${RUN}/state.json`, st);
	unlock('check');

	return st.error ? { ok: false, error: st.error, state: st } : { ok: true, state: st };
}

/* ------------------------------------------------------------------ */

function progress(p) {
	p.updated = time();
	write_json(`${RUN}/progress.json`, p);
}

function image_path() {
	return `${RUN}/firmware.bin`;
}

function sha256(path) {
	const r = run(`sha256sum ${shq(path)}`);

	return r.rc == 0 ? match(r.out, /^([0-9a-f]{64})/)?.[1] : null;
}

/* the fwtool metadata names this board */
function check_board(path) {
	const board = O.board ?? up.BOARD;
	const r = run(`${O.fwtool ?? 'fwtool'} -q -i /dev/stdout ${shq(path)}`);
	let m;

	try { m = json(r.out); } catch (e) { m = null; }

	if (r.rc != 0 || type(m) != 'object')
		return 'the image has no firmware metadata';
	if (!(board in (m.supported_devices ?? [])))
		return `the image is not for this router (${join(', ', m.supported_devices ?? [])})`;

	return null;
}

/* SHA-256 against the expected hash, board metadata, sysupgrade -T */
function verify(path, sha) {
	const got = sha256(path);

	if (!got)
		return 'could not hash the image';
	if (got != sha)
		return `SHA-256 mismatch: the download is ${got}, SHA256SUMS says ${sha}`;

	const b = check_board(path);

	if (b) return b;

	const t = run(`${O.sysupgrade ?? '/sbin/sysupgrade'} -T ${shq(path)}`);

	if (t.rc != 0)
		return `sysupgrade -T refused the image: ${substr(t.out, -300)}`;

	return null;
}

function room(size) {
	const mi = fs.readfile(O.meminfo ?? '/proc/meminfo');
	const sv = fs.statvfs(RUN) ?? fs.statvfs('/tmp');

	return up.space_check(size, up.mem_available(mi), sv ? sv.bavail * sv.frsize : null);
}

function cmd_download(o) {
	const st = read_json(`${RUN}/state.json`);
	const rel = st?.release;

	if (!rel?.asset)
		return { ok: false, error: 'no release known: check for updates first' };

	/* state.json names the URLs: only the configured repo's release assets */
	const repo = settings().repo;

	if (index(up.ASSETS, rel.asset.name) < 0 || !up.release_url_ok(rel.asset.url, repo, rel.tag, rel.asset.name, !!O['allow-http']) ||
	    !up.release_url_ok(rel.sums_url, repo, rel.tag, up.SUMS, !!O['allow-http']))
		return { ok: false, error: `the release download links are not ${repo}'s ${rel.tag} assets: check for updates again` };

	const p = read_json(`${RUN}/progress.json`);

	if (p?.phase == 'ready' && p.tag == rel.tag && fs.stat(image_path())?.size == rel.asset.size)
		return { ok: true, ready: true, tag: rel.tag };
	if (busy('download'))
		return { ok: false, error: 'running', tag: p?.tag };

	const sp = room(rel.asset.size);

	if (!sp.ok)
		return { ok: false, error: sp.error };

	if (!o.wait) {
		progress({ phase: 'downloading', tag: rel.tag, percent: 0, bytes: 0, total: rel.asset.size, started: time() });
		spawn(`download --wait${passthrough()}`);

		return { ok: true, started: true, tag: rel.tag };
	}

	if (!lock('download'))
		return { ok: false, error: 'running' };

	const P = { phase: 'downloading', tag: rel.tag, percent: 0, bytes: 0, total: rel.asset.size, started: time() };
	const img = image_path(), part = `${img}.part`, sums = `${RUN}/SHA256SUMS`;

	function fail(err) {
		fs.unlink(part);
		fs.unlink(img);
		P.phase = 'failed';
		P.error = err;
		progress(P);
		unlock('download');
		log(`download of ${rel.tag} failed: ${err}`);

		return { ok: false, error: err };
	}

	fs.unlink(img);
	fs.unlink(part);
	progress(P);

	const cs = run(`${curl_base()} -fL --max-time 30 --connect-timeout 15 --max-filesize 65536 -o ${shq(sums)} ${shq(rel.sums_url)}`);
	const sha = up.parse_sums(fs.readfile(sums), rel.asset.name);

	fs.unlink(sums);

	if (cs.rc != 0)
		return fail(`could not download SHA256SUMS: ${substr(cs.out, 0, 160)}`);
	if (!sha)
		return fail(`SHA256SUMS has no entry for ${rel.asset.name}`);

	/*
	 * A slow or shaky line gets its time: what is there is kept and continued
	 * (-C -). One try ends when almost nothing came for a minute; five tries
	 * in a row without a byte, or six hours in all, end the download.
	 */
	const rcf = `${RUN}/curl.rc`, pidf = `${RUN}/curl.pid`, errf = `${RUN}/curl.err`, stop = `${RUN}/cancel`;
	const size = () => fs.stat(part)?.size ?? 0;
	let rc, err, dry = 0;

	fs.unlink(stop);

	while (true) {
		const from = size();

		fs.unlink(rcf);
		system(`( ${curl_base()} -fL -C - --speed-limit 512 --speed-time 60 --connect-timeout 15 --max-filesize ${rel.asset.size + 4096} ` +
			`-o ${shq(part)} ${shq(rel.asset.url)} >${shq(errf)} 2>&1 & echo $! > ${shq(pidf)}; wait $!; echo $? > ${shq(rcf)} ) &`);

		while (!fs.access(rcf)) {
			sleep(500);

			if (fs.access(stop)) {
				system(`kill $(cat ${shq(pidf)}) 2>/dev/null`);
				sleep(300);
				for (let f in [ rcf, pidf, errf, stop, part ])
					fs.unlink(f);
				P.phase = 'cancelled';
				progress(P);
				unlock('download');
				log(`download of ${rel.tag} cancelled`);

				return { ok: false, error: 'cancelled' };
			}

			const n = size();

			if (n != P.bytes) {
				P.bytes = n;
				P.percent = min(100, int(n * 100 / rel.asset.size));
				progress(P);
			}
			else if (time() - P.updated >= 10)
				progress(P);   // still at it, only slow
		}

		sleep(50);
		rc = +trim(fs.readfile(rcf) ?? '1');
		err = trim(fs.readfile(errf) ?? '');

		for (let f in [ rcf, pidf, errf ])
			fs.unlink(f);

		if (rc == 0 || size() == rel.asset.size) {
			rc = 0;
			break;
		}

		if (rc == 33)          // this server cannot continue: from the start
			fs.unlink(part);

		dry = size() > from ? 0 : dry + 1;

		/* 22: the server said no (HTTP error); 23, 63: no room, too large */
		if (rc in [ 22, 23, 63 ] || dry >= 5 || time() - P.started > 21600)
			break;

		log(`download of ${rel.tag} interrupted at ${size()} bytes (curl ${rc}), continuing`);
		sleep((O['retry-wait'] != null ? +O['retry-wait'] : 2 + 3 * dry) * 1000);
	}

	if (rc != 0)
		return fail(`download failed (curl ${rc})${err ? ': ' + substr(err, 0, 160) : ''}`);
	if (fs.stat(part)?.size != rel.asset.size)
		return fail(`download is ${fs.stat(part)?.size ?? 0} bytes, the release says ${rel.asset.size}`);

	fs.rename(part, img);
	P.bytes = P.total;
	P.percent = 100;
	P.phase = 'verifying';
	progress(P);

	const bad = verify(img, sha);

	if (bad)
		return fail(bad);

	P.phase = 'ready';
	P.sha256 = sha;
	P.file = img;
	P.finished = time();
	progress(P);
	unlock('download');
	log(`downloaded and verified ${rel.tag} (${sha})`);

	return { ok: true, ready: true, tag: rel.tag, sha256: sha };
}

/*
 * Hand the checked image to sysupgrade and stay until the restart ends this
 * process (it runs in the background, the install lock held). sysupgrade saves
 * the settings first and gives up when that fails, before anything is written:
 * started on its own nobody learned of it, and the page said "Installing" until
 * the next restart. The settings are packed a second time after such a failure (a
 * file changed or went away meanwhile, or another backup ran).
 */
function flash(P, opt, img) {
	let r;

	for (let i = 0; i < 2; i++) {
		r = run(`${O.sysupgrade ?? '/sbin/sysupgrade'} -v${opt} ${shq(img)}`);

		if (r.rc == 0 || index(r.out, 'Failed to create the configuration backup') < 0)
			break;

		log('the settings could not be saved for the update' + (i ? '' : ', trying again'));
		if (!i) sleep(3000);
	}

	/* 0: procd took over and restarts the router in a moment */
	if (r.rc == 0) {
		const settle = +(O.settle ?? 300);

		if (!settle)
			return { ok: true, installing: true, tag: P.tag };

		for (let i = 0; i < settle; i++)
			sleep(1000);
	}

	const why = filter(split(r.out, '\n'), (l) => match(l, /[Ff]ailed|rror|[Nn]o such|[Cc]annot|[Ii]nvalid|not /));

	P.phase = 'failed';
	P.error = r.rc == 0 ? 'the router did not restart into the new firmware' :
		`the update stopped before anything was written: ${substr(join('; ', length(why) ? slice(why, -3) : slice(split(r.out, '\n'), -2)), 0, 300)}`;
	progress(P);
	unlock('install');
	log(`install of ${P.tag} failed: ${P.error}`);

	return { ok: false, error: P.error };
}

function cmd_install(o) {
	const p = read_json(`${RUN}/progress.json`);
	const st = read_json(`${RUN}/state.json`);
	const i = inst();
	const img = image_path();

	if (!o.wait && (p?.phase in [ 'verifying', 'installing' ]) && time() - (p.updated ?? 0) < 120)
		return { ok: false, error: 'running', tag: p.tag };

	/* a background run (o.wait) finds the phase it was started with */
	if (!(p?.phase == 'ready' || (o.wait && p?.phase == 'verifying')) || !p.sha256 || p.tag != st?.release?.tag)
		return { ok: false, error: 'no verified image: download the update first' };
	if (busy('download') || busy('install'))
		return { ok: false, error: 'running' };
	if (i.flavour != 'release' && !o['force-flavour'])
		return { ok: false, error: 'flavour', flavour: i.flavour,
			message: `this router runs a ${i.flavour} build; installing the release image needs --force-flavour` };

	const P = { ...p, phase: 'verifying', error: null };

	if (!o.wait) {
		progress(P);
		spawn(`install --wait${o['force-flavour'] ? ' --force-flavour' : ''}${passthrough()}`);

		return { ok: true, started: true, tag: p.tag };
	}

	if (!lock('install'))
		return { ok: false, error: 'running' };

	progress(P);

	/* the file sat in /tmp since the download: check all of it again */
	const bad = fs.stat(img)?.size == st.release.asset.size ? verify(img, p.sha256) : 'the downloaded image is gone or changed size';

	if (bad) {
		fs.unlink(img);
		P.phase = 'failed';
		P.error = bad;
		progress(P);
		unlock('install');
		log(`install of ${p.tag} refused: ${bad}`);

		return { ok: false, error: bad };
	}

	P.phase = 'installing';
	P.from = i.release;
	P.flavour = i.flavour;
	P.install_started = time();
	progress(P);
	log(`installing ${p.tag} over ${i.release ?? 'unknown'} (${i.flavour} build${o['force-flavour'] && i.flavour != 'release' ? ', flavour change confirmed' : ''}); settings kept`);

	return flash(P, '', img);
}

/* an image uploaded by hand */
function file_path() {
	return O.file ?? '/tmp/firmware.bin';
}

function file_meta(path) {
	const r = run(`${O.fwtool ?? 'fwtool'} -q -i /dev/stdout ${shq(path)}`);
	let m;

	try { m = json(r.out); } catch (e) { m = null; }

	return type(m) == 'object' ? m : null;
}

function cmd_file(o) {
	const img = file_path();
	const act = o._[1] ?? 'check';
	const st = fs.stat(img);

	if (!st || st.type != 'file' || !st.size)
		return { ok: false, error: 'no uploaded image' };

	if (act == 'check') {
		const sha = sha256(img);
		const m = file_meta(img);
		const b = check_board(img);
		const t = b ? null : run(`${O.sysupgrade ?? '/sbin/sysupgrade'} -T ${shq(img)}`);
		const err = b ?? (t.rc != 0 ? `sysupgrade -T refused the image: ${substr(t.out, -300)}` : null);

		return { ok: !err, error: err, size: st.size, sha256: sha, version: m?.version ?? null,
			devices: m?.supported_devices ?? [], installed: inst().release };
	}

	if (act != 'install')
		return { ok: false, error: 'usage: file check|install' };
	if (!match(o.sha256 ?? '', /^[0-9a-f]{64}$/))
		return { ok: false, error: 'the SHA-256 of the checked image is needed (--sha256)' };

	const p = read_json(`${RUN}/progress.json`);

	if (!o.wait && (p?.phase in [ 'verifying', 'installing' ]) && time() - (p.updated ?? 0) < 120)
		return { ok: false, error: 'running' };
	if (busy('download') || busy('install'))
		return { ok: false, error: 'running' };

	const mode = o.keep == '0' ? 'none' : o.keep == 'essentials' ? 'essentials' : 'all';
	const keep = mode == 'all';
	const P = { phase: 'verifying', tag: 'file', source: 'file', sha256: o.sha256, keep, keep_mode: mode, error: null };

	if (!o.wait) {
		progress(P);
		spawn(`file install --wait --sha256 ${o.sha256} --keep ${{ all: 1, essentials: 'essentials', none: 0 }[mode]}${O.file ? ` --file ${shq(O.file)}` : ''}${passthrough()}`);

		return { ok: true, started: true };
	}

	if (!lock('install'))
		return { ok: false, error: 'running' };

	progress(P);

	const bad = verify(img, o.sha256);

	if (bad) {
		P.phase = 'failed';
		P.error = bad;
		progress(P);
		unlock('install');
		log(`install from file refused: ${bad}`);

		return { ok: false, error: bad };
	}

	const i = inst();

	P.phase = 'installing';
	P.from = i.release;
	P.flavour = i.flavour;
	P.install_started = time();
	progress(P);
	log(`installing an uploaded image (SHA-256 ${o.sha256}) over ${i.release ?? 'unknown'}; settings ${{ all: 'kept', essentials: 'reset, Tailscale, ZeroTier and SSL certificates kept', none: 'reset' }[mode]}`);

	/* essentials: sysupgrade restores only this archive (-f) instead of the
	   settings; none: the saved Tailscale copy goes too, so nothing comes back */
	let opt = '';

	if (mode == 'essentials') {
		const a = run(`${O.essentials ?? '/usr/libexec/neophoenix-essentials'} ${ESS_TGZ}`);

		if (a.rc != 0) {
			P.phase = 'failed';
			P.error = `could not save the Tailscale login and certificates: ${a.out}`;
			progress(P);
			unlock('install');

			return { ok: false, error: P.error };
		}
		opt = ` -f ${ESS_TGZ}`;
	}
	else if (mode == 'none') {
		opt = ' -n';
		run('[ -x /usr/libexec/cortex-tailscale-keep ] && /usr/libexec/cortex-tailscale-keep erase');
	}

	return flash(P, opt, img);
}

/* the run from cron, every 6 hours: a check; at the set time also the
   automatic install when it is on */
function cmd_auto() {
	const s = settings();

	if (!s.enabled)
		return { ok: true, skipped: 'checks are off' };

	const c = cmd_check({});
	const e = up.cron_entry(s, up.router_seed());

	if (e && localtime().hour != e.hour)
		return { ok: c.ok, checked: true, install: false, reason: 'check only (installs run at the set time)', error: c.error };
	const st = c.state ?? read_json(`${RUN}/state.json`);
	const g = up.auto_gate(s, inst(), st?.release?.tag);

	if (!g.ok)
		return { ok: c.ok, checked: true, install: false, reason: g.reason, error: c.error };

	log(`automatic update: ${g.reason}`);

	const d = cmd_download({ wait: true });

	if (!d.ok)
		return { ok: false, error: d.error };

	return cmd_install({ wait: true });
}

function cmd_cron() {
	const e = up.cron_entry(settings(), up.router_seed());
	const w = up.crontab_update(e?.line);

	if (!w.ok)
		log(`could not ${e ? 'add' : 'remove'} the crontab entry for the daily check`);
	else if (w.changed && e)
		system('/etc/init.d/cron enabled || /etc/init.d/cron enable; /etc/init.d/cron running || /etc/init.d/cron start');

	return { ok: w.ok, line: e?.line, minute: e?.minute, hour: e?.hour };
}

O = opts(slice(ARGV, 0));

if (O.state) RUN = O.state;

const cmd = O._[0];
const cmds = {
	check: () => cmd_check(O),
	download: () => cmd_download(O),
	cancel: () => {
		if (!busy('download'))
			return { ok: false, error: 'no download is running' };
		fs.writefile(`${RUN}/cancel`, '1');
		return { ok: true };
	},
	install: () => cmd_install(O),
	file: () => cmd_file(O),
	auto: () => cmd_auto(),
	cron: () => cmd_cron(),
	status: () => ({ installed: inst(), settings: settings(), state: read_json(`${RUN}/state.json`), progress: read_json(`${RUN}/progress.json`) })
};

if (!cmds[cmd]) {
	warn('usage: cortex-update check|download|install|file|auto|cron|status [options]\n');
	exit(2);
}

const bad_run = cmd != 'cron' ? up.run_dir_check(RUN, up.euid()) : null;

if (bad_run) {
	log(`refusing to run: ${bad_run}`);
	print(sprintf('%J\n', { ok: false, error: bad_run }));
	exit(1);
}

const r = cmds[cmd]();

print(sprintf('%J\n', r));
exit(r.ok === false ? 1 : 0);
