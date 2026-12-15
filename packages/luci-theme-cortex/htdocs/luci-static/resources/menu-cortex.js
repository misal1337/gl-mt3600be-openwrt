'use strict';
'require baseclass';
'require ui';
'require rpc';
'require poll';
'require uci';

/* LuCI re-reads the unsaved changes (uci changes) after every uci.load,
 * through its 'uci-loaded' listener: a page loading 12 configs asked 12
 * times in one batch. Calls made while one is running share its answer. */
{
	const changes = uci.changes;
	let running = null;
	uci.changes = function() {
		return running ??= Promise.resolve(changes.apply(this, arguments)).finally(() => { running = null; });
	};
}

/*
 * Cortex theme navigation: the icon rail (Cortex views, Settings, Logs),
 * the settings navigation that groups every other LuCI page, capsule tabs
 * for the third menu level, the user menu and the phone side sheet.
 * Licensed to the public under the Apache License 2.0.
 */

/* [ menu node under admin, icon, label, group ]. The 10.6 classic rail
   order: Dashboard, Topology, Devices, Client Devices, Ports, AirView,
   Insights, Admins, then Settings and Logs below the divider. AirView and
   Admins open the router's real counterparts (see RAIL_ALIAS). */
const RAIL = [
	[ 'dashboard', 'gauge', _('Dashboard'), 0 ],
	[ 'topology', 'waypoints', _('Topology'), 0 ],
	[ 'devices', 'router', _('Devices'), 0 ],
	[ 'clients', 'monitor-smartphone', _('Client Devices'), 0 ],
	[ 'ports', 'ethernet-port', _('Ports'), 0 ],
	[ 'airview', 'radio-tower', _('AirView'), 0 ],
	[ 'insights', 'chart-column', _('Insights'), 0 ],
	[ 'admins', 'users-round', _('Admins'), 0 ],
	[ 'settings', 'settings', _('Settings'), 1 ],
	[ 'status/logs', 'scroll-text', _('Logs'), 1 ]
];

/* Rail slots without a Cortex view of their own: the first installed page
   wins. AirView is the radio spectrum view (LuCI's channel analysis, else
   the WiFi settings); Admins is the local administrator account. */
const RAIL_ALIAS = {
	airview: [ 'status/channel_analysis', 'settings/wifi' ],
	admins: [ 'settings/management#password', 'system/admin' ]
};

/* Nodes that are not settings pages. */
const NOT_SETTINGS = { dashboard: 1, topology: 1, devices: 1, clients: 1, ports: 1, insights: 1, logout: 1, 'status/logs': 1 };

/*
 * Settings groups. A page goes to the first group listing its exact path
 * ("cat/page"); failing that, to the first group listing its category
 * ("cat"); failing that, to Other, so no installed page is ever hidden.
 */
const GROUPS = [
	[ 'overview', 'layout-grid', _('Overview'), [ 'status/overview' ] ],
	[ 'wifi', 'wifi', _('WiFi'), [ 'network/wireless', 'status/channel_analysis' ] ],
	[ 'networks', 'network', _('Networks'), [ 'network/network', 'network/switch-vlan', 'network/switch', 'network/dhcp', 'network/dns', 'network/routes', 'network' ] ],
	[ 'internet', 'globe', _('Internet'), [ 'network/diagnostics', 'services/ddns' ] ],
	[ 'vpn', 'lock', _('VPN'), [ 'status/wireguard', 'vpn' ] ],
	[ 'security', 'shield', _('Security'), [ 'network/firewall', 'services/adblock-fast', 'services/adblock', 'services/banip' ] ],
	[ 'traffic', 'chart-line', _('Traffic'), [ 'network/sqm', 'services/nlbw', 'status/realtime', 'statistics' ] ],
	[ 'services', 'layers', _('Services'), [ 'services' ] ],
	[ 'system', 'server-cog', _('System'), [ 'system' ] ],
	[ 'status', 'activity', _('Status'), [ 'status' ] ],
	[ 'other', 'puzzle', _('Other'), [] ]
];

/* A divider follows these groups. */
const SEP_AFTER = { overview: 1, traffic: 1 };

/* Native settings pages (luci-app-cortex, admin/settings/*). When they
   exist, every other page moves under "Advanced (LuCI)". The 11.1 sidebar:
   Overview | WiFi, Networks, Internet, VPN, CyberSecure | Policy Engine
   (collapsible) | the router's model: Updates, Management, Phone. A page
   not listed here joins the second section in its menu order; a page with
   pages of its own is a collapsible parent, except in the device section,
   where its pages (Hardware extensions › Phone) are listed directly. */
const NATIVE_SECTION = { overview: 0, policy: 2, updates: 3, management: 3, hardware: 3 };
const NATIVE_ICON = { overview: 'binoculars', wifi: 'wifi', networks: 'network', internet: 'globe', vpn: 'monitor-check', cybersecure: 'shield',
	policy: 'list', zones: 'grid-2x2', objects: 'box', table: 'list-checks', routing: 'route',
	updates: 'hard-drive-download', management: 'server-cog', phone: 'phone',
	multiwan: 'split', mode: 'router', vpnroutes: 'waypoints', parental: 'calendar-days', sharing: 'archive' };
const MODEL = 'cortex.model';

function media() {
	return document.body.getAttribute('data-media') || '';
}

function icon(name, cls) {
	const ns = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(ns, 'svg');
	const use = document.createElementNS(ns, 'use');

	svg.setAttribute('class', cls || 'cx-icon');
	svg.setAttribute('aria-hidden', 'true');
	use.setAttribute('href', `${media()}/icons.svg?v=${L.env.resource_version}#i-${name}`);
	svg.appendChild(use);

	return svg;
}

function byId(id) {
	return document.getElementById(id);
}

/* the setup wizard's first-run marker (luci-app-cortex, rpcd cortex.setup) */
const callSetupStatus = rpc.declare({ object: 'cortex.setup', method: 'status', expect: { '': {} } });
const callBoard = rpc.declare({ object: 'system', method: 'board', expect: { '': {} } });

function store(k, v) {
	try {
		if (v === undefined)
			return localStorage.getItem(k);
		localStorage.setItem(k, v);
	}
	catch (e) {}
	return null;
}

/* the device section's heading: the board model without its vendor
   ("GL.iNet GL-MT3600BE" -> "Beryl 7"), as 11.1 shows "UDM SE" */
function modelName(m) {
	if (/MT3600BE/i.test(m || ''))
		return 'Beryl 7';
	if (/MT3000/i.test(m || ''))
		return 'Beryl AX';
	if (/MT6000/i.test(m || ''))
		return 'Flint 2';

	const w = String(m || '').trim().split(/\s+/);

	return w.length > 1 ? w.slice(1).join(' ') : w[0] || '';
}
const SETUP_SEEN = 'cortex.setup.checked';

/* A tooltip bubble (cascade.css, [data-tip]) is centred above its element:
   near an edge it was cut off by the panel, the card or the window. Moved
   sideways by as much as it sticks out, and below when only there is room. */
function fitTip(el) {
	el.style.removeProperty('--u-tip-x');
	el.classList.remove('u-tip-below');
	const cs = getComputedStyle(el, '::after');
	if (!el.dataset.tip || cs.content == 'none' || cs.transform == 'none') return;
	const px = (k) => parseFloat(cs[k]) || 0, inner = cs.boxSizing != 'border-box';
	const w = px('width') + (inner ? px('paddingLeft') + px('paddingRight') : 0);
	const h = px('height') + (inner ? px('paddingTop') + px('paddingBottom') : 0) + 6;
	const b = { l: 0, t: 0, r: document.documentElement.clientWidth, b: window.innerHeight };
	for (let n = el; n && n != document.body && n != document.documentElement; n = n.parentElement) {
		const s = getComputedStyle(n);
		/* (the element's own overflow clips its bubble too) */
		if (s.overflowX != 'visible' || s.overflowY != 'visible') {
			const q = n.getBoundingClientRect();
			b.l = Math.max(b.l, q.left); b.r = Math.min(b.r, n == el ? q.right : q.left + n.clientLeft + n.clientWidth);
			b.t = Math.max(b.t, q.top); b.b = Math.min(b.b, q.bottom);
		}
		if (s.position == 'fixed') break;
	}
	const q = el.getBoundingClientRect(), left = q.left + q.width / 2 - w / 2;
	const x = Math.max(Math.min(left, b.r - 8 - w), b.l + 8) - left;
	if (Math.abs(x) >= 1) el.style.setProperty('--u-tip-x', `${Math.round(x)}px`);
	if (q.top - h < b.t && q.bottom + h <= b.b) el.classList.add('u-tip-below');
}

/* Phones: a table wider than its place turns into cards, one per row with
   the column's name over each value (cascade.css, .u-fit), instead of
   hiding columns off the screen. Measured, not guessed from the screen's
   width: a narrow table stays a table. */
function fitTables() {
	const phone = window.matchMedia('(max-width: 768px)');
	let due = false;

	const label = (table) => {
		const names = [ ...table.querySelectorAll(':scope > thead > tr:last-child > th') ].map((th) => th.textContent.trim());
		table.querySelectorAll(':scope > tbody > tr').forEach((tr) => [ ...tr.children ].forEach((td, i) => {
			const name = td.colSpan > 1 ? '' : names[i] || '', text = td.textContent.trim();
			if (td.getAttribute('data-th') !== name) td.setAttribute('data-th', name);
			td.classList.toggle('u-none', (text == '' || text == '-') && !td.querySelector('svg, img, button, input, select, i, .u-dot'));
			td.classList.toggle('u-first', !!name && ![ ...tr.children ].slice(0, i).some((x, k) => names[k]));
		}));
	};
	const run = () => {
		due = false;
		document.querySelectorAll('.u-stbl-wrap, .u-tbl-viewport').forEach((w) => {
			const table = w.querySelector(':scope > table');
			const was = w.classList.contains('u-fit');

			if (!table || !phone.matches) { if (was) w.classList.remove('u-fit'); return; }
			if (w.closest('.u-stlog') || !w.clientWidth) return;
			w.classList.remove('u-fit');
			if (table.scrollWidth > w.clientWidth + 1 || w.scrollWidth > w.clientWidth + 1) {
				label(table);
				w.classList.add('u-fit');
			}
		});
	};
	const ask = () => { if (!due && (phone.matches || document.querySelector('.u-fit'))) { due = true; requestAnimationFrame(run); } };

	new MutationObserver((l) => { if (l.some((m) => !m.target.closest?.('svg'))) ask(); }).observe(document.body, { childList: true, subtree: true });
	window.addEventListener('resize', ask, { passive: true });
	ask();
}

return baseclass.extend({
	__init__() {
		fitTables();
		this.bindChrome();
		this.quietLinks();
		this.quietApply();
		/* the top bar's clock: the router's time (luci-app-cortex), logged in only */
		const ck = document.getElementById('u-clock');
		if (ck && L.env.sessionid)
			L.require('cortex.clock').then((c) => c.header(ck)).catch(() => {});
		ui.menu.load().then((tree) => { this.render(tree); return this.setupGate(tree); })
			/* firmware update popup (luci-app-cortex + cortex-update), after the
			   frame; never over the setup wizard or while moving to it */
			.then((wizard) => wizard ? null : L.require('cortex.update').then((u) => u.popup())).catch(() => {});
	},

	/*
	 * The setup wizard (admin/setup) opens by itself once per login (browser
	 * session and LuCI session), while the router has not finished or skipped
	 * it (cortex.setup.done). -> true on the wizard page or when moving
	 * there. Without the wizard's menu node (package or ACL missing) it
	 * asks nothing.
	 */
	setupGate(tree) {
		const path = L.env.dispatchpath || [];
		const node = tree?.children?.admin?.children?.setup;

		if (path[0] != 'admin' || !L.env.sessionid)
			return Promise.resolve(false);
		if (path[1] == 'setup')
			return Promise.resolve(true);
		if (!node?.satisfied)
			return Promise.resolve(false);

		try {
			if (sessionStorage.getItem(`${SETUP_SEEN}.${L.env.sessionid}`))
				return Promise.resolve(false);
			sessionStorage.setItem(`${SETUP_SEEN}.${L.env.sessionid}`, '1');
		}
		catch (e) {
			return Promise.resolve(false);
		}

		return L.resolveDefault(callSetupStatus(), null).then((st) => {
			if (st?.done !== false)
				return false;

			location.href = L.url('admin/setup');
			return true;
		});
	},

	/*
	 * Apply progress as a toast, as UniFi shows it: "Applying changes…" with
	 * a spinner (no rollback countdown), then "Changes applied" with a tick,
	 * and the page stays visible. Only LuCI's plain progress and success
	 * notices move to the toast; anything that needs a decision (rollback,
	 * connectivity change, unreachable, failures) is still LuCI's dialog.
	 */
	quietApply() {
		const ch = ui.changes;
		const orig = ch.displayStatus;
		const pre = (s) => s.split('%')[0].replace(/[\s…]+$/, '');
		const MAP = [
			[ pre(_('Starting configuration apply…')), 'busy', _('Applying changes…') ],
			[ pre(_('Applying configuration changes… %ds')), 'busy', _('Applying changes…') ],
			[ pre(_('Configuration changes applied.')), 'ok', _('Changes applied') ],
			[ pre(_('Reverting configuration…')), 'busy', _('Reverting changes…') ],
			[ pre(_('Changes have been reverted.')), 'ok', _('Changes reverted') ],
			[ pre(_('There are no changes to apply')), 'info', _('No changes to apply') ]
		];
		let box = null;
		const show = (kind, text) => {
			if (!box) {
				box = E('div', { 'id': 'u-toast', 'class': 'u-toast', 'role': 'status', 'aria-live': 'polite' }, [ E('span', { 'class': 'u-toast-i', 'aria-hidden': 'true' }), E('span', { 'class': 'u-toast-t' }) ]);
				document.body.appendChild(box);
				requestAnimationFrame(() => box && box.classList.add('in'));
			}
			box.dataset.kind = kind;
			if (box.lastChild.textContent != text)
				box.lastChild.textContent = text;
			/* LuCI reloads the page right after success: carry the toast over */
			try { kind == 'ok' ? sessionStorage.setItem('u-toast', text) : sessionStorage.removeItem('u-toast'); } catch (e) {}
		};
		const hide = () => {
			if (!box)
				return;
			const b = box;
			box = null;
			b.classList.remove('in');
			window.setTimeout(() => b.remove(), 250);
		};

		let carried = null;
		try { carried = sessionStorage.getItem('u-toast'); sessionStorage.removeItem('u-toast'); } catch (e) {}
		if (carried) {
			show('ok', carried);
			try { sessionStorage.removeItem('u-toast'); } catch (e) {}
			window.setTimeout(() => box?.dataset.kind == 'ok' && hide(), 2500);
		}

		ch.displayStatus = function(type, content) {
			const t = String(type || '');
			const text = (Array.isArray(content) ? '' : content?.textContent || '').trim();
			const hit = /^notice\b/.test(t) && (!content ? [ '', 'busy', _('Applying changes…') ] : MAP.find((m) => m[0] && text.indexOf(m[0]) == 0));

			if (hit) {
				/* LuCI pauses polling while its dialog is up; keep that */
				if (!this.was_polling) {
					this.was_polling = poll.active();
					poll.stop();
				}
				ui.hideModal();
				show(hit[1], hit[2]);
				return;
			}

			hide();
			return orig.call(this, type, content);
		};
	},

	bindChrome() {
		const body = document.body;
		const user = byId('u-user');
		const menu = byId('u-usermenu');
		const scrim = byId('u-scrim');
		const root = document.documentElement;

		const closeMenu = () => {
			if (!menu || menu.hidden)
				return;

			menu.hidden = true;
			user.setAttribute('aria-expanded', 'false');
		};

		const syncMode = () => {
			const m = root.getAttribute('data-cx-mode') || 'auto';

			menu?.querySelectorAll('[data-mode]').forEach((b) =>
				b.setAttribute('aria-pressed', String(b.getAttribute('data-mode') == m)));
		};

		user?.addEventListener('click', (ev) => {
			ev.stopPropagation();
			menu.hidden = !menu.hidden;
			user.setAttribute('aria-expanded', String(!menu.hidden));
			syncMode();
		});

		menu?.addEventListener('click', (ev) => {
			const b = ev.target.closest('[data-mode]');

			/* a link (Reboot, Terminal, Log out) must reach the document: quietLinks
			   follows it there (the link gave its href up on hover) */
			if (ev.target.closest('a'))
				return;
			ev.stopPropagation();

			if (b && typeof window.cortexSetMode == 'function') {
				window.cortexSetMode(b.getAttribute('data-mode'));
				syncMode();
			}
		});

		document.addEventListener('click', closeMenu);
		scrim?.addEventListener('click', () => body.classList.remove('u-side-open'));
		document.addEventListener('keydown', (ev) => {
			if (ev.key == 'Escape') {
				closeMenu();
				body.classList.remove('u-side-open');
			}
		});
	},

	/*
	 * No link address in the browser's status bubble: it covered the
	 * bottom of the page (the rail's lower icons, a panel's last rows)
	 * whenever the pointer rested on a link. A page cannot hide it while
	 * the link has an href, so a link of this interface gives its href up
	 * when the pointer (or the keyboard) reaches it and is followed here:
	 * a click goes there, Ctrl/Cmd/Shift-click and a middle click open a
	 * new tab, Enter follows it. A link whose own handler cancels the click
	 * keeps doing what it did; downloads, new-window links and links to
	 * other sites are left alone.
	 */
	quietLinks() {
		const quiet = (a) => {
			if (!a || a.dataset.cxHref != null || !a.hasAttribute('href') || a.hasAttribute('download') || a.target == '_blank')
				return;
			const h = a.getAttribute('href');
			if (!h || /^(javascript|mailto|tel):/i.test(h)) return;
			let u;
			try { u = new URL(h, location.href); } catch (e) { return; }
			if (u.origin != location.origin) return;
			a.dataset.cxHref = u.href;
			a.removeAttribute('href');
			a.setAttribute('role', a.getAttribute('role') || 'link');
			if (!a.hasAttribute('tabindex')) a.tabIndex = 0;
		};
		const go = (a, ev, tab) => {
			if (ev.defaultPrevented) return;
			ev.preventDefault();
			if (tab) window.open(a.dataset.cxHref, '_blank', 'noopener');
			else location.href = a.dataset.cxHref;
		};

		document.addEventListener('pointerover', (ev) => quiet(ev.target.closest?.('a')), true);
		document.addEventListener('pointerover', (ev) => {
			const el = ev.target.closest?.('[data-tip]');
			/* once on entering it, not for every child */
			if (el && !el.contains(ev.relatedTarget)) fitTip(el);
		}, { passive: true });
		document.addEventListener('focusin', (ev) => quiet(ev.target.closest?.('a')), true);
		document.addEventListener('click', (ev) => {
			const a = ev.target.closest?.('a[data-cx-href]');
			if (a && ev.button == 0) go(a, ev, ev.ctrlKey || ev.metaKey || ev.shiftKey);
		});
		document.addEventListener('auxclick', (ev) => {
			const a = ev.target.closest?.('a[data-cx-href]');
			if (a && ev.button == 1) go(a, ev, true);
		});
		document.addEventListener('keydown', (ev) => {
			const a = ev.key == 'Enter' && ev.target.closest?.('a[data-cx-href]');
			if (a) go(a, ev, ev.ctrlKey || ev.metaKey);
		});
	},

	render(tree) {
		const admin = ui.menu.getChildren(tree).filter((m) => m.name == 'admin')[0];

		if (!admin)
			return;

		const path = L.env.dispatchpath || [];
		const cats = ui.menu.getChildren(admin);
		const pages = this.settingsPages(cats);
		const native = pages.filter((p) => p.cat == 'settings');
		const groups = this.groupPages(pages.filter((p) => p.cat != 'settings'));
		const first = native[0] || (groups.length ? groups[0].pages[0] : null);

		this.renderRail(cats, path, first);

		if (document.body.classList.contains('u-k-set'))
			this.renderSettingsNav(groups, path, native);

		this.renderTabs(tree, path);
	},

	/* Every LuCI page that belongs under Settings, as { key, url, title }. */
	settingsPages(cats) {
		const out = [];

		cats.forEach((cat) => {
			if (NOT_SETTINGS[cat.name])
				return;

			const kids = ui.menu.getChildren(cat);

			if (!kids.length) {
				out.push({ key: cat.name, cat: cat.name, url: L.url('admin', cat.name), title: _(cat.title) });
				return;
			}

			kids.forEach((kid) => {
				const key = `${cat.name}/${kid.name}`;
				/* a native section with pages of its own (Policy Engine) */
				const sub = cat.name == 'settings' ? ui.menu.getChildren(kid).map((k) => ({
					key: `${key}/${k.name}`, name: k.name, url: L.url('admin', cat.name, kid.name, k.name), title: _(k.title) })) : [];

				if (!NOT_SETTINGS[key])
					out.push({ key: key, cat: cat.name, url: L.url('admin', cat.name, kid.name), title: _(kid.title), kids: sub.length ? sub : null });
			});
		});

		return out;
	},

	groupPages(pages) {
		const groups = GROUPS.map(([ name, ic, title, keys ]) => ({ name, icon: ic, title, keys, pages: [] }));
		const byGroup = (p) =>
			groups.filter((g) => g.keys.indexOf(p.key) >= 0)[0] ||
			groups.filter((g) => g.keys.indexOf(p.cat) >= 0)[0] ||
			groups[groups.length - 1];

		pages.forEach((p) => byGroup(p).pages.push(p));

		/* Keep the order of the group's list, then the menu order. */
		groups.forEach((g) => {
			const rank = (p) => { const i = g.keys.indexOf(p.key); return i < 0 ? 999 : i; };
			g.pages = g.pages.map((p, i) => [ rank(p), i, p ]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
		});

		return groups.filter((g) => g.pages.length);
	},

	renderRail(cats, path, firstSettings) {
		const top = byId('u-railtop');
		const bot = byId('u-railbot');
		const has = {};

		if (!top || !bot)
			return;

		cats.forEach((c) => {
			has[c.name] = c;

			const logs = c.name == 'status' ? ui.menu.getChildren(c).filter((k) => k.name == 'logs')[0] : null;

			/* The Cortex event list, when installed, is the Logs landing tab. */
			if (logs)
				has['status/logs'] = c.children?.logs?.children?.events ? 'status/logs/events' : 'status/logs';
		});

		const node = (key) => key.split('/').reduce((n, k) => n?.children?.[k], { children: has });

		RAIL.forEach(([ name, ic, label, group ]) => {
			let href, active;

			if (RAIL_ALIAS[name]) {
				const to = RAIL_ALIAS[name].filter((k) => node(k.split('#')[0]))[0];

				if (!to)
					return;

				const [ key, frag ] = to.split('#');

				href = L.url.apply(L, [ 'admin' ].concat(key.split('/'))) + (frag ? `#${frag}` : '');
				active = !frag && key.split('/').every((p, i) => path[i + 1] == p);
			}
			else if (name == 'settings') {
				if (!firstSettings)
					return;

				href = firstSettings.url;
				active = document.body.classList.contains('u-k-set') &&
					!(path[1] == 'status' && path[2] == 'channel_analysis') && !(path[1] == 'system' && path[2] == 'admin');
			}
			else if (!has[name]) {
				return;
			}
			else {
				const parts = name.split('/');

				href = L.url.apply(L, [ 'admin' ].concat(typeof has[name] == 'string' ? has[name].split('/') : parts));
				active = parts.every((p, i) => path[i + 1] == p);
			}

			(group ? bot : top).appendChild(E('li', {}, E('a', {
				'class': `u-rail-i${active ? ' active' : ''}`,
				'href': href,
				'data-label': label,
				'aria-label': label,
				'aria-current': active ? 'page' : null
			}, [ icon(ic) ])));
		});
	},

	renderSettingsNav(groups, path, native) {
		const list = byId('u-snav-list');
		const query = byId('u-snav-q');
		const cur = (p) => (p.key == path[1] && path.length <= 3) || p.key == `${path[1]}/${path[2]}` || p.key == path.slice(1, 4).join('/');
		let current = null;

		if (!list)
			return;

		const draw = (q) => {
			const nodes = [];

			q = (q || '').trim().toLowerCase();

			if (native.length)
				return list.replaceChildren(...this.nativeNav(groups, native, cur, q, (c) => current = current || c));

			groups.forEach((g) => {
				const hit = (p) => !q || g.title.toLowerCase().indexOf(q) >= 0 || p.title.toLowerCase().indexOf(q) >= 0;
				const shown = g.pages.filter(hit);
				const isCur = g.pages.some(cur);

				if (!shown.length)
					return;

				if (isCur && !current)
					current = { group: g, page: g.pages.filter(cur)[0] };

				const subs = (q || isCur) && g.pages.length > 1;

				nodes.push(E('li', {}, [
					E('a', {
						'class': `u-snav-i${isCur ? ' active' : ''}`,
						'href': shown[0].url
					}, [ icon(g.icon), E('span', {}, [ g.title ]) ]),
					subs ? E('ul', { 'class': 'u-snav-sub' }, shown.map((p) => E('li', {}, E('a', {
						'class': cur(p) ? 'active' : null,
						'href': p.url
					}, [ p.title ])))) : ''
				]));

				if (SEP_AFTER[g.name] && !q)
					nodes.push(E('li', { 'class': 'u-snav-sep', 'role': 'separator' }));
			});

			list.replaceChildren(...nodes);
		};

		draw('');
		query?.addEventListener('input', () => draw(query.value));

		/* Phone: a menu button with the page's name above the content opens
		   the navigation as a sheet over the page (it floated over the
		   content's corner and covered the first words). */
		const main = byId('maincontent');

		if (main) {
			const crumbs = current ? [ current.group.title ].concat(current.page && current.group.pages.length > 1 ? [ current.page.title ] : []) : [];

			main.insertBefore(E('button', {
				'type': 'button',
				'class': 'u-setbar',
				'aria-label': crumbs.length ? `${_('Settings')} › ${crumbs.join(' › ')}` : _('Settings'),
				'click': () => document.body.classList.add('u-side-open')
			}, [ icon('menu'), E('span', {}, [ crumbs.length ? crumbs.join(' › ') : _('Settings') ]) ]), main.firstChild);
		}

		list.addEventListener('click', (ev) => {
			if (ev.target.closest('a'))
				document.body.classList.remove('u-side-open');
		});
	},

	/* Native pages in their 11.1 sections, then "Advanced (LuCI)" holding
	   the grouped LuCI pages. */
	nativeNav(groups, native, cur, q, setCur) {
		const hit = (t) => !q || t.toLowerCase().indexOf(q) >= 0;
		const nodes = [];
		const advCur = groups.some((g) => g.pages.some(cur));
		const sections = [ [], [], [], [] ];
		const sep = () => E('li', { 'class': 'u-snav-sep', 'role': 'separator' });
		const row = (p, name, crumb) => {
			const c = cur(p);

			if (c)
				setCur({ group: crumb, page: p });

			return E('li', {}, E('a', { 'class': `u-snav-i${c ? ' active' : ''}`, 'href': p.url, 'aria-current': c ? 'page' : null },
				[ icon(NATIVE_ICON[name] || 'settings'), E('span', {}, [ p.title ]) ]));
		};

		native.forEach((p) => {
			const name = p.key.split('/')[1];

			sections[NATIVE_SECTION[name] ?? 1].push(Object.assign({ name }, p));
		});

		sections.forEach((sec, i) => {
			const items = [];

			sec.forEach((p) => {
				const kids = (p.kids || []).filter((k) => hit(k.title) || hit(p.title));

				if (p.kids && i == 3)
					return kids.forEach((k) => items.push(row(k, k.name, { title: k.title, pages: [ k ] })));

				if (!p.kids)
					return hit(p.title) ? items.push(row(p, p.name, { title: p.title, pages: [ p ] })) : null;

				if (!kids.length)
					return;

				/* a collapsible parent (Policy Engine); searching or one of
				   its pages being open shows its pages */
				const id = `u-snav-${p.name}`;
				let shut = !q && !p.kids.some(cur) && store(`cortex.snav.${p.name}`) == '1';
				const sub = E('ul', { 'class': 'u-snav-kids', 'id': id, 'hidden': shut ? '' : null },
					kids.map((k) => row(k, k.name, { title: p.title, pages: p.kids })));
				const btn = E('button', { 'type': 'button', 'class': 'u-snav-i u-snav-par', 'aria-expanded': String(!shut), 'aria-controls': id, 'click': () => {
					shut = !shut;
					sub.hidden = shut;
					btn.setAttribute('aria-expanded', String(!shut));
					store(`cortex.snav.${p.name}`, shut ? '1' : '');
				} }, [ icon(NATIVE_ICON[p.name] || 'list'), E('span', {}, [ p.title ]), icon('chevron-up', 'cx-icon u-snav-chev') ]);

				items.push(E('li', {}, [ btn, sub ]));
			});

			if (!items.length)
				return;

			if (nodes.length)
				nodes.push(sep());

			if (i == 3)
				nodes.push(this.modelCap());

			nodes.push(...items);
		});

		const adv = groups.map((g) => {
			const shown = g.pages.filter((p) => hit(p.title) || hit(g.title));
			const isCur = g.pages.some(cur);

			if (!shown.length)
				return '';

			if (isCur)
				setCur({ group: { title: `${_('Advanced')} › ${g.title}`, pages: g.pages }, page: g.pages.filter(cur)[0] });

			return E('li', {}, [
				E('a', { 'class': isCur ? 'cur' : null, 'href': shown[0].url }, [ g.title ]),
				(isCur || q) && g.pages.length > 1 ? E('ul', { 'class': 'u-snav-sub' }, shown.map((p) => E('li', {}, E('a', {
					'class': cur(p) ? 'active' : null, 'href': p.url }, [ p.title ])))) : ''
			]);
		}).filter(Boolean);

		if (adv.length) {
			if (nodes.length && !nodes[nodes.length - 1].classList.contains('u-snav-sep'))
				nodes.push(E('li', { 'class': 'u-snav-sep', 'role': 'separator' }));

			nodes.push(E('li', {}, [
				E('a', { 'class': `u-snav-i${advCur ? ' active' : ''}`, 'href': groups[0].pages[0].url },
					[ icon('layers'), E('span', {}, [ _('Advanced (LuCI)') ]) ]),
				advCur || q ? E('ul', { 'class': 'u-snav-sub u-snav-adv' }, adv) : ''
			]));
		}

		return nodes;
	},

	/* the device section's caption: the model, kept per browser so the
	   heading does not jump on the next page */
	modelCap() {
		const cap = E('li', { 'class': 'u-snav-cap' }, [ store(MODEL) || _('Router') ]);

		this.board = this.board || L.resolveDefault(callBoard(), {});
		this.board.then((b) => {
			const m = modelName(b?.model);

			if (m) {
				cap.textContent = m;
				store(MODEL, m);
			}
		});

		return cap;
	},

	/* Third menu level and deeper: capsule tabs above the page. */
	/* Walks the raw tree: getChildren() swaps an alias node's children for
	   its target's, which would hide e.g. System Log | Kernel Log. */
	renderTabs(tree, path) {
		let node = tree;

		for (let i = 0; node && i < 3; i++)
			node = node.children?.[path[i]];

		/* native settings sections list their pages in the settings navigation;
		   LG01: the Cortex Logs page has no tab strip (10.6), its System Log
		   and Kernel Log stay reachable from the page's advanced links */
		const events = path[1] == 'status' && path[2] == 'logs' && path[3] == 'events';

		if (node && path.length >= 3 && path[1] != 'settings' && !events)
			this.renderTabMenu(node, path.slice(0, 3).join('/'), 0);
	},

	renderTabMenu(node, url, level) {
		const container = byId('tabmenu');
		const children = ui.menu.getChildren(node);
		const ul = E('ul', { 'class': 'tabs' });
		let activeNode = null;

		if (!container)
			return;

		children.forEach((child) => {
			const isActive = (L.env.dispatchpath[3 + level] == child.name);

			ul.appendChild(E('li', { 'class': `tabmenu-item-${child.name}${isActive ? ' active' : ''}` }, [
				E('a', { 'href': L.url(url, child.name) }, [ _(child.title) ])
			]));

			if (isActive)
				activeNode = child;
		});

		if (!ul.children.length)
			return;

		container.appendChild(ul);
		container.style.display = '';

		if (activeNode)
			this.renderTabMenu(activeNode, `${url}/${activeNode.name}`, level + 1);
	}
});
