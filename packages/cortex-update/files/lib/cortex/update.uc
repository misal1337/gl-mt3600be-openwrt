// cortex.update: the pure parts of the firmware updater (no I/O but the
// small file readers), shared by the CLI, the rpcd object and the tests.
//
//   versions     v-tags (v2026.12.2) compared numerically per part; dev-*
//                and anything else is "unknown" and never auto-installed
//   releases     GitHub's /releases/latest JSON -> what the UI shows
//   SHA256SUMS   the hash of one asset
//   schedule     uci cortex-update -> the crontab line, spread by MAC, and
//                the locked rewrite of root's crontab
//   gates        free space, and whether a scheduled run may install
//   run dir      the private directory the CLI keeps its state in
// Licensed under the GNU General Public License v2.0 only.
'use strict';

import * as fs from 'fs';

/* one firmware source for four routers: each has its own image name and
 * its own repository of releases (the fwtool board check refuses the other's
 * image anyway). old: earlier image names still taken. */
export const DEVICES = {
	'glinet,gl-mt3600be': { name: 'Beryl 7', asset: 'beryl7-neophoenix-sysupgrade.bin',
		old: [ 'beryl7-cortex-sysupgrade.bin' ], repo: 'misal1337/gl-mt3600be-openwrt' },
	'glinet,gl-mt3000': { name: 'Beryl AX', asset: 'berylax-neophoenix-sysupgrade.bin',
		old: [], repo: 'misal1337/gl-mt3000-openwrt' },
	'glinet,gl-mt6000': { name: 'Flint 2', asset: 'flint2-neophoenix-sysupgrade.bin',
		old: [], repo: 'saptarshibarat/gl-mt6000-openwrt' },
	'glinet,gl-be10000': { name: 'Slate 7 Pro', asset: 'slate7pro-neophoenix-sysupgrade.bin',
		old: [], repo: 'misal1337/gl-be10000-openwrt' },
};
function this_board() {
	const b = trim(fs.readfile('/tmp/sysinfo/board_name') ?? '');

	return (b in DEVICES) ? b : 'glinet,gl-mt3600be';
}
export const BOARD = this_board();
export const ASSET = DEVICES[BOARD].asset;
export const ASSETS = [ ASSET, ...DEVICES[BOARD].old ];
export const SUMS = 'SHA256SUMS';
export const REPO = DEVICES[BOARD].repo;
export const TAG = '# cortex-update';
/* the shipped default of uci cortex-update.settings.time (keep the .config in step) */
export const DEFAULT_TIME = '03:00';

/* ---------------------------------------------------------------------
 * versions
 * ------------------------------------------------------------------ */

/* "v2026.12.2" -> [ 2026, 12, 2 ]; null for anything else */
export function parse_version(v) {
	const m = match(v ?? '', /^v([0-9]{1,9}(\.[0-9]{1,9}){0,5})$/);

	return m ? map(split(m[1], '.'), (p) => int(p)) : null;
};

/* -1, 0 or 1; null when either side is not a v-tag */
export function compare(a, b) {
	const x = parse_version(a), y = parse_version(b);

	if (!x || !y) return null;

	for (let i = 0; i < max(length(x), length(y)); i++) {
		const p = x[i] ?? 0, q = y[i] ?? 0;

		if (p != q) return p < q ? -1 : 1;
	}

	return 0;
};

/*
 * installed vs latest:
 *   upgrade  installed is an older v-tag: a real update
 *   current  the same release
 *   newer    the box runs something newer than the latest release
 *   unknown  installed is a dev build or not stamped: the release is shown,
 *            but it is never an automatic upgrade
 *   none     no release known yet
 */
export function classify(installed, latest) {
	if (!latest) return 'none';

	let c = compare(installed, latest);

	/* a branch-named build ("v0.3-features": NeoPhoenix v0.3 was stamped so)
	 * compares by its version, else that release is offered forever */
	if (c == null) {
		const m = match(installed ?? '', /^(v[0-9]{1,9}(\.[0-9]{1,9}){0,5})-[A-Za-z0-9._-]+$/);

		if (m) c = compare(m[1], latest);
	}

	if (c == null) return 'unknown';

	return c < 0 ? 'upgrade' : c == 0 ? 'current' : 'newer';
};

/* /etc/cortex-release: RELEASE=... FLAVOUR=... (shell syntax, maybe quoted) */
export function parse_release_file(text) {
	const out = { release: null, flavour: null };

	for (let l in split(text ?? '', '\n')) {
		const m = match(l, /^(RELEASE|FLAVOUR)=['"]?([A-Za-z0-9._+-]*)['"]?\s*$/);

		if (m) out[lc(m[1])] = m[2] != '' ? m[2] : null;
	}

	if (!(out.flavour in [ 'release', 'dev' ])) out.flavour = null;

	return out;
};

const FLAVOUR_SH = '/lib/cortex/flavour.sh';
let image_flavour = null;	/* fixed when the image is built: asked once */

/* does the read-only image hold an SSH key (a dev build)? */
function image_key(rom_key) {
	if (rom_key == null && image_flavour == null && fs.access(FLAVOUR_SH)) {
		const p = fs.popen(`. ${FLAVOUR_SH}; g2425g_flavour`);
		const out = trim((p ? p.read('all') : '') ?? '');

		p?.close();

		if (out in [ 'dev', 'release' ])
			image_flavour = out;
	}

	if (rom_key == null && image_flavour != null)
		return image_flavour == 'dev';

	/* flavour.sh missing (or a test's key file): its rule, read here */
	return fs.stat(rom_key ?? (fs.access('/rom/etc') ? '/rom/etc/dropbear/authorized_keys' : '/etc/dropbear/authorized_keys'))?.size > 0;
}

/*
 * What runs here: { release, flavour }. The flavour comes from
 * /lib/cortex/flavour.sh (an SSH key in the read-only image means dev). A
 * stamp that says dev also counts; when the two disagree, dev wins, as
 * dev is the one an update must not overwrite unasked.
 */
export function installed(release_file, rom_key) {
	const r = parse_release_file(fs.readfile(release_file ?? '/etc/cortex-release'));

	if (image_key(rom_key) || r.flavour == 'dev')
		r.flavour = 'dev';
	else
		r.flavour ??= 'release';

	/* builds from before the stamp: show the OpenWrt revision instead */
	if (!r.release) {
		const m = match(fs.readfile('/etc/openwrt_release') ?? '', /DISTRIB_REVISION='([^']+)'/);

		if (m) r.revision = m[1];
	}

	return r;
};

/* ---------------------------------------------------------------------
 * GitHub release
 * ------------------------------------------------------------------ */

function https_or(u, allow_http) {
	u = '' + (u ?? '');

	if (match(u, /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/[^ \t\r\n'"\\<>]*$/)) return u;
	if (allow_http && match(u, /^http:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/[^ \t\r\n'"\\<>]*$/)) return u;

	return null;
}

function clip(s, n) {
	s = type(s) == 'string' ? s : '';

	return length(s) > n ? substr(s, 0, n) : s;
}

/*
 * /releases/latest JSON -> { tag, name, published, body, html_url,
 * asset: { name, url, size }, sums_url } or { error }. allow_http is for
 * the host tests' fake server only.
 */
export function parse_release(text, allow_http) {
	let r;

	try { r = json(text ?? ''); } catch (e) { r = null; }

	if (type(r) != 'object')
		return { error: 'GitHub sent no release data' };
	if (r.draft || r.prerelease)
		return { error: 'the latest release is a draft or pre-release' };
	if (!parse_version(r.tag_name))
		return { error: `the latest release has no v-tag (${clip(r.tag_name, 40)})` };

	const out = {
		tag: r.tag_name,
		name: clip(r.name, 200) || r.tag_name,
		published: clip(r.published_at, 40),
		body: clip(r.body, 65536),
		html_url: https_or(r.html_url, false),
		asset: null,
		sums_url: null
	};

	for (let a in (type(r.assets) == 'array' ? r.assets : [])) {
		if (type(a) != 'object') continue;

		if (index(ASSETS, a.name) >= 0 && +a.size > 0 && (!out.asset || a.name == ASSET))
			out.asset = { name: a.name, url: https_or(a.browser_download_url, allow_http), size: +a.size };
		else if (a.name == SUMS)
			out.sums_url = https_or(a.browser_download_url, allow_http);
	}

	if (!out.asset?.url)
		return { error: `release ${out.tag} has no ${ASSET}` };
	if (!out.sums_url)
		return { error: `release ${out.tag} has no ${SUMS}` };

	return out;
};

/*
 * May the download of release asset `name` of `tag` come from `url`? Only
 * from the GitHub release of the configured repo (checked again before
 * curl runs, whatever state.json says). allow_http (the host tests' fake
 * server) only asks for a well-formed URL.
 */
export function release_url_ok(url, repo, tag, name, allow_http) {
	if (!https_or(url, allow_http))
		return false;
	if (allow_http)
		return true;

	return lc(url) == lc(`https://github.com/${repo}/releases/download/${tag}/${name}`);
};

/* SHA256SUMS text -> the hex hash of `name`, or null */
export function parse_sums(text, name) {
	for (let l in split(text ?? '', '\n')) {
		const m = match(l, /^([0-9a-fA-F]{64}) [ *](.+)$/);

		if (m && trim(m[2]) == name) return lc(m[1]);
	}

	return null;
};

/* HTTP response headers (curl -D) -> { status, etag, remaining, reset } */
export function parse_headers(text) {
	const out = { status: null, etag: null, remaining: null, reset: null };

	for (let l in split(text ?? '', '\n')) {
		l = trim(l);

		let m = match(l, /^HTTP\/[0-9.]+ ([0-9]{3})/);

		if (m) { out.status = +m[1]; continue; }	/* the last response wins */

		m = match(l, /^([A-Za-z-]+):[ \t]*(.*)$/);

		if (!m) continue;

		const k = lc(m[1]);

		if (k == 'etag') out.etag = clip(m[2], 200);
		else if (k == 'x-ratelimit-remaining') out.remaining = +m[2];
		else if (k == 'x-ratelimit-reset') out.reset = +m[2];
	}

	return out;
};

/* ---------------------------------------------------------------------
 * settings and schedule
 * ------------------------------------------------------------------ */

export function parse_time(t) {
	const m = match(t ?? '', /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);

	return m ? [ +m[1], +m[2] ] : null;
};

const on = (v, dflt) => v == null ? dflt : (v === true || v == '1' || v == 'on' || v == 'true');

/* uci values -> { enabled, auto_install, time, repo, dismissed } or { error, message } */
export function check_settings(s) {
	const out = {
		enabled: on(s?.enabled, true),
		auto_install: on(s?.auto_install, false),
		time: s?.time ?? DEFAULT_TIME,
		repo: s?.repo ?? REPO,
		dismissed: s?.dismissed ?? null
	};

	if (!parse_time(out.time))
		return { error: 'time', message: 'time must be HH:MM' };
	/* (a {1,100} in the pattern takes the router 26 ms, and every page asks) */
	const rp = split('' + out.repo, '/');
	if (length(rp) != 2 || length(filter(rp, (p) => length(p) > 100 || !match(p, /^[A-Za-z0-9_.-]+$/))))
		return { error: 'repo', message: 'repo must be owner/name' };

	return out;
};

/* the per-router seed: the first MAC that is set and not all zeros, or null */
export function router_seed(netdir) {
	for (let d in [ 'eth0', 'br-lan', 'lan1' ]) {
		const m = trim(fs.readfile(`${netdir ?? '/sys/class/net'}/${d}/address`) ?? '');

		if (m != '' && m != '00:00:00:00:00:00') return m;
	}

	return null;
};

/* stable 0..n-1 from a per-router seed (MAC), so routers spread out */
export function spread(seed, n) {
	let h = 5381;

	for (let i = 0; i < length(seed ?? ''); i++)
		h = ((h * 33) ^ ord(seed, i)) & 0x7fffffff;

	return h % n;
};

/* the crontab entry, or null when checks are off: { line, minute, hour }.
   It runs every 6 hours from the set time (a new release shows within
   hours, not the next day); only the run at the set hour installs
   (cortex-update auto). */
export function cron_entry(s, seed, cmd) {
	s = check_settings(s);

	if (s.error || !s.enabled) return null;

	cmd ??= '/usr/sbin/cortex-update auto >/dev/null 2>&1';

	const hm = parse_time(s.time);
	let h = hm[0], m = hm[1];

	/* a different spread than the speed test's, so the two do not line up */
	m += spread('update-' + (seed ?? ''), 15);

	if (m >= 60) {
		m -= 60;
		h = (h + 1) % 24;
	}

	const hours = sort(map([ 0, 6, 12, 18 ], (d) => (h + d) % 24), (a, b) => a - b);

	return { line: `${m} ${join(',', hours)} * * * ${cmd} ${TAG}`, minute: m, hour: h };
};

/* crontab text with our line replaced (or removed when line is null) */
export function crontab_merge(text, line) {
	const keep = filter(split(text ?? '', '\n'), (l) => l != '' && index(l, TAG) < 0);

	if (line) push(keep, line);

	return length(keep) ? join('\n', keep) + '\n' : '';
};

/*
 * Put our line into root's crontab (or take it out when line is null).
 * cortex-speedtest rewrites the same file: both take the same lock
 * directory, read the file again inside it and hand the result to
 * `crontab -` on stdin (no staging file). A holder that died leaves a
 * lock older than 30 s, which is removed and taken over; after 5 s
 * without the lock (50 tries 100 ms apart, also when a stale lock cannot
 * be removed) the write goes ahead anyway. SIGPIPE is ignored while writing, so a crontab
 * that exits without reading makes the write fail (ok false) instead of
 * killing this process with the lock still held. path, install and
 * lockdir are for tests. Returns { changed, ok }.
 */
export function crontab_update(line, path, install, lockdir) {
	path ??= '/etc/crontabs/root';
	install ??= 'crontab -';
	lockdir ??= '/var/lock/cortex-crontab.lock';

	let locked = false;

	for (let i = 0; i < 50 && !(locked = fs.mkdir(lockdir, 0700)); i++) {
		/* a stale lock that was removed is retried at once */
		if (time() - (fs.stat(lockdir)?.mtime ?? time()) > 30 && fs.rmdir(lockdir))
			continue;

		sleep(100);
	}

	const old = fs.readfile(path) ?? '';
	const text = crontab_merge(old, line);
	let ok = true;

	if (text != old) {
		fs.mkdir(replace(path, /\/[^\/]*$/, ''));

		const p = fs.popen(install, 'w');

		/* after popen, so the crontab command keeps the default action */
		const pipe = signal('PIPE');

		signal('PIPE', 'ignore');
		ok = p != null && p.write(text) != null;
		ok = (p?.close() == 0) && ok;
		signal('PIPE', pipe ?? 'default');
	}

	if (locked) fs.rmdir(lockdir);

	return { changed: text != old, ok: ok };
};

/* ---------------------------------------------------------------------
 * locks (directories with a pid file, under the run directory)
 * ------------------------------------------------------------------ */

export function alive(pid) {
	const cmd = pid > 0 ? fs.readfile(`/proc/${pid}/cmdline`) : null;

	return cmd != null && index(cmd, 'cortex-update') >= 0;
};

/* a run of `name` (check, download, install) holds its lock */
export function busy(run, name) {
	const d = `${run}/${name}.lock`;
	const st = fs.stat(d);

	if (!st) return false;

	const pid = +(fs.readfile(`${d}/pid`) ?? 0);

	return alive(pid) || (!pid && time() - st.mtime < 15);
};

/* ---------------------------------------------------------------------
 * run directory
 * ------------------------------------------------------------------ */

/* the effective uid of this process */
export function euid() {
	const m = match(fs.readfile('/proc/self/status') ?? '', /\nUid:[ \t]+[0-9]+[ \t]+([0-9]+)/);

	return m ? +m[1] : null;
};

/*
 * The state directory chooses which image is downloaded and what hash it
 * must have, so it must be ours alone: created 0700, and refused unless it
 * is a real directory (no symlink) owned by `uid` that no one else can
 * write. Returns null when it is fine, or the reason.
 */
export function run_dir_check(path, uid) {
	fs.mkdir(path, 0700);

	const st = fs.lstat(path);

	if (!st)
		return `cannot create ${path}`;
	if (st.type != 'directory')
		return `${path} is not a directory`;
	if (uid == null || st.uid != uid)
		return `${path} belongs to uid ${st.uid}, not to this process`;
	if (st.perm?.group_write || st.perm?.other_write)
		return `${path} is writable by others`;

	return null;
};

/* ---------------------------------------------------------------------
 * gates
 * ------------------------------------------------------------------ */

/* MemAvailable from /proc/meminfo text, in bytes */
export function mem_available(text) {
	const m = match(text ?? '', /MemAvailable:[ \t]+([0-9]+) kB/);

	return m ? +m[1] * 1024 : null;
};

/* room for a download of `size` bytes: both RAM and /tmp need twice that */
export function space_check(size, mem, tmp) {
	const need = 2 * size;
	const mb = (b) => sprintf('%.1f MB', b / 1048576);

	if (!(size > 0))
		return { ok: false, error: 'the image size is unknown' };
	if (mem != null && mem < need)
		return { ok: false, error: `not enough free memory: ${mb(mem)} available, ${mb(need)} needed` };
	if (tmp != null && tmp < need)
		return { ok: false, error: `not enough space in /tmp: ${mb(tmp)} free, ${mb(need)} needed` };

	return { ok: true };
};

/*
 * May a scheduled run install `latest` by itself? Only when the owner
 * turned it on, the box runs a release build, and what it runs is a real
 * v-tag older than the latest. Returns { ok, reason }.
 */
export function auto_gate(settings, inst, latest_tag) {
	if (!settings?.auto_install)
		return { ok: false, reason: 'automatic installation is off' };
	if (inst?.flavour != 'release')
		return { ok: false, reason: `this is a ${inst?.flavour ?? 'unknown'} build: updates are installed by hand only` };
	if (!latest_tag)
		return { ok: false, reason: 'no release known' };
	if (!parse_version(inst?.release))
		return { ok: false, reason: `the installed version (${inst?.release ?? 'unknown'}) is not a release tag` };

	const c = compare(inst.release, latest_tag);

	if (c >= 0)
		return { ok: false, reason: c == 0 ? 'already up to date' : 'the installed release is newer' };

	return { ok: true, reason: `${inst.release} -> ${latest_tag}` };
};
