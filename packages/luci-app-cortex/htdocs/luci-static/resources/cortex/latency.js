'use strict';
'require baseclass';
'require dom';
'require rpc';
'require poll';
'require ui';
'require cortex.data as data';
'require cortex.chart as chart';

/*
 * Internet latency (package cortex-latency, rpcd object cortex.latency),
 * as UniFi shows it under the throughput chart: one row per target
 * (Google, Microsoft and Cloudflare by default) with its favicon, the
 * current latency coloured good / fair / poor, a sparkline of the last
 * hour or day (cortex/chart.js: hover, touch and arrow keys) and, on
 * hover or expand, average, jitter, loss and how it was measured.
 *
 * - widget({ open }): the dashboard's console row (each target's icon and
 *   current latency) and the full section, which open() shows in a
 *   drawer; its pencil opens the editor in a dialog;
 * - settings(set, status): Settings › Internet: probe interval and the
 *   same editor inline.
 *
 * The router measures (ICMP echo, or the TCP handshake to port 443 for
 * hosts that drop ICMP) and fetches the favicons; the browser only gets
 * them as data: URIs of checked images, so it never contacts the target
 * sites. Saving applies at once (nothing here can cut the router off).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.latency', method: 'status', expect: { '': {} } });
const callHistory = rpc.declare({ object: 'cortex.latency', method: 'history', params: [ 'target', 'range' ], expect: { '': {} } });
const callIcons = rpc.declare({ object: 'cortex.latency', method: 'icons', params: [ 'targets' ], expect: { 'icons': {} } });
const callSet = rpc.declare({ object: 'cortex.latency', method: 'set_targets', params: [ 'targets', 'interval' ], expect: { '': {} } });
/* one connection's latency (the dashboard's Internet 1 | 2 | 3) */
const callMeasure = rpc.declare({ object: 'cortex.latency', method: 'measure', params: [ 'iface' ], expect: { '': {} } });
const callRefresh = rpc.declare({ object: 'cortex.latency', method: 'refresh_icon', params: [ 'target' ], expect: { '': {} } });

/* UniFi-like thresholds: latency in ms, then loss in percent can only make it worse */
const GOOD = 50, FAIR = 150;
const LEVEL = { good: _('Good'), fair: _('Fair'), poor: _('Poor'), none: _('No data') };
const METHOD_LONG = { icmp: _('ICMP echo (ping)'), tcp: _('TCP handshake to port 443 (the host does not answer ping)') };
const PALETTE = [ '#006eff', '#38cc65', '#f5a524', '#a354e3', '#44c6fd', '#f0383b' ];

function level(t) {
	if (t.current == null)
		return t.samples ? 'poor' : 'none';

	let l = t.current <= GOOD ? 'good' : t.current <= FAIR ? 'fair' : 'poor';

	if (t.loss >= 10) l = 'poor';
	else if (t.loss >= 2 && l == 'good') l = 'fair';

	return l;
}

const ms = (v) => v == null ? '-' : `${v < 10 ? (+v).toFixed(1) : Math.round(v)} ms`;
const num = (v) => v == null ? '-' : String(v < 10 ? (+v).toFixed(1) : Math.round(v));
const pct = (v) => v == null ? '-' : `${v > 0 && v < 10 ? (+v).toFixed(1) : Math.round(v)}%`;

function ago(t) {
	if (!t) return '-';

	const s = Math.max(0, Date.now() / 1000 - t);
	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

	if (s < 45) return _('just now');
	if (s < 3600) return rtf.format(-Math.round(s / 60), 'minute');

	return rtf.format(-Math.round(s / 3600), 'hour');
}

/* ---- favicons: data: URIs, cached by modification time ---- */

const icons = {};	/* id -> { uri, mtime, host } */
const asked = {};	/* id -> true: the router was asked for its icon */

function syncIcons(targets) {
	const want = targets.filter((t) => t.icon?.state == 'ok' && (icons[t.id]?.mtime != t.icon.mtime || icons[t.id]?.host != t.host));

	targets.forEach((t) => { if (icons[t.id] && icons[t.id].host != t.host) delete icons[t.id]; });

	if (!want.length)
		return Promise.resolve();

	return callIcons(want.map((t) => t.id)).then((r) => {
		want.forEach((t) => {
			if (r?.[t.id]?.uri)
				icons[t.id] = { uri: r[t.id].uri, mtime: r[t.id].mtime, host: t.host };
		});
	}).catch(() => {}).then(() => want.forEach((t) => { asked[t.id] = true; }));
}

function hue(s) {
	let h = 0;

	for (let i = 0; i < s.length; i++)
		h = (h * 31 + s.charCodeAt(i)) >>> 0;

	return PALETTE[h % PALETTE.length];
}

/* Settings' Service list: well-known services whose hosts answer from a
   nearby edge server (anycast or GeoDNS) worldwide, so a slow number means
   a slow connection, not a far-away server. Checked 2026-12-12 with
   Globalping probes in DE, GB, US, BR, ZA, IN, SG, JP, AU and MX: all
   about 0-35 ms. amazon.com answers from the US only (about 230 ms from
   India): Amazon is aws.amazon.com (CloudFront). github.com has no nearby
   servers in Mexico or India (25-61 ms), kept on request. */
const SERVICES = [
	{ name: 'Google', host: 'google.com' },
	{ name: 'YouTube', host: 'youtube.com' },
	{ name: 'Microsoft', host: 'microsoft.com' },
	{ name: 'Cloudflare', host: 'cloudflare.com' },
	{ name: 'Apple', host: 'apple.com' },
	{ name: 'Amazon', host: 'aws.amazon.com' },
	{ name: 'Facebook', host: 'facebook.com' },
	{ name: 'Netflix', host: 'netflix.com' },
	{ name: 'Tailscale', host: 'tailscale.com' },
	{ name: 'Spotify', host: 'spotify.com' },
	{ name: 'GitHub', host: 'github.com' }
];

function service(host) {
	const h = (host || '').trim().toLowerCase().replace(/\.$/, '');

	return SERVICES.find((x) => x.host == h) || null;
}

/* one-colour logos (from each site's own pages): white on the dark theme,
   black on the light one (app.css .u-lat-mono). Apple's favicon is a black
   apple on a white square; GitHub's and Tailscale's are dark squares. */
const APPLE = '<svg viewBox="0 12.2 14 16.4" width="14" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="m13.0729 17.6825a3.61 3.61 0 0 0 -1.7248 3.0365 3.5132 3.5132 0 0 0 2.1379 3.2223 8.394 8.394 0 0 1 -1.0948 2.2618c-.6816.9812-1.3943 1.9623-2.4787 1.9623s-1.3633-.63-2.613-.63c-1.2187 0-1.6525.6507-2.644.6507s-1.6834-.9089-2.4787-2.0243a9.7842 9.7842 0 0 1 -1.6628-5.2776c0-3.0984 2.014-4.7405 3.9969-4.7405 1.0535 0 1.9314.6919 2.5924.6919.63 0 1.6112-.7333 2.8092-.7333a3.7579 3.7579 0 0 1 3.1604 1.5802zm-3.7284-2.8918a3.5615 3.5615 0 0 0 .8469-2.22 1.5353 1.5353 0 0 0 -.031-.32 3.5686 3.5686 0 0 0 -2.3445 1.2084 3.4629 3.4629 0 0 0 -.8779 2.1585 1.419 1.419 0 0 0 .031.2892 1.19 1.19 0 0 0 .2169.0207 3.0935 3.0935 0 0 0 2.1586-1.1368z"/></svg>';
const MONO = [ [ /(^|\.)apple\.com$/, APPLE ], [ /(^|\.)github\.com$/, '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M10.226 17.284c-2.965-.36-5.054-2.493-5.054-5.256 0-1.123.404-2.336 1.078-3.144-.292-.741-.247-2.314.09-2.965.898-.112 2.111.36 2.83 1.01.853-.269 1.752-.404 2.853-.404 1.1 0 1.999.135 2.807.382.696-.629 1.932-1.1 2.83-.988.315.606.36 2.179.067 2.942.72.854 1.101 2 1.101 3.167 0 2.763-2.089 4.852-5.098 5.234.763.494 1.28 1.572 1.28 2.807v2.336c0 .674.561 1.056 1.235.786 4.066-1.55 7.255-5.615 7.255-10.646C23.5 6.188 18.334 1 11.978 1 5.62 1 .5 6.188.5 12.545c0 4.986 3.167 9.12 7.435 10.669.606.225 1.19-.18 1.19-.786V20.63a2.9 2.9 0 0 1-1.078.224c-1.483 0-2.359-.808-2.987-2.313-.247-.607-.517-.966-1.034-1.033-.27-.023-.359-.135-.359-.27 0-.27.45-.471.898-.471.652 0 1.213.404 1.797 1.235.45.651.921.943 1.483.943.561 0 .92-.202 1.437-.719.382-.381.674-.718.944-.943"/></svg>' ],
	[ /(^|\.)tailscale\.com$/, '<svg viewBox="10 10 28 28" width="16" height="16" aria-hidden="true" focusable="false"><g fill="currentColor"><circle cx="15" cy="24" r="3"/><circle cx="24" cy="24" r="3"/><circle cx="33" cy="24" r="3"/><circle cx="24" cy="33" r="3"/></g><g fill="currentColor" opacity=".4"><circle cx="15" cy="15" r="3"/><circle cx="24" cy="15" r="3"/><circle cx="33" cy="15" r="3"/><circle cx="15" cy="33" r="3"/><circle cx="33" cy="33" r="3"/></g></svg>' ] ];

/* logos in their own colours, drawn sharp instead of a small favicon:
   Microsoft's four squares (red, green, blue, yellow, even gaps) */
const COLOUR = [ [ /(^|\.)microsoft\.com$/, '<svg viewBox="0 0 23 23" width="16" height="16" aria-hidden="true" focusable="false"><path fill="#f25022" d="M1 1h10v10H1z"/><path fill="#7fba00" d="M12 1h10v10H12z"/><path fill="#00a4ef" d="M1 12h10v10H1z"/><path fill="#ffb900" d="M12 12h10v10H12z"/></svg>' ] ];

/* favicon, or the first letter in a coloured circle */
function avatar(t) {
	const h = (t.host || '').trim().toLowerCase().replace(/\.$/, '');
	const mono = MONO.find((x) => x[0].test(h));
	const colour = COLOUR.find((x) => x[0].test(h));

	if (colour) {
		const a = E('span', { 'class': 'u-lat-ico u-lat-own', 'aria-hidden': 'true' });

		a.innerHTML = colour[1];

		return a;
	}

	if (mono) {
		const a = E('span', { 'class': 'u-lat-ico u-lat-mono', 'aria-hidden': 'true' });

		a.innerHTML = mono[1];

		return a;
	}

	const c = icons[t.id];
	const busy = t.icon?.state == 'pending';

	if (c?.uri && c.host == t.host)
		return E('span', { 'class': `u-lat-ico${busy ? ' busy' : ''}` }, [ E('img', { 'src': c.uri, 'alt': '', 'width': '16', 'height': '16', 'decoding': 'async' }) ]);

	/* its icon is on the way: an empty place, not a letter that changes */
	if (t.icon?.state == 'ok' && !asked[t.id])
		return E('span', { 'class': 'u-lat-ico', 'aria-hidden': 'true' });

	const name = (t.name || t.host || '?').trim();

	return E('span', { 'class': `u-lat-ico u-lat-letter${busy ? ' busy' : ''}`, 'style': `--u-lat-hue:${hue(t.host || name)}`, 'aria-hidden': 'true' },
		[ (Array.from(name)[0] || '?').toUpperCase() ]);
}

/* ---- validation (the router checks again) ---- */

const IP4 = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/;

function vName(v) {
	if (!v) return _('Enter a name.');
	if (Array.from(v).length > 32) return _('Use at most 32 characters.');
	if (/[\u0000-\u001f\u007f<>]/.test(v)) return _('Use letters, digits and punctuation, without < or >.');

	return null;
}

function vHost(v) {
	const h = (v || '').trim().toLowerCase().replace(/\.$/, '');

	if (!h) return _('Enter a host name or IP address.');
	if (/^[a-z][a-z0-9+.-]*:\/\//.test(h) || /[\/?#@\s]/.test(h))
		return _('Enter just the host, like example.com: no http://, path or spaces.');
	if (/^[^:]+:\d+$/.test(h)) return _('Leave out the port: TCP probes always use port 443.');
	if (h.length > 253) return _('This name is too long.');

	if (/^[\d.]+$/.test(h))
		return IP4.test(h) && h.split('.').every((o) => +o <= 255) ? null : _('Enter a valid IPv4 address.');

	if (h.indexOf(':') >= 0) {
		const parts = h.split('::');
		const groups = h.split(':').filter((g) => g !== '');

		return /^[0-9a-f:.]+$/.test(h) && parts.length <= 2 && groups.length <= 8 && groups.every((g) => g.length <= 4 || IP4.test(g)) &&
			(parts.length == 2 || groups.length == 8 || /\./.test(h)) ? null : _('Enter a valid IPv6 address.');
	}

	const labels = h.split('.');

	if (labels.length < 2) return _('Enter a full name, like example.com.');
	if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) || /^\d+$/.test(labels[labels.length - 1]))
		return _('Use letters, digits, dots and hyphens only.');

	return null;
}

/* ---------------------------------------------------------------------
 * editor: rename, change host, add / remove (at most st.max), reset
 * ------------------------------------------------------------------ */

const Editor = baseclass.extend({
	/* st: status; o: { onSaved(result), interval: true (also edit the interval) } */
	__init__(st, o) {
		this.o = o || {};
		this.st = st;
		this.max = st.max || 6;
		/* at most this many shown (measured): the dashboard's row has three */
		this.shown = st.shown || 3;
		this.rows = (st.targets || []).map((t) => ({ id: t.id, name: t.name, host: t.host, enabled: t.enabled !== false, method: t.method, saved: t }));
		this.list = E('div', { 'class': 'u-lat-elist' });
		this.msg = E('div', { 'class': 'u-lat-emsg', 'role': 'status', 'aria-live': 'polite' });
		this.addBtn = E('button', { 'type': 'button', 'class': 'btn u-lat-add', 'click': () => this.add() }, [ data.icon('plus'), _('Add Target') ]);
		this.resetBtn = E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.reset() }, [ _('Reset to Defaults') ]);

		if (this.o.interval) {
			this.interval = E('select', { 'class': 'cbi-input-select', 'id': 'u-lat-int' },
				[ 30, 60, 120, 300 ].map((s) => E('option', { 'value': String(s), 'selected': s == (st.interval || 60) ? '' : null },
					[ s < 60 ? _('Every %d seconds').format(s) : s == 60 ? _('Every minute') : _('Every %d minutes').format(s / 60) ])));
		}

		this.node = E('div', { 'class': 'u-lat-ed' }, [
			this.interval ? E('div', { 'class': 'u-lat-eint' }, [ E('label', { 'for': 'u-lat-int' }, [ _('Measure') ]), this.interval ]) : '',
			this.list,
			E('div', { 'class': 'u-lat-ebar' }, [ this.addBtn, this.resetBtn ]),
			this.msg
		]);

		this.draw();
	},

	draw(focus) {
		dom.content(this.list, this.rows.length ? this.rows.map((r, i) => this.row(r, i)) :
			E('div', { 'class': 'u-sempty' }, [ _('No targets. Add one, or reset to the defaults.') ]));

		this.limit();
		this.addBtn.disabled = this.rows.length >= this.max;
		this.addBtn.title = this.rows.length >= this.max ? _('At most %d targets').format(this.max) : '';

		if (focus)
			(this.list.querySelector(focus) || this.addBtn).focus();
	},

	row(r, i) {
		const uid = `u-lat-e${i}`;
		const field = (key, label, ph, check) => {
			const err = E('div', { 'class': 'u-ferr', 'id': `${uid}-${key}-err` });
			const inp = E('input', {
				'type': 'text', 'class': 'cbi-input-text', 'id': `${uid}-${key}`, 'value': r[key] || '', 'placeholder': ph,
				'autocomplete': 'off', 'autocapitalize': 'off', 'spellcheck': 'false', 'maxlength': key == 'name' ? '64' : '253',
				'aria-describedby': `${uid}-${key}-err`,
				'input': () => { r[key] = inp.value; this.mark(inp, err, null); },
				'blur': () => { if (inp.value.trim()) this.mark(inp, err, check(inp.value.trim())); }
			});

			r[`${key}El`] = [ inp, err ];

			return E('div', { 'class': `u-lat-ef u-lat-ef-${key}` }, [ E('label', { 'for': inp.id }, [ label ]), inp, err ]);
		};
		/* Service: a known one fills name and host; Other keeps them as typed */
		const pick = E('select', { 'class': 'cbi-input-select', 'id': `${uid}-svc`,
			'change': () => {
				const x = SERVICES[+pick.value];

				if (!x) return r.nameEl?.[0]?.focus();
				r.name = x.name;
				r.host = x.host;
				r.nameEl[0].value = x.name;
				r.hostEl[0].value = x.host;
				this.mark(r.nameEl[0], r.nameEl[1], null);
				this.mark(r.hostEl[0], r.hostEl[1], null);
				ico.replaceWith(ico = avatar({ id: `new${i}`, name: x.name, host: x.host }));
			}
		}, [ ...SERVICES.map((x, k) => E('option', { 'value': String(k) }, [ x.name ])), E('option', { 'value': 'other' }, [ _('Other…') ]) ]);
		const sync = () => { const k = SERVICES.indexOf(service(r.host)); pick.value = k >= 0 ? String(k) : 'other'; };
		const on = E('input', { 'type': 'checkbox', 'id': `${uid}-on`, 'checked': r.enabled ? '' : null, 'change': (ev) => { r.enabled = ev.target.checked; this.limit(); } });

		r.enabledEl = [ on, E('div', {}) ];
		const saved = r.saved && r.saved.host == (r.host || '').trim().toLowerCase();

		let ico = avatar(r.saved && saved ? r.saved : { id: r.id || `new${i}`, name: r.name, host: r.host });
		const fName = field('name', _('Name'), _('Name'), vName);
		const fHost = field('host', _('Host'), 'example.com', vHost);

		sync();
		r.hostEl[0].addEventListener('input', sync);

		return E('div', { 'class': 'u-lat-erow', 'role': 'group', 'aria-label': _('Target %d').format(i + 1) }, [
			ico,
			E('div', { 'class': 'u-lat-ef u-lat-ef-svc' }, [ E('label', { 'for': pick.id }, [ _('Service') ]), pick ]),
			fName,
			fHost,
			E('label', { 'class': 'u-fcheck u-lat-eon', 'for': on.id }, [ on, E('span', {}, [ _('Show') ]) ]),
			E('div', { 'class': 'u-lat-eacts' }, [
				saved ? E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-ebtn', 'aria-label': _('Fetch the icon of %s again').format(r.saved.host),
					'data-tip': _('Fetch icon again'), 'click': (ev) => this.refreshIcon(r, ev.currentTarget) }, [ data.icon('refresh-cw') ]) : '',
				E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-ebtn', 'aria-label': _('Remove %s').format(r.name || r.host || _('this target')),
					'data-tip': _('Remove'), 'click': () => { this.rows.splice(i, 1); this.draw('.u-lat-erow:last-child input'); } }, [ data.icon('trash-2') ])
			])
		]);
	},

	/* with three shown, the other Show boxes are off and greyed */
	limit() {
		const n = this.rows.filter((r) => r.enabled).length;

		this.rows.forEach((r) => {
			const on = r.enabledEl?.[0];

			if (!on) return;
			on.disabled = !r.enabled && n >= this.shown;
			on.closest('label').title = on.disabled ? _('At most %d are shown on the dashboard. Hide one first.').format(this.shown) : '';
		});
	},

	mark(inp, err, msg) {
		if (inp.type == 'checkbox') return this.say(msg, !!msg);
		dom.content(err, [].concat(msg || ''));
		inp.toggleAttribute('aria-invalid', !!msg);
		inp.closest('.u-lat-ef')?.classList.toggle('u-invalid', !!msg);
	},

	add() {
		if (this.rows.length >= this.max)
			return;

		this.rows.push({ name: '', host: '', enabled: this.rows.filter((r) => r.enabled).length < this.shown });
		this.draw('.u-lat-erow:last-child input');
	},

	reset() {
		const byHost = {};

		this.rows.forEach((r) => { if (r.saved) byHost[r.saved.host] = r.saved; });
		this.rows = (this.st.defaults || []).map((d) => ({ id: d.id, name: d.name, host: d.host, enabled: true, method: d.method, saved: byHost[d.host] }));
		this.draw('.u-lat-erow input');
		this.say(_('Defaults restored. Save to keep them.'));
	},

	refreshIcon(r, btn) {
		btn.disabled = true;

		return callRefresh(r.id).then((res) => {
			if (!res?.ok) throw new Error(res?.error || _('The router refused.'));

			this.say(_('Fetching the icon of %s…').format(r.saved.host));
			this.o.onSaved?.({ ok: true, fetching: [ r.id ] });
		}).catch((e) => this.say(e.message, true)).finally(() => { btn.disabled = false; });
	},

	say(text, bad) {
		dom.content(this.msg, [].concat(text || ''));
		this.msg.className = `u-lat-emsg${bad ? ' u-bad' : text ? ' u-ok' : ''}`;
	},

	validate() {
		let first = null;
		const seen = {};

		this.rows.forEach((r) => {
			[ [ 'name', vName ], [ 'host', vHost ] ].forEach(([ k, fn ]) => {
				const [ inp, err ] = r[`${k}El`];
				let m = fn((inp.value || '').trim());

				if (!m && k == 'host') {
					const h = inp.value.trim().toLowerCase().replace(/\.$/, '');

					if (seen[h]) m = _('This host is already in the list.');
					seen[h] = true;
				}

				this.mark(inp, err, m);

				if (m && !first) first = inp;
			});
		});

		if (first) first.focus();

		return !first;
	},

	/* resolves to the router's answer; marks fields it refused */
	save() {
		this.say('');

		if (!this.validate())
			return Promise.reject(new Error(_('Check the highlighted fields.')));

		const list = this.rows.map((r) => ({ id: r.id || undefined, name: r.name.trim(), host: r.host.trim().toLowerCase().replace(/\.$/, ''),
			enabled: !!r.enabled, method: r.method || 'auto' }));

		return callSet(list, this.interval ? +this.interval.value : undefined).then((res) => {
			if (!res?.ok) {
				const r = this.rows[res?.index];
				const el = r?.[`${res?.field}El`];

				if (el) {
					this.mark(el[0], el[1], res.error);
					el[0].focus();
				}

				throw new Error(res?.error || _('The router refused the change.'));
			}

			/* new ids and hosts from the router */
			this.rows = res.targets.map((t, i) => Object.assign({}, t, { saved: Object.assign({}, this.rows[i]?.saved || {}, t) }));
			this.draw();
			this.say(res.fetching?.length ? _('Saved. Fetching icons…') : _('Saved.'));
			this.o.onSaved?.(res);

			return res;
		});
	}
});

/* ---------------------------------------------------------------------
 * dashboard widget
 * ------------------------------------------------------------------ */

const Widget = baseclass.extend({
	__init__(o) {
		let r = null;

		this.o = o || {};
		/* D05: UniFi's console row under Throughput; it opens the full section */
		this.bar = E('button', { 'type': 'button', 'class': 'u-dlat', 'hidden': '', 'click': () => this.o.open?.() });

		try { r = JSON.parse(localStorage.getItem('cortex.lat.range')); } catch (e) {}

		this.range = r == '24h' ? '24h' : '1h';
		this.open = {};
		this.rows = {};
		this.hist = {};
		this.st = null;
		this.fast = 0;
		/* o.iface(): the connection the dashboard shows; its own latency, measured
		   through it, fills the console row: { iface: { at, byId } } */
		this.via = {};

		this.list = E('div', { 'class': 'u-lat-list', 'role': 'list', 'aria-label': _('Internet latency') });
		this.capBox = E('div', { 'class': 'u-cap u-cap-sm', 'role': 'group', 'aria-label': _('Time range') });
		this.node = E('section', { 'class': 'u-box u-widget u-lat', 'hidden': '' }, [
			E('header', { 'class': 'u-widget-h u-lat-h' }, [
				E('span', {}, [ _('Internet Latency') ]),
				E('div', { 'class': 'u-lat-tools' }, [
					this.capBox,
					E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-edit', 'aria-label': _('Edit latency targets'), 'data-tip': _('Edit'),
						'click': () => this.edit() }, [ data.icon('pencil') ])
				])
			]),
			this.list
		]);
		this.drawCap();
		/* o.st: the status the page has already: the row has its place and its
		   icons from the first moment, the numbers follow */
		if (Array.isArray(this.o.st?.targets)) {
			this.st = this.o.st;
			this.node.hidden = this.bar.hidden = false;
			this.draw();
		}
	},

	drawCap() {
		dom.content(this.capBox, [ [ '1h', '1H' ], [ '24h', '24H' ] ].map(([ id, label ]) => E('button', {
			'type': 'button', 'class': id == this.range ? 'active' : '', 'aria-pressed': String(id == this.range),
			'aria-label': id == '1h' ? _('Last hour') : _('Last 24 hours'),
			'click': () => {
				this.range = id;
				try { localStorage.setItem('cortex.lat.range', JSON.stringify(id)); } catch (e) {}
				this.drawCap();
				this.loadHist().then(() => this.draw());
			}
		}, [ label ])));
	},

	/* resolves true once the object answered; the section stays hidden without it */
	load() {
		return this.refresh().then((ok) => {
			if (ok)
				poll.add(() => (this.node.isConnected || this.bar.isConnected) ? this.refresh() : Promise.resolve(), 30);
			if (ok && this.o.iface) {
				this.viaTick();
				this.viaTimer = window.setInterval(() => this.bar.isConnected ? this.viaTick() : null, 15000);
			}

			return ok;
		});
	},

	refresh() {
		return callStatus().then((st) => {
			if (!st || !Array.isArray(st.targets))
				return false;

			this.st = st;
			this.node.hidden = this.bar.hidden = false;

			return syncIcons(st.targets).then(() => this.range == '24h' ? this.loadHist() : null).then(() => {
				this.draw();

				/* favicons being fetched: look again soon */
				window.clearTimeout(this.timer);

				if (st.targets.some((t) => t.icon?.state == 'pending') && this.fast++ < 20)
					this.timer = window.setTimeout(() => this.refresh(), 2000);
				else
					this.fast = 0;

				return true;
			});
		}).catch(() => false);
	},

	/* the shown connection's latency, measured through it (every 15 s, and at once on a switch) */
	viaTick() {
		const ifc = this.o.iface?.();

		if (!ifc) return Promise.resolve();
		return callMeasure(ifc).then((r) => {
			const byId = {};

			(r?.targets || []).forEach((x) => { byId[x.id] = x; });
			this.via[ifc] = { at: Date.now(), byId: byId, error: r?.error };
			if (this.st) this.draw();
			this.o.measured?.(ifc);
		}).catch(() => {});
	},

	/* the three services on the dashboard's console row, as measured through
	   connection ifc (SLA Monitor): { name, host, current, loss, wait } */
	services(ifc) {
		const via = this.via[ifc];
		const fresh = via && Date.now() - via.at < 60000 ? via : null;

		return (this.st?.targets || []).filter((t) => t.enabled).slice(0, 3).map((t) => ({ name: t.name, host: t.host,
			current: fresh?.byId[t.id]?.current ?? null, loss: fresh?.byId[t.id]?.loss ?? null, wait: !fresh }));
	},

	/* the dashboard switched Internet 1 | 2 | 3: its values ("…" until measured) */
	pick() {
		if (this.st) this.draw();
		return this.viaTick();
	},

	/* 24 h: five-minute points from the history call, refreshed at most every 5 minutes */
	loadHist(force) {
		const ts = (this.st?.targets || []).filter((t) => t.enabled);

		return Promise.all(ts.map((t) => {
			const h = this.hist[t.id];

			if (!force && h && h.host == t.host && Date.now() - h.at < 300000)
				return null;

			return callHistory(t.id, '24h').then((r) => {
				this.hist[t.id] = { host: t.host, at: Date.now(), points: r?.points || [] };
			}).catch(() => {});
		}));
	},

	points(t) {
		if (this.range == '24h')
			return (this.hist[t.id]?.host == t.host ? this.hist[t.id].points : []).map((p) => [ p[0], p[1] ]);

		return (t.spark || []).map((p) => [ p[0], p[1] ]);
	},

	draw() {
		const st = this.st;
		const ts = st.targets.filter((t) => t.enabled);

		/* the name says each target and its value (an aria-label would hide them) */
		/* the console row: through the connection the dashboard shows (UniFi:
		   each Internet its own pings), the daemon's default-route values
		   without one */
		const ifc = this.o.iface?.();
		const via = ifc ? this.via[ifc] : null;
		const fresh = via && Date.now() - via.at < 60000 ? via : null;
		const shown = (t) => !ifc ? t : Object.assign({}, t, { current: fresh ? fresh.byId[t.id]?.current ?? null : null, wait: !fresh });
		const how = ifc ? ` · ${_('through %s').format(data.connName(ifc))}` : '';

		dom.content(this.bar, [ data.icon('globe'), E('span', { 'class': 'u-cx-sr' }, [ _('Internet Latency') ]), ...(ts.length ? ts.slice(0, 3).map(shown).map((t) => E('span', { 'class': `u-dlat-t ${t.wait ? '' : level(t)}`,
			'data-tip': t.wait ? `${t.name}${how} · ${_('measuring…')}` : `${t.name} · ${LEVEL[level(t)]}${how}` }, [ avatar(t), E('span', { 'class': 'u-cx-sr' }, [ `${t.name}:` ]), t.wait ? '…' : t.current != null ? ms(t.current) : '-' ])) : [ _('No latency targets') ]) ]);

		if (!ts.length) {
			dom.content(this.list, E('div', { 'class': 'u-empty sm' }, [ data.icon('activity'), E('strong', {}, [ _('No latency targets') ]),
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.edit() }, [ _('Add targets') ]) ]));
			this.rows = {};
			return;
		}

		/* rows are kept across polls (open details, chart tooltip, focus) */
		const keep = {};

		ts.forEach((t) => { keep[t.id] = this.row(t); });
		Object.keys(this.rows).forEach((id) => { if (!keep[id]) delete this.rows[id]; });

		const nodes = ts.map((t) => keep[t.id].node);

		if (!st.running) {
			this.note ??= E('div', { 'class': 'u-lat-note' }, [ data.icon('triangle-alert'), _('The latency monitor is not running: values may be old.') ]);
			nodes.push(this.note);
		}

		if (nodes.some((n, i) => this.list.children[i] !== n) || this.list.children.length != nodes.length)
			dom.content(this.list, nodes);
	},

	row(t) {
		let r = this.rows[t.id];
		const lv = level(t);

		if (!r || r.host != t.host) {
			const det = E('div', { 'class': 'u-lat-det', 'id': `u-lat-d-${t.id}`, 'hidden': '' });
			const c = chart.create({ title: _('Latency to %s').format(t.name), height: 32, pad: 2, fmt: ms,
				series: [ { label: _('Latency'), cls: 'lat' } ], time: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' } });

			c.node.classList.add('u-cx-spark');

			r = this.rows[t.id] = {
				host: t.host, chart: c, det,
				ico: E('span', { 'class': 'u-lat-icow' }),
				name: E('strong', {}),
				sub: E('span', { 'class': 'u-lat-sub' }),
				val: E('span', { 'class': 'u-lat-val' }),
				spark: E('div', { 'class': 'u-lat-spark' }),
				btn: E('button', { 'type': 'button', 'class': 'u-iconbtn u-lat-more', 'aria-expanded': 'false', 'aria-controls': det.id,
					'click': () => this.toggle(t.id) }, [ data.icon('chevron-down') ])
			};
			r.node = E('div', { 'class': 'u-lat-row', 'role': 'listitem' }, [
				E('div', { 'class': 'u-lat-id' }, [ r.ico, E('div', { 'class': 'u-lat-name' }, [ r.name, r.sub ]) ]),
				r.spark, r.val, r.btn, det
			]);
		}

		r.node.className = `u-lat-row ${lv}${this.open[t.id] ? ' open' : ''}`;
		r.btn.setAttribute('aria-expanded', String(!!this.open[t.id]));
		r.det.hidden = !this.open[t.id];
		dom.content(r.ico, avatar(t));
		dom.content(r.name, [ t.name ]);
		dom.content(r.sub, [ E('span', { 'class': 'u-lat-host' }, [ t.host ]) ]);

		const tip = t.current != null || t.samples ?
			_('Avg %s · Jitter %s · Loss %s').format(ms(t.avg), ms(t.jitter), pct(t.loss)) : _('Waiting for the first measurement');

		r.val.setAttribute('data-tip', tip);
		dom.content(r.val, [
			E('strong', { 'aria-hidden': 'true' }, [ t.current != null ? num(t.current) : '-' ]),
			E('span', { 'class': 'u-lat-unit', 'aria-hidden': 'true' }, [ t.current != null ? ' ms' : '' ]),
			E('span', { 'class': 'u-cx-sr' }, [ `${t.name}: ${t.current != null ? ms(t.current) : _('no answer')}, ${LEVEL[lv]}. ${tip}.` ])
		]);
		r.btn.setAttribute('aria-label', _('Details for %s').format(t.name));

		/* sparkline */
		const pts = this.points(t);

		if (pts.filter((p) => p[1] != null).length >= 2) {
			r.chart.update({ times: pts.map((p) => p[0] * 1000), values: [ pts.map((p) => p[1]) ], labels: [] });

			if (r.spark.firstChild !== r.chart.node)
				dom.content(r.spark, r.chart.node);
		}
		else
			dom.content(r.spark, E('span', { 'class': 'u-lat-wait' }, [ t.error && t.samples ? _('No answer') : _('Collecting…') ]));

		if (this.open[t.id])
			this.details(t, r);

		return r;
	},

	details(t, r) {
		const err = t.error && t.current == null ? E('div', { 'class': 'u-lat-err' }, [ t.error ]) : '';

		dom.content(r.det, [
			E('dl', { 'class': 'u-lat-kv' }, [
				[ _('Average (1 hour)'), ms(t.avg) ],
				[ _('Min / Max'), `${num(t.min)} / ${ms(t.max)}` ],
				[ _('Jitter'), ms(t.jitter) ],
				[ _('Packet Loss'), pct(t.loss) ],
				[ _('Status'), LEVEL[level(t)] ],
				[ _('Method'), t.probe ? METHOD_LONG[t.probe] : '-' ],
				[ _('Address'), t.address || '-' ],
				[ _('Last Probe'), ago(t.last) ]
			].map(([ k, v ]) => E('div', {}, [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ]))),
			err
		]);
	},

	toggle(id) {
		const r = this.rows[id];
		const t = this.st.targets.filter((x) => x.id == id)[0];
		const on = !this.open[id];

		this.open[id] = on;
		r.btn.setAttribute('aria-expanded', String(on));
		r.node.classList.toggle('open', on);
		r.det.hidden = !on;

		if (on && t)
			this.details(t, r);
	},

	edit() {
		const ed = new Editor(this.st, { onSaved: () => { this.fast = 0; this.hist = {}; this.refresh(); } });
		const save = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important' }, [ _('Save') ]);
		let dlg = null;
		/* showModal focuses while the overlay is still fading in (visibility: hidden), so focus
		   never enters the dialog; Escape is heard on the document while this editor is open */
		const key = (ev) => {
			if (!dlg?.classList.contains('u-lat-modal') || !document.body.classList.contains('modal-overlay-active'))
				return document.removeEventListener('keydown', key, true);

			if (ev.key == 'Escape') {
				ev.preventDefault();
				ev.stopPropagation();
				cancel();
			}
		};
		const cancel = () => {
			document.removeEventListener('keydown', key, true);
			ui.hideModal();
			this.node.querySelector('.u-lat-edit')?.focus();
		};

		save.addEventListener('click', () => {
			save.disabled = true;
			ed.save().then(cancel, (e) => ed.say(e.message, true)).finally(() => { save.disabled = false; });
		});

		dlg = ui.showModal(_('Internet Latency Targets'), [
			E('p', { 'class': 'u-lat-intro' }, [ _('The router measures its latency to these hosts every minute. Enter a host name or IP address; up to %d targets.').format(ed.max) ]),
			ed.node,
			E('div', { 'class': 'button-row u-lat-mbar' }, [
				E('a', { 'href': `${L.url('admin/settings/internet')}#latency`, 'class': 'u-lat-more-link' }, [ _('More settings') ]),
				E('button', { 'type': 'button', 'class': 'btn', 'click': cancel }, [ _('Cancel') ]),
				save
			])
		], 'u-lat-modal');
		document.addEventListener('keydown', key, true);

		/* the first host field, once the overlay can take focus */
		const focus = (n) => getComputedStyle(dlg.parentNode).visibility == 'visible' || n > 60
			? ed.list.querySelector('input')?.focus() : requestAnimationFrame(() => focus(n + 1));

		focus(0);
	}
});

return baseclass.extend({
	widget: (o) => new Widget(o),
	status: () => callStatus().then((s) => Array.isArray(s?.targets) ? s : null).catch(() => null),
	fmt: { ms, pct, level },

	/*
	 * Settings › Internet: interval and targets, applied at once.
	 * set: the cortex.set module (info, box helpers).
	 */
	settings(set, st) {
		const wrap = E('div', {});
		let timer = null, tries = 0;
		const ed = new Editor(st, {
			interval: true,
			onSaved: () => { tries = 0; watch(); }
		});
		/* follow the icon fetch, then redraw the rows with the new favicons */
		const watch = () => {
			window.clearTimeout(timer);
			callStatus().then((s) => syncIcons(s.targets || []).then(() => {
				ed.st = s;
				ed.rows.forEach((r) => { r.saved = (s.targets || []).filter((t) => t.id == r.id)[0] || r.saved; });
				ed.draw();

				if ((s.targets || []).some((t) => t.icon?.state == 'pending') && tries++ < 20)
					timer = window.setTimeout(watch, 2000);
				else {
					const bad = (s.targets || []).filter((t) => t.icon?.state == 'failed');

					ed.say(bad.length ? _('Saved. No icon found for %s: a letter is shown instead.').format(bad.map((t) => t.host).join(', ')) : _('Saved.'), false);
				}
			})).catch(() => {});
		};
		const save = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Save') ]);

		save.addEventListener('click', () => {
			save.disabled = true;
			ed.save().catch((e) => ed.say(e.message, true)).finally(() => { save.disabled = false; });
		});

		syncIcons(st.targets || []).then(() => ed.draw());

		dom.content(wrap, [
			set.info(_('The dashboard shows the latency from this router to these hosts, below the throughput chart. Hosts that do not answer ping (ICMP) are measured by the time a TCP connection to port 443 takes. Icons are fetched by the router from each site. Changes apply at once.')),
			ed.node,
			E('div', { 'class': 'u-sacts u-lat-sacts' }, [ save ])
		]);

		return wrap;
	}
});
