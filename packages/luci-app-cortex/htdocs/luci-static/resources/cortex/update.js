'use strict';
'require baseclass';
'require dom';
'require ui';
'require rpc';
'require poll';

/*
 * Firmware updates, UniFi style: an "update available" toast (once per
 * browser session, until "Later" dismisses that release) that opens the
 * release's changelog, the Updates card on Settings › System › Firmware, and the
 * download → verify → install → reboot progress dialog. Backed by the
 * rpcd object cortex.update (package cortex-update); without it nothing
 * is shown.
 *
 * Dev builds (the owner's own images) never install by themselves, and a
 * manual install there needs an explicit confirmation: the release image
 * brings the release defaults (DHCP server on the LAN, no key-only SSH).
 *
 * The changelog is rendered from a small Markdown subset (headings,
 * bullets, paragraphs, code, bold, https links) into DOM nodes; text only
 * ever becomes text nodes. Licensed to the public under the Apache
 * License 2.0.
 */

const askStatus = rpc.declare({ object: 'cortex.update', method: 'status' });
/* the popup and the page ask at the same moment: one answer for both */
let asking = null;
const callStatus = () => asking ??= askStatus().finally(() => { asking = null; });
const callCheck = rpc.declare({ object: 'cortex.update', method: 'check', params: [ 'force' ] });
const callCancel = rpc.declare({ object: 'cortex.update', method: 'cancel' });
const callDownload = rpc.declare({ object: 'cortex.update', method: 'download' });
const callInstall = rpc.declare({ object: 'cortex.update', method: 'install', params: [ 'force_flavour' ] });
const callDismiss = rpc.declare({ object: 'cortex.update', method: 'dismiss', params: [ 'tag' ] });
const callPass = rpc.declare({ object: 'cortex.update', method: 'resume_pass' });
const callBoard = rpc.declare({ object: 'system', method: 'board' });
const callSetSettings = rpc.declare({ object: 'cortex.update', method: 'set_settings', params: [ 'enabled', 'auto_install', 'time' ] });

const SEEN = 'cortex.update.popup';

function useStyles() {
	if (!document.querySelector('link[data-cortex-update]'))
		document.head.appendChild(E('link', { 'rel': 'stylesheet', 'href': `${L.resource('cortex/update.css')}?v=${L.env.resource_version}`, 'data-cortex-update': '' }));
}
const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));

/* while the firmware is written and the router restarts: a black page
   with only the update box, and no page refreshing behind it (the
   dashboard would fill with empty values and errors) */
function blackout() {
	document.body.classList.add('u-fwup');
	try { poll.stop(); } catch (e) {}
}

/* a one-time pass from the router, to be signed in again after the
   restart (rpcd sessions do not survive it); null without one */
function getPass() {
	return L.resolveDefault(callPass(), null).then((r) => r?.ok && /^[0-9a-f]{64}$/.test(r.token || '') ? r.token : null);
}

/* wait for the router to answer again, then sign in with the pass: the
   router sets the login cookie itself and opens the dashboard. Without a
   pass: reload once it answers (the login page). */
async function comeBack(pass, fallback) {
	if (!pass)
		return ui.awaitReconnect(window.location.host, ...(fallback ? [ fallback ] : []));

	const url = '/cgi-bin/cortex-resume';
	const t0 = Date.now();

	while (Date.now() - t0 < 900000) {
		await sleep(3000);

		/* 503: it answers, but has not restarted yet. Posting the pass now would
		   take the file away that the install is saving */
		try { if ((await fetch(url, { cache: 'no-store', redirect: 'manual' })).status == 503) continue; }
		catch (e) { continue; }

		const f = E('form', { 'method': 'post', 'action': url, 'style': 'display:none' }, [
			E('input', { 'type': 'hidden', 'name': 'token', 'value': pass }) ]);
		document.body.appendChild(f);
		f.submit();
		return;
	}

	window.location.reload();
}

/* ------------------------------------------------------------------
 * Markdown subset -> a plain tree (no DOM), then -> nodes via E()
 * ------------------------------------------------------------------ */

const HREF = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[^\s"'<>`\\]*)?$/;
const INLINE = /(`+)([^`]+?)\1|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^()\s]+)\)/g;

/* Markdown backslash escapes (\< from the release notes) -> the character */
const unescape = (s) => s.replace(/\\([\\`*_{}[\]()#+\-.!<>|])/g, '$1');

/* inline text -> [ { t: 'text'|'code'|'b'|'a', v, href } ] */
function inline(s) {
	const out = [];
	let at = 0, m;

	INLINE.lastIndex = 0;

	while ((m = INLINE.exec(s)) != null) {
		if (m.index > at) out.push({ t: 'text', v: unescape(s.slice(at, m.index)) });

		if (m[2] != null)
			out.push({ t: 'code', v: m[2] });
		else if (m[3] != null)
			out.push({ t: 'b', v: m[3] });
		else if (HREF.test(m[5]))
			out.push({ t: 'a', v: m[4], href: m[5] });
		else
			out.push({ t: 'text', v: m[4] });	/* not https: the label only */

		at = INLINE.lastIndex;
	}

	if (at < s.length) out.push({ t: 'text', v: unescape(s.slice(at)) });

	return out;
}

/* Markdown -> [ { t: 'h', level, c } | { t: 'p', c } | { t: 'ul'|'ol', items: [c] } | { t: 'pre', v } ] */
function parse(md) {
	const blocks = [];
	const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
	let para = null, list = null, fence = null;

	const flush = () => { para = null; list = null; };

	for (const line of lines) {
		if (fence) {
			if (/^\s*```/.test(line)) { blocks.push({ t: 'pre', v: fence.join('\n') }); fence = null; }
			else fence.push(line);
			continue;
		}

		let m;

		if (/^\s*```/.test(line)) { flush(); fence = []; }
		else if (/^\s*$/.test(line)) flush();
		else if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) { flush(); blocks.push({ t: 'h', level: m[1].length, c: inline(m[2]) }); }
		else if ((m = /^\s*([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line))) {
			const kind = /\d/.test(m[1]) ? 'ol' : 'ul';

			para = null;
			if (!list || list.t != kind) { list = { t: kind, items: [] }; blocks.push(list); }
			list.items.push(inline(m[2]));
		}
		else if (list && /^\s+\S/.test(line)) {
			const last = list.items[list.items.length - 1];

			last.push({ t: 'text', v: ' ' }, ...inline(line.trim()));
		}
		else {
			list = null;
			if (!para) { para = { t: 'p', c: [] }; blocks.push(para); }
			else para.c.push({ t: 'text', v: ' ' });
			para.c.push(...inline(line.trim()));
		}
	}

	if (fence) blocks.push({ t: 'pre', v: fence.join('\n') });

	return blocks;
}

/* tree -> nodes. Every text goes in as an array element, which E() and
   dom.append() turn into a text node (never innerHTML). */
function render(blocks, El) {
	El = El || E;

	const span = (c) => c.map((x) =>
		x.t == 'code' ? El('code', {}, [ x.v ]) :
		x.t == 'b' ? El('strong', {}, [ x.v ]) :
		x.t == 'a' ? El('a', { 'href': x.href, 'target': '_blank', 'rel': 'noopener noreferrer' }, [ x.v ]) :
		x.v);

	return blocks.map((b) =>
		b.t == 'h' ? El(b.level <= 2 ? 'h5' : 'h6', {}, span(b.c)) :
		b.t == 'pre' ? El('pre', {}, [ b.v ]) :
		b.t == 'ul' || b.t == 'ol' ? El(b.t, {}, b.items.map((c) => El('li', {}, span(c)))) :
		El('p', {}, span(b.c)));
}

/* the release body's "What's new" section, or all of it */
function whatsNew(body) {
	const s = String(body ?? '');
	const m = /^##[ \t]+What's new[^\n]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/m.exec(s);

	return m ? m[1].trim() : s.trim();
}

/* ------------------------------------------------------------------ */

function date(iso) {
	const d = iso ? new Date(iso) : null;

	return d && !isNaN(d) ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
}

function ago(sec) {
	if (!sec) return _('Never');

	const s = Math.max(0, Math.round(Date.now() / 1000 - sec));

	if (s < 60) return _('Just now');
	if (s < 3600) return _('%d min ago').format(Math.round(s / 60));
	if (s < 86400) return _('%d h ago').format(Math.round(s / 3600));

	return new Date(sec * 1000).toLocaleString();
}

function mb(n) {
	return n ? _('%.1f MB').format(n / 1048576) : '';
}

function installedLabel(st) {
	return st?.installed?.release || st?.installed?.revision || _('Unknown version');
}

function isDev(st) {
	return st?.installed?.flavour != 'release';
}

function changelog(st) {
	const text = whatsNew(st?.latest?.body);
	const nodes = render(parse(text));

	return E('div', { 'class': 'u-upd-log' }, nodes.length ? nodes : [ E('p', { 'class': 'u-muted' }, [ _('No changelog was published with this release.') ]) ]);
}

function notesLink(st) {
	const u = st?.latest?.html_url;

	return u && HREF.test(u) ? E('a', { 'href': u, 'target': '_blank', 'rel': 'noopener noreferrer' }, [ _('Release on GitHub') + ' ›' ]) : '';
}

function devWarning(st) {
	return E('div', { 'class': 'u-sinfo warn' }, [
		E('span', {}, [
			E('strong', {}, [ _('This router runs a development build (%s).').format(installedLabel(st)) ]), ' ',
			_('The release image brings the release defaults: the LAN DHCP server and no key-only SSH from early boot. On a network where another router hands out addresses, that can start a second DHCP server. Development builds are never updated automatically.')
		])
	]);
}

/* ------------------------------------------------------------------
 * the update itself: confirm (dev) -> download -> verify -> install
 * ------------------------------------------------------------------ */

function progressModal(st) {
	const bar = E('div', { 'class': 'u-upd-bar' }, [ E('div', { 'class': 'u-upd-fill', 'style': 'width:0%' }) ]);
	const line = E('p', { 'class': 'spinning' }, [ _('Starting…') ]);
	/* while it downloads nothing is written: it can be stopped */
	const stop = E('button', { 'type': 'button', 'class': 'btn', 'click': () => { stop.disabled = true; L.resolveDefault(callCancel(), null); } }, [ _('Cancel') ]);
	const row = E('div', { 'class': 'button-row', 'style': 'visibility:hidden' }, [ stop ]);
	const note = E('p', { 'class': 'u-muted' }, [
		_('The router checks the image against the release\'s SHA-256 sums and with sysupgrade before anything is written. Your settings are kept.')
	]);

	ui.showModal(_('Updating to %s').format(st.latest.tag), [ line, bar, note, row ]);

	return {
		cancellable(on) { row.style.visibility = on ? '' : 'hidden'; },
		set(text, pct) {
			dom.content(line, [ text ]);
			bar.hidden = pct == null;
			if (pct != null) bar.firstChild.style.width = `${Math.max(0, Math.min(100, pct))}%`;
		},
		fail(msg) {
			document.body.classList.remove('u-fwup');
			ui.showModal(_('Update not installed'), [
				E('p', {}, [ _('Nothing was written to the flash. The router keeps running %s.').format(installedLabel(st)) ]),
				E('pre', { 'class': 'u-slot-out' }, [ msg || _('(no details)') ]),
				E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Close') ]) ])
			]);
		}
	};
}

/* the router's model, as the top bar's user menu shows it */
function model() {
	return document.querySelector('#u-usermenu .u-um-head span')?.textContent || '';
}

function rebooting(st) {
	blackout();
	ui.showModal(_('Installing %s').format(st.latest.tag), [
		E('p', { 'class': 'spinning' }, [ _('Writing the new firmware, then restarting. This takes a few minutes; do not power off the router.') ]),
		/* the Beryl 7 keeps the stock firmware in slot A; the Beryl AX has one firmware */
		/MT3600BE/.test(model()) ? E('p', {}, [ _('The new firmware starts as a trial boot. Once it is up and reachable it makes itself the default again by itself. If it does not come up healthy, the router falls back on its own to the stock firmware kept in slot A, from where OpenWrt can be installed again.') ]) : '',
		E('p', { 'class': 'u-muted' }, [ _('This page reloads when the router answers again.') ])
	]);
}

/* follow the install until the router stops answering (sysupgrade took
   it down), then wait for it to come back. ui.awaitReconnect reloads the
   page as soon as the web server answers, so it starts only once the
   router is down. */
async function awaitDown(st, pm) {
	const r = await untilDown((p) => {
		if (p?.phase == 'verifying') pm.set(_('Checking the image again…'), null);
		if (p?.phase == 'installing') rebooting(st);
	});

	if (r) return pm.fail(r);
	rebooting(st);
	comeBack(pm.pass);
}

/* -> null once the router no longer answers (sysupgrade took it down), or why
   the install failed. One lost answer is no restart: two in a row are. */
async function untilDown(step) {
	const t0 = Date.now();
	let last = null, lost = 0;

	while (Date.now() - t0 < 600000) {
		await sleep(2000);

		let p;

		try { p = (await callStatus())?.progress; lost = 0; }
		catch (e) { if (++lost > 1) break; continue; }

		if (p?.phase == 'failed') return p.error || _('The update process stopped unexpectedly.');
		if (p?.phase != last) step(p);
		last = p?.phase;
	}

	return null;
}

async function run(st, force) {
	const pm = progressModal(st);

	try {
		let r = await callDownload();

		if (!r?.ok && r?.error != 'running') throw new Error(r?.error);

		/* download + verify run in the background; follow progress.json
		   (the CLI wrote "downloading" before it answered) */
		while (true) {
			const p = (await callStatus())?.progress;

			if (p?.tag == st.latest.tag && p.phase == 'ready') break;
			if (p?.phase == 'failed') throw new Error(p.error);
			if (p?.phase == 'cancelled') return ui.hideModal();
			pm.cancellable(p?.phase == 'downloading');
			if (p?.phase == 'downloading') pm.set(_('Downloading %s… %d%%').format(mb(p.total), p.percent ?? 0), p.percent ?? 0);
			else if (p?.phase == 'verifying') pm.set(_('Verifying the image…'), 100);

			await sleep(1000);
		}

		pm.cancellable(false);
		pm.set(_('Verified. Starting the installation…'), null);
		pm.pass = await getPass();
		r = await callInstall(!!force);

		if (!r?.ok) throw new Error(r?.message || r?.error);

		return awaitDown(st, pm);
	}
	catch (e) {
		pm.fail(e?.message || String(e));
	}
}

/* dev builds: an explicit confirmation before anything is downloaded */
function confirmDev(st) {
	const box = E('input', { 'type': 'checkbox' });
	const go = E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'disabled': '' }, [ _('Install the release image') ]);

	box.addEventListener('change', () => { go.disabled = !box.checked; });
	go.addEventListener('click', () => { if (box.checked) run(st, true); });

	ui.showModal(_('Install a release image on a development build?'), [
		devWarning(st),
		E('p', {}, [ _('Your settings are kept, and the update falls back on its own if the new firmware does not come up healthy.') ]),
		E('label', { 'class': 'u-fcheck' }, [ box, E('span', {}, [ _('I understand. Replace %s with the release %s.').format(installedLabel(st), st.latest.tag) ]) ]),
		E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ', go ])
	]);
}

function start(st) {
	if (!st?.latest) return;

	return isDev(st) ? confirmDev(st) : run(st, false);
}

/* "Update Available" with the changelog */
function showRelease(st, popup) {
	const later = () => {
		ui.hideModal();
		if (popup) L.resolveDefault(callDismiss(st.latest.tag), null);
	};

	ui.showModal(_('Update Available'), [
		E('div', { 'class': 'u-upd-head' }, [
			E('div', { 'class': 'u-upd-ver' }, [ st.latest.tag ]),
			E('div', { 'class': 'u-muted' }, [
				[ date(st.latest.published), mb(st.latest.size), _('installed: %s').format(installedLabel(st)) ].filter(Boolean).join(' · ')
			])
		]),
		isDev(st) ? devWarning(st) : '',
		changelog(st),
		E('div', { 'class': 'u-upd-links' }, [ notesLink(st) ]),
		E('div', { 'class': 'button-row' }, [
			E('button', { 'type': 'button', 'class': 'btn', 'click': later }, [ popup ? _('Later') : _('Close') ]), ' ',
			st.available ? E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => start(st) }, [ _('Update') ]) : ''
		])
	], 'u-upd-modal');
}

/*
 * The toast a page shows by itself, UniFi style (top right, under the
 * header): the router, "<device> update available", "Version x is
 * available.", Review Update (the changelog dialog) and a menu with Update
 * Now and Later (Later dismisses this release, as the dialog's did).
 */
function toast(st, board) {
	const beryl = /MT3600BE/.test(board?.model || '') ? 'Beryl 7' : /MT3000/.test(board?.model || '') ? 'Beryl AX' : /MT6000/.test(board?.model || '') ? 'Flint 2' : /BE10000/.test(board?.model || '') ? 'Slate 7 Pro' : null;
	const close = () => {
		node.classList.remove('in');
		window.setTimeout(() => node.remove(), 200);
		document.removeEventListener('click', outside, true);
	};
	const later = () => { close(); L.resolveDefault(callDismiss(st.latest.tag), null); };
	const menu = E('div', { 'class': 'u-utoast-m', 'role': 'menu', 'hidden': '' }, [
		st.available ? E('button', { 'type': 'button', 'role': 'menuitem', 'click': () => { close(); start(st); } }, [ _('Update Now') ]) : '',
		E('button', { 'type': 'button', 'role': 'menuitem', 'click': later }, [ _('Later') ])
	]);
	const more = E('button', { 'type': 'button', 'class': 'u-utoast-more', 'aria-label': _('More'), 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'click': () => {
		menu.hidden = !menu.hidden;
		more.setAttribute('aria-expanded', String(!menu.hidden));
	} });
	const outside = (ev) => { if (!more.contains(ev.target) && !menu.contains(ev.target)) { menu.hidden = true; more.setAttribute('aria-expanded', 'false'); } };

	more.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

	const node = E('div', { 'class': 'u-utoast', 'role': 'status', 'aria-live': 'polite' }, [
		E('div', { 'class': 'u-utoast-g' }, [ beryl
			? E('img', { 'src': `${L.resource('cortex/router-front.png')}?v=${L.env.resource_version}`, 'alt': '', 'width': 56, 'height': 16 })
			: E('span', { 'class': 'u-utoast-i' }) ]),
		E('div', { 'class': 'u-utoast-b' }, [
			E('strong', {}, [ beryl ? _('%s update available').format(beryl) : _('Firmware update available') ]),
			E('p', {}, [ _('Version %s is available.').format(String(st.latest.tag).replace(/^v/, '')) ]),
			E('div', { 'class': 'u-utoast-a' }, [
				E('button', { 'type': 'button', 'class': 'u-utoast-btn', 'click': () => { close(); showRelease(st, true); } }, [ _('Review Update') ]),
				E('span', { 'class': 'u-utoast-mw' }, [ more, menu ])
			])
		])
	]);

	document.addEventListener('click', outside, true);
	document.body.appendChild(node);
	window.requestAnimationFrame(() => window.requestAnimationFrame(() => node.classList.add('in')));
}

/* ------------------------------------------------------------------ */

return baseclass.extend({
	/* exported for the tests and the Firmware tab */
	parse: parse,
	render: render,
	whatsNew: whatsNew,
	toast: (st, board) => { useStyles(); toast(st, board); },
	/* for the Firmware tab's install from a file */
	blackout: blackout,
	getPass: getPass,
	comeBack: comeBack,
	untilDown: untilDown,

	/* -> status, or null without the backend */
	status() {
		return L.resolveDefault(callStatus(), null).then((s) => s?.installed ? s : null);
	},

	/*
	 * Page start (from the theme's menu script): for a signed-in admin,
	 * once per browser session, show the popup when a release is
	 * available and was not dismissed. The check itself is cached on the
	 * router (at most one GitHub request an hour from here).
	 */
	popup() {
		const path = L.env.dispatchpath || [];

		if (!L.env.sessionid || path[0] != 'admin') return Promise.resolve();

		let seen = null, checked = null;

		try { seen = sessionStorage.getItem(SEEN); checked = sessionStorage.getItem(`${SEEN}.checked`); } catch (e) {}

		/* "check" (cached for an hour on the router) once per browser
		   session; every other page only reads the status */
		const q = checked ? callStatus() : callCheck(false);

		try { sessionStorage.setItem(`${SEEN}.checked`, '1'); } catch (e) {}

		return L.resolveDefault(q, null).then((st) => {
			const tag = st?.latest?.tag;

			if (!st?.available || !tag || st.dismissed == tag || seen == tag) return;
			if (st.progress && [ 'downloading', 'verifying', 'installing' ].indexOf(st.progress.phase) >= 0) return;
			if (document.body.classList.contains('modal-overlay-active')) return;

			try { sessionStorage.setItem(SEEN, tag); } catch (e) {}

			useStyles();
			return L.resolveDefault(callBoard(), null).then((b) => toast(st, b));
		});
	},

	/* Settings › System › Firmware: the Updates card */
	card(st, redraw) {
		useStyles();

		if (!st)
			return E('p', { 'class': 'u-muted' }, [ _('The update service (cortex-update) is not installed.') ]);

		const dev = isDev(st);
		const kv = (k, v) => E('div', { 'class': 'u-kv' }, [ E('span', {}, [ k ]), E('span', {}, Array.isArray(v) ? v : [ v ]) ]);
		const msg = E('span', { 'class': 'u-acts-msg', 'role': 'status' });
		const cmp = st.compare;
		const head = st.error ?
			E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [ _('The last check failed: %s').format(st.error) ]) ]) :
			cmp == 'upgrade' ? E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ _('%s is available.').format(st.latest.tag) ]) ]) :
			cmp == 'current' ? E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ _('This router runs the latest release.') ]) ]) :
			cmp == 'unknown' ? E('div', { 'class': 'u-sinfo warn' }, [ E('span', {}, [
				_('This router runs a build that is not a release (%s), so it cannot tell whether %s is newer. Installing it is up to you.').format(installedLabel(st), st.latest.tag) ]) ]) :
			cmp == 'newer' ? E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ _('This router runs a newer build than the latest release.') ]) ]) :
			E('div', { 'class': 'u-sinfo' }, [ E('span', {}, [ _('No release information yet. Check now to ask GitHub.') ]) ]);

		const check = (ev) => {
			const b = ev.currentTarget;

			b.disabled = true;
			dom.content(msg, [ _('Checking…') ]);
			msg.className = 'u-acts-msg';

			const t0 = Date.now();
			const poll = () => this.status().then((s) => {
				if (s?.checking && Date.now() - t0 < 25000)
					return sleep(1000).then(poll);
				return s;
			});

			return callCheck(true).then(() => sleep(800)).then(poll).then((s) => redraw?.(s))
				.catch((e) => { dom.content(msg, [ e.message ]); msg.className = 'u-acts-msg u-bad'; })
				.finally(() => { b.disabled = false; });
		};

		/* settings: staged like every Settings page, applied with Save & Apply */
		const sv = st.settings || {};
		const enabled = E('input', { 'type': 'checkbox', 'checked': sv.enabled ? '' : null });
		const auto = E('input', { 'type': 'checkbox', 'checked': sv.auto_install && !dev ? '' : null, 'disabled': dev ? '' : null });
		const time = E('input', { 'type': 'text', 'class': 'cbi-input-text u-upd-time', 'value': sv.time, 'placeholder': 'HH:MM', 'aria-label': _('Time') });
		const smsg = E('span', { 'class': 'u-acts-msg', 'role': 'status' });
		const sync = () => { time.disabled = !enabled.checked; auto.disabled = dev || !enabled.checked; };
		const save = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time.value.trim())) {
				dom.content(smsg, [ _('Enter a time (HH:MM).') ]);
				smsg.className = 'u-acts-msg u-bad';
				return;
			}

			callSetSettings(enabled.checked, !dev && auto.checked, time.value.trim()).then((r) => {
				if (!r?.ok) throw new Error(r?.error || _('The router refused the change.'));
				dom.content(smsg, [ _('Staged. Use Save & Apply to apply it.') ]);
				smsg.className = 'u-acts-msg u-ok';
			}).catch((e) => { dom.content(smsg, [ e.message ]); smsg.className = 'u-acts-msg u-bad'; });
		} }, [ _('Save') ]);
		const cron = st.cron?.hour != null ? _('Runs at %02d:%02d, a few minutes after the chosen time, so routers do not all ask GitHub at once.').format(st.cron.hour, st.cron.minute) : '';

		enabled.addEventListener('change', sync);
		sync();

		return E('div', { 'class': 'u-slot u-upd' }, [
			head,
			E('div', { 'class': 'u-slot-kv' }, [
				kv(_('Installed'), [ installedLabel(st), ' ', E('span', { 'class': `u-chip${dev ? ' warn' : ''}` }, [ dev ? _('dev build') : _('release') ]) ]),
				kv(_('Latest release'), st.latest ? [ st.latest.tag, st.latest.published ? ` · ${date(st.latest.published)}` : '' ].join('') : '-'),
				kv(_('Last check'), ago(st.last_check)),
				st.progress?.phase == 'ready' ? kv(_('Downloaded'), _('%s, verified').format(st.progress.tag)) : ''
			]),
			E('div', { 'class': 'u-sact' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': check }, [ _('Check now') ]),
				st.latest ? E('button', { 'type': 'button', 'class': 'btn', 'click': () => showRelease(st, false) }, [ _('Changelog') ]) : '',
				st.available ? E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => start(st) }, [ _('Update to %s').format(st.latest.tag) ]) : '',
				msg
			]),
			E('div', { 'class': 'u-fhead' }, [ _('Automatic updates') ]),
			E('div', { 'class': 'u-upd-set' }, [
				E('label', { 'class': 'u-fcheck' }, [ enabled, E('span', {}, [ _('Check for updates every day') ]) ]),
				E('label', { 'class': `u-fcheck${dev ? ' u-fdis' : ''}` }, [ auto, E('span', {}, [ _('Install updates automatically') ]) ]),
				dev ? E('p', { 'class': 'u-fhelp' }, [ _('Not available on a development build: its release image would bring the release defaults (DHCP server on the LAN). Install updates by hand here instead.') ]) :
					E('p', { 'class': 'u-fhelp' }, [ _('Only newer releases are installed, at the check time. Settings are kept, and a new firmware that does not come up healthy falls back by itself.') ]),
				E('label', { 'class': 'u-fcheck' }, [ E('span', {}, [ _('Check time') ]), time ]),
				cron ? E('p', { 'class': 'u-fhelp' }, [ cron ]) : '',
				E('div', { 'class': 'u-sact' }, [ save, smsg ])
			])
		]);
	},

	start: start,
	show: (st) => showRelease(st, false),
	isDev: isDev,
	/* stage the update settings in this session (the setup wizard) */
	setSettings: (enabled, auto, time) => callSetSettings(!!enabled, !!auto, time)
});
