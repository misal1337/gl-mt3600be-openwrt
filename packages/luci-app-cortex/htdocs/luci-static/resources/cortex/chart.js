'use strict';
'require baseclass';
'require dom';
'require rpc';
'require poll';
'require cortex.data as data';

/*
 * Time-series area chart for every Cortex graph, interactive like UniFi's:
 *
 *  - hover, tap or drag: a dashed crosshair snapped to the nearest sample,
 *    a dot on each series and a tooltip (local time, then each series with
 *    its swatch and value, formatted like the axis); it flips sides near
 *    the edges and stays inside the chart;
 *  - one pointer-events path for mouse, pen and touch; touch-action pan-y
 *    leaves vertical page scrolling to the browser, so only horizontal
 *    drags reach the chart; a tap outside hides the tooltip;
 *  - keyboard: the chart is focusable, Left/Right (Home/End) step through
 *    the samples, Escape hides; the tooltip text goes to an aria-live region;
 *  - legend chips toggle series, and the y scale follows the visible ones;
 *  - update() swaps the data in place, and an open tooltip stays on its
 *    timestamp while that is still in range.
 *
 * Pointer moves only record the position; the work happens once per frame
 * (requestAnimationFrame), writes are transforms, and the geometry is read
 * on enter and on resize, not per move. No external libraries. Styles:
 * cortex/app.css ("chart.js" block). Licensed to the public under the
 * Apache License 2.0.
 *
 *   const c = chart.create({ series: [{ label, cls, arrow, axis }], fmt, height, pad,
 *                            hidden: [index...], onToggle(hidden), vgrid, grid, y2fmt,
 *                            yaxis, y2axis });
 *   (yaxis / y2axis: (top) => ({ unit, fmt }): the scale's labels as bare
 *   numbers, its unit on the top line, as UniFi labels its scales)
 *   (grid: { cols, rows }: an even grid of that many columns and rows over
 *   the plot, instead of lines at the scale's ticks and the time labels)
 *   (axis: 'y2' puts a series on a second scale, labelled on the left with
 *   y2fmt and drawn as a line only; the main scale's labels then move right)
 *   (axis: 'own': a line on a scale of its own, not labelled, from 0 to
 *   its largest value or floor, whichever is higher: packet loss and
 *   connections over the throughput)
 *   c.update({ times: [ms...], values: [[n|null...] per series], labels: [[i, text]...] });
 *   c.node, c.legend
 *
 * card() wraps a chart in a widget (title, legend chips, 1h/1D/1W) with a
 * loader and polling, and rrd() reads collectd's RAM-backed RRD files.
 */

const NS = 'http://www.w3.org/2000/svg';
const callExec = rpc.declare({ object: 'file', method: 'exec', params: [ 'command', 'params' ] });

/* time ranges: rrdtool start and resolution (s), x-label step (s), formats */
const RANGES = {
	'1h': { label: '1h', start: '-1h', res: 60, every: 900, axis: { hour: '2-digit', minute: '2-digit' },
		tip: { hour: 'numeric', minute: '2-digit' } },
	'1d': { label: '1D', start: '-1d', res: 300, every: 14400, axis: { hour: 'numeric' },
		tip: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } },
	'1w': { label: '1W', start: '-1w', res: 2100, every: 86400, axis: { weekday: 'short' },
		tip: { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } },
	'1m': { label: '1M', start: '-30d', res: 2100, every: 432000, axis: { month: 'short', day: 'numeric' },
		tip: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } }
};

function store(key, val) {
	try {
		if (val === undefined)
			return JSON.parse(localStorage.getItem(key));

		localStorage.setItem(key, JSON.stringify(val));
	}
	catch (e) {}

	return null;
}
const W = 600;
const TIME = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };

/* a round step for an axis: 1, 2, 2.5 or 5 times a power of ten */
function nice(v) {
	const p = Math.pow(10, Math.floor(Math.log10(v)));
	const n = v / p;

	return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

function svgEl(tag, attrs) {
	const el = document.createElementNS(NS, tag);

	Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));

	return el;
}

/*
 * A smooth path through points [[x, y], ...] sorted by x: monotone cubic
 * interpolation (Fritsch-Carlson / Steffen), so the curve never overshoots
 * between samples: no dips below zero, no peaks above the real maximum.
 */
let sparkSeq = 0;

function smooth(pts) {
	const n = pts.length, f = (v) => v.toFixed(1);

	if (n < 3)
		return pts.map((p, j) => `${j ? 'L' : 'M'}${f(p[0])},${f(p[1])}`).join('');

	const m = new Array(n);
	const sgn = (v) => v < 0 ? -1 : v > 0 ? 1 : 0;

	for (let i = 1; i < n - 1; i++) {
		const h0 = pts[i][0] - pts[i - 1][0], h1 = pts[i + 1][0] - pts[i][0];
		const s0 = h0 ? (pts[i][1] - pts[i - 1][1]) / h0 : 0, s1 = h1 ? (pts[i + 1][1] - pts[i][1]) / h1 : 0;
		const q = (h0 + h1) ? (s0 * h1 + s1 * h0) / (h0 + h1) : 0;

		m[i] = (sgn(s0) + sgn(s1)) * Math.min(Math.abs(s0), Math.abs(s1), 0.5 * Math.abs(q)) || 0;
	}

	const end = (a, b, mb) => { const h = pts[b][0] - pts[a][0]; return h ? (3 * (pts[b][1] - pts[a][1]) / h - mb) / 2 : 0; };

	m[0] = end(0, 1, m[1]);
	m[n - 1] = end(n - 2, n - 1, m[n - 2]);

	let d = `M${f(pts[0][0])},${f(pts[0][1])}`;

	for (let i = 0; i < n - 1; i++) {
		const [ x0, y0 ] = pts[i], [ x1, y1 ] = pts[i + 1], h = (x1 - x0) / 3;

		d += `C${f(x0 + h)},${f(y0 + h * m[i])},${f(x1 - h)},${f(y1 - h * m[i + 1])},${f(x1)},${f(y1)}`;
	}

	return d;
}

const Chart = baseclass.extend({
	__init__(opts) {
		this.o = opts;
		this.H = opts.height || 160;
		this.pad = opts.pad ?? 18;	/* room for the x labels; a sparkline passes 2 */
		this.fmt = opts.fmt || String;
		this.tfmt = opts.tfmt || ((t) => this.dtf.format(new Date(t)));
		this.dtf = new Intl.DateTimeFormat(undefined, opts.time || TIME);
		this.hidden = new Set(opts.hidden || []);
		this.d = { times: [], values: [], labels: [] };
		this.n = 2;
		this.idx = null;    /* sample under the crosshair, null = hidden */
		this.px = null;     /* pending pointer position (plot coordinates) */
		this.raf = 0;
		this.geo = null;    /* cached plot geometry */
		this.dual = opts.series.some((s) => s.axis == 'y2');	/* a second scale, labelled on the left */

		this.svg = svgEl('svg', { 'viewBox': `0 0 ${W} ${this.H}`, 'preserveAspectRatio': 'none', 'class': 'u-chart', 'aria-hidden': 'true' });
		this.yax = E('div', { 'class': 'u-chart-y', 'aria-hidden': 'true' });
		this.yax2 = E('div', { 'class': 'u-chart-y u-chart-y2', 'aria-hidden': 'true' });
		this.xax = E('div', { 'class': 'u-chart-x', 'aria-hidden': 'true' });
		this.cross = E('div', { 'class': 'u-cx-line', 'hidden': '' });
		this.dots = opts.series.map((s) => E('i', { 'class': `u-cx-dot ${s.cls || ''}`, 'hidden': '' }));
		this.tip = E('div', { 'class': 'u-cx-tip', 'role': 'presentation', 'hidden': '' });
		this.live = E('div', { 'class': 'u-cx-sr', 'aria-live': 'polite' });
		this.plot = E('div', { 'class': 'u-cx-plot' }, [ this.cross ].concat(this.dots));

		this.node = E('div', {
			'class': `u-chart-wrap u-cx${this.dual ? ' u-cx-dual' : ''}`,
			'style': `height:${this.H}px`,
			'tabindex': '0',
			'role': 'group',
			'aria-label': `${opts.title || _('Chart')}. ${_('Use the left and right arrow keys to read the values.')}`
		}, [ this.svg, this.yax, this.yax2, this.xax, this.plot, this.tip, this.live ]);

		this.legend = E('div', { 'class': 'u-legend u-chart-legend u-cx-legend' }, opts.series.map((s, i) => {
			const b = E('button', { 'type': 'button', 'class': 'u-cx-chip', 'aria-pressed': String(!this.hidden.has(i)) }, [
				E('i', { 'class': `u-cx-box ${s.cls || ''}` }), E('i', { 'class': `u-sw ${s.cls || ''}` }), s.label
			]);

			b.addEventListener('click', () => this.toggle(i));

			return b;
		}));

		this.bind();
	},

	/* ---- data ---- */

	update(d) {
		const t = this.idx != null ? this.d.times[this.idx] : null;

		this.d = { times: d.times || [], values: d.values || [], labels: d.labels || [], detail: d.detail };
		this.n = Math.max(2, this.d.times.length, ...this.d.values.map((v) => v.length));

		/* a new data set fades in (150 ms). The class must not stay on: every
		   redraw inserts new paths, and they would all fade in again */
		this.svg.classList.toggle('u-fade', !!d.fade);
		this.draw();

		/* keep an open tooltip on its timestamp, if still in range */
		if (this.idx != null) {
			const ts = this.d.times;

			if (t != null && ts.length && t >= ts[0] && t <= ts[ts.length - 1])
				this.show(this.nearestTime(t), false, true);
			else if (t == null && this.idx < this.n)
				this.show(this.idx, false, true);
			else
				this.hide();
		}
	},

	nearestTime(t) {
		const ts = this.d.times;
		let lo = 0, hi = ts.length - 1;

		while (hi - lo > 1) {
			const m = (lo + hi) >> 1;

			if (ts[m] <= t) lo = m; else hi = m;
		}

		return (t - ts[lo] <= ts[hi] - t) ? lo : hi;
	},

	toggle(i) {
		const vis = this.o.series.filter((s, k) => !this.hidden.has(k)).length;

		if (!this.hidden.has(i) && vis <= 1)
			return;

		this.hidden.has(i) ? this.hidden.delete(i) : this.hidden.add(i);
		this.legend.children[i].setAttribute('aria-pressed', String(!this.hidden.has(i)));
		this.o.onToggle?.([ ...this.hidden ]);
		this.draw();

		if (this.idx != null)
			this.show(this.idx);
	},

	/* x index -> viewBox x; series k may be shorter (right-aligned) */
	off(k) { return this.n - (this.d.values[k]?.length || 0); },
	val(k, i) { const j = i - this.off(k); return j >= 0 ? this.d.values[k][j] : null; },

	/* the background grid for scale y with top value top */
	gridLines(frag, y, top) {
		const grid = this.o.grid;

		if (grid) {
			const yt = y(top), yb = this.H - this.pad;

			/* rows on the scale (a multiple of its 4 labelled steps), so every
			   label sits on a line */
			for (let r = 0; r <= grid.rows; r++)
				frag.appendChild(svgEl('line', { 'class': 'u-grid', 'x1': 0, 'x2': W, 'y1': y(top * r / grid.rows), 'y2': y(top * r / grid.rows) }));
			for (let c = 0; c <= grid.cols; c++)
				frag.appendChild(svgEl('line', { 'class': 'u-grid', 'x1': W * c / grid.cols, 'x2': W * c / grid.cols, 'y1': yt, 'y2': yb }));
		}
		else
			for (let g = 0; g <= 4; g++)
				frag.appendChild(svgEl('line', { 'class': 'u-grid', 'x1': 0, 'x2': W, 'y1': y(top * g / 4), 'y2': y(top * g / 4) }));
	},

	/* the grid alone, where draw() puts it with no data, for a "no data yet"
	   placeholder: the same lines as the real chart at any display scaling */
	blank() {
		const H = this.H, pad = this.pad;
		const svg = svgEl('svg', { 'viewBox': `0 0 ${W} ${H}`, 'preserveAspectRatio': 'none', 'class': 'u-chart', 'aria-hidden': 'true' });
		const frag = document.createDocumentFragment();

		this.gridLines(frag, (v) => H - pad - (v / 1.1) * (H - pad - 4), 1);
		svg.appendChild(frag);

		return svg;
	},

	draw() {
		const H = this.H, pad = this.pad, n = this.n, S = this.o.series;
		/* visible values of the main (two = false) or the second scale */
		const vals = (two) => this.d.values.flatMap((v, k) => this.hidden.has(k) || (two ? S[k]?.axis != 'y2' : !!S[k]?.axis) ? [] : v.filter((x) => x != null));
		const top = Math.max(1, ...vals(false));
		const max = top * 1.1;
		const top2 = this.dual ? nice(Math.max(1, ...vals(true)) / 4) * 4 : 1;
		const x = (i) => (i / (n - 1)) * W;
		const y = (v) => H - pad - (v / max) * (H - pad - 4);
		const y2 = (v) => H - pad - (v / (top2 * 1.1)) * (H - pad - 4);
		const frag = document.createDocumentFragment();

		this.x = x;
		this.y = y;
		this.y2 = y2;
		/* each series' scale (own: its largest value, at least its floor) */
		this.fys = S.map((s, k) => {
			if (s.axis == 'y2') return y2;
			if (s.axis != 'own') return y;
			const t = Math.max(s.floor ?? 1, ...(this.d.values[k] || []).filter((v) => v != null));
			return (v) => H - pad - (v / (t * 1.1)) * (H - pad - 4);
		});

		const grid = this.o.grid;

		this.gridLines(frag, y, top);

		/* vgrid: a vertical line at each time label */
		if (this.o.vgrid && !grid)
			this.d.labels.forEach(([ i ]) => frag.appendChild(svgEl('line', { 'class': 'u-grid', 'x1': x(i), 'x2': x(i), 'y1': 0, 'y2': H - pad })));

		S.forEach((s, k) => {
			if (this.hidden.has(k))
				return;

			const fy = this.fys[k];
			const pts = (this.d.values[k] || []).map((v, j) => (v == null) ? null : [ x(j + this.off(k)), fy(v) ]).filter(Boolean);

			if (pts.length < 2)
				return;

			const line = smooth(pts);

			if (!s.axis)
				frag.appendChild(svgEl('path', { 'class': `u-area ${s.cls}`, 'd': `${line}L${pts[pts.length - 1][0].toFixed(1)},${H - pad}L${pts[0][0].toFixed(1)},${H - pad}Z` }));
			frag.appendChild(svgEl('path', { 'class': `u-line ${s.cls}`, 'd': line, 'vector-effect': 'non-scaling-stroke' }));
		});

		const levels = this.dual ? [ 4, 3, 2, 1, 0 ] : [ 4, 2, 0 ];
		const marks = (fmt, fy, t, ax) => {
			const a = ax?.(t);

			return levels.map((g) => E('span', { 'class': a && g == 4 ? 'u-chart-unit' : null, 'style': `top:${(fy(t * g / 4) / H * 100).toFixed(1)}%` },
				[ a ? (g == 4 ? a.unit : a.fmt(t * g / 4)) : fmt(t * g / 4) ]));
		};
		const second = S.findIndex((s) => s.axis == 'y2');

		this.svg.replaceChildren(frag);
		this.yax.replaceChildren(...marks(this.fmt, y, top, this.o.yaxis));
		this.yax2.replaceChildren(...(this.dual && !this.hidden.has(second) && vals(true).length ? marks(this.o.y2fmt || String, y2, top2, this.o.y2axis) : []));
		this.xax.replaceChildren(...this.d.labels.map(([ i, t ]) => E('span', { 'style': `left:${(x(i) / W * 100).toFixed(1)}%` }, [ t ])));
	},

	/* ---- interaction ---- */

	bind() {
		const el = this.node;
		const outside = (e) => { if (!el.contains(e.target)) this.hide(); };

		this.outside = outside;

		el.addEventListener('pointerenter', () => this.measure());
		el.addEventListener('pointerdown', (e) => {
			this.measure();

			if (e.pointerType != 'mouse')
				el.setPointerCapture?.(e.pointerId);

			this.move(e);
		});
		el.addEventListener('pointermove', (e) => {
			/* a mouse moving over the axes or the tooltip still tracks */
			if (e.pointerType == 'mouse' || el.hasPointerCapture?.(e.pointerId))
				this.move(e);
		});
		el.addEventListener('pointerleave', (e) => { if (e.pointerType == 'mouse') this.hide(); });
		/* the browser took over (vertical scroll): leave the tooltip as it is */
		el.addEventListener('pointercancel', () => {});

		el.addEventListener('keydown', (e) => {
			const last = this.n - 1;
			let i = this.idx;

			switch (e.key) {
			case 'ArrowLeft': i = (i == null) ? last : Math.max(0, i - 1); break;
			case 'ArrowRight': i = (i == null) ? last : Math.min(last, i + 1); break;
			case 'Home': i = 0; break;
			case 'End': i = last; break;
			case 'Escape': if (this.idx == null) return; this.hide(); e.preventDefault(); return;
			default: return;
			}

			e.preventDefault();
			this.measure();
			this.py = null;
			this.show(i, true);
		});
		el.addEventListener('blur', () => { if (!el.matches(':hover')) this.hide(); });

		if (window.ResizeObserver)
			new ResizeObserver(() => { this.geo = null; if (this.idx != null) { this.measure(); this.place(); } }).observe(el);
	},

	/* plot geometry, read once per enter / resize */
	measure() {
		if (this.geo)
			return this.geo;

		const r = this.node.getBoundingClientRect();
		const s = this.svg.getBoundingClientRect();

		this.geo = { left: r.left, top: r.top, w: r.width, h: r.height, pl: s.left - r.left, pw: s.width };

		return this.geo;
	},

	move(e) {
		this.px = [ e.clientX, e.clientY ];

		if (!this.raf)
			this.raf = requestAnimationFrame(() => this.frame());
	},

	frame() {
		this.raf = 0;

		if (!this.px)
			return;

		const g = this.measure();
		const fx = (this.px[0] - g.left - g.pl) / g.pw;

		this.py = this.px[1] - g.top;
		this.px = null;

		if (fx < -0.02 || fx > 1.02 || this.py < 0 || this.py > g.h)
			return this.hide();

		this.show(Math.round(Math.min(1, Math.max(0, fx)) * (this.n - 1)));
	},

	show(i, announce, refresh) {
		const changed = i !== this.idx || !this.tip.firstChild;

		this.idx = i;

		if (this.cross.hidden) {
			this.cross.hidden = false;
			this.tip.hidden = false;
			document.addEventListener('pointerdown', this.outside, true);
		}

		if (changed || announce || refresh)
			this.content(announce);

		this.place();
	},

	content(announce) {
		const i = this.idx;
		const t = this.d.times[i];
		const extra = this.o.tooltip?.(this.d, i, this.hidden);
		const rows = extra?.rows ?? this.o.series.flatMap((s, k) => {
			if (this.hidden.has(k))
				return [];
			const v = this.val(k, i);
			const val = v == null ? '—' : this.fmt(v);

			return [ { label: s.label, cls: s.cls, value: `${s.arrow ? `${s.arrow} ` : ''}${val}` } ];
		});
		const title = extra?.title ?? (t != null ? this.tfmt(t) : '');

		this.tip.replaceChildren(
			title ? E('div', { 'class': 'u-cx-tt' }, [ title ]) : '',
			...rows.map(({ label, cls, value }) => E('div', { 'class': 'u-cx-row' }, [
				E('i', { 'class': `u-cx-sw ${cls || ''}` }),
				E('span', {}, [ label ]),
				E('strong', { 'class': `u-cx-v ${cls || ''}` }, [ value ])
			])),
			E('i', { 'class': 'u-cx-arrow' })
		);
		this.tw = null;

		/* screen readers: what the tooltip says, not on every mouse frame */
		window.clearTimeout(this.sr);
		this.sr = window.setTimeout(() => {
			this.live.textContent = [ title ].concat(rows.map(({ label, value }) => `${label} ${value}`)).filter(Boolean).join(', ');
		}, announce ? 0 : 400);
	},

	/* crosshair, dots and tooltip position: transforms only */
	place() {
		const g = this.measure();
		const i = this.idx;
		const fx = this.x(i) / W;
		const cx = g.pl + fx * g.pw;
		const usable = g.h - this.pad;

		this.cross.style.transform = `translateX(${cx.toFixed(1)}px)`;
		this.dots.forEach((d, k) => {
			const v = this.hidden.has(k) ? null : this.val(k, i);

			d.hidden = v == null;

			if (v != null)
				d.style.transform = `translate(${cx.toFixed(1)}px, ${(this.fys[k](v) / this.H * g.h).toFixed(1)}px)`;
		});

		/* one layout read per content change */
		if (!this.tw) {
			this.tw = this.tip.offsetWidth;
			this.th = this.tip.offsetHeight;
		}

		const gap = 12;
		const right = cx + gap + this.tw <= g.w;
		const left = right ? cx + gap : Math.max(0, cx - gap - this.tw);
		const py = this.py ?? usable / 2;
		const top = Math.min(Math.max(0, py - this.th / 2), Math.max(0, g.h - this.th));
		const arrow = Math.min(Math.max(10, py - top), this.th - 10);

		this.tip.classList.toggle('u-cx-l', !right);
		this.tip.style.transform = `translate(${left.toFixed(1)}px, ${top.toFixed(1)}px)`;
		this.tip.style.setProperty('--u-cx-ay', `${arrow.toFixed(1)}px`);
	},

	hide() {
		if (this.idx == null && this.cross.hidden)
			return;

		this.idx = null;
		this.cross.hidden = true;
		this.tip.hidden = true;
		this.dots.forEach((d) => { d.hidden = true; });
		document.removeEventListener('pointerdown', this.outside, true);
	}
});

return baseclass.extend({
	Chart: Chart,
	RANGES: RANGES,

	create(opts) {
		return new Chart(opts);
	},

	/* a live sparkline that scrolls: rows of [time (ms), down, up], the
	   last `span` ms up to `now`, into an svg with viewBox 0 0 100 48 */
	spark(el, rows, span, now, delay = 0) {
		const t0 = now - delay - span, live = rows.filter((r) => r[0] >= t0 - span / 20);
		const top = Math.max(1, ...live.flatMap((r) => [ r[1] || 0, r[2] || 0 ]));
		const px = (t) => (t - t0) / span * 100;

		/* upload behind, download in front, as on UniFi; a null value is no
		   point (a speed test's upload before it starts) */
		this.sparkPaint(el, [ 2, 1 ].map((k) => [ k == 1 ? 'down' : 'up', live.filter((r) => r[k] != null).map((r) => [ px(r[0]), 47 - r[k] / top * 40 ]) ]));
		el.cxSpark.at = now;
		el.cxSpark.span = span;
	},

	/* the sparkline's paths: [ [ class, [ [x, y], ... ] ], ... ] in its 100 x 48 viewBox,
	   drawn as steps (each value held until the next sample), as UniFi does */
	sparkPaint(el, series) {
		/* filled to the bottom with a gradient per series (made once per
		   sparkline, outside the group that scrolls) */
		if (!el.cxGrad) {
			el.cxGrad = `u-spk${++sparkSeq}`;
			el.appendChild([ 'down', 'up' ].reduce((defs, cls) => {
				const g = svgEl('linearGradient', { 'id': `${el.cxGrad}-${cls}`, 'x1': 0, 'y1': 0, 'x2': 0, 'y2': 1 });

				g.appendChild(svgEl('stop', { 'class': `u-spk-s0 ${cls}`, 'offset': 0 }));
				g.appendChild(svgEl('stop', { 'class': `u-spk-s1 ${cls}`, 'offset': 1 }));
				defs.appendChild(g);
				return defs;
			}, svgEl('defs', {})));
		}

		const step = (p) => p.map(([ x, y ], j) => j ? `H${x.toFixed(2)}V${y.toFixed(1)}` : `M${x.toFixed(2)},${y.toFixed(1)}`).join('');
		const paths = series.filter(([ , p ]) => p.length > 1).map(([ cls, p ]) => [ cls, p, step(p) ]);
		const g = svgEl('g', {});

		/* both areas under both lines */
		paths.forEach(([ cls, p, line ]) => g.appendChild(svgEl('path', { 'class': `u-area ${cls}`, 'style': `fill:url(#${el.cxGrad}-${cls})`,
			'd': `${line}L${p[p.length - 1][0].toFixed(2)},48L${p[0][0].toFixed(2)},48Z` })));
		paths.forEach(([ cls, , line ]) => g.appendChild(svgEl('path', { 'class': `u-line ${cls}`, 'd': line, 'vector-effect': 'non-scaling-stroke' })));
		el.querySelector(':scope > g')?.remove();
		el.appendChild(g);
		el.cxSpark = { g };
	},

	/* slide a sparkline drawn by spark() left by the time since it was drawn */
	sparkScroll(el, now) {
		const s = el.cxSpark, g = s?.g;

		if (g && s.at != null)
			g.setAttribute('transform', `translate(${(-Math.max(0, now - s.at) / s.span * 100).toFixed(3)},0)`);
	},

	/* x-axis labels at round times: every `every` seconds */
	labels(times, every, fmt) {
		const out = [];

		times.forEach((t, i) => {
			const s = t / 1000;
			const step = i ? (t - times[i - 1]) / 1000 : 0;

			if (step && (s % every) < step && i > 2 && i < times.length - 2)
				out.push([ i, fmt.format(new Date(t)) ]);
		});

		return out;
	},

	/*
	 * rrdtool fetch of a collectd file under /tmp/rrd (RAM): resolves to
	 * { times: [ms], cols: [[value|null...] per data source] } or null.
	 */
	rrd(file, range, consolidation = 'AVERAGE') {
		const R = RANGES[range];

		return L.resolveDefault(callExec('/usr/bin/rrdtool', [ 'fetch', file, consolidation, '-s', R.start, '-r', String(R.res) ]), null).then((res) => {
			if (!res || res.code != 0)
				return null;

			const out = { times: [], cols: [] };

			String(res.stdout || '').split('\n').forEach((l) => {
				const m = l.match(/^(\d+):((?:\s+\S+)+)/);

				if (!m)
					return;

				out.times.push(+m[1] * 1000);
				m[2].trim().split(/\s+/).forEach((x, k) => {
					const n = parseFloat(x);

					(out.cols[k] ??= []).push(isFinite(n) ? n : null);
				});
			});

			return out;
		});
	},

	/* bytes through an interface since a time (s): its RRD's byte rates
	   (in + out) times the step. Each stretch comes from the finest archive
	   that still covers it (collectd's: 1 min for 2 hours, 5 min for a day,
	   35 min for a week, 2.5 h for a month, about a day for a year), newest
	   first; one coarse fetch for the whole span would miss the hours since
	   a restart. null without a file or data. */
	rrdBytes(file, since) {
		const now = Math.floor(Date.now() / 1000);
		const tiers = [ [ 60, 7200 ], [ 300, 86400 ], [ 2100, 604800 ], [ 9000, 2592000 ], [ 109500, 31536000 ] ];
		let end = now, sum = 0, any = false;

		const step = (k) => {
			if (k >= tiers.length || end <= since)
				return Promise.resolve(any ? sum : null);

			const [ res, span ] = tiers[k];
			const s = Math.max(Math.floor(since), now - span + res);

			if (s >= end)
				return step(k + 1);

			return L.resolveDefault(callExec('/usr/bin/rrdtool', [ 'fetch', file, 'AVERAGE', '-r', String(res), '-s', String(s), '-e', String(end) ]), null).then((r) => {
				if (!r || r.code != 0)
					return any ? sum : null;

				const rows = [];
				String(r.stdout || '').split('\n').forEach((l) => {
					const m = l.match(/^(\d+):((?:\s+\S+)+)/);
					if (m) rows.push([ +m[1], m[2].trim().split(/\s+/).map(parseFloat) ]);
				});
				const st = rows.length > 1 ? rows[1][0] - rows[0][0] : res;
				/* a row stands for the step that ends at its time */
				rows.forEach(([ t, v ]) => { if (t > s && t <= end) v.forEach((x) => { if (isFinite(x)) { sum += x * st; any = true; } }); });
				end = s;

				return step(k + 1);
			});
		};

		return step(0);
	},

	/*
	 * A chart widget: header (title, legend chips, range switch) and the
	 * chart, loaded by opts.load(range) -> Promise<{ times, values } | null>
	 * and polled every opts.poll seconds while it is on the page.
	 *   { title, sub, series, fmt, height, ranges: ['1h', ...], key (storage),
	 *     load, poll, empty: [title, text], hideEmpty }
	 */
	card(opts) {
		const ranges = opts.ranges || [ '1h', '1d', '1w' ];
		const key = opts.key ? `cortex.chart.${opts.key}` : null;
		const saved = (key && store(key)) || {};
		let range = ranges.indexOf(saved.range) >= 0 ? saved.range : ranges[0];

		const c = this.create({
			title: opts.title, height: opts.height || 180, series: opts.series, fmt: opts.fmt,
			hidden: saved.hidden || [],
			onToggle: (h) => { saved.hidden = h; if (key) store(key, saved); }
		});
		const body = E('div', { 'class': 'u-chart-box', 'style': `min-height:${opts.height || 180}px` });
		const cap = E('div', { 'class': 'u-cap u-cap-sm', 'role': 'group' });
		const drawCap = () => dom.content(cap, ranges.map((id) => E('button', {
			'type': 'button', 'class': id == range ? 'active' : '', 'aria-pressed': String(id == range),
			'click': () => { range = id; saved.range = id; if (key) store(key, saved); drawCap(); load(); }
		}, [ RANGES[id].label ])));
		const node = E('div', { 'class': 'u-cx-card' }, [
			E('div', { 'class': 'u-chart-bar' }, [
				E('div', { 'class': 'u-chart-title' }, [ E('strong', {}, [ opts.title ]), opts.sub ? E('span', { 'class': 'u-muted' }, [ opts.sub ]) : '' ]),
				c.legend,
				ranges.length > 1 ? cap : ''
			]),
			body
		]);
		const empty = () => {
			c.hide();
			node.hidden = !!opts.hideEmpty;
			dom.content(body, E('div', { 'class': 'u-empty' }, [ data.icon('chart-no-axes-column'),
				E('strong', {}, [ opts.empty?.[0] || _('Needs More Data') ]), opts.empty?.[1] ? E('span', {}, [ opts.empty[1] ]) : '' ]));
		};
		const load = () => Promise.resolve(opts.load(range)).then((d) => {
			const R = RANGES[range];

			if (!d || !d.times?.length || d.values.every((v) => v.filter((x) => x != null).length < 2))
				return empty();

			node.hidden = false;
			c.dtf = new Intl.DateTimeFormat(undefined, R.tip);
			c.update({ times: d.times, values: d.values, labels: this.labels(d.times, R.every, new Intl.DateTimeFormat(undefined, R.axis)) });

			if (body.firstChild !== c.node)
				dom.content(body, c.node);
		}, empty);

		drawCap();
		load();

		/* polled while on the page; a view that re-attaches a kept card calls resume() */
		let polling = false;
		const fn = () => {
			if (node.isConnected) {
				node.dataset.shown = '1';
				return load();
			}

			if (node.dataset.shown) {
				poll.remove(fn);
				polling = false;
			}

			return Promise.resolve();
		};
		const resume = () => {
			if (opts.poll && !polling) {
				poll.add(fn, opts.poll);
				polling = true;
			}
		};

		resume();
		node.resume = () => { if (!polling) { resume(); load(); } };

		node.chart = c;
		node.reload = load;

		return node;
	}
});
