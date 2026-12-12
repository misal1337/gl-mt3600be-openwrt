'use strict';
'require baseclass';
'require rpc';
'require cortex.ui as cui';

/*
 * Top-bar clock: the router's own time (system info localtime, which is
 * NTP time in the router's time zone), in a retro dot-matrix face beside
 * the router's name in the top bar (the theme's #u-clock, started by
 * menu-cortex.js on every page). Not the browser's clock or zone: every
 * browser shows the router's time. Read on load and every 5 minutes, ticked
 * here in between. On or off in Dashboard Widgets (this browser).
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
const KEY = 'cortex.dash.clock';
const NS = 'http://www.w3.org/2000/svg';
const callInfo = rpc.declare({ object: 'system', method: 'info' });
const all = [];

/* "12:35": twelve-hour, no leading zero, as a phone's dot clock */
function text(t) {
	const d = new Date(t * 1000);
	const h = d.getUTCHours() % 12 || 12;

	return `${h}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function svg(s) {
	const el = document.createElementNS(NS, 'svg');
	let x = 0, dots = '';

	for (const ch of s) {
		const g = GLYPH[ch];

		for (let r = 0; r < H; r++)
			for (let c = 0; c < g[r].length; c++)
				if (g[r][c] == '#')
					dots += `<circle cx="${x + c + .5}" cy="${r + .5}" r=".36"/>`;
		x += g[0].length + GAP;
	}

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

		this.node.hidden = !s || !shown();
		if (!s || s == this.shown) return;
		this.shown = s;
		this.node.replaceChildren(svg(s));
		this.node.setAttribute('aria-label', _('Router time %s').format(s));
		this.node.title = _('Router time · time zone in Settings › Management');
	}
});

function shown() {
	return cui.store(KEY) !== false;
}

return baseclass.extend({
	create: (now, node) => new Clock(now, node),

	/* the top bar's clock in el: the router's localtime, read again every 5 minutes */
	header(el) {
		let t = 0, at = 0;
		const read = () => L.resolveDefault(callInfo(), null).then((i) => {
			if (i?.localtime) { t = i.localtime; at = Date.now(); c.tick(); }
		});
		const c = new Clock(() => t ? t + (Date.now() - at) / 1000 : 0, el);
		/* centred over the page's left column: the dashboard's router card,
		   the Settings list; only to the right of where it sits (never over
		   the name), and not when the column is not a side column (phones) */
		let shift = 0;
		const place = () => {
			const col = document.querySelector('.u-console') || document.querySelector('.u-snav');
			const r = col?.getBoundingClientRect();
			const me = el.getBoundingClientRect();

			if (el.hidden || !me.width) return;

			const home = me.left - shift;
			let want = r && r.width && r.right < window.innerWidth * .6 ? Math.round((r.left + r.right) / 2 - me.width / 2 - home) : 0;

			want = Math.max(0, want);
			if (want != shift) {
				shift = want;
				el.style.transform = shift ? `translateX(${shift}px)` : '';
			}
		};
		const tick = c.tick.bind(c);

		c.tick = () => { tick(); place(); };
		window.addEventListener('resize', place);

		read();
		window.setInterval(read, 300000);

		return c;
	},

	on: shown,

	set(on) {
		cui.store(KEY, on ? null : false);
		all.forEach((c) => c.tick());
	}
});
