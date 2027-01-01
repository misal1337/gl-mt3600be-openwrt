'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require rpc';
'require request';
'require cortex.data as data';

/*
 * Building blocks for the Cortex settings pages (WiFi, Networks, Internet,
 * Security, System): bordered boxes, list tables, a two-column form with
 * validation and dependent rows, and the editor page with its action bar.
 * Save always applies: editors stage their UCI changes and go through LuCI's own
 * ui.changes.apply() (Save & Apply with rollback). Licensed to the public
 * under the Apache License 2.0.
 */

const callIfaces = rpc.declare({ object: 'network.interface', method: 'dump', expect: { 'interface': [] } });
const callLeases = rpc.declare({ object: 'luci-rpc', method: 'getDHCPLeases', expect: { '': {} } });
const callRadios = rpc.declare({ object: 'luci-rpc', method: 'getWirelessDevices', expect: { '': {} } });
/* not iwinfo's own list unless ours fails: rpcd mixes the flags of both bands up */
const callFreqs = rpc.declare({ object: 'cortex.extra', method: 'freqlist', params: [ 'device' ], expect: { '': {} } });
const callFreqsIw = rpc.declare({ object: 'iwinfo', method: 'freqlist', params: [ 'device' ], expect: { 'results': [] } });
const callPowers = rpc.declare({ object: 'iwinfo', method: 'txpowerlist', params: [ 'device' ], expect: { 'results': [] } });
const callPortsRaw = rpc.declare({ object: 'luci', method: 'getBuiltinEthernetPorts', expect: { 'result': [] } });
/* the built-in ports in name order everywhere (eth0 before eth1, lan2 before lan10) */
const callPorts = () => callPortsRaw().then((l) => (Array.isArray(l) ? l : []).slice().sort((a, b) =>
	String(a?.device ?? "").localeCompare(String(b?.device ?? ""), undefined, { numeric: true })));
const callChanges = rpc.declare({ object: 'uci', method: 'changes', expect: { 'changes': {} } });
/* the network (logo by AS number) of a VPN server's address */
const callIp6 = rpc.declare({ object: 'cortex.extra', method: 'ip6', expect: { '': {} } });
const callIspServer = rpc.declare({ object: 'cortex.isp', method: 'server', params: [ 'addr' ], expect: { '': {} } });
const srvCache = {};
/* cortex.isp server, once per address and page load (asked again while the router looks it up) */
function srvIsp(ip) {
	const ask = (n) => L.resolveDefault(callIspServer(ip), null).then((r) =>
		r?.pending && n < 8 ? new Promise((ok) => window.setTimeout(ok, 2500)).then(() => ask(n + 1)) : r);
	return srvCache[ip] ??= ask(0);
}

const IP4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
let nextHelpId = 0;

function ip2n(ip) {
	return IP4.test(ip) ? ip.split('.').reduce((n, o) => n * 256 + +o, 0) : null;
}

function n2ip(n) {
	return [ n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255 ].join('.');
}

/* "2001:db8::1" -> "2001:db8:0:0:0:0:0:1" (eight groups), or '' */
function v6expand(a) {
	const h = String(a || '').split('::');

	if (h.length > 2) return '';

	const l = h[0] ? h[0].split(':') : [], r = h.length == 2 && h[1] ? h[1].split(':') : [];
	const fill = h.length == 2 ? 8 - l.length - r.length : 0;

	if (fill < 0 || l.length + fill + r.length != 8) return '';

	return l.concat(Array(fill).fill('0'), r).join(':');
}

/* One phy can serve several bands (the Beryl 7's MT7990 has 2.4 and 5 GHz
   on one wiphy), and iwinfo's frequency list and htmodes are the phy's:
   a radio's channels are those of its own band. */
const BAND_MHZ = { '2g': [ 2400, 2500 ], '5g': [ 4900, 5925 ], '6g': [ 5925, 7125 ] };

function inBand(fl, band) {
	const r = BAND_MHZ[band];

	if (!r || !Array.isArray(fl))
		return fl || [];

	const out = fl.filter((c) => c.mhz == null || (c.mhz >= r[0] && c.mhz < r[1]));

	return out.length ? out : fl;
}

/* The htmode family a radio's width is saved in: the newest its phy
   lists, so a width change never turns a WiFi 7 radio into WiFi 5. No VHT
   on 2.4 GHz (VHT is 5 GHz only). */
function famsOf(modes, band) {
	const order = band == '2g' ? [ 'EHT', 'HE', 'HT' ] : band == '6g' ? [ 'EHT', 'HE' ] : [ 'EHT', 'HE', 'VHT', 'HT' ];

	return order.filter((p) => (modes || []).some((m) => new RegExp(`^${p}\\d+$`).test(m)));
}

function famOf(modes, band) {
	return famsOf(modes, band)[0] || 'HT';
}

/* The family a radio is set to (Wi-Fi Mode: its htmode's prefix, when the
   phy lists it for the band), else the newest */
function famOfRadio(htmode, modes, band) {
	const p = (/^([A-Z]+)\d+$/.exec(htmode || '') || [])[1];

	return p && famsOf(modes, band).indexOf(p) >= 0 ? p : famOf(modes, band);
}

/* Wi-Fi Mode choices: [ family, label ], newest first */
const FAM_LABEL = { EHT: 'WiFi 7 (BE)', HE: 'WiFi 6 (AX)', VHT: 'WiFi 5 (AC)', HT: 'WiFi 4 (N)' };
function modeChoices(modes, band) {
	return famsOf(modes, band).map((p) => [ p, FAM_LABEL[p] ]);
}

/* the widths (strings, as in htmode) a radio's band can use in that family:
   up to 40 MHz on 2.4 GHz, 160 on 5 GHz (320 is 6 GHz only) */
function widthsOf(modes, fam, band) {
	const max = band == '2g' ? 40 : band == '6g' ? 320 : 160;

	return [ ...new Set((modes || []).filter((m) => new RegExp(`^${fam}\\d+$`).test(m)).map((m) => m.slice(fam.length))) ]
		.filter((w) => +w <= max).sort((a, b) => a - b);
}

function quiet(p, fb) {
	return Promise.resolve(p).catch(() => fb);
}

/*
 * How hard a password is to guess, 0 (too short) .. 4 (strong): length,
 * kinds of characters, and the obvious ones. The same scale as the setup
 * wizard's; a blank password is its own case (no password at all).
 */
const PW_LEVELS = [
	[ _('Too short'), _('Use at least 8 characters.') ],
	[ _('Weak'), _('Easy to guess. Use a longer password, or mix words, numbers and symbols.') ],
	[ _('Fair'), _('A longer password, or one with more kinds of characters, is safer.') ],
	[ _('Good'), _('Hard to guess.') ],
	[ _('Strong'), _('Very hard to guess.') ]
];

function pwStrength(pw) {
	pw = String(pw || '');

	if (pw.length < 8)
		return 0;

	const kinds = [ /[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/ ].filter((r) => r.test(pw)).length;
	const obvious = /^(.)\1*$/.test(pw) || /^(.{1,4})\1+$/.test(pw) ||
		/^(password|passw0rd|admin|root|openwrt|nokia|qwerty|letmein|welcome|iloveyou|12345678|123456789|87654321|abcdefgh)/i.test(pw);
	let s = 1 + (pw.length >= 12 ? 1 : 0) + (pw.length >= 16 ? 1 : 0) + (kinds >= 3 ? 1 : 0);

	if (kinds == 1 && pw.length < 12 || obvious)
		s = 1;

	return Math.min(s, 4);
}

/* a strength bar (set.css .u-wiz-meter): { node, draw(pw, what an empty one says) } */
function pwMeter() {
	const node = E('div', { 'class': 'u-wiz-meter', 'data-s': '', 'aria-live': 'polite' }, [
		E('span'), E('span'), E('span'), E('span'), E('em', {}, [ '' ]) ]);

	return {
		node,
		draw(pw, none) {
			const s = pwStrength(pw);

			node.setAttribute('data-s', pw ? String(s) : 'none');
			dom.content(node.lastChild, pw ? `${PW_LEVELS[s][0]}. ${PW_LEVELS[s][1]}`
				: none ?? _('No password: anyone on your network can sign in and change this router.'));
		}
	};
}

const Form = baseclass.extend({
	__init__(onchange) {
		this.rows = [];
		this.onchange = onchange;
		this.node = E('div', { 'class': 'u-form' });
	},

	/* f: { key, label, help, helpPopover, icon, show(values), validate(v, values), get(), set(v), ctl }
	   icon: a sprite icon name, drawn in a tile in front of the row */
	add(f, label) {
		const err = E('div', { 'class': 'u-ferr' });
		const hint = f.help && E('div', { 'class': 'u-fhelp' }, Array.isArray(f.help) ? f.help : [ f.help ]);
		const heading = E('div', { 'class': 'u-flabel' }, [ label || '' ]);
		const popover = hint && f.helpPopover && typeof label == 'string' && label && 'showPopover' in HTMLElement.prototype;
		if (popover) {
			const id = `u-field-help-${++nextHelpId}`;
			hint.id = id;
			hint.setAttribute('popover', 'auto');
			heading.appendChild(E('button', {
				'type': 'button', 'class': 'u-help-trigger', 'popovertarget': id,
				'aria-label': _('Help for %s').format(label)
			}, [ data.icon('info') ]));
			heading.appendChild(hint);
		}
		const ctl = E('div', { 'class': 'u-fctl' }, [ f.ctl, !popover && hint ? hint : '', err ]);

		f.err = err;
		f.row = f.icon ?
			E('div', { 'class': `u-frow u-frow-ic${f.cls ? ` ${f.cls}` : ''}` }, [
				E('span', { 'class': 'u-frow-icon' }, [ data.icon(f.icon) ]), E('div', { 'class': 'u-frow-main' }, [ heading, ctl ]) ]) :
			E('div', { 'class': `u-frow${f.cls ? ` ${f.cls}` : ''}` }, [ heading, ctl ]);
		f.init = JSON.stringify(f.get ? f.get() : null);
		this.rows.push(f);
		this.node.appendChild(f.row);

		return f;
	},

	changed() {
		this.refresh();
		this.onchange?.(this);
		this.node.dispatchEvent(new Event('cortex-form-change'));
	},

	input(key, label, val, o) {
		o = o || {};

		const i = E('input', { 'type': o.password ? 'password' : (o.type || 'text'), 'class': 'cbi-input-text', 'value': val ?? '',
			'aria-label': typeof label == 'string' && label ? label : null, 'placeholder': o.placeholder || '',
			'autocomplete': o.autocomplete || (o.password ? 'new-password' : 'off'), 'input': () => this.changed() });
		const ctl = o.password ? E('div', { 'class': 'u-pw' }, [ i, E('button', {
			'type': 'button', 'class': 'u-pw-reveal', 'aria-label': _('Show password'), 'aria-pressed': 'false',
			'click': (ev) => {
				const show = i.type === 'password';
				i.type = show ? 'text' : 'password';
				ev.currentTarget.setAttribute('aria-pressed', String(show));
				dom.content(ev.currentTarget, data.icon(show ? 'eye-off' : 'eye'));
			}
		}, [ data.icon('eye') ]) ]) : i;

		return this.add(Object.assign({ key, ctl, get: () => o.trim === false ? i.value : i.value.trim(), set: (v) => { i.value = v ?? ''; } }, o), label);
	},

	select(key, label, val, choices, o) {
		const s = E('select', { 'class': 'cbi-input-select', 'aria-label': typeof label == 'string' && label ? label : null,
			'change': () => this.changed() },
			choices.map(([ v, t ]) => E('option', { 'value': v, 'selected': String(v) == String(val ?? '') ? '' : null }, [ t ])));
		/* o.fixed: shown, kept, not changeable */
		if (o?.fixed) s.disabled = true;

		return this.add(Object.assign({ key, ctl: s, get: () => s.value }, o), label);
	},

	/* a dropdown whose entries can carry a picture (an ISP logo): choices
	   [[v, text, { asn } of a logo, detail]]; a button and a listbox (arrow keys, Home,
	   End, Enter, Escape, typing a first letter), styled like a select */
	pick(key, label, val, choices, o) {
		let cur = choices.some(([ v ]) => String(v) == String(val ?? '')) ? String(val) : String(choices[0]?.[0] ?? '');
		const id = `u-pick-${++nextHelpId}`;
		const face = ([ , t, img, detail ]) => {
			const pic = data.asnImg(img?.asn, { 'class': 'u-pick-img', 'width': 20, 'height': 20 }, () => E('span', { 'class': 'u-pick-img' }));

			return [ pic, E('span', { 'class': 'u-pick-t' }, [ t ]), detail ? E('span', { 'class': 'u-pick-d' }, [ detail ]) : '' ];
		};
		const btn = E('button', { 'type': 'button', 'class': 'u-pick', 'aria-haspopup': 'listbox', 'aria-expanded': 'false',
			'aria-label': typeof label == 'string' && label ? label : null });
		const items = choices.map((c) => E('li', { 'role': 'option', 'data-v': String(c[0]), 'tabindex': '-1' }, face(c)));
		const list = E('ul', { 'class': 'u-pick-list', 'role': 'listbox', 'id': id, 'hidden': '' }, items);
		const wrap = E('div', { 'class': 'u-pick-wrap' }, [ btn, list ]);
		const show = () => {
			dom.content(btn, face(choices.filter(([ v ]) => String(v) == cur)[0] || [ '', '' ]));
			items.forEach((li) => li.setAttribute('aria-selected', String(li.dataset.v == cur)));
		};
		const close = (refocus) => {
			list.hidden = true;
			btn.setAttribute('aria-expanded', 'false');
			document.removeEventListener('pointerdown', outside, true);
			if (refocus) btn.focus();
		};
		const outside = (ev) => { if (!wrap.contains(ev.target)) close(false); };
		const choose = (v) => { const ch = v != cur; cur = v; show(); close(true); if (ch) this.changed(); };
		const open = () => {
			list.hidden = false;
			btn.setAttribute('aria-expanded', 'true');
			document.addEventListener('pointerdown', outside, true);
			(items.filter((li) => li.dataset.v == cur)[0] || items[0])?.focus();
		};

		btn.addEventListener('click', () => list.hidden ? open() : close(true));
		btn.addEventListener('keydown', (ev) => { if (/^(ArrowDown|ArrowUp)$/.test(ev.key)) { ev.preventDefault(); open(); } });
		items.forEach((li) => li.addEventListener('click', () => choose(li.dataset.v)));
		list.addEventListener('keydown', (ev) => {
			const i = items.indexOf(document.activeElement);
			const go = (n) => { ev.preventDefault(); items[Math.max(0, Math.min(items.length - 1, n))]?.focus(); };

			if (ev.key == 'ArrowDown') go(i + 1);
			else if (ev.key == 'ArrowUp') go(i - 1);
			else if (ev.key == 'Home') go(0);
			else if (ev.key == 'End') go(items.length - 1);
			else if (ev.key == 'Enter' || ev.key == ' ') { ev.preventDefault(); if (i >= 0) choose(items[i].dataset.v); }
			else if (ev.key == 'Escape' || ev.key == 'Tab') { ev.preventDefault(); close(true); }
			else if (ev.key.length == 1) {
				const k = ev.key.toLowerCase();
				const n = items.findIndex((li, j) => j > i && li.textContent.trim().toLowerCase().startsWith(k));
				const m = n >= 0 ? n : items.findIndex((li) => li.textContent.trim().toLowerCase().startsWith(k));
				if (m >= 0) go(m);
			}
		});
		show();

		return this.add(Object.assign({ key, ctl: wrap, get: () => cur, set: (v) => { cur = String(v); show(); } }, o), label);
	},

	/* o.toggle: a switch at the end of the line instead of a checkbox in front */
	check(key, label, val, text, o) {
		const c = E('input', { 'type': 'checkbox', 'checked': val ? '' : null, 'change': () => this.changed() });
		const ctl = o?.toggle ?
			E('label', { 'class': 'u-fcheck u-ftoggle' }, [ E('span', {}, [ text || '' ]), (c.className = 'u-toggle', c.setAttribute('role', 'switch'), c) ]) :
			E('label', { 'class': 'u-fcheck' }, [ c, text ? E('span', {}, [ text ]) : '' ]);

		return this.add(Object.assign({ key, ctl, get: () => c.checked }, o), label);
	},

	/* checkboxes for several values: choices [[v, text]], val: [v...] */
	multi(key, label, val, choices, o) {
		const boxes = choices.map(([ v, t ]) => [ v, E('input', { 'type': 'checkbox', 'checked': (val || []).indexOf(v) >= 0 ? '' : null, 'change': () => this.changed() }), t ]);

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-fradios', 'role': 'group', 'aria-label': label }, boxes.map(([ , c, t ]) => E('label', { 'class': 'u-fcheck' }, [ c, E('span', {}, [ t ]) ]))),
			get: () => boxes.filter((b) => b[1].checked).map((b) => b[0]) }, o), label);
	},

	/* choices: [[v, text, disabled]] */
	radios(key, label, val, choices, o) {
		const name = `r${Math.random().toString(36).slice(2, 8)}`;
		const rs = choices.map(([ v, t, dis ]) => [ v, E('input', { 'type': 'radio', 'name': name, 'value': v, 'checked': String(v) == String(val) ? '' : null,
			'disabled': dis ? '' : null, 'change': () => this.changed() }), t ]);

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-fradios', 'role': 'radiogroup', 'aria-label': label }, rs.map(([ , r, t ]) => E('label', { 'class': `u-fcheck${r.disabled ? ' u-fdis' : ''}` }, [ r, E('span', {}, [ t ]) ]))),
			get: () => (rs.filter((r) => r[1].checked)[0] || [ '' ])[0] }, o), label);
	},

	/* choice cards: choices [[v, title, description, icon, disabled]]; one
	   radio group, so arrow keys and screen readers work as for radios.
	   Compact buttons (icon + title) in one row across the page; the chosen
	   one's description below, full width (it wraps with the window) */
	cards(key, label, val, choices, o) {
		const name = `c${Math.random().toString(36).slice(2, 8)}`;
		const desc = E('div', { 'class': 'u-cards-desc', 'id': `${name}-d`, 'aria-live': 'polite' });
		const show = () => {
			const on = choices.find(([ v ]) => rs.some((r) => r[1].checked && r[0] == v));
			desc.textContent = on?.[2] || '';
			desc.hidden = !on?.[2];
		};
		const rs = choices.map(([ v, title, d, icon, dis ]) => {
			const r = E('input', { 'type': 'radio', 'name': name, 'value': v, 'checked': String(v) == String(val) ? '' : null,
				'disabled': dis ? '' : null, 'aria-describedby': `${name}-d`, 'change': () => { show(); this.changed(); } });

			return [ v, r, E('label', { 'class': `u-card${dis ? ' u-fdis' : ''}`, 'title': d || null }, [ r,
				icon ? E('span', { 'class': 'u-card-ic' }, [ data.icon(icon) ]) : '',
				E('span', { 'class': 'u-card-txt' }, [ E('strong', {}, [ title ]) ]),
				E('span', { 'class': 'u-card-tick' }, [ data.icon('check') ]) ]) ];
		});
		show();

		return this.add(Object.assign({ key, ctl: E('div', { 'class': 'u-cards-wrap' }, [
			E('div', { 'class': 'u-cards', 'role': 'radiogroup', 'aria-label': typeof label == 'string' ? label : null }, rs.map((r) => r[2])), desc ]),
			get: () => (rs.filter((r) => r[1].checked)[0] || [ '' ])[0] }, o), label);
	},

	/* segmented chips (channel width) */
	chips(key, label, val, choices, o) {
		let cur = String(val);
		const take = (index) => {
			cur = String(choices[index][0]);
			buttons.forEach((button, i) => {
				button.setAttribute('aria-checked', String(i === index));
				button.tabIndex = i === index ? 0 : -1;
			});
			buttons[index].focus();
			this.changed();
		};
		const active = choices.findIndex(([ v ]) => String(v) === cur);
		const buttons = choices.map(([ , text ], index) => E('button', { 'type': 'button', 'role': 'radio',
			'aria-checked': String(index === active), 'tabindex': index === Math.max(active, 0) ? 0 : -1,
			'click': () => take(index), 'keydown': (ev) => {
				const move = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[ev.key];
				if (move) {
					ev.preventDefault();
					take((index + move + choices.length) % choices.length);
				}
			}
		}, [ text ]));
		const box = E('div', { 'class': 'u-chips', 'role': 'radiogroup', 'aria-label': label }, buttons);

		return this.add(Object.assign({ key, ctl: box, get: () => cur }, o), label);
	},

	/* static content row */
	text(label, node, o) {
		return this.add(Object.assign({ ctl: E('div', { 'class': 'u-fstatic' }, [ node ]) }, o), label);
	},

	head(title, o) {
		const h = E('div', { 'class': 'u-fhead' }, [ title ]);

		this.node.appendChild(h);
		this.rows.push(Object.assign({ row: h }, o));

		return h;
	},

	/* "Advanced" switch: rows added after it with { adv: true } follow it */
	fold(title) {
		this.advOpen = false;

		this.foldButton = E('button', { 'type': 'button', 'class': 'u-fold', 'aria-expanded': 'false', 'click': () => {
			this.advOpen = !this.advOpen;
			this.refresh();
		} }, [ title || _('Advanced'), data.icon('chevron-down') ]);

		this.node.appendChild(E('div', { 'class': 'u-frow u-frow-fold' }, [ E('div', { 'class': 'u-flabel' }), this.foldButton ]));
	},

	values() {
		const v = {};

		this.rows.forEach((f) => { if (f.key && f.get) v[f.key] = f.get(); });

		return v;
	},

	refresh() {
		const v = this.values();
		this.foldButton?.setAttribute('aria-expanded', String(this.advOpen));

		this.rows.forEach((f) => {
			const on = (!f.show || f.show(v)) && (!f.adv || this.advOpen);

			f.row.hidden = !on;
			f.off = !(!f.show || f.show(v));
		});
	},

	dirty() {
		return this.rows.some((f) => f.key && f.get && JSON.stringify(f.get()) != f.init);
	},

	markClean(values) {
		this.rows.forEach((f) => {
			if (f.key && f.get)
				f.init = JSON.stringify(values[f.key]);
		});
	},

	/* Marks invalid rows; returns true when all visible rows are valid. */
	validate() {
		const v = this.values();
		let ok = true;

		this.rows.forEach((f) => {
			const msg = (!f.off && f.validate) ? f.validate(v[f.key], v) : null;

			if (!f.err)
				return;

			dom.content(f.err, [].concat(msg || ''));
			f.row.classList.toggle('u-invalid', !!msg);

			if (msg && ok && f.adv && !this.advOpen) {
				this.advOpen = true;
				this.refresh();
			}

			ok = ok && !msg;
		});

		if (!ok)
			this.node.querySelector('.u-invalid')?.scrollIntoView({ block: 'center', behavior: 'smooth' });

		return ok;
	}
});

let vpnApplying = false;	/* vpnSwitch */

const callCheck = rpc.declare({ object: 'cortex.extra', method: 'vpn_check', params: [ 'name', 'start' ] });
const callVpnOff = rpc.declare({ object: 'cortex.extra', method: 'vpn_off', params: [ 'kind', 'name' ] });
const callVpnNow = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
const pause = (ms) => new Promise((ok) => window.setTimeout(ok, ms));
let moveNote = '', moveFrom = '';	/* vpnMove */
const toast = (kind, text, ms) => ui.changes.cxToast?.(kind, text, ms);

/*
 * Save & Apply for a switch, without LuCI's page reload. The same requests as
 * ui.changes.apply(true), in the same order and with the same waits: the router
 * applies with a rollback timer, and only a page that still reaches it confirms.
 * Not confirmed in time: the router puts the old settings back by itself.
 * Saves what is staged first. Resolves true (saved), false (put back) or null (LuCI's own dialog took over:
 * the change touches the connection this page is open through).
 */
async function undoStaged() {
	const left = Object.keys(await uci.changes());
	if (left.length)
		await request.request(L.url('admin/uci', 'revert'), { method: 'post', query: { sid: L.env.sessionid, token: L.env.token } });
	const all = [ ...new Set(left.concat('network')) ];
	uci.unload(all);
	await uci.load(all);
	await ui.changes.init();
}

async function liveApply() {
	const post = (what, query, timeout) => request.request(L.url('admin/uci', what), { method: 'post', query, timeout });
	const auth = { sid: L.env.sessionid, token: L.env.token };

	const clean = !Object.keys(await uci.changes()).length;	/* nothing else waited in Unsaved Changes */
	await uci.save();
	await ui.changes.init();
	if (await ui.changes.checkConnectivityAffected()) {
		ui.changes.apply(true);
		return null;
	}

	const r = await post('apply_rollback', auth);
	const deadline = Date.now() + L.env.apply_rollback * 1000;
	if (r.status == 204) return true;	/* nothing to apply */
	if (r.status != 200) throw new Error(r.responseText || r.statusText || String(r.status));
	let tok = null;
	try { tok = r.json(); } catch (e) {}
	const confirm = () => post('confirm', typeof tok?.token == 'string' ? { token: tok.token } : undefined, L.env.apply_timeout * 1000).then((x) => x.status, () => 0);

	await pause(L.env.apply_holdoff * 1000);
	while (Date.now() < deadline) {
		const st = await confirm();
		if (st == 200 || st == 204) {
			document.dispatchEvent(new CustomEvent('uci-applied'));
			ui.changes.setIndicator(0);
			return true;
		}
		await pause(1000);
	}
	toast('warn', _('The router does not answer. Without an answer it puts your old settings back…'));
	for (let i = 0; i < 90; i++) {
		/* 204: nothing waits for a confirmation any more */
		if (await confirm() == 204) break;
		await pause(1000);
	}
	/* put back, or confirmed after all with only the answer lost? After a
	   rollback the change is staged again; once confirmed nothing is */
	const left = Object.keys(await uci.changes());
	if (!left.length) {
		ui.changes.setIndicator(0);
		return true;
	}
	/* not left staged: the next switch would apply it again */
	if (clean) {
		await post('revert', auth);
		uci.unload(left);
		await uci.load(left);
	}
	await ui.changes.init();
	return false;
}

/*
 * Save and apply what the page has changed (uci), without a page reload: what
 * every Save button, list and switch outside the editors does. Resolves true
 * (active) or null (LuCI's own dialog took over: the change touches the
 * connection this page is open through); throws when the router put the old
 * settings back. One at a time, and after a VPN switch that is being applied.
 * o.wait: ms to wait for more clicks (Wi-Fi radios: one restart for all of
 * them); o.quiet: no notices, the caller shows the result.
 */
let batch = null;

function commit(o) {
	const until = Date.now() + (o?.wait || 0);

	if (batch) {
		batch.until = Math.max(batch.until, until);
		batch.quiet = batch.quiet && !!o?.quiet;
		return batch.done;
	}

	const b = batch = { until, quiet: !!o?.quiet };
	const say = (...a) => { if (!b.quiet) toast(...a); };

	b.done = (async () => {
		while (vpnApplying || Date.now() < b.until) await pause(Math.min(300, Math.max(20, b.until - Date.now())));
		batch = null;	/* later changes: the next round */
		vpnApplying = true;
		document.documentElement.classList.add('u-switching');
		let clean = false, ok = false;
		try {
			say('busy', _('Saving…'));
			clean = !Object.keys(await uci.changes()).length;
			ok = await liveApply();
			if (ok === false) throw new Error(_('The router could not be reached after this change, so your old settings are back.'));
			if (ok) say('ok', _('Saved. Your changes are active.'), 5000);
			else say(null);
			return ok;
		}
		catch (e) {
			if (ok !== false || e?.name != 'Error') console.warn('commit', e);
			if (clean) await undoStaged().catch(() => {});
			say('warn', e?.message || String(e), 15000);
			throw e;
		}
		finally {
			vpnApplying = false;
			document.documentElement.classList.remove('u-switching');
		}
	})();

	return b.done;
}

/* commit() for a Save button with a message beside it; done(): after it is active */
function saveNow(msg, btn, done) {
	const say = (t, c) => { dom.content(msg, [].concat(t)); msg.className = `u-ebar-msg${c ? ` ${c}` : ''}`; };

	if (btn) btn.disabled = true;
	say(_('Saving…'));
	return commit({ quiet: true }).then((ok) => {
		say(ok ? _('Saved. Your changes are active.') : '', 'u-ok');
		done?.();
	}, (e) => say(e?.message || String(e), 'u-bad')).finally(() => { if (btn) btn.disabled = false; });
}

/* the VPN services' names; a WireGuard tunnel of a provider (cortex_provider) has its name */
const VPN_NAME = { amneziawg: 'AmneziaWG', wireguard: 'WireGuard', openvpn: 'OpenVPN' };
const PRO_NAME = { proton: 'Proton VPN', nord: 'NordVPN', pia: 'PIA VPN', mullvad: 'Mullvad VPN' };

/* an IP address or subnet and nothing else */
const IPTXT = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f]{0,4}:[0-9a-f:]*:[0-9a-f:]*)(\/\d+)?$/i;

/* a WiFi network's security, for people */
const SEC_NAME = { psk: 'WPA', psk2: 'WPA2', 'psk-mixed': 'WPA/WPA2', sae: 'WPA3', 'sae-mixed': 'WPA2/WPA3', owe: _('Enhanced Open'), none: _('Open'),
	wpa: 'WPA Enterprise', wpa2: 'WPA2 Enterprise', wpa3: 'WPA3 Enterprise', 'wpa3-mixed': 'WPA2/WPA3 Enterprise' };

return baseclass.extend({
	SEC_NAME: SEC_NAME,
	Form: Form,
	IP4: IP4,
	ip2n: ip2n,
	v6expand: v6expand,
	n2ip: n2ip,
	quiet: quiet,
	pwStrength: pwStrength,
	pwMeter: pwMeter,

	useStyles() {
		if (!document.querySelector('link[data-cortex-set]'))
			document.head.appendChild(E('link', { 'rel': 'stylesheet', 'href': `${L.resource('cortex/set.css')}?v=${L.env.resource_version}`, 'data-cortex-set': '' }));

		return data.useStyles();
	},

	ifaces: () => quiet(callIfaces(), []),
	leases: () => quiet(callLeases(), {}),
	radios: () => quiet(callRadios(), {}),
	freqs: (dev) => quiet(callFreqs(dev), null).then((r) => r?.ok ? r.results : quiet(callFreqsIw(dev), [])).then((fl) => inBand(fl, uci.get('wireless', dev, 'band'))),
	inBand: inBand,
	famOf: famOf,
	famsOf: famsOf,
	famOfRadio: famOfRadio,
	modeChoices: modeChoices,
	famLabel: (p) => FAM_LABEL[p] || p,
	widthsOf: widthsOf,
	powers: (dev) => quiet(callPowers(dev), []),
	ports: () => quiet(callPorts(), []),

	/* netmask "255.255.255.0" <-> prefix 24 */
	mask2bits(m) {
		const n = ip2n(m);

		return (n == null) ? (/^\d+$/.test(m) ? +m : null) : n.toString(2).replace(/0+$/, '').length;
	},

	bits2mask: (b) => n2ip(b ? (0xffffffff << (32 - b)) >>> 0 : 0),

	/* "a.b.c.d/nn" from an interface's ipaddr/netmask (either style) */
	/* a VPN tunnel's own address (fam: 4 or 6) in the lists of networks: live
	   from netifd, else as set; null without one */
	tunnelAddr(s, live, fam) {
		if (!VPN_NAME[s.proto]) return null;
		const now = live?.[fam == 4 ? 'ipv4-address' : 'ipv6-address'] || [];
		const own = now.length ? now.map((x) => `${x.address}/${x.mask}`) : L.toArray(s.addresses).filter((x) => (x.indexOf(':') >= 0) == (fam == 6));

		return own.length ? E('span', { 'data-tip': _('This router\'s address on the tunnel') }, [ own.join(', ') ]) : null;
	},

	cidr(s) {
		const ip = L.toArray(s?.ipaddr)[0];

		if (!ip) return null;
		if (ip.indexOf('/') > 0) return ip;

		return `${ip}/${this.mask2bits(s.netmask || '255.255.255.0') ?? 24}`;
	},

	vCidr(v) {
		const m = /^([\d.]+)\/(\d+)$/.exec(v || '');

		return (m && IP4.test(m[1]) && +m[2] >= 8 && +m[2] <= 30) ? null : _('Enter an address with prefix length, e.g. 192.168.10.1/24.');
	},

	vIp: (v, req) => (!v && !req) || IP4.test(v) ? null : _('Enter a valid IPv4 address.'),
	vPort: (v, req) => (!v && !req) || /^\d{1,5}(-\d{1,5})?$/.test(v) && v.split('-').every((p) => +p >= 1 && +p <= 65535) ? null : _('Enter a port or range (1-65535).'),
	vName: (v) => /^[a-zA-Z0-9_]{1,15}$/.test(v || '') ? null : _('Use 1-15 letters, digits or underscores.'),

	/* Bordered box with an optional heading, collapse chevron and link row. */
	box(title, icon, body, links, id) {
		const shut = id && !!(() => { try { return JSON.parse(localStorage.getItem(`cortex.box.${id}`)); } catch (e) { return false; } })();
		const node = E('section', { 'class': `u-sbox${shut ? ' shut' : ''}` });
		const content = E('div', { 'class': 'u-sbox-inner', 'inert': shut ? '' : null }, [].concat(body, [ this.links(links) ]));

		if (title)
			node.appendChild(E('div', { 'class': 'u-sbox-h' }, [
				icon ? data.icon(icon) : '', E('span', {}, [ title ]),
				id ? E('button', { 'type': 'button', 'class': 'u-sbox-fold', 'aria-label': shut ? _('Expand') : _('Collapse'),
					'aria-expanded': String(!shut), 'click': (ev) => {
					const s = node.classList.toggle('shut');
					content.inert = s;
					ev.currentTarget.setAttribute('aria-expanded', String(!s));
					ev.currentTarget.setAttribute('aria-label', s ? _('Expand') : _('Collapse'));
					try { localStorage.setItem(`cortex.box.${id}`, JSON.stringify(s)); } catch (e) {}
				} }, [ data.icon('chevron-up') ]) : ''
			]));

		node.appendChild(E('div', { 'class': 'u-sbox-b' }, [ content ]));

		return node;
	},

	/* "Create New | Manage" */
	links(items) {
		items = (items || []).filter(Boolean);

		return items.length ? E('div', { 'class': 'u-slinks' }, items.map(([ t, fn ]) => typeof fn == 'string' ?
			E('a', { 'href': fn }, [ t ]) : E('button', { 'type': 'button', 'class': 'u-link', 'click': fn }, [ t ]))) : '';
	},

	/* an IP address or subnet alone in a cell: it fades in as the page opens (.u-ip) */
	ip(x) {
		const t = (x instanceof Node ? x.textContent : String(x)).trim();

		if (!IPTXT.test(t)) return x;
		if (!(x instanceof Element)) return E('span', { 'class': 'u-ip' }, [ x ]);
		x.classList.add('u-ip');
		return x;
	},

	/* el came after the page was shown: it fades in (not behind the kept page) */
	appear(el) {
		if (el && !document.documentElement.classList.contains('cx-kept')) {
			el.classList.add('u-ipin');
			el.addEventListener('animationend', () => el.classList.remove('u-ipin'), { once: true });
		}
		return el;
	},

	/* cols: [[title, fn(row) -> node|string, cls]], onclick(row); key(row): the row's data-k (cui.settle) */
	table(cols, rows, onclick, empty, key) {
		cols = cols.filter(Boolean);	/* a column left out: null */
		if (!rows.length && empty)
			return E('div', { 'class': 'u-sempty' }, [ empty ]);

		return E('div', { 'class': 'u-stbl-wrap' }, E('table', { 'class': 'u-stbl' }, [
			E('thead', {}, E('tr', {}, cols.map(([ t, , c ]) => E('th', { 'class': c || null }, [ t ])))),
			E('tbody', {}, rows.map((r) => E('tr', { 'data-k': key ? key(r) : null, 'class': onclick ? 'u-click' : null, 'tabindex': onclick ? 0 : null,
				'click': onclick ? () => onclick(r) : null,
				'keydown': onclick ? (ev) => { if (ev.key == 'Enter') onclick(r); } : null
			}, cols.map(([ , fn, c ]) => E('td', { 'class': c || null }, [ this.ip(fn(r) ?? '-') ])))))
		]));
	},

	/* a saved network of the repeater that is not the one in use: Settings >
	   Repeater lists it, WiFi and Overview do not */
	idleUplink: (s) => s.mode == 'sta' && s.disabled == '1' && L.toArray(s.network).some((n) => /^trm_/.test(n)),

	chip: (t, cls) => E('span', { 'class': `u-chip${cls ? ` ${cls}` : ''}` }, [ t ]),

	/* part: connected, but not carrying all traffic (a VPN's row, blue as the light on its tab);
	   tun: a VPN tunnel, its dot follows the router (vpn.js, lights) */
	status(on, txt, part, tun) {
		return E('span', { 'class': 'u-stat' }, [ E('span', { 'class': `u-dot${on ? part ? ' info' : ' ok' : ''}`, 'data-tun': tun || null }), ' ', txt || (on ? _('Enabled') : _('Disabled')) ]);
	},

	/*
	 * Editor page: back link, title, form and the action bar.
	 * o: { back, title, form, creating, setup, applyLabel, save() -> promise (stages UCI), remove() }
	 * o.untilDirty: a new form shows no action until something is entered
 * o.noLater: no Save for Later (the rest of the page saves at once)
 * o.applied(): called once the router has applied it (or put it back); the page is not reloaded
 * o.precheck(values): false stops Save/Apply quietly (it showed its own prompt)
	 */
	editor(o) {
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
		const fail = (e) => { dom.content(msg, [].concat(e?.message || String(e))); msg.className = 'u-ebar-msg u-bad'; };
		let saving = false;
		let creating = !!o.creating;
		const isPending = () => creating || o.form.dirty();
		/* The bar stays empty while an existing form is untouched and offers
		   Cancel and Apply Changes once it differs. A new form offers its
		   primary action at once (o.untilDirty: once edited) and Save for
		   Later in the setup flows or once something was entered. */
		const syncActions = () => {
			const dirty = o.form.dirty();
			o.form.node.inert = saving;
			for (const button of [ cancel, headerBack, remove ]) {
				if (button)
					button.disabled = saving;
			}
			for (const [ b, on ] of [ [ cancel, dirty && !creating ], [ save, creating && !o.noLater && (!!o.setup || dirty) ], [ apply, creating && !o.untilDirty || dirty ] ]) {
				const focused = document.activeElement === b;
				b.hidden = !on;
				b.disabled = saving;
				if (b.hidden && focused)
					headerBack?.focus();
			}
			bar.hidden = cancel.hidden && save.hidden && apply.hidden && !msg.firstChild;
		};
		const stage = async (operation) => {
		if (saving)
			return;

			saving = true;
			syncActions();
			try {
				await operation();
			}
			catch (e) {
				fail(e);
			}
			finally {
				saving = false;
				syncActions();
			}
		};
		const refreshChanges = async (leaving) => {
			try {
				await ui.changes.init();
				return true;
			}
		catch {
				const notice = _('Changes were staged. Reload this page to refresh Unsaved Changes before applying.');
				if (leaving)
					ui.addNotification(null, E('p', {}, [ notice ]), 'warning');
				else
					fail(new Error(notice));
				return false;
			}
		};
		const submit = (applyNow) => {
			if (saving || !isPending())
				return;
			if (!o.form.validate()) {
				fail(new Error(_('Check the highlighted fields.')));
				return;
			}

			const values = o.form.values();
			if (o.precheck && !o.precheck(values))
				return;
			const hideBar = (on) => document.documentElement.classList.toggle('u-applying', on);
			return stage(async () => {
				/* applied at once: nothing to ask in the top bar meanwhile (quietApply
				   takes over, and takes it back when LuCI has to ask something) */
				let going = false;
				hideBar(applyNow);
				try {
					await o.save(values);
					await uci.save();
					const leave = o.saved || (creating ? o.back : null);
					creating = false;
					o.form.markClean(values);
					const ready = await refreshChanges(!!leave);

					if (ready && !applyNow)
						ui.addNotification(null, E('p', {}, [ _('Saved for later. Open Unsaved Changes when you are ready to apply.') ]), 'info');
					leave?.();
					/* o.applied: a page that follows its changes itself, without a reload */
					if (ready && applyNow && o.applied)
						commit().catch(() => null).then(o.applied);
					else if (ready && applyNow) {
						going = true;
						ui.changes.apply(true);
					}
				}
				finally { if (!going) hideBar(false); }
			});
		};
		const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': o.back }, [ o.flat ? _('Reset') : _('Cancel') ]);
		const headerBack = o.flat ? null : E('button', { 'type': 'button', 'class': 'u-back', 'click': o.back, 'aria-label': _('Back') }, [ data.icon('chevron-left') ]);
		const save = E('button', { 'type': 'button', 'class': 'btn', 'click': () => submit(false) }, [ _('Save for Later') ]);
		const apply = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => submit(true) },
			[ o.applyLabel || _('Apply Changes') ]);
		const bar = E('div', { 'class': 'u-ebar' }, [ msg, cancel, save, apply ]);
		const remove = o.remove ? E('button', { 'type': 'button', 'class': 'u-link u-bad', 'click': () => {
			ui.showModal(o.removeLabel || _('Remove'), [
				E('p', {}, [ o.removeText || _('Remove this entry?') ]),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
					E('button', { 'class': 'btn cbi-button-negative important', 'click': () => {
						ui.hideModal();
						return stage(async () => {
							await o.remove();
							if (o.setup || o.ownApply) {
								await uci.save();
								await refreshChanges(true);
							}
							else
								await commit();
							o.back();
						});
					} }, [ o.removeLabel || _('Remove') ])
				])
			]);
		} }, [ o.removeLabel || _('Remove') ]) : null;

		o.form.refresh();
		o.form.node.addEventListener('cortex-form-change', syncActions);
		syncActions();

		return E('div', { 'class': o.setup ? 'u-editor u-setup-editor' : 'u-editor' }, [
			o.title ? E('div', { 'class': 'u-ehead' }, [
				headerBack || '',
				E('h2', {}, [ o.title ])
			]) : '',
			o.note ? E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), E('span', {}, [ o.note ]) ]) : '',
			o.form.node,
			remove ? E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }), remove ]) : '',
			bar
		]);
	},

	/* Network roles, shared by the overview and the editors. */
	zoneOf: (n) => uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0)[0],

	lans() {
		return uci.sections('network', 'interface').filter((s) => s['.name'] != 'loopback' &&
			!/^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|wireguard|openvpn|l2tp|pptp|6in4|6to4|6rd|dslite|map|gre|vxlan)$/.test(s.proto || '') &&
			this.zoneOf(s['.name'])?.name != 'wan');
	},

	wans() {
		const zn = L.toArray(uci.sections('firewall', 'zone').filter((z) => z.name == 'wan')[0]?.network);

		return uci.sections('network', 'interface').filter((s) => zn.indexOf(s['.name']) >= 0 && !s.cortex_onu &&
			/^(dhcp|dhcpv6|pppoe|pppoa|3g|qmi|ncm|mbim|wwan|modemmanager|static)$/.test(s.proto || ''));
	},

	/* the WANs in WAN Priority's order (Settings › Internet, neophoenix.multiwan.order:
	   the Primary first, as the dashboard numbers Internet 1, 2, 3), then the
	   rest: Ethernet WANs, USB, mobile, the repeater last. Needs the network,
	   firewall and neophoenix configs loaded */
	wanOrder() {
		const all = this.wans().filter((s) => s.proto != 'dhcpv6').map((s) => s['.name']);
		const o = L.toArray(uci.get('neophoenix', 'multiwan', 'order')).filter((n) => all.indexOf(n) >= 0);
		const rank = (n) => /^wan\d*$/.test(n) ? 0 : n == 'usb' ? 1 : n == 'mobile' ? 2 : /^trm_/.test(n) ? 4 : 3;

		return o.concat(all.filter((n) => o.indexOf(n) < 0).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)));
	},

	/*
	 * Does IPv6 work now, for the router and for each device behind it
	 * (cortex.extra ip6, seen by neophoenix-nat6 every minute)? A device works
	 * when something on the Internet answered it, not when it has an address.
	 */
	ip6Check(f, show) {
		const box = E('div', { 'class': 'u-ip6chk' }, [ E('span', { 'class': 'u-muted' }, [ _('Checking…') ]) ]);
		const line = (name, st, txt) => E('div', {}, [ E('span', { 'class': 'u-dot ' + ({ ok: 'ok', bad: 'bad' }[st] || 'off') }), ' ', E('b', {}, [ name ]), `: ${txt}` ]);

		f.text(_('IPv6 Now'), box, { show });
		L.resolveDefault(callIp6(), null).then((r) => {
			if (!r?.time) { dom.content(box, E('span', { 'class': 'u-muted' }, [ _('Not checked yet: this takes up to a minute.') ])); return; }
			const dev = r.devices || [], yes = dev.filter((d) => d.state == 'ok'), no = dev.filter((d) => d.state == 'bad');
			const via = r.via ? data.connName(r.via) + (r.phone ? ` (${r.phone})` : '') : '';
			/* an address left from another connection is no use while this one has no IPv6 */
			const off = !r.router && !r.vpn;

			dom.content(box, [
				r.vpn ? line(_('Router'), '', _('a VPN carries all traffic')) : line(_('Router'), r.router ? 'ok' : 'bad', r.router ? _('IPv6 works, through %s').format(via) : _('no IPv6 on %s').format(via || _('the Primary'))),
				...dev.map((d) => line(d.name || d.mac, d.state, { ok: _('IPv6 works'), bad: _('gets no answers over IPv6'), idle: off ? _('has an address, but the connection has no IPv6') : _('has IPv6, not used yet'), none: _('no IPv6 address') }[d.state] || '')),
				dev.length ? '' : E('div', { 'class': 'u-muted' }, [ _('No connected devices seen.') ]),
				r.router && !r.vpn && no.length && !yes.length ? E('div', { 'class': 'u-muted' }, [ r.mode == 'passthrough' ? _('The devices get no answers with Passthrough: choose DHCPv6.') : _('The router has IPv6 but the devices get no answers: try Passthrough.') ]) : ''
			]);
		});
	},

	/* the connection an IPv6 half belongs to: wan6 / wan_6 (DHCPv6 on the WAN), the repeater's trm_wwan6 */
	baseIface(n) {
		const m = /^(.+?)_?6$/.exec(n || '');

		return m && uci.get('network', m[1]) && (uci.get('network', n, 'proto') == 'dhcpv6' || /^trm_/.test(n)) ? m[1] : n;
	},

	/* a WAN's ISP ({ name, asn }) from cortex.isp status, when the lookup is on */
	ispOf(isp, n) {
		if (!isp?.enabled) return null;
		if (isp.wans?.[n]?.name) return isp.wans[n];

		return this.wanOrder().length == 1 && isp.name ? isp : null;
	},

	ispLogo: (isp) => +isp?.asn > 0 ? { asn: +isp.asn } : null,

	/* a firewall zone for Form.pick: [name, label, logo, what is in it]; the
	   wan zone's connections as WAN 1 · AT&T, WAN 2 · Verizon (by priority) */
	zoneChoice(z, isp) {
		const order = this.wanOrder();
		const nets = [ ...new Set(L.toArray(z.network).map((n) => this.baseIface(n)).filter((n) => !/^onu_/.test(n))) ]
			.sort((a, b) => ((order.indexOf(a) + 1) || 99) - ((order.indexOf(b) + 1) || 99));
		const label = data.connName(z.name);
		const first = nets.filter((n) => order.indexOf(n) >= 0)[0];
		const parts = nets.map((n) => {
			const i = order.indexOf(n);

			return i >= 0 ? [ `${_('WAN')} ${i + 1}`, this.ispOf(isp, n)?.name || (/^trm_/.test(n) ? data.connName(n) : null) ].filter(Boolean).join(' ') : data.connName(n);
		}).filter((t) => t != label);

		return [ z.name, label, first ? this.ispLogo(this.ispOf(isp, first)) : null, parts.join(', ') ];
	},

	/* "192.168.1.0/24" for a static interface */
	subnet(s) {
		const m = /^([\d.]+)\/(\d+)$/.exec(this.cidr(s) || '');

		if (!m) return null;

		const b = +m[2];

		return `${n2ip(b ? (ip2n(m[1]) & ((0xffffffff << (32 - b)) >>> 0)) >>> 0 : 0)}/${b}`;
	},

	/* uci.set/unset that only records a change when the value differs */
	put(conf, sid, opt, val) {
		const cur = uci.get(conf, sid, opt);
		const empty = val == null || val === '' || (Array.isArray(val) && !val.length);

		if (empty)
			return cur != null ? uci.unset(conf, sid, opt) : null;

		if (cur != null && L.toArray(cur).join('\n') === L.toArray(val).join('\n') && Array.isArray(cur) == Array.isArray(val))
			return null;

		if (cur != null && !Array.isArray(cur) && Array.isArray(val) && val.length == 1 && cur === val[0])
			return null;

		uci.set(conf, sid, opt, val);
	},

	/*
	 * Pings from the Internet (f: 4 or 6): answered, unless rules of our own
	 * (np_noping...) drop the echo request. They stand before all other rules,
	 * so OpenWrt's Allow-Ping and Allow-ICMPv6 stay as they are: the rest of
	 * ICMPv6 is needed for IPv6 to work. Over IPv6 the devices behind the
	 * router are covered, too: they have public addresses of their own.
	 */
	ping(f) {
		const own = f == 4 ? [ 'np_noping4' ] : [ 'np_noping6', 'np_noping6_lan' ];
		const on = (sid) => { const r = uci.get('firewall', sid); return !!r && r.enabled != '0'; };
		const std = f == 4 ? uci.sections('firewall', 'rule').find((r) => r.name == 'Allow-Ping') : null;

		return !own.some(on) && std?.enabled != '0';
	},

	setPing(f, yes) {
		if (yes == this.ping(f)) return;
		/* (switched off there by the setup wizard up to 2.10) */
		const std = f == 4 ? uci.sections('firewall', 'rule').find((r) => r.name == 'Allow-Ping') : null;
		if (yes && std) this.put('firewall', std['.name'], 'enabled', null);

		(f == 4 ? [ 'np_noping4' ] : [ 'np_noping6', 'np_noping6_lan' ]).forEach((sid) => {
			if (uci.get('firewall', sid)) uci.remove('firewall', sid);
			if (yes) return;
			const first = uci.sections('firewall', 'rule')[0];
			uci.add('firewall', 'rule', sid);
			Object.entries({ name: `Ignore-Ping-WAN-IPv${f}${/_lan$/.test(sid) ? '-Devices' : ''}`, src: 'wan', dest: /_lan$/.test(sid) ? '*' : null,
				proto: 'icmp', icmp_type: [ 'echo-request' ], family: `ipv${f}`, target: 'DROP' }).forEach(([ k, v ]) => { if (v != null) uci.set('firewall', sid, k, v); });
			if (first) uci.move('firewall', sid, first['.name'], false);
		});
	},

	/* text that follows the router: fn is asked again by the page's poll (refreshLive) */
	live(fn) {
		const el = E('span', { 'class': 'u-live' }, [ fn() ]);

		el.cxLive = fn;
		return this.ip(el);
	},

	refreshLive(root) {
		root?.querySelectorAll('.u-live').forEach((el) => {
			const t = el.cxLive?.();

			if (t != null && t !== el.textContent) {
				/* an address that came or changed fades in; other text only from
				   blank (it was still being asked for), not traffic counting up */
				const blank = el.textContent == '';
				el.textContent = t;
				if (blank && t != '-' || IPTXT.test(t)) this.appear(this.ip(el));
			}
		});
		root?.querySelectorAll('.u-vsrv-isp').forEach((el) => el.cxFlag?.());
	},

	info(text) {
		return E('div', { 'class': 'u-sinfo' }, [ data.icon('info'), E('span', {}, [ text ]) ]);
	},

	/*
	 * VPN kill switch of tunnel interface sid (option cortex_killswitch,
	 * /usr/sbin/neophoenix-killswitch): a switch for a table cell. A click
	 * stages it (Save & Apply, with rollback) and does not open the row.
	 */
	/* a country's flag ("NL"), or nothing when it is not known */
	flag(cc) {
		const c = String(cc || '').toLowerCase();
		if (!/^[a-z]{2}$/.test(c)) return '';
		const img = E('img', { 'class': 'u-vsrv-logo u-flag', 'alt': c.toUpperCase(), 'width': 16, 'height': 16, 'src': L.resource(`cortex/flags/${c}.svg`) });
		img.addEventListener('error', () => img.remove());
		return img;
	},

	/* a server's address with the flag of the country the VPN exits in (cc: a
	   function, asked again by the page's poll). Not known: no picture,
	   never an ISP's logo. One tip for flag and address:
	   the caller's (tip: a function), else the network's name */
	vpnServer(text, cc, tip) {
		const ip = (/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(text || '') || /^\[([0-9a-fA-F:]+)\](?::\d+)?$/.exec(text || '') || [])[1];
		const slot = E('span', { 'class': 'u-vsrv-isp' });
		let shown = null;
		const flag = () => {
			const c = String(cc?.() || '').toLowerCase();
			if (!/^[a-z]{2}$/.test(c) || c == shown) return;
			shown = c;
			const late = slot.isConnected;
			dom.content(slot, [ this.flag(c) ]);
			if (late) this.appear(slot);
		};
		if (text == '-' || (!ip && !cc && !tip)) return text;
		const cell = E('span', { 'class': 'u-vsrv' }, [ slot, text ]);
		let net = null;
		const follow = () => {
			const t = tip?.() || net;
			flag();
			if (t && cell.getAttribute('data-tip') != t) cell.setAttribute('data-tip', t);
		};
		slot.cxFlag = follow;
		follow();
		if (!ip) return cell;
		srvIsp(ip).then((r) => {
			if (!(+r?.asn > 0)) return;
			net = r.name ? `${r.name} · ASN ${+r.asn}` : `ASN ${+r.asn}`;
			follow();
		});
		return cell;
	},

	/* the provider of a WireGuard tunnel (proton, nord, pia), or null */
	vpnProvider(s) {
		return PRO_NAME[s?.cortex_provider] ? s.cortex_provider : null;
	},

	/* a network's name for people, the same on every page; exits: cortex.extra
	   vpn's names, the countries tunnels without a name of their own exit in */
	netLabel(n, exits) {
		/* the repeater's uplink (travelmate's trm_wwan) and the WANs */
		if (/^(trm_|wan\d*_?6?$|usb6?$|mobile$)/.test(n)) return data.connName(n);
		if (/^tailscale/.test(n)) return 'Tailscale';
		/* a VPN tunnel: the service's name; with several of one kind, its own name too */
		const s = uci.get('network', n), proto = s?.proto;
		if (VPN_NAME[proto]) {
			const pro = this.vpnProvider(s), kind = PRO_NAME[pro] || VPN_NAME[proto];
			const same = uci.sections('network', 'interface').filter((x) => x.proto == proto && this.vpnProvider(x) == pro).length;
			/* its own name or exit country whenever one is known, even for the
			   only tunnel of its kind (one OpenVPN read just "OpenVPN") */
			const where = s.cortex_label || exits?.[n];

			return same > 1 || pro ? `${kind} · ${where || n}` : where ? `${kind} · ${where}` : kind;
		}
		return n.length <= 4 ? n.toUpperCase() : n;
	},

	liveApply: liveApply,
	commit: commit,
	saveNow: saveNow,
	toast: toast,

	/* a switch in a VPN table row (Enabled, Route All, Kill Switch, Active):
	   saved at once with the router's rollback (liveApply), and the page stays
	   as it is: a ring beside the switch, then a tick and what came of it.
	   on(): its state in the settings. guard(on) may return an error text
	   (another VPN runs): the switch goes back and the text shows.
	   done(on): a promise of [ kind, text ], the result to tell */
	vpnSwitch(label, tip, on, put, guard, done) {
		const mark = E('span', { 'class': 'u-ksi', 'aria-hidden': 'true' });
		const set = (st) => { mark.className = `u-ksi${st == 'busy' ? ' u-spin' : st ? ` ${st}` : ''}`; };
		const c = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': label,
			'checked': on() ? '' : null,
			'click': (ev) => ev.stopPropagation(),
			'keydown': (ev) => ev.stopPropagation(),
			'change': async (ev) => {
				const t = ev.target, v = t.checked;
				/* one change at a time: a second one while the first is being
				   applied was left behind in Unsaved Changes */
				if (vpnApplying) {
					t.checked = !v;
					return;
				}
				vpnApplying = true;
				moveNote = moveFrom = '';
				/* the top bar's Unsaved Changes has nothing to ask meanwhile (cascade.css) */
				document.documentElement.classList.add('u-switching');
				set('busy');
				let ok = false, clean = false;
				try {
					/* nothing else waits in Unsaved Changes: what this switch
					   stages can be undone if it is not applied */
					clean = !Object.keys(await uci.changes()).length;
					const err = guard ? await Promise.resolve(guard(v)).catch((e) => e.message || String(e)) : null;
					if (err) {
						t.checked = !v;
						toast('warn', err, 9000);
						return;
					}
					put(v);
					toast('busy', _('Saving…'));
					ok = await liveApply();
					if (ok === null) return;
					/* the settings as the router has them now, in every switch of the page */
					uci.unload('network');
					await uci.load('network');
					document.querySelectorAll('.u-ks > input.u-toggle').forEach((x) => x.cxSync?.());
					document.dispatchEvent(new CustomEvent('cortex-switched'));
					if (!ok) {
						toast('warn', _('The router could not be reached after this change, so your old settings are back.'), 15000);
						return;
					}
					set('ok');
					const [ kind, text ] = done ? await done(v) : [ 'ok', _('Saved. Your changes are active.') ];
					if (kind != 'ok') set('');
					toast(kind, text, kind == 'ok' ? 5000 : 12000);
					document.dispatchEvent(new CustomEvent('cortex-switched'));
				} catch (e) {
					toast('warn', _('This was not saved: %s').format(e?.message || e), 12000);
					/* a change left staged showed as the setting after a reload,
					   while the router still ran the old one */
					if (clean && !ok) await undoStaged().catch(() => {});
					document.querySelectorAll('.u-ks > input.u-toggle').forEach((x) => x.cxSync?.());
					document.dispatchEvent(new CustomEvent('cortex-switched'));
				} finally {
					vpnApplying = false;
					document.documentElement.classList.remove('u-switching');
					if (ok) window.setTimeout(() => { if (mark.classList.contains('ok')) set(''); }, 4000);
					else set('');
				}
			} });

		c.cxSync = () => { c.checked = !!on(); };

		return E('label', { 'class': 'u-ks', 'data-tip': tip, 'click': (ev) => ev.stopPropagation() }, [ c, mark ]);
	},

	/* whether tunnel sid works now: [ kind, text ] for the notice (asked
	   through the tunnel, up to 14 seconds); all: it must carry all traffic too,
	   which can take longer (OpenVPN connects anew for it) */
	async vpnWorks(sid, all) {
		const name = this.netLabel(sid, this.vpnNames);
		const note = moveNote, from = moveFrom, end = Date.now() + (all ? 30000 : 14000);
		let r = await L.resolveDefault(callCheck(sid, true), null), main = !all;

		toast('busy', _('Saved. Checking %s…').format(name));
		while (Date.now() < end) {
			await pause(1000);
			r = await L.resolveDefault(callCheck(sid, false), r);
			if (!main) main = await L.resolveDefault(callVpnNow(), null).then((v) => v?.running?.name == sid && v.ready !== false);
			if (r?.ms != null && main) break;
		}
		if (r?.ms != null && main)
			return [ 'ok', (all ? _('All traffic goes through %s now (%d ms).') : _('%s is connected (%d ms).')).format(name, r.ms) +
				(from ? ` ${_('%s is still connected, but no longer carries all traffic.').format(from)}` : '') + note ];
		return [ 'warn', (!r?.up ? _('Saved, but %s is not connected yet.') : r.ms == null ? _('Saved, but the server of %s does not answer.') :
			from ? _('%s is still taking over.') : _('Saved, but %s does not carry all traffic yet.')).format(name) +
			(from ? ` ${_('%s no longer carries all traffic.').format(from)}` : '') + note ];
	},

	/* Route All of a tunnel on or off, staged */
	vpnRoute(sid, on) {
		this.put('network', sid, 'route_allowed_ips', on ? null : '0');
		/* a plain WireGuard tunnel: netifd reads the peer's switch */
		if (uci.get('network', sid, 'proto') == 'wireguard') uci.sections('network', `wireguard_${sid}`).forEach((p) => {
			if (L.toArray(p.allowed_ips).some((x) => x == '0.0.0.0/0' || x == '::/0'))
				this.put('network', p['.name'], 'route_allowed_ips', on ? '1' : '0');
		});
	},

	/* Route All moves from one tunnel to another: the first one stays
	   connected without it. Its Kill Switch comes along, or the devices would
	   lose that protection with the switch */
	vpnMove(from, to, fromName, toName) {
		this.vpnRoute(from, false);
		const ks = uci.get('network', from, 'cortex_killswitch') == '1' && uci.get('network', to, 'cortex_killswitch') != '1';
		if (ks) this.put('network', to, 'cortex_killswitch', '1');
		moveFrom = fromName;
		moveNote = ks ? ` ${_('The Kill Switch is turned on for %s too.').format(toName)}` : '';
	},

	/*
	 * Route All of sid goes on while run (cortex.extra vpn, running) carries
	 * all traffic: run hands it over, whatever kind of VPN the two are. A
	 * tunnel is staged off with the same save and stays connected; a Tailscale
	 * exit node is turned off first. Resolves to null, or to why not.
	 */
	async vpnTake(sid, run) {
		if (!run || run.name == sid) return null;
		const from = run.kind == 'tailscale' ? _('Tailscale Exit Node') : this.netLabel(run.name, this.vpnNames);

		if (run.kind == 'tailscale') {
			if (!(await L.resolveDefault(callVpnOff(run.kind, run.name), null))?.ok)
				return _('%s could not be turned off.').format(from);
			moveNote = ` ${_('%s is off.').format(from)}`;
			return null;
		}
		if (!uci.get('network', run.name))
			return _('Only one VPN can carry all traffic at a time, and %s does now. Turn it off first, or keep Route All off for this one.').format(from);
		this.vpnMove(run.name, sid, from, this.netLabel(sid, this.vpnNames));
		return null;
	},

	/* A Tailscale exit node goes on while the tunnel run carries all traffic:
	   run's Route All off first. Not with its Kill Switch on: an exit node has
	   none, and the devices would lose that protection unseen. */
	async vpnGive(run) {
		if (!run || run.kind == 'tailscale') return null;
		const from = this.netLabel(run.name, this.vpnNames);

		if (uci.get('network', run.name, 'cortex_killswitch') == '1')
			return _('%s carries all traffic with its Kill Switch on, which an exit node does not have. Turn its Route All off first.').format(from);
		return (await L.resolveDefault(callVpnOff(run.kind, run.name), null))?.ok ? null : _('%s could not be turned off.').format(from);
	},

	/* Enabled: the tunnel connects (network.<sid>.disabled). Another VPN
	   carries all traffic: this one connects next to it, its Route All off */
	vpnEnabled(sid, guard) {
		return this.vpnSwitch(_('Enabled'), _('Connect this tunnel'), () => uci.get('network', sid, 'disabled') != '1',
			(v) => this.put('network', sid, 'disabled', v ? null : '1'),
			guard ? async (v) => {
				if (v && uci.get('network', sid, 'route_allowed_ips') != '0' && await guard()) this.vpnRoute(sid, false);
				return null;
			} : null, (v) => v ? this.vpnWorks(sid, false) : [ 'ok', _('%s is off.').format(this.netLabel(sid, this.vpnNames)) ]);
	},

	/* Route All: all Internet traffic through it (network.<sid>.route_allowed_ips) */
	vpnRouteAll(sid, guard) {
		return this.vpnSwitch(_('Route All'), _('Send all Internet traffic of the networks behind this router through this tunnel. Only one VPN can do this at a time.'),
			() => uci.get('network', sid, 'route_allowed_ips') != '0',
			(v) => this.vpnRoute(sid, v),
			guard ? (v) => v && uci.get('network', sid, 'disabled') != '1' ? guard() : null : null, (v) => this.routeDone(sid, v));
	},

	routeDone(sid, v) {
		const name = this.netLabel(sid, this.vpnNames);
		return v ? uci.get('network', sid, 'disabled') == '1' ? [ 'ok', _('Saved. %s is off: Route All applies once it is enabled.').format(name) ] : this.vpnWorks(sid, true) :
			[ 'ok', _('%s no longer carries all traffic.').format(name) ];
	},

	killSwitch(sid) {
		return this.vpnSwitch(_('Kill Switch'), _('Block the Internet for the networks behind this router when this VPN is down, instead of using the plain connection. Names are not looked up either: open this router by its IP address meanwhile.'),
			() => uci.get('network', sid, 'cortex_killswitch') == '1', (v) => this.put('network', sid, 'cortex_killswitch', v ? '1' : null), null,
			(v) => [ 'ok', (v ? _('The Kill Switch is on for %s.') : _('The Kill Switch is off for %s.')).format(this.netLabel(sid, this.vpnNames)) ]);
	},

	/* Pending UCI changes for these configs, as a count. */
	pending(configs) {
		return quiet(callChanges(), {}).then((c) => (configs || Object.keys(c)).reduce((n, k) => n + (c[k] || []).length, 0));
	}
});
