'use strict';
'require baseclass';
'require dom';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.applogos as applogos';

/*
 * Parts of view/cortex/dashboard.js, kept apart so the view stays small:
 * the widget cards (Top APs | Top Clients | Top Apps; Most Common Devices;
 * Application and WiFi technology rings; active channels; band, TX retries,
 * WiFi connectivity and AP density), the Dashboard Widgets
 * drawer, the throughput tooltip and the nlbwmon period. draw(v) and
 * customize(v) work on the view: v.snap, v.chanai, v.widgets.
 * Licensed to the public under the Apache License 2.0.
 */

/* Application and WiFi Technology (the two rings) last, folded */
const DEFAULT = [ 'aps', 'clients', 'apps', 'devices', 'channels', 'retries', 'connectivity', 'signal', 'traffic', 'tech' ];
/* consecutive widgets of a group share one card, as in 11.1; the rings
   share one fold */
const TOP = [ 'aps', 'clients', 'apps' ], WIFI = [ 'retries', 'connectivity', 'signal' ], RINGS = [ 'traffic', 'tech' ];
const RETRY = [ 35, 25, 20, 15, 10, 5, 0 ];
const GEN = [ [ 7, 'WiFi 7', 'var(--u-blue)' ], [ '6e', 'WiFi 6E', 'var(--u-up)' ], [ 6, 'WiFi 6', 'var(--u-green)' ], [ 5, 'WiFi 5', 'var(--u-down)' ],
	[ 4, 'WiFi 4', 'var(--u-orange)' ], [ 0, _('Legacy'), 'var(--u-t4)' ] ];

/* Application card: the six largest, then the rest */
const APP_COLOURS = [ '#006eff', '#1d9bf0', '#56c3ff', '#38cc65', '#b5d334', '#f5c524' ];
const KIND = {
	phone: _('Phone'), tablet: _('Tablet'), laptop: _('Laptop'), desktop: _('Desktop'), tv: _('TV'), streaming: _('Streaming'),
	speaker: _('Speaker'), console: _('Game Console'), printer: _('Printer'), camera: _('Camera'), iot: _('Smart Home'),
	watch: _('Watch'), server: _('Server'), network: _('Network Device'), router: _('Router'), generic: _('Device')
};
/* channels of the strip; a radio's width covers the aligned block around its primary */
const CHANNELS = {
	'2.4 GHz': [ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13 ],
	'5 GHz': [ 36, 40, 44, 48, 52, 56, 60, 64, 100, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 144, 149, 153, 157, 161, 165 ]
};
const BLOCKS = {
	40: [ [ 36, 40 ], [ 44, 48 ], [ 52, 56 ], [ 60, 64 ], [ 100, 104 ], [ 108, 112 ], [ 116, 120 ], [ 124, 128 ], [ 132, 136 ], [ 140, 144 ], [ 149, 153 ], [ 157, 161 ] ],
	80: [ [ 36, 48 ], [ 52, 64 ], [ 100, 112 ], [ 116, 128 ], [ 132, 144 ], [ 149, 161 ] ],
	160: [ [ 36, 64 ], [ 100, 128 ] ]
};

/* experience from the median signal of a group of clients */
function experience(sig) {
	return sig == null ? [ '', '-' ] : sig >= -67 ? [ 'u-dok', _('Excellent') ] : sig >= -72 ? [ 'u-dok', _('Good') ] :
		sig >= -80 ? [ 'u-dwarn', _('Fair') ] : [ 'u-bad', _('Poor') ];
}

/* a ring of segments [ [ value, colour ], ... ] with a figure in the middle */
function donut(parts, figure, caption) {
	const R = 44, C = 2 * Math.PI * R, total = parts.reduce((n, p) => n + p[0], 0);
	const svg = cui.svgEl('svg', { 'viewBox': '0 0 100 100', 'class': 'u-donut-r', 'aria-hidden': 'true' });
	const gap = parts.filter((p) => p[0] > 0).length > 1 ? 1.2 : 0;
	let at = 0;

	svg.appendChild(cui.svgEl('circle', { 'cx': 50, 'cy': 50, 'r': R, 'class': 'u-donut-bg' }));
	parts.forEach(([ value, colour ]) => {
		const len = total ? value / total * C : 0;

		if (len > gap)
			svg.appendChild(cui.svgEl('circle', { 'cx': 50, 'cy': 50, 'r': R, 'stroke': colour,
				'stroke-dasharray': `${(len - gap).toFixed(2)} ${C.toFixed(2)}`, 'stroke-dashoffset': (-at).toFixed(2), 'transform': 'rotate(-90 50 50)' }));
		at += len;
	});

	return E('div', { 'class': 'u-donut' }, [ svg, E('div', { 'class': 'u-donut-c' }, [ E('strong', {}, [ figure ]), E('span', {}, [ caption ]) ]) ]);
}

/* WiFi generation of a client from the rate flags of its association */
function gen(c) {
	const s = c.wireless?.sta || {}, f = (k) => s.rx?.[k] || s.tx?.[k];

	return f('eht') ? 7 : f('he') ? (/^6/.test(c.wireless.iface?.radio?.band) ? '6e' : 6) : f('vht') ? 5 : f('ht') ? 4 : 0;
}

/* an app's logo; a plain protocol (no app known) has an icon */
const PROTO_ICON = [ [ /^(HTTPS|QUIC|IPsec|ESP|OpenVPN|WireGuard)/i, 'lock' ], [ /^HTTP/i, 'globe' ], [ /^m?DNS|^LLMNR/i, 'waypoints' ], [ /^ICMP/i, 'activity' ],
	[ /^IGMP/i, 'radio-tower' ], [ /^NTP/i, 'clock' ], [ /^(SSH|Telnet)/i, 'square-terminal' ], [ /^(SMB|FTP|NFS|AFP|rsync)/i, 'hard-drive' ], [ /^SIP/i, 'phone-call' ] ];

function appGlyph(a) {
	return (a.id && applogos.logo(a.id)) || E('span', { 'class': 'u-dapp' }, [ cui.icon(PROTO_ICON.find((x) => x[0].test(a.name))?.[1] || 'network') ]);
}

/* the ring around an app's tile: its share of all traffic */
function appRing(share) {
	const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');

	svg.setAttribute('viewBox', '0 0 40 40');
	svg.setAttribute('class', 'u-aring');
	svg.setAttribute('aria-hidden', 'true');

	[ [ 'bg', 100 ], [ 'on', Math.max(2, Math.min(100, share * 100)) ] ].forEach(([ cls, len ]) => {
		const p = document.createElementNS(ns, 'path');

		/* from the middle of the top edge, clockwise */
		p.setAttribute('d', 'M20 1h10a9 9 0 0 1 9 9v20a9 9 0 0 1-9 9H10a9 9 0 0 1-9-9V10a9 9 0 0 1 9-9z');
		p.setAttribute('pathLength', '100');
		p.setAttribute('class', cls);
		p.setAttribute('stroke-dasharray', `${len.toFixed(1)} 100`);
		svg.appendChild(p);
	});

	return svg;
}

/* the card over an app's tile: logo and name, the time it covers, traffic */
let appCard = null;

function cardClose() {
	appCard?.remove();
	appCard = null;
	window.removeEventListener('scroll', cardClose, true);
	document.removeEventListener('pointermove', cardGone, true);
}

/* (the tiles were drawn again under the pointer: no pointerleave came) */
function cardGone(ev) {
	if (!ev.target.closest?.('.u-atile')) cardClose();
}

function cardShow(el, a, span) {
	const at = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
	const row = (label, cls, arrow, n) => E('div', {}, [ E('span', {}, [ label ]), E('b', { 'class': cls }, [ arrow ? `${arrow} ` : '', data.fmtBytes(n) ]) ]);

	cardClose();
	appCard = E('div', { 'class': 'u-acard', 'role': 'status' }, [
		E('div', { 'class': 'u-acard-h' }, [ appGlyph(a), E('strong', {}, [ a.name ]) ]),
		span ? E('div', { 'class': 'u-acard-t' }, [ span.map((t) => at.format(t)).join(' - ') ]) : '',
		row(_('Download'), 'u-down', '↓', a.rx), row(_('Upload'), 'u-up', '↑', a.tx), row(_('Traffic'), '', '', a.bytes)
	]);
	document.body.appendChild(appCard);

	const r = el.getBoundingClientRect(), b = appCard.getBoundingClientRect();

	appCard.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - b.width / 2, document.documentElement.clientWidth - b.width - 8))}px`;
	appCard.style.top = `${r.top - b.height - 8 > 4 ? r.top - b.height - 8 : r.bottom + 8}px`;
	window.addEventListener('scroll', cardClose, true);
	document.addEventListener('pointermove', cardGone, true);
}

function box(title, body, extra, cls) {
	return E('section', { 'class': `u-box u-widget ${cls || ''}` }, [
		title ? E('header', { 'class': 'u-widget-h' }, [ E('span', {}, [ title ]), extra || '' ]) : ''
	].concat(body));
}

return baseclass.extend({
	box: box,

	/*
	 * Start of the current bandwidth-monitor (nlbwmon) accounting period:
	 * the newest stored period, else derived from database_interval (a
	 * day of the month, or "YYYY-MM-DD/days"); null when neither is known.
	 */
	period(periods, interval) {
		const stored = (periods?.periods || []).slice().sort().reverse()[0];
		const now = new Date();
		let m;

		if (stored)
			return stored;

		if ((m = /^(-?\d+)$/.exec(String(interval || '')))) {
			const day = +m[1];
			const at = (y, mo) => day > 0 ? new Date(y, mo, day) : new Date(y, mo + 1, day + 1);
			let d = at(now.getFullYear(), now.getMonth());

			if (d > now)
				d = at(now.getFullYear(), now.getMonth() - 1);

			return d.getTime();
		}

		if ((m = /^(\d{4})-(\d\d)-(\d\d)\/(\d+)$/.exec(String(interval || '')))) {
			const base = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
			const step = +m[4] * 86400000;

			return base + Math.floor((now.getTime() - base) / step) * step;
		}

		return null;
	},

	/* the throughput chart's tooltip: average and peak per series */
	tooltip(date, d, i, hidden) {
		const time = d.times[i], start = d.times[i - 1] ?? (time - (d.times[i + 1] - time));
		const rows = [];
		const series = [ [ _('Avg. Download'), _('Peak Download'), 'down' ], [ _('Avg. Upload'), _('Peak Upload'), 'up' ] ];
		series.forEach(([ average, peak, cls ], k) => {
			if (!hidden.has(k)) {
				for (const [ label, samples, sub ] of [ [ average, d.detail.avg, '' ], [ peak, d.detail.peak, ' sub' ] ]) {
					const value = samples[k]?.[i];
					rows.push({ label, value: value == null ? '—' : data.fmtRate(value), cls: cls + sub });
				}
			}
		});
		const l = d.detail.lat?.[i];
		const ms = (v) => v == null ? '—' : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
		/* as UniFi: the latency rows, packet loss and connections, each while its box is ticked */
		if (!hidden.has(2))
			[ [ _('Avg. Latency'), ms(l?.[0]), 'lat' ], [ _('Min. Latency'), ms(l?.[1]), 'lat sub' ], [ _('Max. Latency'), ms(l?.[2]), 'lat sub' ] ]
				.forEach(([ label, value, cls ]) => rows.push({ label, value, cls: cls || '' }));
		if (!hidden.has(3))
			rows.push({ label: _('Packet Loss'), value: l?.[3] == null ? '—' : `${+l[3].toFixed(1)}%`, cls: 'loss' });
		if (!hidden.has(4) && d.detail.conn)
			rows.push({ label: _('Connections'), value: d.detail.conn[i] == null ? '—' : String(d.detail.conn[i]), cls: 'conn' });
		const title = time == null ? '' : Number.isFinite(start) && date.formatRange ? date.formatRange(start, time) : date.format(time);
		return { title, rows };
	},

	/* The widget cards, in the stored order; each shows its real
	   data or the reference empty state (no AP/client telemetry invented). */
	draw(v) {
		const s = v.snap;
		const on = this.layout();
		const wclients = s.clients.filter((c) => c.online && c.wireless);
		const radios = s.radios.filter((r) => !r.disabled);
		const N = this.names();
		const W = {
			/* Most Common Devices: online clients by matched product, else vendor and kind */
			devices: () => {
				const g = {};

				s.clients.filter((c) => c.online).forEach((c) => {
					const prod = v.devIcons && c.dev?.name;
					const key = prod ? `d:${prod}` : c.vendor ? `v:${c.vendor}:${c.kind}` : `k:${c.kind}`;
					const e = g[key] ||= { n: 0, c, label: prod || (c.vendor ? `${c.vendor} ${KIND[c.kind] || ''}`.trim() : KIND[c.kind] || KIND.generic) };

					e.n++;
				});

				const list = Object.values(g).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label)).slice(0, 24);

				return box(N.devices, list.length ? E('div', { 'class': 'u-tiles u-dmcd' }, list.map((e) => E('a', { 'class': 'u-tile-i', 'href': L.url('admin/clients'),
					'data-tip': `${e.label} · ${e.n}` }, [ E('b', {}, [ String(e.n) ]), E('span', { 'class': 'u-tile-g' }, [ cui.client(e.c, 24) ]),
					E('span', { 'class': 'u-tile-l' }, [ e.label ]) ]))) : E('div', { 'class': 'u-wempty sm' }, [ _('No Active Clients') ]), null, 'u-dtopw');
			},
			/* Application: traffic per application this period (nlbwmon) */
			traffic: () => {
				const apps = v.apps || [], top = apps.slice(0, 6);
				const total = apps.reduce((n, a) => n + a.bytes, 0), rest = total - top.reduce((n, a) => n + a.bytes, 0);
				const parts = top.map((a, i) => [ a.bytes, APP_COLOURS[i] ]).concat(rest > 0 ? [ [ rest, 'var(--u-t4)' ] ] : []);
				const more = E('a', { 'href': L.url('admin/insights'), 'aria-label': _('All applications') }, [ cui.icon('chevron-right') ]);

				return box(null, apps.length ? E('div', { 'class': 'u-dring' }, [ donut(parts, data.fmtBytes(total), _('Total Traffic')),
					E('table', { 'class': 'u-dring-t' }, [
						E('tr', {}, [ E('th', {}, [ N.traffic ]), E('th', {}, [ _('Down') ]), E('th', {}, [ _('Up') ]), E('th', { 'class': 'on' }, [ _('Traffic') ]), E('th', {}, [ more ]) ]),
						...top.map((a, i) => E('tr', {}, [
							E('td', {}, [ E('i', { 'style': `background:${APP_COLOURS[i]}` }), appGlyph(a), E('span', {}, [ a.name ]) ]),
							E('td', { 'class': 'u-down' }, [ data.fmtBytes(a.rx) ]), E('td', { 'class': 'u-up' }, [ data.fmtBytes(a.tx) ]),
							E('td', {}, [ data.fmtBytes(a.bytes) ]), E('td') ])) ]) ]) :
					E('div', { 'class': 'u-wempty sm' }, [ v.apps ? _('No application traffic yet') : _('The bandwidth monitor is not running') ]), null, 'u-w-half u-dringw');
			},
			/* WiFi technology: clients per generation and band, their traffic, signal and number */
			tech: () => {
				const g = {};

				wclients.forEach((c) => {
					const k = gen(c), band = c.wireless.iface?.radio?.band || '';
					const e = g[`${k}|${band}`] ||= { k, band, n: 0, bytes: 0, sig: [] };

					e.n++;
					e.bytes += (c.rx_bytes || 0) + (c.tx_bytes || 0);
					if (c.signal != null) e.sig.push(c.signal);
				});

				const colour = (k) => (GEN.filter((x) => x[0] == k)[0] || GEN[GEN.length - 1])[2];
				const label = (k) => (GEN.filter((x) => x[0] == k)[0] || GEN[GEN.length - 1])[1];
				const rows = Object.values(g).sort((a, b) => b.bytes - a.bytes || b.n - a.n);
				const most = Math.max(1, ...rows.map((e) => e.bytes));
				const more = E('a', { 'href': L.url('admin/clients'), 'aria-label': _('All clients') }, [ cui.icon('chevron-right') ]);

				return box(null, rows.length ? E('div', { 'class': 'u-dring' }, [ donut(rows.map((e) => [ e.n, colour(e.k) ]), String(wclients.length), _('Total Connections')),
					E('table', { 'class': 'u-dring-t' }, [
						E('tr', {}, [ E('th', {}, [ _('Type') ]), E('th', { 'class': 'on' }, [ _('Activity') ]), E('th', {}, [ _('Experience') ]), E('th', {}, [ _('Connections') ]), E('th', {}, [ more ]) ]),
						...rows.map((e) => {
							const sig = e.sig.sort((a, b) => a - b)[e.sig.length >> 1];
							const [ cls, word ] = experience(sig);

							return E('tr', {}, [
								E('td', {}, [ E('i', { 'style': `background:${colour(e.k)}` }), E('span', {}, [ label(e.k) ]), E('span', { 'class': 'u-dring-b' }, [ e.band.replace(/\s*GHz/, ' GHz') ]) ]),
								E('td', { 'data-tip': data.fmtBytes(e.bytes) }, [ E('span', { 'class': 'u-bar' }, [ E('i', { 'style': `width:${Math.max(e.bytes ? 3 : 0, Math.round(e.bytes / most * 100))}%` }) ]) ]),
								E('td', { 'class': cls, 'data-tip': sig != null ? _('Median signal %d dBm').format(sig) : null }, [ word ]),
								E('td', {}, [ String(e.n) ]), E('td') ]);
						}) ]) ]) :
					E('div', { 'class': 'u-wempty sm' }, [ _('No WiFi Clients') ]), null, 'u-w-half u-dringw');
			},
			/* Active Channels: every channel of each band, the ones the radios use lit */
			channels: () => {
				const bands = Object.keys(CHANNELS).filter((b) => s.radios.some((r) => r.band == b));
				const lit = {};

				radios.forEach((r) => {
					const ai = (v.chanai?.radios || []).filter((x) => x.name == r.name)[0];
					const ch = +(ai?.channel ?? r.channel) || 0, width = +(ai?.width || (/(\d+)$/.exec(r.htmode || '') || [])[1] || 20);
					const blk = r.band == '5 GHz' ? (BLOCKS[width] || []).filter(([ a, z ]) => ch >= a && ch <= z)[0] : null;
					const tip = `${r.band} · ${_('Ch %d').format(ch)} · ${_('%d MHz').format(width)}${ai?.ext_busy != null ? ` · ${_('%d%% used by other networks').format(Math.round(ai.ext_busy * 100))}` : ''}`;

					if (!ch) return;
					(CHANNELS[r.band] || []).forEach((c) => {
						if (c == ch) lit[`${r.band}|${c}`] = [ 'p', tip ];
						else if (blk && c >= blk[0] && c <= blk[1]) lit[`${r.band}|${c}`] ||= [ 's', tip ];
					});
				});

				return box(null, bands.length ? E('div', { 'class': 'u-dchan', 'style': `grid-template-columns:${bands.map((b) => `minmax(0, ${CHANNELS[b].length}fr)`).join(' ')}` },
					bands.map((b) => E('div', {}, [ E('div', { 'class': 'u-dchan-h' }, [ b ]),
						E('div', { 'class': 'u-dchan-s' }, CHANNELS[b].map((c) => {
							const l = lit[`${b}|${c}`];

							return E('div', { 'class': l ? l[0] : '', 'data-tip': l ? l[1] : null }, [ E('i'), E('span', {}, [ String(c) ]) ]);
						})) ]))) : E('div', { 'class': 'u-wempty sm' }, [ _('No Radios') ]), null, 'u-dchanw');
			}
		};

		const keys = on.filter((k) => W[k] || TOP.includes(k) || WIFI.includes(k)), out = [];

		for (let i = 0; i < keys.length;) {
			const grp = TOP.includes(keys[i]) ? TOP : WIFI.includes(keys[i]) ? WIFI : RINGS.includes(keys[i]) ? RINGS : null;
			const run = [];

			if (!grp) {
				out.push(W[keys[i++]]());
				continue;
			}

			while (i < keys.length && grp.includes(keys[i]))
				run.push(keys[i++]);
			out.push(grp == TOP ? this.topCard(v, run, radios, N) : grp == RINGS ? this.ringsFold(run.map((k) => W[k]()), N, run) : this.wifiCard(v, run, wclients, N));
		}

		cui.patch(v.widgets, out);
	},

	/* Top APs | Top Clients | Top Apps in one card */
	topCard(v, keys, radios, N) {
		const s = v.snap;
		const tile = (href, tip, glyph, label) => E(href ? 'a' : 'span', { 'class': 'u-tile-i', 'href': href, 'data-tip': tip },
			[ E('span', { 'class': 'u-tile-g' }, [ glyph ]), E('span', { 'class': 'u-tile-l' }, [ label ]) ]);
		const empty = (t) => E('div', { 'class': 'u-wempty' }, [ t ]);
		const total = (v.apps || []).reduce((n, a) => n + a.bytes, 0) || 1;
		const col = {
			aps: () => radios.length ? radios.map((r) => tile(L.url('admin/settings/wifi'), `${r.band} · ${r.ifaces.reduce((n, w) => n + w.clients.length, 0)} ${_('clients')}`,
				cui.icon('wifi'), r.band)) : empty(s.radios.length ? _('All radios are off') : _('No Access Points')),
			clients: () => {
				const list = s.clients.filter((c) => c.online).map((c) => [ c, (c.rx_bytes || 0) + (c.tx_bytes || 0) ]).sort((a, b) => b[1] - a[1]).slice(0, 6);

				return list.length ? list.map(([ c, n ]) => tile(L.url('admin/clients') + `#client=${c.mac}`, `${c.display}${n ? ` · ${data.fmtBytes(n)}` : ''}`,
					cui.client(c, 24), c.display)) : empty(_('No Active Clients'));
			},
			apps: () => v.apps?.length ? v.apps.slice(0, 7).map((a) => {
				const el = E('a', { 'class': 'u-tile-i u-atile', 'href': L.url('admin/insights'), 'aria-label': `${a.name} · ${data.fmtBytes(a.bytes)}`,
					'pointerenter': () => cardShow(el, a, v.apps.span), 'pointerleave': cardClose, 'focus': () => { if (el.matches(':focus-visible')) cardShow(el, a, v.apps.span); }, 'blur': cardClose },
					[ E('span', { 'class': 'u-tile-g' }, [ appRing(a.bytes / total), appGlyph(a) ]), E('span', { 'class': 'u-tile-l' }, [ a.name ]) ]);

				return el;
			}) :
				empty(v.apps ? _('No application traffic yet') : _('The bandwidth monitor is not running'))
		};

		return E('section', { 'class': 'u-box u-dtop' }, keys.map((k) => E('div', { 'class': `u-dtop-c ${k}` }, [
			E('div', { 'class': 'u-dtop-h' }, [ N[k] ]), E('div', { 'class': 'u-tiles' }, col[k]()) ])));
	},

	/*
	 * Band, AP Radio TX Retries, WiFi Connectivity and AP Density in one
	 * card, from the associated clients of the chosen band: retries per
	 * transmitted frame since each client joined (iwinfo), connectivity as
	 * the share of clients that are associated, authorized and have an
	 * IPv4 address (DNS is not observed here), density from the median
	 * signal.
	 */
	wifiCard(v, keys, wclients, N) {
		const bands = [ '2.4 GHz', '5 GHz', '6 GHz' ];
		const have = (b) => v.snap.radios.some((r) => r.band == b);
		const saved = cui.store('cortex.dash.band');
		const band = v.band ||= have(saved) ? saved : bands.filter(have)[1] || bands.filter(have)[0] || '5 GHz';
		const cl = wclients.filter((c) => c.wireless.iface?.radio?.band == band);
		const n = cl.length;
		const pct = (k) => n ? Math.round(k / n * 100) : null;
		const none = E('div', { 'class': 'u-wempty sm' }, [ _('No WiFi Clients') ]);
		const head = (t, extra) => E('div', { 'class': 'u-dw-h' }, [ E('span', {}, [ t ]), extra || '' ]);
		const parts = {
			retries: () => {
				const cnt = RETRY.map(() => 0);

				cl.forEach((c) => {
					const tx = c.wireless.sta?.tx || {};
					const r = tx.packets ? tx.retries / tx.packets * 100 : 0;

					cnt[RETRY.findIndex((t) => r >= t)]++;
				});

				return E('div', { 'class': 'u-dw' }, [ head(N.retries), E('div', { 'class': 'u-wscale', 'data-tip': _('Retries per transmitted frame since each client connected') },
					RETRY.map((t, i) => E('div', {}, [ E('i', { 'class': `r${i}${cnt[i] ? ' on' : ''}` }, [ cnt[i] ? String(cnt[i]) : '' ]), E('span', {}, [ i ? `${t}%` : `${t}%+` ]) ]))),
				n ? '' : none ]);
			},
			connectivity: () => {
				const steps = [ [ _('Association'), pct(n), _('Clients associated now') ],
					[ _('Authentication'), pct(cl.filter((c) => c.wireless.sta?.authorized !== false).length), _('Associated clients that are authorized') ],
					[ _('DHCP'), pct(cl.filter((c) => c.ipaddrs.length).length), _('Associated clients that have an IPv4 address') ],
					[ _('DNS'), null, _('DNS lookups are not observed on this router') ] ];
				const known = steps.map((x) => x[1]).filter((x) => x != null);

				return E('div', { 'class': 'u-dw' }, [ head(N.connectivity, known.length ? E('span', { 'class': 'u-muted' }, [ _('Success'), ' ', E('span', { 'class': 'u-dok' }, [ `${Math.min(...known)}%` ]) ]) : ''),
					E('div', { 'class': 'u-dsteps' }, steps.map(([ t, p, tip ]) => E('div', { 'data-tip': tip }, [ E('b', { 'class': p != null ? 'ok' : '' }, [ t ]), E('span', {}, [ p != null ? `${p}%` : '' ]) ]))),
					n ? '' : none ]);
			},
			signal: () => {
				const sig = cl.map((c) => c.signal).filter((x) => x != null).sort((a, b) => a - b);
				const med = sig.length ? sig[sig.length >> 1] : null;
				const pos = (d) => `left:${Math.max(0, Math.min(100, (d + 90) / 60 * 100)).toFixed(1)}%`;
				const lvl = med == null ? null : med >= -67 ? [ 'u-dok', _('AP Density is Good') ] : med >= -75 ? [ 'u-dwarn', _('AP Density is Fair') ] : [ 'u-bad', _('AP Density is Poor') ];

				return E('div', { 'class': 'u-ddens' }, [
					E('div', { 'class': `u-ddens-h ${lvl ? lvl[0] : ''}` }, lvl ? [ cui.icon('circle-check'), lvl[1] ] : [ N.signal ]),
					E('div', { 'class': 'u-wsignal' }, [ E('div', { 'class': 'u-wsignal-bar' }, [
						...cl.filter((c) => c.signal != null).map((c) => E('i', { 'style': pos(c.signal), 'data-tip': `${c.display} · ${c.signal} dBm` })),
						med != null ? E('b', { 'class': 'u-dmark', 'style': pos(med), 'data-tip': _('Median signal %d dBm').format(med) }) : '' ]),
						E('div', { 'class': 'u-wsignal-l' }, [ -90, -85, -80, -75, -70, -65, -60, -55, -50, -45, -40, -35, -30 ].map((x) => E('span', {}, [ String(x) ]))) ]),
					n ? '' : none ]);
			}
		};
		const pick = E('div', { 'class': 'u-dband', 'role': 'group', 'aria-label': _('Band') }, bands.map((b) => E('button', {
			'type': 'button', 'class': b == band ? 'on' : '', 'aria-pressed': String(b == band), 'disabled': have(b) ? null : '',
			'click': () => { v.band = b; cui.store('cortex.dash.band', b); this.draw(v); } }, [ b ])));
		const row = keys.filter((k) => k != 'signal');

		return E('section', { 'class': 'u-box u-dwifi' }, [
			E('div', { 'class': `u-dwifi-r n${row.length}` }, [ pick, ...row.map((k) => parts[k]()) ]),
			keys.includes('signal') ? parts.signal() : ''
		]);
	},

	/*
	 * Application and WiFi Technology in one fold, closed unless opened in
	 * this browser (its header names them; a click opens or closes it).
	 * The chart above takes the height it gives up (the window's resize
	 * fit runs again).
	 */
	ringsFold(cards, N, run) {
		const open = cui.store('cortex.dash.rings') === true;
		const body = E('div', { 'class': 'u-dgrid u-dfold-b', 'hidden': open ? null : '' }, cards);
		const head = E('button', { 'type': 'button', 'class': 'u-dfold-h', 'aria-expanded': String(open), 'click': () => {
			const on = body.hidden;
			body.hidden = !on;
			head.setAttribute('aria-expanded', String(on));
			node.classList.toggle('shut', !on);
			cui.store('cortex.dash.rings', on);
			window.dispatchEvent(new Event('resize'));
		} }, [ E('span', {}, [ run.map((k) => k == 'traffic' ? _('Application Traffic') : N[k]).join(' · ') ]), cui.icon('chevron-down') ]);
		const node = E('section', { 'class': `u-dfold u-w-wide${open ? '' : ' shut'}` }, [ head, body ]);

		return node;
	},

	/* Stored widget order and visibility (this browser). Layouts saved
	   before the rings moved to the end get them moved there once. */
	layout() {
		let saved = cui.store('cortex.dash.widgets');

		if (Array.isArray(saved) && !cui.store('cortex.dash.rings-moved')) {
			saved = saved.filter((k) => !RINGS.includes(k)).concat(RINGS.filter((k) => saved.includes(k)));
			cui.store('cortex.dash.widgets', saved);
			cui.store('cortex.dash.rings-moved', true);
		}

		return Array.isArray(saved) ? saved.filter((k) => this.names()[k]) : DEFAULT;
	},

	names() {
		return { aps: _('Top APs'), clients: _('Top Clients'), apps: _('Top Apps'), retries: _('AP Radio TX Retries'), connectivity: _('WiFi Connectivity'),
			signal: _('Signal Strength'), channels: _('Active Channels'), tech: _('WiFi Technology'), devices: _('Most Common Devices'), traffic: _('Application') };
	},

	/* D06: Dashboard Widgets drawer: choose, one Reorder mode (drag the
	   grip, or arrow keys on it) and Restore Default at the foot. */
	customize(v) {
		const names = this.names();
		v.wolpanel?.close();
		const panel = v.wpanel ??= new cui.Panel({ onclose: () => { v.reorder = false; } });
		const save = (list) => { cui.store('cortex.dash.widgets', list); this.draw(v); panel.draw(); };

		v.lpanel?.close();

		const render = () => {
			const on = this.layout();
			const order = v.worder = (v.worder || on).filter((k) => names[k]);

			Object.keys(names).forEach((k) => { if (order.indexOf(k) < 0) order.push(k); });

			const keep = () => save(order.filter((k) => on.indexOf(k) >= 0));
			const move = (k, d) => {
				const i = order.indexOf(k);

				if (i + d < 0 || i + d >= order.length)
					return;

				order.splice(i, 1);
				order.splice(i + d, 0, k);
				keep();
				panel.body.querySelector(`[data-k="${k}"] .u-wgrip`)?.focus();
			};
			const drag = (ev) => {
				const row = ev.currentTarget.parentNode, list = row.parentNode;

				/* window listeners: moving the row in the DOM drops pointer capture */
				const mv = (e) => list.insertBefore(row, [ ...list.children ].filter((x) => x != row && e.clientY < x.getBoundingClientRect().top + x.offsetHeight / 2)[0] || null);
				const up = () => {
					const next = [ ...list.children ].map((x) => x.dataset.k);

					[ 'pointermove', 'pointerup', 'pointercancel' ].forEach((t) => window.removeEventListener(t, t == 'pointermove' ? mv : up));
					row.classList.remove('drag');
					if (next.join() != order.join()) {
						order.splice(0, order.length, ...next);
						keep();
					}
				};

				ev.preventDefault();
				row.classList.add('drag');
				[ 'pointermove', 'pointerup', 'pointercancel' ].forEach((t) => window.addEventListener(t, t == 'pointermove' ? mv : up));
			};

			return E('div', { 'class': 'u-wpanel' }, [
				cui.section(null, [
					E('div', { 'class': `u-wlist${v.reorder ? ' on' : ''}` }, order.map((k) => E('div', { 'class': 'u-wpick', 'data-k': k }, [
						v.reorder ? E('button', { 'type': 'button', 'class': 'u-wgrip', 'aria-label': _('Move %s (arrow keys)').format(names[k]),
							'pointerdown': drag,
							'keydown': (ev) => { if (/^Arrow(Up|Down)$/.test(ev.key)) { ev.preventDefault(); move(k, ev.key == 'ArrowUp' ? -1 : 1); } } }) : '',
						E('label', { 'class': 'u-check' }, [ E('input', { 'type': 'checkbox', 'checked': on.indexOf(k) >= 0 ? '' : null,
							'change': (ev) => save(order.filter((x) => x == k ? ev.target.checked : on.indexOf(x) >= 0)) }), E('span', {}, [ names[k] ]) ])
					]))),
					E('button', { 'type': 'button', 'class': 'u-link u-wreorder', 'click': () => { v.reorder = !v.reorder; panel.draw(); } },
						[ v.reorder ? _('Done') : _('Reorder') ])
				]),
				/* the left column: VPN Route All (tunnels pinned on the VPN page) */
				cui.section(_('Left Column'), [ E('label', { 'class': 'u-check' }, [
					E('input', { 'type': 'checkbox', 'checked': cui.store('cortex.dash.vpncard') === false ? null : '',
						'change': (ev) => { cui.store('cortex.dash.vpncard', ev.target.checked); v.vpinEl = null; v.draw(); } }),
					E('span', {}, [ _('VPN Route All') ]) ]),
					E('p', { 'class': 'u-muted u-wvpin' }, [ (v.vpnPins || []).length ? _('%d of 6 VPNs pinned. Pin or unpin them on the VPN page.').format(v.vpnPins.length) :
						_('Pin up to 6 VPNs on the VPN page (Summary, Your VPNs) to show their Route All switches here.') ]) ]),
				cui.note(_('The chart stays at the top. Choices are kept in this browser.')),
				E('div', { 'class': 'u-wfoot' }, [ E('button', { 'type': 'button', 'class': 'u-link u-wrestore',
					'disabled': JSON.stringify(on) == JSON.stringify(DEFAULT) ? '' : null,
					'click': () => { v.worder = null; v.reorder = false; cui.store('cortex.dash.widgets', null); this.draw(v); panel.draw(); } }, [ _('Restore Default') ]) ])
			]);
		};

		panel.open(_('Dashboard Widgets'), [ { id: 'widgets', icon: 'layout-grid', label: _('Dashboard Widgets'), render } ], 'widgets');
	}
});
