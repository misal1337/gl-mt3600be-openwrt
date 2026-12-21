'use strict';
'require view';
'require dom';
'require rpc';
'require cortex.data as data';
'require cortex.ui as cui';

/*
 * Cortex topology: a top-down tree, internet -> upstream gateway -> this
 * router -> ports and radios -> clients, drawn as SVG with junction dots
 * that fold a branch, and pan/zoom. Licensed to the public under the
 * Apache License 2.0.
 */

const LEAF_W = 132;
const LEVEL_H = 150;
const G = 36;

function sprite(name) {
	return document.getElementById('cx-sprite') ? `#${name}` : `${L.env.resource.replace(/\/resources\/?$/, '/cortex')}/icons.svg?v=${L.env.resource_version}#${name}`;
}

/* the ISP of the uplink (name and AS number), for the top of the map */
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });

return view.extend({
	load() {
		return Promise.all([ data.useStyles(), data.load(false, { bandwidth: false }), L.resolveDefault(callIsp(), null) ])
			.then((r) => { this.isp = r[2]; return r[1]; });
	},

	render(snap) {
		this.snap = snap;
		this.folded = cui.store('cortex.topo.folded') || {};
		this.opts = Object.assign({ clients: true, idle: false, ip: true, speed: true, traffic: false, offline: false,
			ssid: false, signal: true, channel: false, wifi: false, wired: false, extra: false, twin: true, mode: 'hand' },
			cui.store('cortex.topo.opts') || {});
		this.mode = cui.store('cortex.topo.view') == 'infra' ? 'infra' : 'topology';
		this.view = { x: 0, y: 0, k: 1 };

		this.svg = cui.svgEl('svg', { 'class': 'u-topo-svg', 'role': 'group', 'aria-label': _('Network topology') });
		this.layer = cui.svgEl('g');
		this.svg.appendChild(this.layer);

		this.sideBox = E('div', { 'class': 'u-topo-side' });
		this.timeline = new cui.Timeline({
			label: _('Device events, last 24 hours'),
			devices: () => this.snap.ports.map((p) => p.device),
			name: (dev) => this.snap.ports.filter((p) => p.device == dev)[0]?.label,
			uptime: () => this.snap?.info?.uptime,
			open: (dev) => { location.href = L.url('admin/ports') + `#port=${dev}`; }
		});

		/* TO01: Topology | Infrastructure, then the view's own controls */
		const phonebar = cui.side([
			cui.cap([ { id: 'topology', label: _('Topology'), icon: 'waypoints' }, { id: 'infra', label: _('Infrastructure'), icon: 'server-cog' } ],
				this.mode, (v) => { this.mode = v; cui.store('cortex.topo.view', v); this.drawSide(); this.draw(); this.fit(); }),
			this.sideBox
		]);

		/* the sprite has no minus; draw one so Zoom out matches the other icons */
		const minus = cui.svgEl('svg', { 'class': 'cx-icon', 'viewBox': '0 0 24 24', 'aria-hidden': 'true' });
		minus.appendChild(cui.svgEl('path', { 'd': 'M5 12h14' }));

		this.canvas = E('div', { 'class': 'u-topo' }, [
			this.svg,
			E('div', { 'class': 'u-zoom' }, [
				/* TO04: the four 10.6 controls; Reset view fits the whole tree */
				E('button', { 'type': 'button', 'aria-label': _('Reset view'), 'data-tip': _('Reset view'), 'click': () => this.fit() }, [ cui.icon('rotate-ccw') ]),
				E('button', { 'type': 'button', 'aria-label': _('Recenter'), 'data-tip': _('Recenter'), 'click': () => this.center(this.view.k) }, [ cui.icon('locate-fixed') ]),
				E('button', { 'type': 'button', 'aria-label': _('Zoom in'), 'data-tip': _('Zoom in'), 'click': () => this.zoom(1.25) }, [ cui.icon('plus') ]),
				E('button', { 'type': 'button', 'aria-label': _('Zoom out'), 'data-tip': _('Zoom out'), 'click': () => this.zoom(0.8) }, [ minus ])
			])
		]);

		this.bindPan();

		const root = E('div', { 'class': 'u-topo-page' }, [ phonebar, this.timeline.node, this.canvas ]);

		this.drawSide();
		this.draw();
		window.setTimeout(() => { this.size_(); this.fit(); }, 0);
		window.addEventListener('resize', () => this.size_());

		/* no per-client rates here: skip nlbwmon, reuse the board and port caches */
		data.poll(() => data.load(true, { bandwidth: false }).then((s) => { this.snap = s; this.draw(); this.drawSide(); if (this.mode == 'infra') this.timeline.load(); }), 15);

		return root;
	},

	setOpt(k, v) {
		this.opts[k] = v;
		cui.store('cortex.topo.opts', this.opts);
		this.draw();
	},

	/* The filter column of the selected view (10.6 inventory). Wireless
	   labels apply once there are WiFi clients; STP is not run. */
	drawSide() {
		const s = this.snap;
		const o = this.opts;
		const set = (k) => (v) => this.setOpt(k, v);
		const lbl = (k, label, tip) => {
			const box = cui.check(label, null, o[k], set(k));

			if (tip) {
				box.classList.add('u-fdis');
				box.setAttribute('data-tip', tip);
				box.querySelector('input').disabled = true;
			}

			return box;
		};
		const offline = s.clients.filter((c) => !c.online).length + s.ports.filter((p) => !p.up).length;
		const noWifi = s.clients.some((c) => c.wireless) ? null : _('No WiFi clients.');
		const nav = E('div', { 'class': 'u-navmode', 'role': 'group', 'aria-label': _('Navigation Mode') }, [
			[ 'pointer', 'mouse-pointer-2', _('Select') ], [ 'hand', 'hand', _('Pan') ]
		].map(([ id, icon, label ]) => E('button', { 'type': 'button', 'class': o.mode == id ? 'active' : '', 'aria-pressed': String(o.mode == id),
			'aria-label': label, 'data-tip': label, 'click': () => { this.setOpt('mode', id); this.drawSide(); } }, [ data.icon(icon) ])));
		const navRow = E('div', { 'class': 'u-tgl-row u-navrow' }, [ E('span', {}, [ _('Navigation Mode') ]), nav ]);

		this.canvas.classList.toggle('u-pointer', o.mode == 'pointer');
		this.timeline.node.hidden = this.mode != 'infra';
		document.body.classList.toggle('u-topo-infra', this.mode == 'infra');

		if (this.mode == 'infra') {
			this.timeline.load();
			dom.content(this.sideBox, [
				cui.toggle(_('Time Machine'), false, null, _('Topology history before this page was opened is not recorded.')),
				cui.toggle(_('Additional Labels'), o.extra, set('extra')),
				cui.toggle(_('Digital Twin Details'), o.twin, (v) => { this.setOpt('twin', v); this.drawSide(); }),
				o.twin ? E('div', { 'class': 'u-twin' }, [
					E('div', { 'class': 'u-twin-h' }, [ E('strong', {}, [ s.board?.label || s.board?.hostname || '?' ]), E('span', {}, [ s.board?.model || '' ]) ]),
					E('div', { 'class': 'u-twin-ports' }, s.ports.map((p) => E('a', { 'class': `u-port ${p.up ? 'ge' : 'down'}`,
						'href': L.url('admin/ports') + `#port=${p.device}`, 'data-tip': `${p.label}: ${p.up ? _('Connected') : _('Not Connected')}` },
						[ String(p.label).replace(/\D+/g, '') || (p.role == 'wan' ? 'W' : '1') ]))),
					E('span', { 'class': 'u-muted' }, [ _('Online') ])
				]) : '',
				cui.links([
					[ _('Create Group'), null, true, _('Device groups are not available on this router.') ],
					[ _('Add Device'), null, true, _('This router does not adopt other devices.') ]
				]),
				navRow
			]);
			return;
		}

		dom.content(this.sideBox, [
			cui.toggle(_('Show Internet Traffic'), o.traffic, (v) => this.setOpt('traffic', v)),
			cui.group('topo.status', _('Device Status'), [
				cui.check(_('Offline'), offline, o.offline, set('offline')),
				lbl('pending', _('Pending Adoption'), _('This router does not adopt other devices.'))
			]),
			cui.group('topo.labels', _('Labels'), [
				lbl('ssid', _('SSID'), noWifi),
				lbl('signal', _('Signal'), noWifi),
				lbl('channel', _('Channel'), noWifi),
				lbl('wifi', _('WiFi'), noWifi),
				cui.check(_('Wired'), null, o.wired, set('wired')),
				lbl('stp', _('STP Priority'), _('Spanning tree is not enabled on the LAN bridge.'))
			]),
			navRow,
			cui.links([ [ _('Clear Filters'), () => {
				Object.assign(this.opts, { offline: false, traffic: false });
				this.folded = {};
				cui.store('cortex.topo.folded', {});
				this.setOpt('clients', true);
				this.drawSide();
			} ] ])
		]);
	},

	/* Tree model: { id, kind, glyph, label, sub, href, link, children } */
	tree() {
		const s = this.snap;
		const b = s.board || {};
		const gw = s.clients.filter((c) => c.gateway)[0];
		const lanIp = s.lan ? (s.lan['ipv4-address'] || [])[0]?.address : null;
		const o = this.opts;
		const sp = (p) => p.up ? (p.speed >= 1000 ? (p.speed == 1000 ? 'GbE' : `${p.speed / 1000} GbE`) : p.speed == 100 ? 'FE' : `${p.speed} M`) : '';
		const infra = this.mode == 'infra';
		const showClients = o.clients && !infra;
		/* Labels: Wired puts the port speed under wired clients; Signal,
		   SSID, Channel and WiFi apply to wireless clients. */
		const csub = (c) => {
			const w = c.wireless;
			const parts = [ o.ip && c.ip != c.display ? c.ip : '' ];

			if (w) {
				if (o.ssid) parts.push(w.iface.ssid);
				if (o.signal && c.signal != null) parts.push(`${c.signal} dBm`);
				if (o.channel) parts.push(`${_('Ch.')} ${w.iface.radio?.channel ?? '?'}`);
				if (o.wifi) parts.push(w.iface.radio?.band);
			}
			else if (o.wired) {
				parts.push(c.via);
			}

			return parts.filter(Boolean).join(' · ');
		};
		const client = (c) => ({
			id: c.mac, glyph: `d-${c.kind}`, img: data.devImage(c.dev, G * 2)?.src, label: c.display, sub: csub(c),
			href: L.url('admin/clients') + `#client=${c.mac}`, off: !c.online
		});
		/* Device Status › Offline keeps only what is offline */
		const keep = (c) => !o.offline || !c.online;

		/* the WAN port is the uplink, drawn as the line above the router: it
		   is a node under it only when it is repurposed as a LAN port (a
		   member of the LAN bridge) */
		const brPorts = Object.values(s.netcfg || {}).filter((d) => d['.type'] == 'device' && d.name == 'br-lan').flatMap((d) => L.toArray(d.ports));
		const isUplink = (p) => (p.role == 'wan' || p.device == s.uplink?.port) && brPorts.indexOf(p.device) < 0;
		const wanPort = s.ports.filter(isUplink)[0];

		const ports = s.ports.filter((p) => !isUplink(p)).filter((p) => (o.idle || infra || p.up) && (!o.offline || !p.up || p.clients.some((c) => !c.online))).map((p) => ({
			id: `port:${p.device}`, glyph: 'i-ethernet-port', label: p.label, sub: o.speed ? sp(p) : '', small: true,
			href: L.url('admin/ports') + `#port=${p.device}`, off: !p.up,
			children: showClients ? p.clients.filter((c) => !c.gateway && keep(c)).map(client) : []
		}));

		const radios = s.radios.filter((r) => o.idle || !r.disabled).map((r) => ({
			id: `radio:${r.name}`, glyph: r.disabled ? 'i-wifi-off' : 'i-wifi', label: r.band, sub: r.disabled ? _('Disabled') : `${_('Ch.')} ${r.channel ?? '?'}`, small: true,
			href: L.url('admin/network/wireless'), off: r.disabled,
			children: showClients ? s.clients.filter((c) => c.wireless && c.wireless.iface.radio === r && keep(c)).map(client) : []
		}));

		/* Wired clients the bridge has not placed on a port. */
		const loose = showClients && !o.offline ? s.clients.filter((c) => !c.gateway && !c.wireless && !c.port && c.online).map(client) : [];

		/* this router: its own picture on the Beryl 7 */
		const self = {
			id: 'self', glyph: 'd-gateway', label: b.label || b.hostname || '?', sub: o.ip ? (lanIp || '') : '', big: true,
			img: /MT3600BE|MT3000|MT6000|BE10000/.test(b.model || '') ? `${L.env.media}/router.png` : null,
			href: L.url('admin/devices') + '#device=self',
			children: ports.concat(radios, loose)
		};

		const u = s.uplink;
		const up = gw ? {
			id: 'gw', glyph: 'd-router', label: gw.display, sub: _('Upstream gateway'),
			href: L.url('admin/clients') + `#client=${gw.mac}`,
			link: [ o.speed ? gw.via : '', o.speed ? gw.tech : '', o.traffic ? this.uplinkRate(gw) : '' ].filter(Boolean).join(' · '),
			children: [ self ]
		} : null;

		/* a WAN uplink: the router hangs straight off the Internet, over the fibre or the WAN port */
		if (!up && u && u.kind != 'lan')
			self.link = [ u.kind == 'fibre' ? _('Fibre (GPON)') : _('WAN'), u.proto == 'pppoe' ? 'PPPoE' : '',
				u.vlan ? `VLAN ${u.vlan}` : '' ].filter(Boolean).join(' · ');
		/* the speed the WAN port linked at, beside the router */
		if (o.speed && wanPort?.up && wanPort.speed && (!u || u.kind == 'wan' || up))
			self.speed = sp(wanPort);

		/* the ISP (cortex.isp): its logo from ui.com by AS number, and its
		   name, in place of the cloud and "Internet" */
		const isp = this.isp?.enabled && this.isp.name ? this.isp : null;

		return { id: 'net', glyph: 'd-cloud', label: isp ? isp.name : _('Internet'), img: data.asnLogo(isp?.asn), asn: isp?.asn,
			sub: u?.kind == 'fibre' ? _('via fibre (GPON)') : u?.kind == 'wan' || (!u && s.wans.length) ? '' : _('via LAN gateway'),
			children: [ up || self ] };
	},

	/* Show Internet Traffic: the live rate on the switch port the upstream
	   gateway is behind (what the port receives is the download). */
	uplinkRate(gw) {
		const p = this.snap.ports.filter((x) => x.device == gw.port)[0];
		const st = p?.stats;
		const now = Date.now();

		if (!st)
			return _('Traffic unavailable');

		const prev = this.upPrev;

		this.upPrev = { dev: p.device, t: now, rx: st.rx_bytes, tx: st.tx_bytes };

		if (prev?.dev == p.device && now - prev.t > 1000)
			this.upRate = [ (st.rx_bytes - prev.rx) * 8000 / (now - prev.t), (st.tx_bytes - prev.tx) * 8000 / (now - prev.t) ].map((v) => Math.max(0, v));

		return this.upRate ? `↓ ${data.fmtRate(this.upRate[0])} ↑ ${data.fmtRate(this.upRate[1])}` : _('Measuring…');
	},

	/* Tidy layout: leaves get equal slots, parents centre over children. */
	layout(node, depth, x0) {
		const kids = this.folded[node.id] ? [] : (node.children || []);

		node.depth = depth;
		node.shown = kids;

		if (!kids.length) {
			node.x = x0 + LEAF_W / 2;
			return x0 + LEAF_W;
		}

		let x = x0;
		kids.forEach((k) => { x = this.layout(k, depth + 1, x); });
		node.x = (kids[0].x + kids[kids.length - 1].x) / 2;

		return x;
	},

	draw() {
		const root = this.tree();
		const width = this.layout(root, 0, 0);
		const g = this.layer;
		const el = cui.svgEl;
		const links = el('g', { 'class': 'u-topo-links' });
		const nodes = el('g');

		this.size = [ width, 0 ];

		const walk = (n) => {
			const y = n.depth * LEVEL_H;
			const gs = n.big ? 48 : n.small ? 28 : G;
			const a = el(n.href ? 'a' : 'g', { 'class': `u-tnode${n.off ? ' off' : ''}` });
			if (n.href)
				a.setAttribute('href', n.href);
			const title = el('title');
			title.textContent = [ n.label, n.sub, n.off ? _('Unavailable') : '' ].filter(Boolean).join(' · ');
			a.appendChild(title);
			const icon = el('svg', { 'class': 'cx-icon u-tnode-g', 'x': n.x - gs / 2, 'y': y + (G - gs) / 2, 'width': gs, 'height': gs, 'viewBox': '0 0 24 24' });

			icon.appendChild(el('use', { 'href': sprite(n.glyph) }));
			a.appendChild(el('rect', { 'class': 'u-tnode-hit', 'x': n.x - LEAF_W / 2 + 8, 'y': y - 4, 'width': LEAF_W - 16, 'height': G + 40, 'rx': 6 }));
			a.appendChild(icon);

			/* the device image from ui.com (for 2x) in the glyph's box; the
			   glyph stays hidden behind it until the image fails */
			if (n.img) {
				const im = el('image', { 'class': 'u-tnode-img', 'x': n.x - gs / 2, 'y': y + (G - gs) / 2, 'width': gs, 'height': gs,
					'href': n.img, 'preserveAspectRatio': 'xMidYMid meet' });

				icon.style.visibility = 'hidden';
				im.addEventListener('error', () => {
					const failed = im.getAttribute('href');

					im.remove();
					icon.style.visibility = '';
					if (n.asn) data.asnLogo2(n.asn, failed).then((u) => {
						if (!u) return;
						im.setAttribute('href', u);
						icon.style.visibility = 'hidden';
						icon.after(im);
					});
				});
				a.appendChild(im);
			}
			if (n.off)
				a.appendChild(el('circle', { 'class': 'u-tnode-unavailable', 'cx': n.x + gs / 2, 'cy': y + (G - gs) / 2 + 3, 'r': 4 }));
			/* beside the icon: the router's WAN link speed */
			if (n.speed) {
				const sp = el('text', { 'x': n.x + gs / 2 + 10, 'y': y + G / 2 + 4, 'class': 'u-tnode-s', 'style': 'text-anchor:start' });
				sp.textContent = n.speed;
				a.appendChild(sp);
			}

			const t = el('text', { 'x': n.x, 'y': y + G + 16, 'class': 'u-tnode-l' });
			t.textContent = String(n.label).length > 20 ? `${String(n.label).slice(0, 19)}…` : n.label;
			a.appendChild(t);

			if (n.sub) {
				const st = el('text', { 'x': n.x, 'y': y + G + 30, 'class': 'u-tnode-s' });
				st.textContent = n.sub;
				a.appendChild(st);
			}

			nodes.appendChild(a);

			const all = n.children || [];

			if (!all.length)
				return;

			const jy = y + G + 48;
			const by = (n.depth + 1) * LEVEL_H - 8;

			links.appendChild(el('path', { 'd': `M${n.x},${y + G + (n.sub ? 36 : 22)}V${jy}` }));

			n.shown.forEach((k) => {
				links.appendChild(el('path', { 'd': `M${n.x},${jy}H${k.x}V${by}` }));

				if (k.link) {
					const lt = el('text', { 'x': k.x + 6, 'y': (jy + by) / 2 + 10, 'class': 'u-tnode-s u-tlink-l' });
					lt.textContent = k.link;
					nodes.appendChild(lt);
				}

				walk(k);
			});

			/* Junction: folds or unfolds the branch. */
			const folded = !!this.folded[n.id];
			const j = el('g', { 'class': 'u-junc', 'role': 'button', 'tabindex': '0', 'data-branch': n.id,
				'aria-expanded': String(!folded), 'aria-label': (folded ? _('Expand %s') : _('Collapse %s')).format(n.label) });
			const txt = el('text', { 'x': n.x, 'y': jy + 4 });

			j.appendChild(el('circle', { 'cx': n.x, 'cy': jy, 'r': 10 }));
			txt.textContent = folded ? `+${all.length}` : '−';
			j.appendChild(txt);
			const toggle = (byKeyboard) => {
				if (folded) delete this.folded[n.id]; else this.folded[n.id] = true;
				cui.store('cortex.topo.folded', this.folded);
				this.draw();
				if (byKeyboard)
					this.layer.querySelector(`[data-branch="${CSS.escape(n.id)}"]`)?.focus();
			};
			j.addEventListener('click', () => toggle(false));
			j.addEventListener('keydown', (ev) => {
				if (ev.key === 'Enter' || ev.key === ' ') {
					ev.preventDefault();
					toggle(true);
				}
			});
			nodes.appendChild(j);
		};

		walk(root);
		dom.content(g, [ links, nodes ]);

		const depth = (n) => 1 + Math.max(0, ...(n.shown || []).map(depth));
		this.size[1] = depth(root) * LEVEL_H;
		this.apply();
	},

	/* Fill the window below whatever banners sit above the canvas. */
	size_() {
		const top = this.canvas.getBoundingClientRect().top + window.scrollY;

		if (top > 0)
			this.canvas.style.height = `${Math.max(360, window.innerHeight - top - 12)}px`;
	},

	apply() {
		const v = this.view;

		this.layer.setAttribute('transform', `translate(${v.x.toFixed(1)},${v.y.toFixed(1)}) scale(${v.k.toFixed(3)})`);
	},

	fit() {
		const r = this.canvas.getBoundingClientRect();
		const [ w, h ] = this.size;

		if (!r.width)
			return;

		this.center(Math.max(0.4, Math.min(1.2, (r.width - 48) / w, (r.height - 48) / h)));
	},

	center(k) {
		const r = this.canvas.getBoundingClientRect();
		const [ w, h ] = this.size;
		this.view = { k: k, x: (r.width - w * k) / 2, y: Math.max(24, (r.height - h * k) / 2) };
		this.apply();
	},

	zoom(f, cx, cy) {
		const r = this.canvas.getBoundingClientRect();
		const v = this.view;
		const k = Math.max(0.3, Math.min(3, v.k * f));

		cx = cx ?? r.width / 2;
		cy = cy ?? r.height / 2;
		this.view = { k: k, x: cx - (cx - v.x) * k / v.k, y: cy - (cy - v.y) * k / v.k };
		this.apply();
	},

	bindPan() {
		let drag = null;

		this.svg.addEventListener('pointerdown', (ev) => {
			/* Navigation Mode: the pointer selects, the hand pans */
			if (ev.target.closest('a, .u-junc') || this.opts.mode == 'pointer')
				return;

			drag = { x: ev.clientX, y: ev.clientY, vx: this.view.x, vy: this.view.y };
			this.svg.setPointerCapture(ev.pointerId);
			this.svg.classList.add('grab');
		});
		this.svg.addEventListener('pointermove', (ev) => {
			if (!drag)
				return;

			this.view.x = drag.vx + ev.clientX - drag.x;
			this.view.y = drag.vy + ev.clientY - drag.y;
			this.apply();
		});
		for (const event of [ 'pointerup', 'pointercancel', 'lostpointercapture' ])
			this.svg.addEventListener(event, () => { drag = null; this.svg.classList.remove('grab'); });
		this.svg.addEventListener('wheel', (ev) => {
			const r = this.canvas.getBoundingClientRect();

			ev.preventDefault();
			this.zoom(ev.deltaY < 0 ? 1.1 : 0.9, ev.clientX - r.left, ev.clientY - r.top);
		}, { passive: false });
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
