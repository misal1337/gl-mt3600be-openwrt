'use strict';
'require baseclass';
'require rpc';

/*
 * Top-bar clock: the router's own time (system info localtime, which is
 * NTP time in the router's time zone), in a retro dot-matrix face beside
 * the router's name in the top bar (the theme's #u-clock, started by
 * menu-cortex.js on every page). Not the browser's clock or zone: every
 * browser shows the router's time. Read on load and every 5 minutes, ticked
 * here in between. Settings > Management (uci cortex.ui): clock "0" hides
 * it; clock_24h "1" shows 24 hours ("09:05"), else 12 hours with AM/PM.
 *
 * Glyphs: 7 x 11 dots, single-dot strokes (about 1.5x the dot density of a
 * 5 x 7 phone dot clock). Drawn as SVG circles in currentColor.
 */

const W = 7, H = 11, GAP = 2;
const GLYPH = {
	'0': [ '..###..', '.#...#.', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '#.....#', '.#...#.', '..###..' ],
	'1': [ '...#...', '..##...', '.#.#...', '...#...', '...#...', '...#...', '...#...', '...#...', '...#...', '...#...', '.#####.' ],
	'2': [ '..###..', '.#...#.', '#.....#', '......#', '.....#.', '....#..', '...#...', '..#....', '.#.....', '#......', '#######' ],
	'3': [ '..###..', '.#...#.', '#.....#', '......#', '.....#.', '...##..', '.....#.', '......#', '#.....#', '.#...#.', '..###..' ],
	'4': [ '....##.', '...#.#.', '..#..#.', '.#...#.', '#....#.', '#....#.', '#######', '.....#.', '.....#.', '.....#.', '.....#.' ],
	'5': [ '#######', '#......', '#......', '#.###..', '##...#.', '......#', '......#', '......#', '#.....#', '.#...#.', '..###..' ],
	'6': [ '..###..', '.#...#.', '#......', '#......', '#.###..', '##...#.', '#.....#', '#.....#', '#.....#', '.#...#.', '..###..' ],
	'7': [ '#######', '......#', '.....#.', '.....#.', '....#..', '....#..', '...#...', '...#...', '..#....', '..#....', '..#....' ],
	'8': [ '..###..', '.#...#.', '#.....#', '.#...#.', '..###..', '.#...#.', '#.....#', '#.....#', '#.....#', '.#...#.', '..###..' ],
	'9': [ '..###..', '.#...#.', '#.....#', '#.....#', '#.....#', '.#...##', '..###.#', '......#', '......#', '.#...#.', '..###..' ],
	':': [ '.', '.', '.', '#', '.', '.', '.', '#', '.', '.', '.' ]
};
/* AM / PM: 5 x 7, on the digits' baseline */
const SMALL = {
	A: [ '.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#' ],
	P: [ '####.', '#...#', '#...#', '####.', '#....', '#....', '#....' ],
	M: [ '#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#' ]
};
const NS = 'http://www.w3.org/2000/svg';
const callInfo = rpc.declare({ object: 'system', method: 'info' });
const callUci = rpc.declare({ object: 'uci', method: 'get', params: [ 'config', 'section' ], expect: { values: {} } });
/* uci cortex.ui: shown, 24 hours */
const opt = { on: true, h24: false };
const all = [];

/* "12:35 PM" (twelve hours, no leading zero, as a phone's dot clock) or "09:05" */
function text(t) {
	const d = new Date(t * 1000);
	const h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, '0');

	return opt.h24 ? `${String(h).padStart(2, '0')}:${m}` : `${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

/* prev: the text shown before; the characters that changed (a new minute
   or hour) draw in dot row by dot row (u-dot-new, cascade.css) */
function svg(s, prev) {
	const el = document.createElementNS(NS, 'svg');
	const [ time, ap ] = s.split(' ');
	const ptime = (prev || '').split(' ')[0];
	let x = 0, dots = '';
	const draw = (g, top, fresh) => {
		for (let r = 0; r < g.length; r++)
			for (let c = 0; c < g[r].length; c++)
				if (g[r][c] == '#')
					dots += fresh ? `<circle class="u-dot-new" style="--r:${top + r}" cx="${x + c + .5}" cy="${top + r + .5}" r=".36"/>`
						: `<circle cx="${x + c + .5}" cy="${top + r + .5}" r=".36"/>`;
		x += g[0].length;
	};

	[ ...time ].forEach((ch, i) => {
		/* a changed digit (not on the first draw; all of them when the
		   length changes, 9:59 -> 10:00) */
		draw(GLYPH[ch], 0, !!prev && ch != ':' && (ptime.length != time.length || ptime[i] != ch));
		x += GAP;
	});

	if (ap) {
		x += 1;
		for (const ch of ap) {
			draw(SMALL[ch], H - 7);
			x += 1;
		}
		x -= 1;
	}
	else
		x -= GAP;
	el.setAttribute('viewBox', `0 0 ${x} ${H}`);
	el.setAttribute('width', String(x * 2.4));
	el.setAttribute('height', String(H * 2.4));
	el.setAttribute('fill', 'currentColor');
	el.setAttribute('aria-hidden', 'true');
	el.innerHTML = dots;

	return el;
}

const Clock = baseclass.extend({
	/* now(): the router's local time in seconds (localtime plus the time since it was read) */
	__init__(now, node) {
		this.now = now;
		this.shown = null;
		this.node = node || document.createElement('span');
		this.node.classList.add('u-dclock');
		this.node.setAttribute('role', 'img');
		all.push(this);
		this.tick();
		this.timer = window.setInterval(() => this.tick(), 1000);
	},

	tick() {
		const t = this.now();
		const s = t > 0 ? text(t) : null;

		this.node.hidden = !s || !opt.on;
		if (!s || s == this.shown) return;
		this.node.replaceChildren(svg(s, this.shown));
		this.shown = s;
		this.node.setAttribute('aria-label', _('Router time %s').format(s));
		this.node.title = _('Router time · time zone in Settings › Management');
		this.drawn?.(t);
	}
});

return baseclass.extend({
	create: (now, node) => new Clock(now, node),

	/* the top bar's clock in el: the router's localtime, read again every 5 minutes */
	header(el) {
		/* the last clock drawn and the router's time offset, kept for this
		   tab: the theme's header (header.ut) paints it again at once on the
		   next page, before this script and the router's answer arrive, so it
		   does not blank on every click */
		const KEY = 'cortex.clock';
		let keep = null;
		try { keep = JSON.parse(sessionStorage.getItem(KEY)); } catch (e) {}
		let t = 0, at = 0;

		if (keep && typeof keep.off == 'number') {
			t = Date.now() / 1000 + keep.off;
			at = Date.now();
			opt.on = keep.on !== false;
			opt.h24 = !!keep.h24;
		}
		const save = (now) => {
			if (!t) return;
			try {
				sessionStorage.setItem(KEY, JSON.stringify({ off: t - at / 1000, on: opt.on, h24: opt.h24, mk: Math.floor(now / 60),
					html: el.innerHTML.replace(/ class="u-dot-new"( style="[^"]*")?/g, ''), cls: el.className, l: el.style.left, tp: el.style.top }));
			} catch (e) {}
		};
		const read = () => Promise.all([ L.resolveDefault(callInfo(), null), L.resolveDefault(callUci('cortex', 'ui'), null) ]).then(([ i, u ]) => {
			if (u) {
				opt.on = u.clock != '0';
				opt.h24 = u.clock_24h == '1';
			}
			if (i?.localtime) { t = i.localtime; at = Date.now(); }
			c.tick();
			save(t + (Date.now() - at) / 1000);
		});
		const pre = el.hasAttribute('data-pre');
		const c = new Clock(() => t ? t + (Date.now() - at) / 1000 : 0, el);

		c.drawn = save;
		/* in one place on every page, right after the router's name (no
		   moving between pages); shown once the fonts are in, as the name
		   beside it changes width when they arrive (instant once cached) */
		/* on whole screen pixels: after the name's text it starts at a
		   fraction of a pixel, which blurs the small dots out of round. Moved
		   by relative position, not a transform: a transform repaints it as a
		   layer and resamples it (the dots turned into stars) */
		const snap = () => {
			el.style.left = el.style.top = '';
			const r = el.getBoundingClientRect(), d = window.devicePixelRatio || 1;
			const fx = (r.left * d - Math.round(r.left * d)) / d, fy = (r.top * d - Math.round(r.top * d)) / d;
			el.style.position = 'relative';
			el.style.left = fx ? `${-fx}px` : '';
			el.style.top = fy ? `${-fy}px` : '';
			save(t ? t + (Date.now() - at) / 1000 : 0);
		};
		/* painted already from the last page: stays visible; else shown once the fonts are in */
		if (!pre) el.style.visibility = 'hidden';
		(document.fonts?.ready ?? Promise.resolve()).then(() => { snap(); el.style.visibility = ''; });
		window.addEventListener('resize', snap);

		read();
		window.setInterval(read, 300000);

		return c;
	},

});
