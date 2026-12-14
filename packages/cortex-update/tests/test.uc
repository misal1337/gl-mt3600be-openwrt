// Host-side tests for cortex.update: version compare, release parsing,
// SHA256SUMS, headers, settings and cron line, space and auto-install gates.
'use strict';

import * as fs from 'fs';
import * as up from 'cortex.update';

let pass = 0, fail = 0;

function ok(c, what) {
	if (c) pass++;
	else { fail++; warn(`FAIL ${what}\n`); }
}

function eq(a, b, what) {
	ok(sprintf('%J', a) == sprintf('%J', b), `${what}: got ${sprintf('%J', a)}, want ${sprintf('%J', b)}`);
}

/* versions */
eq(up.parse_version('v2026.12.2'), [ 2026, 12, 2 ], 'parse v-tag');
eq(up.parse_version('dev-0123456789'), null, 'dev is no version');
eq(up.parse_version('2026.12.2'), null, 'no leading v');
eq(up.parse_version('v2026.12.2-rc1'), null, 'suffix refused');
eq(up.parse_version(null), null, 'null');
eq(up.compare('v2026.12.2', 'v2026.12.10'), -1, 'numeric per part, not string');
eq(up.compare('v2026.12.10', 'v2026.12.2'), 1, 'numeric per part, reversed');
eq(up.compare('v2026.12', 'v2026.12.0'), 0, 'missing part is 0');
eq(up.compare('v2026.12.2', 'v2026.12.2'), 0, 'equal');
eq(up.compare('v2027.1.1', 'v2026.12.31'), 1, 'year wins');
eq(up.compare('dev-abc', 'v2026.12.2'), null, 'dev compares as unknown');
eq(up.compare('v1.9.5', 'v1.10'), -1, 'a test build 1.9.5 is older than 1.10');
eq(up.classify('v1.9.5', 'v1.9'), 'newer', '1.9.5 is never offered 1.9 again');
eq(up.classify('v2026.12.1', 'v2026.12.2'), 'upgrade', 'classify upgrade');
eq(up.classify('v2026.12.2', 'v2026.12.2'), 'current', 'classify current');
eq(up.classify('v2026.12.3', 'v2026.12.2'), 'newer', 'classify newer');
eq(up.classify('dev-0123456789', 'v2026.12.2'), 'unknown', 'classify dev');
eq(up.classify(null, 'v2026.12.2'), 'unknown', 'classify unstamped');
eq(up.classify('v2026.12.1', null), 'none', 'classify no release');
eq(up.classify('v0.3-features', 'v0.3'), 'current', 'branch-named build is its version (v0.3 offered forever)');
eq(up.classify('v0.3-features', 'v0.4'), 'upgrade', 'branch-named build upgrades to the next release');
eq(up.classify('main-v0.3', 'v0.4'), 'unknown', 'only a v-prefix with a suffix counts');

/* /etc/g2425g-release */
eq(up.parse_release_file("RELEASE=v2026.12.2\nFLAVOUR=release\n"), { release: 'v2026.12.2', flavour: 'release' }, 'release file');
eq(up.parse_release_file("RELEASE='dev-0123456789'\nFLAVOUR=\"dev\"\n"), { release: 'dev-0123456789', flavour: 'dev' }, 'quoted');
eq(up.parse_release_file("RELEASE=$(reboot)\nFLAVOUR=evil\n"), { release: null, flavour: null }, 'junk refused');
eq(up.parse_release_file(null), { release: null, flavour: null }, 'no file');

const tmp = fs.mkdtemp('/tmp/cu-test-XXXXXX');

fs.writefile(`${tmp}/rel`, "RELEASE=v2026.12.1\nFLAVOUR=release\n");
fs.writefile(`${tmp}/key`, 'ssh-ed25519 AAAA test\n');
fs.writefile(`${tmp}/nokey`, '');
eq(up.installed(`${tmp}/rel`, `${tmp}/nokey`), { release: 'v2026.12.1', flavour: 'release' }, 'installed release');
eq(up.installed(`${tmp}/rel`, `${tmp}/key`).flavour, 'dev', 'a key in the image means dev, whatever the stamp says');
eq(up.installed(`${tmp}/none`, `${tmp}/none`), { release: null, flavour: 'release' }, 'unstamped release');

/* GitHub release JSON */
const REL = {
	tag_name: 'v2026.12.2', name: 'OpenWrt v2026.12.2', draft: false, prerelease: false,
	published_at: '2026-12-01T20:33:13Z', html_url: 'https://github.com/o/r/releases/tag/v2026.12.2',
	body: "## What's new\n- a",
	assets: [
		{ name: 'install.sh', size: 10, browser_download_url: 'https://github.com/o/r/install.sh' },
		{ name: up.ASSET, size: 10660097, browser_download_url: `https://github.com/o/r/releases/download/v2026.12.2/${up.ASSET}` },
		{ name: 'SHA256SUMS', size: 640, browser_download_url: 'https://github.com/o/r/releases/download/v2026.12.2/SHA256SUMS' }
	]
};
let r = up.parse_release(sprintf('%J', REL));

eq([ r.tag, r.asset?.size, r.sums_url, r.error ], [ 'v2026.12.2', 10660097, 'https://github.com/o/r/releases/download/v2026.12.2/SHA256SUMS', null ], 'parse release');
eq(up.parse_release(sprintf('%J', { ...REL, prerelease: true })).error != null, true, 'pre-release refused');
eq(up.parse_release(sprintf('%J', { ...REL, tag_name: 'nightly' })).error != null, true, 'non v-tag refused');
eq(up.parse_release(sprintf('%J', { ...REL, assets: [ REL.assets[1] ] })).error != null, true, 'no SHA256SUMS refused');
eq(up.parse_release('not json').error, 'GitHub sent no release data', 'bad json');

const http = { ...REL, assets: [ { ...REL.assets[1], browser_download_url: 'http://evil/x.bin' }, REL.assets[2] ] };

eq(up.parse_release(sprintf('%J', http)).error != null, true, 'http asset URL refused');
eq(up.parse_release(sprintf('%J', http), true).asset.url, 'http://evil/x.bin', 'http allowed for tests only');
eq(up.parse_release(sprintf('%J', { ...REL, assets: [ { ...REL.assets[1], browser_download_url: "https://x/'; reboot; '" }, REL.assets[2] ] })).error != null, true, 'quote in URL refused');

/* SHA256SUMS */
const H = 'ab' + substr('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 2);
eq(up.parse_sums(`${'1' + substr(H, 1)}  install.sh\n${H}  ${up.ASSET}\n`, up.ASSET), H, 'sums');
eq(up.parse_sums(`${uc(H)} *${up.ASSET}\n`, up.ASSET), H, 'sums binary mode, upper case');
eq(up.parse_sums(`${H}  other.bin\n`, up.ASSET), null, 'sums missing');

/* headers */
eq(up.parse_headers('HTTP/2 403\r\netag: "x"\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1800000000\r\n'),
	{ status: 403, etag: '"x"', remaining: 0, reset: 1800000000 }, 'headers');
eq(up.parse_headers('HTTP/1.1 302 Found\r\n\r\nHTTP/1.1 200 OK\r\n').status, 200, 'last status wins');

/* settings and cron */
eq(up.check_settings({}), { enabled: true, auto_install: false, time: '03:00', repo: up.REPO, dismissed: null }, 'defaults: daily check, no auto-install');
eq(up.check_settings({ time: '25:00' }).error, 'time', 'bad time');
eq(up.check_settings({ repo: 'a/b;reboot' }).error, 'repo', 'bad repo');
const e1 = up.cron_entry({}, '00:11:22:33:44:55');
const e2 = up.cron_entry({}, '00:11:22:33:44:66');

ok(e1.hour == 3 && e1.minute >= 0 && e1.minute < 15, `cron 03:00 + spread: ${e1.line}`);
ok(match(e1.line, /^[0-9]+ 3,9,15,21 \* \* \* \/usr\/sbin\/cortex-update auto .*# cortex-update$/), `cron line: ${e1.line}`);
eq(up.cron_entry({}, '00:11:22:33:44:55'), e1, 'cron stable per MAC');
eq(up.cron_entry({ time: '23:59' }, 'x').hour in [ 23, 0 ], true, 'wraps midnight');
ok(match(up.cron_entry({ time: '20:00' }, 'x').line, /^[0-9]+ 2,8,14,20 /), 'every 6 h, sorted');
eq(up.cron_entry({ enabled: '0' }, 'x'), null, 'off: no line');
eq(up.crontab_merge('1 2 * * * a\n5 3 * * * old # cortex-update\n', 'L # cortex-update'), '1 2 * * * a\nL # cortex-update\n', 'merge replace');
eq(up.crontab_merge('5 3 * * * old # cortex-update\n', null), '', 'merge remove');

/* the router seed: first MAC that is set and not all zeros */
const nd = fs.mkdtemp('/tmp/cu-net-XXXXXX');

eq(up.router_seed(nd), null, 'seed: no interfaces');
fs.mkdir(`${nd}/eth0`); fs.writefile(`${nd}/eth0/address`, '00:00:00:00:00:00\n');
fs.mkdir(`${nd}/br-lan`); fs.writefile(`${nd}/br-lan/address`, '\n');
fs.mkdir(`${nd}/lan1`); fs.writefile(`${nd}/lan1/address`, '00:11:22:33:44:77\n');
eq(up.router_seed(nd), '00:11:22:33:44:77', 'seed: zero and empty MACs skipped');
fs.writefile(`${nd}/eth0/address`, '00:11:22:33:44:55\n');
eq(up.router_seed(nd), '00:11:22:33:44:55', 'seed: eth0 first');
system(`rm -rf ${nd}`);

/* the locked crontab writer (crontab - replaced by cat) */
const ct = fs.mkdtemp('/tmp/cu-cron-XXXXXX');
const cf = `${ct}/crontabs/root`, lk = `${ct}/lock`, inst_cmd = `cat > ${cf}`;

fs.mkdir(`${ct}/crontabs`);
fs.writefile(cf, '1 2 * * * other\n');
eq(up.crontab_update('L # cortex-update', cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: line added');
eq(fs.readfile(cf), '1 2 * * * other\nL # cortex-update\n', 'crontab: other lines kept');
ok(!fs.access(lk), 'crontab: lock released');
eq(up.crontab_update('L # cortex-update', cf, inst_cmd, lk), { changed: false, ok: true }, 'crontab: unchanged, not rewritten');
fs.mkdir(lk);
system(`touch -d '-60 seconds' ${lk}`);
eq(up.crontab_update(null, cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: a stale lock is taken over');
eq(fs.readfile(cf), '1 2 * * * other\n', 'crontab: line removed');
ok(!fs.access(lk), 'crontab: stale lock gone');
eq(up.crontab_update('L # cortex-update', cf, 'exit 3', lk).ok, false, 'crontab: a failing crontab is reported');
/* a crontab that exits unread: more than a pipe buffer must fail the write, not kill us (SIGPIPE) */
const pipe0 = signal('PIPE');
let big = '';
for (let i = 0; i < 4000; i++) big += `${i % 60} 1 * * * /bin/true padding-padding-padding ${i}\n`;
fs.writefile(cf, big);
eq(up.crontab_update('L # cortex-update', cf, 'exit 0', lk).ok, false, 'crontab: an unread write is reported');
ok(!fs.access(lk), 'crontab: lock released after an unread write');
eq(signal('PIPE'), pipe0, 'crontab: SIGPIPE action restored');
eq(up.crontab_update('L # cortex-update', cf, 'exit 3', lk).ok, false, 'crontab: unread and failing is reported');
ok(!fs.access(lk), 'crontab: lock released after a failed write');
/* a stale lock that cannot be removed: waits about 5 s, then writes unlocked */
fs.mkdir(lk); fs.writefile(`${lk}/junk`, 'x');
system(`touch -d '-60 seconds' ${lk}`);
const t0 = time();
eq(up.crontab_update('L # cortex-update', cf, inst_cmd, lk), { changed: true, ok: true }, 'crontab: a stuck lock does not block the write');
ok(time() - t0 >= 4, `crontab: a stuck lock is waited for (${time() - t0} s)`);
ok(fs.access(`${lk}/junk`), 'crontab: a lock that is not ours is left alone');
system(`rm -rf ${ct}`);

/* download URLs: only the configured repo's release assets */
const GH = `https://github.com/o/r/releases/download/v2026.12.2/${up.ASSET}`;

eq(up.release_url_ok(GH, 'o/r', 'v2026.12.2', up.ASSET, false), true, 'url: the release asset');
eq(up.release_url_ok(replace(GH, 'o/r', 'O/R'), 'o/r', 'v2026.12.2', up.ASSET, false), true, 'url: GitHub names are case-insensitive');
eq(up.release_url_ok(replace(GH, 'o/r', 'x/r'), 'o/r', 'v2026.12.2', up.ASSET, false), false, 'url: other repo refused');
eq(up.release_url_ok(replace(GH, 'github.com', 'evil.example'), 'o/r', 'v2026.12.2', up.ASSET, false), false, 'url: other host refused');
eq(up.release_url_ok(GH, 'o/r', 'v2026.12.3', up.ASSET, false), false, 'url: other tag refused');
eq(up.release_url_ok(GH, 'o/r', 'v2026.12.2', up.SUMS, false), false, 'url: other asset name refused');
eq(up.release_url_ok(replace(GH, 'https:', 'http:'), 'o/r', 'v2026.12.2', up.ASSET, false), false, 'url: http refused');
eq(up.release_url_ok('file:///etc/passwd', 'o/r', 'v2026.12.2', up.ASSET, true), false, 'url: not http(s) refused even in test mode');
eq(up.release_url_ok(null, 'o/r', 'v2026.12.2', up.ASSET, false), false, 'url: missing');

/* the run directory */
const rd = fs.mkdtemp('/tmp/cu-run-XXXXXX');
const me = up.euid();

ok(me != null, 'euid read');
eq(up.run_dir_check(`${rd}/run`, me), null, 'run dir: created and accepted');
eq(fs.lstat(`${rd}/run`).perm.group_read || fs.lstat(`${rd}/run`).perm.other_read, false, 'run dir: created 0700');
ok(up.run_dir_check(`${rd}/run`, me + 1) != null, 'run dir: other owner refused');
system(`ln -s run ${rd}/link`);
ok(index(up.run_dir_check(`${rd}/link`, me) ?? '', 'not a directory') >= 0, 'run dir: symlink refused');
fs.writefile(`${rd}/file`, '');
ok(up.run_dir_check(`${rd}/file`, me) != null, 'run dir: file refused');
fs.mkdir(`${rd}/gw`);
system(`chmod 0777 ${rd}/gw`);
ok(index(up.run_dir_check(`${rd}/gw`, me) ?? '', 'writable by others') >= 0, 'run dir: world-writable refused');
system(`rm -rf ${rd}`);

eq(up.check_settings({}).time, up.DEFAULT_TIME, 'default time is DEFAULT_TIME');

/* space */
eq(up.mem_available('MemTotal: 1 kB\nMemAvailable:      87976 kB\n'), 87976 * 1024, 'MemAvailable');
eq(up.space_check(15e6, 87e6, 107e6).ok, true, 'room for 15 MB');
eq(up.space_check(15e6, 20e6, 107e6).ok, false, 'RAM under 2x refused');
eq(up.space_check(15e6, 87e6, 29e6).ok, false, '/tmp under 2x refused');
eq(up.space_check(0, 87e6, 107e6).ok, false, 'unknown size refused');

/* the auto-install gate */
const S1 = { auto_install: true }, S0 = { auto_install: false };
const RL = { release: 'v2026.12.1', flavour: 'release' };

eq(up.auto_gate(S1, RL, 'v2026.12.2').ok, true, 'gate: release, older v-tag, on');
eq(up.auto_gate(S0, RL, 'v2026.12.2').ok, false, 'gate: auto_install off');
eq(up.auto_gate(S1, { ...RL, flavour: 'dev' }, 'v2026.12.2').ok, false, 'gate: dev never');
eq(up.auto_gate(S1, { release: 'dev-0123456789', flavour: 'release' }, 'v2026.12.2').ok, false, 'gate: dev-* version never');
eq(up.auto_gate(S1, { release: null, flavour: 'release' }, 'v2026.12.2').ok, false, 'gate: unknown version never');
eq(up.auto_gate(S1, { ...RL, release: 'v2026.12.2' }, 'v2026.12.2').ok, false, 'gate: same');
eq(up.auto_gate(S1, { ...RL, release: 'v2026.12.3' }, 'v2026.12.2').ok, false, 'gate: newer installed');
eq(up.auto_gate(S1, RL, null).ok, false, 'gate: no release');

system(`rm -rf ${tmp}`);

print(`cortex.update: ${pass} passed, ${fail} failed\n`);
exit(fail ? 1 : 0);
