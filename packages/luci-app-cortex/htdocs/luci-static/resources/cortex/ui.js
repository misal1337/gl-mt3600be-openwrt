'use strict';
'require baseclass';
'require dom';
'require fs';
'require cortex.data as data';
'require cortex.chart as cchart';

/*
 * Shared building blocks for the Cortex views: the side filter panel,
 * capsule switches, filter groups, the list table, the properties panel,
 * empty states and the area chart (cortex/chart.js). Styles are in cortex/app.css and
 * the theme's primitives. Licensed to the public under the Apache License 2.0.
 */

const NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs) {
	const el = document.createElementNS(NS, tag);

	Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));

	return el;
}

function store(key, val) {
	try {
		if (val === undefined)
			return JSON.parse(localStorage.getItem(key));

		localStorage.setItem(key, JSON.stringify(val));
	}
	catch (e) {}

	return null;
}

const Table = baseclass.extend({
	/*
	 * cols: [{ key, title, cls, tip, render(row), value(row), hidden, phone, fixed, action, w }]
	 * w: the column's width in px (cells beyond it are cut with an ellipsis).
	 * opts: { id, rowKey, onclick(row), canOpen(row), noData, unavailable(), empty(), noun }
	 * noData and unavailable() supply [title, text] for an empty or unavailable source.
	 */
	__init__(cols, opts) {
		this.cols = cols;
		this.opts = opts || {};
		this.sort = store(`cortex.sort.${this.opts.id}`) || { key: null, dir: 1 };
		this.shown = store(`cortex.cols.${this.opts.id}`);
		this.selected = null;
		this.page = 0;
		this.pageSize = 25;
		this.pageTable = this.opts.id;
		this.filtered = false;
		this.status = E('div', { 'class': 'u-note', 'role': 'status' });
		this.content = E('div', { 'class': 'u-tbl-viewport' });
		/* CL06: the table and its headers stay when nothing matches; the
		   status line sits under the headers. */
		this.node = E('div', { 'class': 'u-tbl-wrap' }, [ this.content, this.status ]);
		this.range = E('span', { 'role': 'status' });
		this.previous = this.pageButton(_('Previous'), -1);
		this.next = this.pageButton(_('Next'), 1);
		this.size = E('select', { 'change': (ev) => {
			this.pageSize = Number(ev.target.value);
			this.page = 0;
			this.update(this.rows);
			this.content.scrollTop = 0;
		} }, [ 25, 50, 100 ].map((n) => E('option', { 'value': n }, [ String(n) ])));
		this.foot = E('div', { 'class': 'u-tbl-foot', 'hidden': '' }, [
			E('div', { 'class': 'u-tbl-pager' }, [ this.previous, this.range, this.next,
				E('label', { 'class': 'u-tbl-pagesize' }, [ _('Rows per page'), this.size ]) ])
		]);
	},

	pageButton(label, step) {
		return E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			this.page += step;
			this.update(this.rows);
			this.content.scrollTop = 0;
		} }, [ label ]);
	},

	visible(c) {
		return c.fixed || (this.shown ? this.shown.indexOf(c.key) >= 0 : !c.hidden);
	},

	value(c, r) {
		const v = c.value ? c.value(r) : r[c.key];

		return (v == null || v === '') ? null : v;
	},

	showEmpty() {
		if (this.opts.empty) {
			dom.content(this.status, this.opts.empty());
			return;
		}

		const unavailable = this.opts.unavailable?.();
		const kind = unavailable ? 'unavailable' : this.filtered ? 'no-matches' : 'no-data';
		const [ title, text ] = unavailable || (this.filtered
			? [ _('No matching results'), _('Try a different search or clear the filters.') ]
			: this.opts.noData || [ _('No data available') ]);

		/* Keep the live region mounted and announce a status only when it changes. */
		if (this.status.dataset.emptyKind !== kind || this.status.textContent !== title + (text || '')) {
			this.status.dataset.emptyKind = kind;
			dom.content(this.status, [ E('strong', {}, [ title ]), text ? E('span', {}, [ text ]) : '' ]);
		}
	},

	update(rows, filtered = this.filtered) {
		this.rows = rows;
		this.filtered = !!filtered;

		if (this.pageTable !== this.opts.id) {
			this.pageTable = this.opts.id;
			this.page = 0;
		}

		const cols = this.cols.filter((c) => this.visible(c));
		const s = this.sort;
		const active = document.activeElement;
		const focusKey = this.node.contains(active) ? active.getAttribute('data-table-focus') : null;
		let list = rows;

		if (s.key) {
			const c = this.cols.filter((x) => x.key == s.key)[0];

			if (c)
				list = rows.slice().sort((a, b) => {
					const x = this.value(c, a), y = this.value(c, b);

					if (x == null || y == null)
						return (x == null) - (y == null);

					return s.dir * ((typeof x == 'number' && typeof y == 'number') ? x - y :
						String(x).localeCompare(String(y), undefined, { numeric: true }));
				});
		}

		const lastPage = Math.max(0, Math.ceil(list.length / this.pageSize) - 1);
		this.page = Math.max(0, Math.min(this.page, lastPage));
		const start = this.page * this.pageSize;
		const end = Math.min(start + this.pageSize, list.length);

		const head = E('tr', {}, cols.map((c) => E('th', {
			'class': [ c.cls, c.phone ? 'u-ph' : '', s.key == c.key ? 'sorted' : '' ].join(' '),
			'scope': 'col',
			'data-tip': c.tip || null,
			'style': c.w ? `width:${c.w}px;min-width:${c.w}px` : null,
			'aria-sort': s.key == c.key ? (s.dir > 0 ? 'ascending' : 'descending') : null,
			'click': c.title ? () => {
				this.sort = { key: c.key, dir: (s.key == c.key) ? -s.dir : 1 };
				store(`cortex.sort.${this.opts.id}`, this.sort);
				this.page = 0;
				this.update(this.rows);
				this.content.scrollTop = 0;
			} : null
		}, c.title ? E('button', {
			'type': 'button', 'class': 'u-tbl-sort', 'data-table-focus': `sort:${c.key}`
		}, [ c.title, s.key == c.key ? data.icon(s.dir > 0 ? 'arrow-up' : 'arrow-down') : '' ]) : '')));

		const key = this.opts.rowKey || 'id';

		dom.content(this.content, E('table', { 'class': 'u-tbl' }, [
			E('thead', {}, head),
			E('tbody', {}, list.slice(start, end).map((r) => {
				const openable = this.opts.onclick && (!this.opts.canOpen || this.opts.canOpen(r));

				return E('tr', {
					'class': [ openable ? 'u-click' : '', this.selected == r[key] ? 'sel' : '', r.online === false ? 'off' : '' ].join(' '),
					'data-key': r[key],
					'click': openable ? () => this.opts.onclick(r) : null
				}, cols.map((c) => {
					const v = c.render ? c.render(r) : this.value(c, r);
					const content = (v == null || v === '') ? '-' : v;

					return E('td', { 'class': [ c.cls, c.phone ? 'u-ph' : '' ].join(' '), 'style': c.w ? `max-width:${c.w}px` : null }, [
						openable && c.action ? E('button', {
							'type': 'button', 'class': 'u-tbl-action', 'data-table-focus': `row:${r[key]}`
						}, [ content ]) : content
					]);
				}));
			}))
		]));

		if (focusKey) {
			const target = this.node.querySelector(`[data-table-focus="${CSS.escape(focusKey)}"]`);
			target?.focus({ preventScroll: true });
		}

		if (!list.length) {
			this.showEmpty();
			this.foot.hidden = true;
			return;
		}
		if (this.status.hasChildNodes()) {
			delete this.status.dataset.emptyKind;
			dom.content(this.status, '');
		}

		this.foot.hidden = false;
		const range = _('%d–%d of %d').format(start + 1, end, list.length);
		const caption = [ range, this.opts.noun ].filter(Boolean).join(' ');

		if (this.range.textContent !== caption)
			this.range.textContent = caption;

		this.previous.disabled = this.page === 0;
		this.next.disabled = this.page === lastPage;

		if (active === this.previous && this.previous.disabled)
			(this.next.disabled ? this.size : this.next).focus();
		else if (active === this.next && this.next.disabled)
			(this.previous.disabled ? this.size : this.previous).focus();
	},

	select(k) {
		this.selected = k;
		this.node.querySelectorAll('tbody tr').forEach((tr) => tr.classList.toggle('sel', tr.getAttribute('data-key') == k));
	},

	/*
	 * Customize Columns (A03): an editor beside the list, not a dialog:
	 * All, one checkbox per optional column, Restore (the defaults) and
	 * Done. Calling it again closes it.
	 */
	customize() {
		if (this.picker)
			return this.closePicker(true);

		const cols = this.cols.filter((c) => !c.fixed && c.title);
		const id = `u-cc-${this.opts.id}`;
		const save = (on) => {
			this.shown = on;
			store(`cortex.cols.${this.opts.id}`, on);
			if (this.rows)
				this.update(this.rows);
			draw();
		};
		const all = E('input', { 'type': 'checkbox', 'change': (ev) => save(ev.target.checked ? cols.map((c) => c.key) : []) });
		const boxes = cols.map((c) => E('input', { 'type': 'checkbox', 'change': (ev) => {
			const on = cols.filter((x) => x !== c && this.visible(x)).map((x) => x.key);

			if (ev.target.checked)
				on.push(c.key);

			save(on);
		} }));
		const done = E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.closePicker(true) }, [ _('Done') ]);
		const restore = E('button', { 'type': 'button', 'class': 'u-link', 'click': () => { save(null); done.focus(); } }, [ _('Restore') ]);
		const draw = () => {
			const n = cols.filter((c) => this.visible(c)).length;

			all.checked = n == cols.length;
			all.indeterminate = n > 0 && n < cols.length;
			boxes.forEach((b, i) => b.checked = this.visible(cols[i]));
			restore.disabled = this.shown == null;
		};

		this.opener = document.activeElement;
		this.picker = E('div', { 'class': 'u-colpick', 'role': 'group', 'aria-labelledby': id, 'keydown': (ev) => {
			if (ev.key == 'Escape') {
				ev.stopPropagation();
				this.closePicker(true);
			}
		} }, [
			E('div', { 'class': 'u-colpick-h', 'id': id }, [ _('Customize Columns') ]),
			E('div', { 'class': 'u-colpick-l' }, [ all ].concat(boxes).map((b, i) =>
				E('label', { 'class': 'u-check' }, [ b, E('span', {}, [ i ? cols[i - 1].title : _('All') ]) ]))),
			E('div', { 'class': 'u-colpick-a' }, [ restore, done ])
		]);
		draw();
		this.node.prepend(this.picker);
		this.node.classList.add('u-cc-on');

		/* A list that starts lower down (Insights) gets a shorter box, so
		   Restore and Done are on screen without scrolling. */
		const room = innerHeight - this.picker.getBoundingClientRect().top - 12;

		if (room < this.picker.offsetHeight)
			this.picker.style.height = `${Math.max(room, 240)}px`;

		all.focus({ preventScroll: true });
	},

	closePicker(refocus) {
		this.picker?.remove();
		this.picker = null;
		this.node.classList.remove('u-cc-on');

		if (refocus && this.opener?.isConnected)
			this.opener.focus();
	}
});

/*
 * Every area has its scrollbar at its own right edge. The page scrolls in
 * the window, whose bar is at the window's edge: in one line with an open
 * panel's. While a panel is open that bar is hidden (app.css) and this one,
 * beside the panel, shows and moves the page instead.
 */
const pageBar = {
	on() {
		if (!this.node) {
			this.size = E('div');
			this.node = E('div', { 'class': 'u-pagebar', 'aria-hidden': 'true', 'tabindex': '-1' }, [ this.size ]);
			this.node.addEventListener('scroll', () => {
				/* not the echo of our own follow(): that would stop a smooth scroll */
				if (Math.abs(this.node.scrollTop - this.at) >= 2)
					window.scrollTo(0, this.at = this.node.scrollTop);
			}, { passive: true });
			this.follow = () => {
				const room = document.documentElement.scrollHeight - window.innerHeight;

				this.node.hidden = room < 1;
				this.size.style.height = `${this.node.clientHeight + room}px`;
				this.node.scrollTop = window.scrollY;
				this.at = this.node.scrollTop;
			};
			this.watch = new ResizeObserver(() => this.follow());
			document.body.appendChild(this.node);
		}

		this.node.classList.add('on');
		window.addEventListener('scroll', this.follow, { passive: true });
		window.addEventListener('resize', this.follow);
		this.watch.observe(document.getElementById('u-main') || document.body);
		this.follow();
	},

	off() {
		this.node?.classList.remove('on');
		window.removeEventListener('scroll', this.follow);
		window.removeEventListener('resize', this.follow);
		this.watch?.disconnect();
	}
};

const Panel = baseclass.extend({
	/* tabs: [{ id, icon, label, render() -> node(s) }] */
	__init__(opts) {
		this.opts = opts || {};
		this.title = E('div', { 'class': 'u-pnl-title' });
		this.tabbar = E('div', { 'class': 'u-pnl-tabs', 'role': 'tablist' });
		this.body = E('div', { 'class': 'u-pnl-body' });
		this.node = E('aside', { 'class': 'u-pnl', 'aria-hidden': 'true' }, [
			E('header', { 'class': 'u-pnl-head' }, [
				this.title,
				E('button', { 'class': 'u-iconbtn u-pnl-x', 'type': 'button', 'aria-label': _('Close'), 'click': () => this.close() },
					[ data.icon('x') ])
			]),
			this.tabbar,
			this.body
		]);

		document.addEventListener('keydown', (ev) => {
			if (ev.key == 'Escape' && this.isOpen && !document.body.classList.contains('modal-overlay-active'))
				this.close();
		});

		document.body.appendChild(this.node);
	},

	open(title, tabs, active) {
		this.tabs = tabs;
		this.active = (tabs.filter((t) => t.id == active)[0] || tabs[0]).id;
		const key = typeof title == 'string' ? title : title?.textContent;
		const other = key !== this.key;
		this.key = key;
		dom.content(this.title, [ title ]);
		this.draw();
		/* already open with another row: the new contents fade in (not on a
		   refresh or a second click on the same row) */
		if (this.isOpen && other) {
			this.body.classList.remove('u-pnl-in');
			void this.body.offsetWidth;
			this.body.classList.add('u-pnl-in');
		}
		/* a panel made just now: laid out closed first, so it slides and
		   fades in rather than appearing at once */
		void this.node.offsetWidth;
		this.isOpen = true;
		this.node.setAttribute('aria-hidden', 'false');
		/* the window's scrollbar goes while the panel is open (pageBar): its
		   width stays free, so the page does not jump */
		if (!document.body.classList.contains('u-pnl-open'))
			document.body.style.setProperty('--u-sbw', `${window.innerWidth - document.documentElement.clientWidth}px`);
		document.body.classList.add('u-pnl-open');
		pageBar.on();
	},

	draw() {
		dom.content(this.tabbar, this.tabs.length > 1 ? this.tabs.map((t) => E('button', {
			'type': 'button',
			'role': 'tab',
			'class': t.id == this.active ? 'active' : '',
			'aria-selected': String(t.id == this.active),
			'aria-label': t.label,
			'data-tip': t.label,
			'click': () => { this.active = t.id; this.draw(); }
		}, [ data.icon(t.icon) ])) : '');

		const t = this.tabs.filter((x) => x.id == this.active)[0];

		dom.content(this.body, t ? t.render() : '');
	},

	close() {
		if (!this.isOpen)
			return;

		this.isOpen = false;
		this.node.setAttribute('aria-hidden', 'true');
		document.body.classList.remove('u-pnl-open');
		pageBar.off();

		if (this.opts.onclose)
			this.opts.onclose();
	}
});

/*
 * Last 24h / LIVE events timeline (Ports, Topology › Infrastructure): a
 * vertical 24 h scale with LIVE at the top, a tick every 10 minutes and
 * the link up/down events that netifd left in the RAM system log.
 * opts: { label, devices() -> [names], name(dev), uptime() -> s, open(dev) }
 */
const LINK = /^\w{3} (\w{3}) +(\d+) (\d\d):(\d\d):(\d\d) (\d{4}) \S+ netifd: Network device '([^']+)' link is (up|down)/;
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

const Timeline = baseclass.extend({
	__init__(opts) {
		this.opts = opts;
		this.events = [];
		this.scale = 10;
		this.title = E('span', { 'class': 'u-tl-t' });
		this.track = E('div', { 'class': 'u-tl-track' });
		this.zoom = E('input', { 'type': 'range', 'min': 0, 'max': 2, 'step': 1, 'value': 1, 'aria-label': _('Timeline zoom'),
			'input': (ev) => { this.scale = [ 2, 10, 20 ][+ev.target.value]; this.draw(); } });

		const step = (d) => { this.zoom.value = Math.max(0, Math.min(2, +this.zoom.value + d)); this.zoom.dispatchEvent(new Event('input')); };

		this.node = E('section', { 'class': 'u-tl', 'aria-label': _('Timeline') }, [
			this.title,
			E('div', { 'class': 'u-tl-zoom' }, [
				E('button', { 'type': 'button', 'aria-label': _('Zoom out'), 'click': () => step(-1) }, [ data.icon('zoom-out') ]),
				this.zoom,
				E('button', { 'type': 'button', 'aria-label': _('Zoom in'), 'click': () => step(1) }, [ data.icon('zoom-in') ])
			]),
			E('div', { 'class': 'u-tl-scroll', 'tabindex': '0', 'aria-label': opts.label || _('Events, last 24 hours') }, [ this.track ])
		]);
	},

	/* re-reads the log at most every 30 s */
	load() {
		if (this.at && Date.now() - this.at < 30000)
			return Promise.resolve();

		this.at = Date.now();

		return L.resolveDefault(fs.exec_direct('/sbin/logread'), null).then((text) => {
			const want = new Set(this.opts.devices());
			const since = Date.now() - 86400000;
			const out = [];

			String(text || '').split('\n').forEach((l) => {
				const m = l.match(LINK);

				if (!m || !want.has(m[7]))
					return;

				const t = new Date(+m[6], MON[m[1]] ?? 0, +m[2], +m[3], +m[4], +m[5]).getTime();

				if (t >= since)
					out.push({ t, dev: m[7], up: m[8] == 'up' });
			});

			this.ok = text != null;
			this.events = out.reverse();
			this.draw();
		});
	},

	draw() {
		const now = Date.now();
		const ppm = this.scale / 10;	/* px per minute */
		const H = Math.round(1440 * ppm);
		const every = this.scale >= 20 ? 30 : this.scale >= 10 ? 60 : 120;
		const ticks = [];
		const first = new Date(now);

		first.setSeconds(0, 0);
		first.setMinutes(first.getMinutes() - first.getMinutes() % 10);

		for (let t = first.getTime(); t > now - 86400000; t -= 600000) {
			const d = new Date(t);
			const y = Math.round((now - t) / 60000 * ppm) + 24;
			const major = (d.getHours() * 60 + d.getMinutes()) % every == 0;

			ticks.push(E('span', { 'class': `u-tl-tick${major ? ' major' : ''}`, 'style': `top:${y}px` },
				major ? [ d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) ] : []));
		}

		const n = this.events.length;
		const up = Math.min(1440, (this.opts.uptime?.() || 0) / 60);

		this.title.textContent = n ? _('Last 24h (%d Events)').format(n) : _('Last 24h');

		dom.content(this.track, [
			/* solid while the router has been up (the span the log can cover), hatched before boot */
			E('div', { 'class': 'u-tl-bar', 'style': `top:24px;height:${H}px` }, [ E('i', { 'style': `height:${Math.round(up * ppm)}px` }) ]),
			...ticks,
			...this.events.map((e) => {
				const y = Math.round((now - e.t) / 60000 * ppm) + 24;
				const tip = `${this.opts.name?.(e.dev) || e.dev}: ${e.up ? _('link up') : _('link down')} · ${new Date(e.t).toLocaleTimeString()}`;

				return E('button', { 'type': 'button', 'class': `u-tl-ev${e.up ? ' up' : ' down'}`, 'style': `top:${y - 8}px`,
					'aria-label': tip, 'data-tip': tip, 'click': () => this.opts.open?.(e.dev) }, [ data.icon(e.up ? 'plug' : 'unplug') ]);
			}),
			n ? '' : E('div', { 'class': 'u-tl-empty' }, [ this.ok === false ? _('Log unavailable') : _('No events') ]),
			E('div', { 'class': 'u-tl-live' }, [ E('span', {}, [ _('LIVE') ]) ])
		]);
		this.track.style.height = `${H + 48}px`;
	}
});

const ADDR = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f]{0,4}:[0-9a-f:]*:[0-9a-f:]*)(\/\d+)?$/i;

/* copy text -> promise of true when it worked. The Clipboard API needs HTTPS:
   over http://192.168.8.1 a hidden text area and execCommand('copy') do it */
function copyText(text) {
	const old = () => {
		const ta = E('textarea', { 'readonly': '', 'style': 'position:fixed;top:0;left:0;opacity:0' }, [ text ]), had = document.activeElement;

		document.body.appendChild(ta);
		ta.select();
		let ok = false;
		try { ok = document.execCommand('copy'); } catch (e) {}
		ta.remove();
		had?.focus?.({ preventScroll: true });
		return ok;
	};

	return navigator.clipboard && window.isSecureContext ? navigator.clipboard.writeText(text).then(() => true, old) : Promise.resolve(old());
}

/* the one box over an address (addr, below): { el, box, text, said, timer } */
let tip = null;

function tipClose() {
	if (!tip) return;
	window.clearTimeout(tip.timer);
	tip.box.remove();
	tip.el.classList.remove('tipped');
	tip = null;
	document.removeEventListener('pointermove', tipGone, true);
	document.removeEventListener('pointerdown', tipGone, true);
	window.removeEventListener('scroll', tipClose, true);
	window.removeEventListener('resize', tipClose);
}

/* (the page drew the address again or away: no pointerleave came) */
function tipGone(ev) {
	if (!tip.el.isConnected && !ev.target.closest?.('.u-v6, .u-hint') || ev.type == 'pointerdown' && !tip.el.contains(ev.target)) tipClose();
}

function tipShow(el, text, said) {
	if (tip && tip.text == text && !said) { tip.el.classList.remove('tipped'); tip.el = el; el.classList.add('tipped'); return; }
	tipClose();
	/* (a tip around it, [data-tip], stays away meanwhile: dash.css) */
	el.classList.add('tipped');
	const box = E('div', { 'class': 'u-v6box', 'role': 'status' }, [ said ? `${text} · ${said}` : text ]);
	document.body.appendChild(box);
	const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
	box.style.left = `${Math.max(8, Math.min(r.left - 10, document.documentElement.clientWidth - b.width - 8))}px`;
	box.style.top = `${r.top - b.height - 4 > 4 ? r.top - b.height - 4 : r.bottom + 4}px`;
	tip = { el, box, text };
	document.addEventListener('pointermove', tipGone, true);
	document.addEventListener('pointerdown', tipGone, true);
	window.addEventListener('scroll', tipClose, true);
	window.addEventListener('resize', tipClose);
}

/*
 * Lists that change in place (Settings › Internet): settle() brings the rows
 * of a list (each with its data-k) to those built afresh. A row that stays is
 * kept, with only its changed cells replaced; one that moved slides to its
 * place, a new one fades in, one that left fades out and the rest closes up.
 * A cell is compared as it was built (sign), so what it filled in later (a
 * logo, a rate) is no change. Nothing moves with reduced motion.
 */
const MOVE = { duration: 340, easing: 'cubic-bezier(.2, .7, .2, 1)' }, FADE = 220;
const still = (el) => !el.isConnected || document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const keyed = (host) => [ ...host.children ].filter((r) => r.dataset.k != null);
const cells = (r, frames, o) => [ ...r.children ].map((c) => c.animate(frames, o));
const heightOf = (el) => parseFloat(getComputedStyle(el).height) || 0;

/* el's height follows what change() does inside it, so nothing below jumps */
function glide(el, change) {
	const quiet = still(el), from = quiet ? 0 : heightOf(el);

	el._glide?.cancel();
	change();
	if (quiet) return;
	const to = heightOf(el);
	if (Math.abs(to - from) >= 1)
		el._glide = el.animate([ { height: `${from}px`, overflow: 'hidden' }, { height: `${to}px`, overflow: 'hidden' } ], MOVE);
}

function sign(rows) {
	rows.forEach((r) => [ ...r.children ].forEach((c) => { c._sig = `${c.className}|${c.innerHTML}`; }));
	return rows;
}

/* change() moves, adds or removes rows of host: those that stay slide */
function flip(host, wrap, change) {
	const quiet = still(host);
	const top = (r) => (r.firstElementChild || r).getBoundingClientRect().top - host.getBoundingClientRect().top;
	const was = new Map(quiet ? [] : keyed(host).map((r) => [ r, top(r) ]));

	glide(wrap || host, change);
	if (quiet) return;
	const rows = keyed(host).filter((r) => was.has(r));
	rows.forEach((r) => { r._move?.forEach((a) => a.cancel()); r._move = null; });
	rows.map((r) => [ r, was.get(r) - top(r) ]).forEach(([ r, d ]) => {
		if (Math.abs(d) >= 1) r._move = cells(r, [ { transform: `translateY(${d}px)` }, { transform: 'none' } ], MOVE);
	});
}

function patchRow(r, f, all) {
	const quiet = still(r);

	if (r.className != f.className) r.className = f.className;
	if (r.children.length != f.children.length) { r.replaceChildren(...f.children); return; }
	[ ...f.children ].forEach((n, i) => {
		const o = r.children[i];
		const pick = (c) => [ ...c.querySelectorAll('select') ].map((x) => x.value).join();

		/* all: a choice that was not kept goes back, too */
		if (o._sig === n._sig && !(all && pick(o) != pick(n))) return;
		const said = o.textContent != n.textContent;
		o.replaceWith(n);
		if (said && !quiet)
			(n.matches('td') ? [ n ] : [ ...n.children ]).forEach((c) => c.animate([ { opacity: .15 }, { opacity: 1 } ], { duration: 300, easing: 'ease-out' }));
	});
}

function settle(host, fresh, wrap, all) {
	const had = new Map(keyed(host).map((r) => [ r.dataset.k, r ]));
	const want = new Set(fresh.map((r) => r.dataset.k)), added = [];
	const quiet = still(host);

	sign(fresh);
	flip(host, wrap, () => {
		had.forEach((r, k) => {
			if (want.has(k) || r.dataset.out != null) return;
			if (quiet) { r.remove(); return; }
			r.dataset.out = '';
			r.inert = true;
			r._out = cells(r, [ { opacity: 0 } ], { duration: FADE, easing: 'ease-in', fill: 'forwards' });
			window.setTimeout(() => { if (r.dataset.out != null) flip(host, wrap, () => r.remove()); }, FADE);
		});
		let cur = keyed(host)[0] || null;
		fresh.forEach((f) => {
			let r = had.get(f.dataset.k);

			if (r) {
				/* back before it was gone */
				if (r.dataset.out != null) {
					delete r.dataset.out;
					r.inert = false;
					r._out?.forEach((a) => a.cancel());
					added.push(r);
				}
				patchRow(r, f, all);
			}
			else added.push(r = f);
			while (cur && cur.dataset.out != null) cur = cur.nextElementSibling;
			if (cur === r) cur = cur.nextElementSibling;
			else host.insertBefore(r, cur);
		});
	});
	if (!quiet) added.forEach((r) => cells(r, [ { opacity: 0 }, { opacity: 1 } ], { duration: 420, easing: 'ease-out' }));
}

return baseclass.extend({
	glide, sign, settle,

	/* text in the box over el while the mouse is on it: for places that would
	   cut a [data-tip] off (the cells of a list) */
	hint(el, text) {
		el.classList.add('u-hint');
		el.addEventListener('pointerenter', (ev) => { if (ev.pointerType == 'mouse') tipShow(el, text); });
		el.addEventListener('pointerleave', () => { if (tip?.el == el) tipClose(); });
		return el;
	},

	/* an IP address (text, or an element that follows the router): a click or
	   Enter copies it. One too long for its place fades out at the end, and the
	   whole of it shows in a box while the mouse or the focus is on it */
	/* dots: one too long ends in ".." instead, right at the end of its place */
	addr(x, dots) {
		const inner = x instanceof Element ? x : E('span', {}, [ x ?? '-' ]);
		const el = E('span', { 'class': 'u-v6' }, [ inner ]);
		const text = () => { const t = el.textContent.trim(); return ADDR.test(t) ? t : ''; };
		const long = () => el.classList.contains('dots') || el.scrollWidth > el.clientWidth + 1;
		/* as many characters as fit before the dots; the few pixels left over go
		   between them. The whole address stays in the element (copy, tip) */
		const fit = () => {
			el.classList.remove('dots');
			inner.style.width = inner.style.letterSpacing = '';
			const t = text(), full = el.getBoundingClientRect().width;
			if (!t || !full || el.scrollWidth <= el.clientWidth) return;
			const walk = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT);
			let node = walk.nextNode();
			while (node && !node.data.trim()) node = walk.nextNode();
			if (!node) return;
			/* (the dots as drawn, and a pixel more: the last was cut off) */
			const r = document.createRange(), two = el.appendChild(E('span', {}, [ '..' ]));
			const room = Math.floor(full - two.getBoundingClientRect().width - 1);
			two.remove();
			const wide = (n) => { r.setStart(node, 0); r.setEnd(node, n); return r.getBoundingClientRect().width; };
			let n = node.data.length;
			while (n > 1 && wide(n) > room) n--;
			if (n < 2) return;
			const w = wide(n);
			el.classList.add('dots');
			inner.style.width = `${room}px`;
			inner.style.letterSpacing = `${(room - w) / n}px`;
		};
		/* (under the mouse, a tip around it that has the address is enough) */
		const told = () => !!el.closest('[data-tip]')?.getAttribute('data-tip').includes(text());
		const open = (key) => { if (text() && long() && (key || !told())) tipShow(el, text()); };
		const copy = (ev) => {
			const t = text();
			if (!t) return;
			/* (not the table row's click) */
			ev.preventDefault();
			ev.stopPropagation();
			copyText(t).then((ok) => {
				if (!el.isConnected) return;
				tipShow(el, t, ok ? _('Copied') : _('Could not copy'));
				tip.timer = window.setTimeout(() => { const at = tip?.el; tipClose(); if (!told() && at?.isConnected && at.matches(':hover') && (at.classList.contains('dots') || at.scrollWidth > at.clientWidth + 1)) tipShow(at, t); }, 1500);
			});
		};
		el.addEventListener('pointerenter', (ev) => { if (ev.pointerType == 'mouse') open(); });
		el.addEventListener('pointerleave', () => { if (tip?.el == el && !tip.timer) tipClose(); });
		el.addEventListener('focus', () => { if (el.matches(':focus-visible')) open(true); });
		el.addEventListener('blur', () => { if (tip?.el == el && !tip.timer) tipClose(); });
		el.addEventListener('click', copy);
		el.addEventListener('keydown', (ev) => { if (ev.key == 'Enter' || ev.key == ' ') copy(ev); });
		/* (the address comes a moment after the page, and may change) */
		const look = () => {
			const t = text();
			if (dots) fit();
			else el.classList.toggle('cut', !!t && long());
			if (el.classList.contains('has') == !!t) return;
			el.classList.toggle('has', !!t);
			if (t) { el.setAttribute('role', 'button'); el.tabIndex = 0; }
			else [ 'role', 'tabindex' ].forEach((k) => el.removeAttribute(k));
		};
		const ro = new ResizeObserver(look);
		ro.observe(el);
		ro.observe(inner);
		if (dots) document.fonts?.ready.then(look);
		return el;
	},

	/* lines between the headings of a settings table (set.table): dragged (or
	   moved with the arrow keys), one column gets wider and the one beside it
	   narrower; a double click goes back to automatic widths. Kept in this
	   browser, for this set of columns. The page may draw the table again
	   while a line is dragged: always the one shown (data-cw) is changed */
	colSizer(wrap, id) {
		const key = `cortex.cols.${id}`, MIN = 48;
		const table = wrap.querySelector?.('table');
		if (!table) return wrap;
		const heads = (t) => [ ...t.tHead.rows[0].cells ];
		const names = heads(table).map((h) => h.textContent);
		const shown = () => document.querySelector(`table[data-cw="${id}"]`);
		/* w: each column's share in percent, or null */
		const apply = (t, w) => {
			t.querySelector('colgroup')?.remove();
			t.classList.toggle('u-sized', !!w);
			if (w) t.prepend(E('colgroup', {}, w.map((x) => E('col', { 'style': `width:${x}%` }))));
		};
		/* move line i by dx pixels, from the widths px at the start */
		const move = (px, i, dx) => {
			const t = shown(), two = px[i] + px[i + 1], all = px.reduce((a, b) => a + b, 0);
			if (!t || t.tHead.rows[0].cells.length != px.length) return null;
			const l = Math.max(Math.min(MIN, px[i]), Math.min(two - Math.min(MIN, px[i + 1]), px[i] + dx));
			const w = px.map((x, n) => +((n == i ? l : n == i + 1 ? two - l : x) / all * 100).toFixed(3));
			apply(t, w);
			return w;
		};
		const save = (w) => { if (w) store(key, { names, w }); };
		/* the widths now. A table wider than its place (automatic widths) is made
		   to fit by the empty room in its columns, so that no text is cut for it */
		const now = () => {
			const t = shown(), px = heads(t).map((h) => h.getBoundingClientRect().width);
			if (t.classList.contains('u-sized')) return px;
			const r = document.createRange();
			const room = px.map((w, i) => w - Math.max(...[ ...t.rows ].filter((x) => x.cells[i]).map((x) => {
				const c = x.cells[i], s = window.getComputedStyle(c);
				r.selectNodeContents(c.querySelector('.u-cwt') || c);
				return r.getBoundingClientRect().width + parseFloat(s.paddingLeft) + parseFloat(s.paddingRight) + 2;
			})));
			/* (2 px more than a text is wide: fixed widths are rounded) */
			room.forEach((x, i) => { if (x < 0) { px[i] -= x; room[i] = 0; } });
			let over = px.reduce((a, b) => a + b, 0) - t.parentElement.clientWidth;
			px.map((w, i) => i).sort((a, b) => room[b] - room[a]).forEach((i) => {
				const d = Math.max(0, Math.min(over, room[i]));
				px[i] -= d;
				over -= d;
			});
			return px;
		};

		table.dataset.cw = id;
		const kept = store(key);
		if (Array.isArray(kept?.w) && kept.w.length == names.length && JSON.stringify(kept.names) == JSON.stringify(names))
			apply(table, kept.w);

		heads(table).forEach((h) => { const s = E('span', { 'class': 'u-cwt' }); s.append(...h.childNodes); h.append(s); });
		heads(table).slice(0, -1).forEach((h, i) => h.appendChild(E('span', { 'class': 'u-cw', 'role': 'separator', 'tabindex': '0',
			'aria-orientation': 'vertical', 'aria-label': names[i],
			'pointerdown': (ev) => {
				if (ev.button) return;
				ev.preventDefault();
				const px = now(), x = ev.clientX;
				let w = null;
				const on = (e) => { if (e.pointerId == ev.pointerId && (w || Math.abs(e.clientX - x) > 2)) w = move(px, i, e.clientX - x) || w; };
				const end = (e) => {
					if (e.pointerId != ev.pointerId) return;
					[ 'pointermove', 'pointerup', 'pointercancel' ].forEach((t) => document.removeEventListener(t, t == 'pointermove' ? on : end, true));
					document.documentElement.classList.remove('u-cwing');
					save(w);
				};
				document.documentElement.classList.add('u-cwing');
				document.addEventListener('pointermove', on, true);
				document.addEventListener('pointerup', end, true);
				document.addEventListener('pointercancel', end, true);
			},
			'dblclick': () => { store(key, null); const t = shown(); if (t) apply(t, null); },
			'keydown': (ev) => {
				const d = { ArrowLeft: -10, ArrowRight: 10 }[ev.key];
				if (!d) return;
				ev.preventDefault();
				save(move(now(), i, d));
			}
		})));
		return wrap;
	},

	Table: Table,
	Panel: Panel,
	Timeline: Timeline,
	icon: (n, c) => data.icon(n, c),
	glyph: (kind, cls) => data.icon(`d-${kind || 'generic'}`, cls || 'cx-icon u-glyph'),

	/* A client's picture: the device image from ui.com for a box of px
	   pixels (the same box as the glyph, so nothing moves when it loads),
	   or the glyph when there is none, it is turned off or fails to load. */
	client(c, px, cls) {
		const glyph = () => data.icon(`d-${c?.kind || 'generic'}`, cls || 'cx-icon u-glyph');
		const im = c?.kind != 'gateway' ? data.devImage(c?.dev, px || 20) : null;

		if (!im)
			return glyph();

		return E('img', { 'class': `${cls || 'cx-icon u-glyph'} u-dimg`, 'src': im.src, 'srcset': im.srcset, 'alt': '',
			'width': px || 20, 'height': px || 20, 'loading': 'lazy', 'decoding': 'async', 'referrerpolicy': 'no-referrer',
			'error': (ev) => ev.currentTarget.replaceWith(glyph()) });
	},
	store: store,
	svgEl: svgEl,

	dot(state) {
		return E('span', { 'class': `u-dot ${state || ''}` });
	},

	/* Puts the filter panel into the theme's side column (or above the
	   view under another theme), with the fold handle. */
	side(nodes, opts) {
		const host = document.getElementById('u-side');

		opts = opts || {};

		if (!host)
			return E('div', { 'class': 'u-side-inline' }, nodes);

		dom.content(host, E('div', { 'class': 'u-sidep-in' }, nodes));

		if (!document.querySelector('.u-fold-btn')) {
			const fold = (on) => {
				document.body.classList.toggle('u-fold', on);
				store('cortex.fold', on);
			};

			fold(!!store('cortex.fold'));
			document.body.appendChild(E('button', {
				'class': 'u-fold-btn',
				'type': 'button',
				'aria-label': _('Toggle filters'),
				'click': () => fold(!document.body.classList.contains('u-fold'))
			}, [ data.icon('panel-left-close') ]));
		}

		/* G11: phones keep the filter column beside the list (10.6 web
		   behaviour), so there is no Filters bar; views still place the
		   returned node, which stays empty. */
		return E('div', { 'class': 'u-phonebar', 'hidden': '' });
	},

	/* items: [{ id, label, icon }] */
	cap(items, active, onchange, cls) {
		const node = E('div', { 'class': `u-cap ${cls || ''}`, 'role': 'group' });
		const draw = () => dom.content(node, items.map((it) => E('button', {
			'type': 'button',
			'class': it.id == active ? 'active' : '',
			'aria-pressed': String(it.id == active),
			'aria-label': it.label,
			'click': () => { active = it.id; draw(); onchange(it.id); }
		}, [ it.icon ? data.icon(it.icon) : it.logo ? it.logo() : '', it.text === false ? '' : it.label ])));

		draw();

		return node;
	},

	search(placeholder, oninput) {
		const input = E('input', { 'type': 'search', 'placeholder': placeholder || _('Search'), 'aria-label': placeholder || _('Search') });

		input.addEventListener('input', () => oninput(input.value.trim().toLowerCase()));
		document.addEventListener('keydown', (ev) => {
			if (ev.key == '/' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) {
				ev.preventDefault();
				input.focus();
			}
		});

		return E('label', { 'class': 'u-search' }, [ data.icon('search'), input ]);
	},

	/* Collapsible filter group; remembers its state. */
	group(id, title, body) {
		const shut = !!store(`cortex.grp.${id}`);
		const node = E('section', { 'class': `u-fgrp${shut ? ' shut' : ''}` });
		const content = E('div', { 'class': 'u-fgrp-body', 'inert': shut ? '' : null }, body);
		const head = E('button', {
			'type': 'button',
			'class': 'u-fgrp-head',
			'aria-expanded': String(!shut),
			'click': () => {
				const s = node.classList.toggle('shut');
				content.inert = s;
				head.setAttribute('aria-expanded', String(!s));
				store(`cortex.grp.${id}`, s);
			}
		}, [ E('span', {}, [ title ]), data.icon('chevron-up') ]);

		node.appendChild(head);
		node.appendChild(E('div', { 'class': 'u-fgrp-collapse' }, [ content ]));

		return node;
	},

	check(label, count, checked, onchange) {
		return E('label', { 'class': 'u-check' }, [
			E('input', { 'type': 'checkbox', 'checked': checked ? '' : null, 'change': (ev) => onchange(ev.target.checked) }),
			E('span', {}, [ label ]),
			count != null ? E('span', { 'class': 'u-cnt' }, [ `(${count})` ]) : ''
		]);
	},

	/* onchange null: shown disabled (the router has no data for it), with tip. */
	toggle(label, checked, onchange, tip) {
		return E('label', { 'class': 'u-tgl-row', 'data-tip': onchange ? null : (tip || null) }, [
			E('span', {}, [ label ]),
			E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'checked': checked ? '' : null, 'disabled': onchange ? null : '',
				'change': onchange ? (ev) => onchange(ev.target.checked) : null })
		]);
	},

	links(items) {
		/* [ label, fn, disabled, tip ]: a disabled link carries its reason */
		return E('div', { 'class': 'u-side-links' }, items.filter(Boolean).map(([ label, fn, disabled, tip ]) =>
			E('button', { 'type': 'button', 'class': 'u-link', 'disabled': disabled ? '' : null, 'data-tip': tip || null, 'click': fn }, [ label ])));
	},

	downloadCSV(filename, rows) {
		const cell = (value) => {
			let text = String(value ?? '');
			if (typeof value === 'string' && /^(?:\s*[=+@-]|[\t\r\n])/.test(text))
				text = `'${text}`;
			return `"${text.replace(/"/g, '""')}"`;
		};
		const csv = rows.map((row) => row.map(cell).join(',')).join('\r\n');
		const url = URL.createObjectURL(new Blob([ csv ], { type: 'text/csv;charset=utf-8' }));
		const link = E('a', { 'href': url, 'download': filename });
		document.body.appendChild(link);
		link.click();
		link.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	},

	empty(icon, title, text) {
		return E('div', { 'class': 'u-empty' }, [ data.icon(icon || 'chart-no-axes-column'), E('strong', {}, [ title ]), text ? E('span', {}, [ text ]) : '' ]);
	},

	card(children, cls) {
		return E('div', { 'class': `u-card ${cls || ''}` }, children);
	},

	/*
	 * Brings host's content up to date and leaves what is already right in
	 * place: an element that looks the same as its new version stays (with
	 * its hover, focus and tooltip), only what differs is replaced. The
	 * details lists (kv) are compared row by row. Handlers of kept elements
	 * stay too: they must look data up when used, not carry it along.
	 */
	patch(host, kids) {
		const want = L.toArray(kids).flat().filter((k) => k != null && k !== '' && k !== false)
			.map((k) => k instanceof Node ? k : document.createTextNode(String(k)));
		const keep = new Set(want);
		const rows = (a, b) => a.nodeType == 1 && b.nodeType == 1 && a.tagName == b.tagName && a.className === b.className &&
			(a.classList.contains('u-dwan-kv') || (!a.className && [ a, b ].every((x) => x.firstElementChild?.classList.contains('u-kv'))));
		let cur = host.firstChild;

		want.forEach((k) => {
			if (k === cur) { cur = cur.nextSibling; return; }
			if (k.parentNode !== host && cur && !keep.has(cur)) {
				const old = cur;
				cur = cur.nextSibling;
				if (old.isEqualNode(k)) return;
				if (rows(old, k)) this.patch(old, Array.from(k.childNodes));
				else old.replaceWith(k);
				return;
			}
			host.insertBefore(k, cur);
		});
		while (cur) {
			const next = cur.nextSibling;
			cur.remove();
			cur = next;
		}
	},

	kv(rows) {
		return rows.filter((r) => r && r[1] != null && r[1] !== '').map(([ k, v ]) =>
			E('div', { 'class': 'u-kv' }, [ E('span', {}, [ k ]), E('span', {}, [ v ]) ]));
	},

	/*
	 * Detail-drawer building blocks (G10), the 10.6 card hierarchy: every
	 * section is one white 8 px card with 16 px padding, 16 px apart.
	 * section(title, body, { id, open, cls }): a titled card; with an id it
	 * folds like the reference (48 px header, 13/600 title, chevron) and
	 * remembers its state.
	 */
	section(title, body, opts) {
		opts = opts || {};

		if (!opts.id)
			return E('section', { 'class': `u-card u-psec ${opts.cls || ''}` }, [
				title ? E('div', { 'class': 'u-psec-t' }, [ title, opts.extra || '' ]) : '', E('div', { 'class': 'u-psec-b' }, body) ]);

		const key = `cortex.psec.${opts.id}`;
		const stored = store(key);
		const shut = stored == null ? opts.open === false : !!stored;
		const node = E('section', { 'class': `u-card u-psec u-psec-fold${shut ? ' shut' : ''} ${opts.cls || ''}` });
		const content = E('div', { 'class': 'u-psec-b', 'inert': shut ? '' : null }, body);
		const head = E('button', { 'type': 'button', 'class': 'u-psec-t', 'aria-expanded': String(!shut), 'click': () => {
			const s = node.classList.toggle('shut');

			content.inert = s;
			head.setAttribute('aria-expanded', String(!s));
			store(key, s);
		} }, [ E('span', {}, [ title ]), data.icon('chevron-up') ]);

		node.appendChild(head);
		node.appendChild(E('div', { 'class': 'u-psec-c' }, [ content ]));

		return node;
	},

	/* Identity block: image slot, primary/secondary lines, a contextual
	   "connected to" line and the card's own action. */
	ident(o) {
		return E('div', { 'class': `u-pid ${o.cls || ''}` }, [
			E('div', { 'class': 'u-pid-row' }, [
				E('span', { 'class': `u-tile${o.off ? ' off' : ''}` }, [ o.glyph ]),
				E('div', { 'class': 'u-pid-t' }, [
					E('div', { 'class': 'u-pid-l1' }, [ o.sub ? E('span', { 'class': 'u-pid-sub' }, [ o.sub ]) : '', E('strong', {}, [ o.title ]) ]),
					o.link ? E('div', {}, o.link) : '',
					o.when ? E('div', { 'class': 'u-pid-when' }, [ o.when ]) : ''
				])
			]),
			o.action || ''
		]);
	},

	/* Outlined full-width card action (Open Observability and the like). */
	cardAction(icon, label, fn, disabled, tip) {
		return E('button', { 'type': 'button', 'class': 'btn u-pact', 'disabled': disabled ? '' : null, 'data-tip': tip || null, 'click': fn },
			[ data.icon(icon), label ]);
	},

	/* 82 x 54 quick-action tile (Quick Actions). */
	quick(icon, label, fn, disabled, tip) {
		return E('button', { 'type': 'button', 'class': 'u-qact', 'disabled': disabled ? '' : null, 'data-tip': tip || null, 'click': fn },
			[ data.icon(icon), E('span', {}, [ label ]) ]);
	},

	/* Red text rows at the foot of a Settings tab (Block, Remove, ...). */
	danger(items) {
		return E('section', { 'class': 'u-card u-pdanger' }, items.filter(Boolean).map(([ label, fn, disabled, tip ]) =>
			E('button', { 'type': 'button', 'class': 'u-pdanger-i', 'disabled': disabled ? '' : null, 'data-tip': tip || null, 'click': fn }, [ label ])));
	},

	/* A stepped range with tick labels (last-seen, signal, usage filters).
	   labels: [ '1D', '3D', ... ]; value: index; onchange(index) or null
	   when the router has no data for it (shown disabled with a reason);
	   name: the group title, so two-handle ranges announce "Uptime from". */
	ticks(labels, value, onchange, tip, name) {
		const max = labels.length - 1;
		const range = (v, label) => E('input', { 'type': 'range', 'class': 'u-ticks-in', 'min': 0, 'max': max, 'step': 1, 'value': v || 0,
			'disabled': onchange ? null : '', 'aria-label': label });
		const wrap = (track, extra) => E('div', { 'class': `u-ticks${onchange ? '' : ' off'}`, 'data-tip': onchange ? null : (tip || null) }, [
			extra || '', track, E('div', { 'class': 'u-ticks-l' }, labels.map((l) => E('span', {}, [ l ]))) ]);

		if (!Array.isArray(value)) {
			const input = range(value, tip || labels.join(' – '));

			if (onchange)
				input.addEventListener('input', () => onchange(+input.value));

			return wrap(input);
		}

		/* value [ from, to ]: a two-handle range (Uptime, Install Date). */
		const lo = range(value[0], name ? _('%s from').format(name) : _('From')), hi = range(value[1] ?? max, name ? _('%s to').format(name) : _('To'));
		const cap = E('div', { 'class': 'u-ticks-v' });
		const track = E('div', { 'class': 'u-ticks2' }, [ lo, hi ]);
		const sync = (moved) => {
			if (+lo.value > +hi.value)
				moved.value = (moved === lo ? hi : lo).value;

			lo.setAttribute('aria-valuetext', labels[lo.value]);
			hi.setAttribute('aria-valuetext', labels[hi.value]);
			lo.style.zIndex = +lo.value >= max ? 2 : '';
			track.style.setProperty('--pa', lo.value / max);
			track.style.setProperty('--pb', hi.value / max);
			cap.textContent = _('%s to %s').format(labels[lo.value], labels[hi.value]);
		};

		[ lo, hi ].forEach((r) => r.addEventListener('input', () => {
			sync(r);
			onchange?.([ +lo.value, +hi.value ]);
		}));
		sync(lo);

		return wrap(track, cap);
	},

	/*
	 * 10.6 editors open as the 400 px right-hand drawer ("Create New
	 * Network" with its own Create button), not as a page. drawer(title,
	 * build) shows build(close) -> the editor node (set.editor with flat
	 * set, so its Save / Apply Changes bar stays dirty-driven) in the
	 * shared properties panel, one card per form section.
	 */
	drawer(title, build) {
		const panel = this.formDrawer ??= new Panel({});

		/* the same row clicked again: keep the open form as it is */
		if (panel.isOpen && panel.key === title)
			return panel;

		const close = () => panel.close();
		const body = build(close);

		panel.open(title, [ { id: 'form', icon: 'settings', label: title, render: () => E('div', { 'class': 'u-card u-psec u-psec-form u-dform' }, [ body ]) } ], 'form');

		return panel;
	},

	/* The reference's "no data" line inside a card: blue info dot + text. */
	note(text) {
		return E('div', { 'class': 'u-pnote' }, [ data.icon('info'), E('span', {}, [ text ]) ]);
	},

	/*
	 * Area chart, kept for callers of the old one-shot API: series [{ values,
	 * cls, label?, arrow? }], opts { height, labels, fmt, times? }. Draws
	 * with the shared interactive chart (cortex/chart.js); new code should
	 * use chart.create() and update() so a poll keeps the tooltip.
	 */
	chart(series, opts) {
		opts = opts || {};

		const c = cchart.create({ height: opts.height, fmt: opts.fmt, title: opts.title,
			series: series.map((s) => ({ label: s.label || (s.cls == 'up' ? _('Upload') : _('Download')), cls: s.cls, arrow: s.arrow })) });

		c.update({ times: opts.times, values: series.map((s) => s.values), labels: opts.labels });

		return c.node;
	}
});
