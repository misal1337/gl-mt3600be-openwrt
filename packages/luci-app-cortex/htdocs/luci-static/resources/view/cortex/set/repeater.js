'use strict';
'require view';
'require dom';
'require rpc';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.data as data';

/*
 * Settings > Repeater: use hotel, café or friend's Wi-Fi as the Internet
 * uplink and share it with everything behind this router. Backend: rpcd
 * cortex.repeater (package cortex-repeater) on top of travelmate, which
 * also finds captive portals; the login page then opens on any client.
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.repeater', method: 'status' });
const callScan = rpc.declare({ object: 'cortex.repeater', method: 'scan', params: [ 'radio' ] });
const callAdd = rpc.declare({ object: 'cortex.repeater', method: 'add', params: [ 'radio', 'ssid', 'bssid', 'encryption', 'key', 'macaddr', 'hidden', 'bands' ] });
const callUpdate = rpc.declare({ object: 'cortex.repeater', method: 'update', params: [ 'id', 'key', 'macaddr' ] });
const callRemove = rpc.declare({ object: 'cortex.repeater', method: 'remove', params: [ 'id' ] });
const callPrefer = rpc.declare({ object: 'cortex.repeater', method: 'prefer', params: [ 'id' ] });
const callPriority = rpc.declare({ object: 'cortex.repeater', method: 'priority', params: [ 'id', 'prio' ] });
const callEnable = rpc.declare({ object: 'cortex.repeater', method: 'enable', params: [ 'on' ] });
const callRelan = rpc.declare({ object: 'cortex.repeater', method: 'relan', params: [ 'ipaddr' ] });

/* an http:// page every portal intercepts (Mozilla's, the same travelmate checks) */
const PORTAL_URL = 'http://detectportal.firefox.com/canonical.html';
const ENC = { none: _('Open'), owe: _('Enhanced Open'), psk: 'WPA', psk2: 'WPA2', 'psk-mixed': 'WPA/WPA2', sae: 'WPA3', 'sae-mixed': 'WPA2/WPA3', wep: 'WEP', enterprise: _('Enterprise') };
const MAC = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const btn = (label, fn, cls) => E('button', { 'type': 'button', 'class': `btn${cls ? ` ${cls}` : ''}`, 'click': fn }, [ label ]);
const bandName = (b) => ({ '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz' })[b] || b || '';
const BANDS = [ '2g', '5g', '6g' ];
/* "2.4 / 5 / 6 GHz" */
const bandsName = (l) => `${l.map((b) => bandName(b).replace(' GHz', '')).join(' / ')} GHz`;
/* open and secured networks may share a name: they are not the same one */
const secKind = (e) => [ 'none', 'owe', 'wep', 'enterprise' ].includes(e) ? e : 'key';
/* a saved network, whatever its section is called after a reorder */
const netKey = (u) => [ u.ssid, u.bssid || '', secKind(u.encryption) ].join('\n');
const bars = (q) => q == null ? '-' : `${q}%`;
/* link rate: 2882.3 -> "2.88 Gbps", 6 -> "6 Mbps" */
const mbps = (r) => r == null ? "-" : r >= 1000 ? `${(r / 1000).toFixed(2)} Gbps` : `${Math.round(r)} Mbps`;

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), L.resolveDefault(callStatus(), {}), set.leases() ]);
	},

	render([ , st, leases ]) {
		this.st = st || {};
		this.leases = (leases?.dhcp_leases || []).filter((l) => l.macaddr);
		this.scan = null;
		this.root = E('div', { 'class': 'u-set' });
		this.draw();
		this.poll();
		return this.root;
	},

	poll() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			if (!this.root.isConnected) return;
			L.resolveDefault(callStatus(), null).then((s) => {
				/* not under an open form or list; a closed drawer stays in the page, only hidden */
				if (s) { this.st = s; if (!cui.formDrawer?.isOpen && !(document.activeElement?.matches('select') && this.root.contains(document.activeElement))) this.draw(); }
				this.poll();
			});
		}, 5000);
	},

	act(p, ok) {
		return p.then((r) => {
			if (r && r.ok === false)
				ui.addNotification(null, E('p', {}, [ r.error || _('Failed.') ]), 'danger');
			else if (ok)
				ui.addNotification(null, E('p', {}, [ ok ]), 'info');
			return L.resolveDefault(callStatus(), this.st).then((s) => { this.st = s; this.draw(); return r; });
		});
	},

	draw() {
		dom.content(this.root, [ this.statusBox(), this.scanBox(), this.savedBox() ]);
	},

	statusBox() {
		const s = this.st, w = s.wwan || {};
		const linked = w.up && s.station?.ssid;
		let text, on = false;

		if (!s.enabled) text = _('Off');
		else if (s.portal) text = _('Connected to %s, login needed').format(s.station.ssid);
		else if (linked && s.internet) { text = _('Connected to %s').format(s.station.ssid); on = true; }
		else if (linked) text = _('Connected to %s, checking Internet').format(s.station.ssid);
		/* joined, but travelmate has not written down which network yet (it took
		   up to a minute after a first join; the page still said Searching) */
		else if (w.up && w.ipv4) text = _('Connected, checking Internet');
		else if ((s.uplinks || []).length) text = _('Searching for a saved network…');
		else text = _('No saved networks yet');

		const rows = [
			[ _('Status'), set.status(on, text) ],
			linked ? [ _('Signal'), bars(s.quality) ] : null,
			/* the Wi-Fi link to the hotel's access point (not the Internet speed) */
			linked && s.rates ? [ _('Link Rate'), E('span', { 'data-tip': _('Wi-Fi link rate to %s: download / upload. The upload rate drops when idle.').format(s.station.ssid) }, [
				`↓ ${mbps(s.rates.rx)}  ↑ ${mbps(s.rates.tx)}` ]) ] : null,
			w.ipv4 ? [ _('IP Address'), w.ipv4 ] : null,
			w.gateway ? [ _('Gateway'), w.gateway ] : null,
			s.mac ? [ _('MAC Address'), s.mac ] : null
		].filter(Boolean);

		const body = [
			E('p', { 'class': 'u-muted' }, [ _('Use hotel, café or other Wi-Fi as the Internet connection and share it with every device on this router. Which connection is used first is set under Internet, WAN Priority.') ]),
			E('table', { 'class': 'u-kv' }, E('tbody', {}, rows.map(([ k, v ]) => E('tr', {}, [ E('th', {}, [ k ]), E('td', {}, [ v ]) ]))))
		];

		if (s.portal)
			body.push(E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
				_('This network shows a login page (%s). Open it on a phone or laptop connected to this router and sign in with the room number or password you were given. Every device behind the router then uses that one login.').format(s.portal), ' ',
				E('a', { 'href': PORTAL_URL, 'target': '_blank', 'rel': 'noopener' }, [ _('Open Login Page') ]) ]) ]));

		if (s.clash) {
			const lan = (s.lan || '').split('/')[0].split('.');
			const alt = lan.length == 4 ? `${lan[0]}.${lan[1]}.${(+lan[2] + 1) % 255 || 9}.1` : '192.168.9.1';
			body.push(E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
				_('This network uses the same addresses as your LAN (%s), so the Internet cannot work. Move the LAN to %s; reconnect your device afterwards and open the new address.').format(s.lan, alt), ' ',
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.act(callRelan(alt)).then(() =>
					setTimeout(() => { location.href = `${location.protocol}//${alt}${location.pathname}`; }, 8000)) }, [ _('Move LAN to %s').format(alt) ]) ]) ]));
		}

		return set.box(_('Repeater'), 'wifi', body, [
			[ s.enabled ? _('Turn Off') : _('Turn On'), () => { this.picked = null; return this.act(callEnable(!s.enabled)); } ],
			[ _('Travelmate (LuCI)'), L.url('admin/services/travelmate') ]
		]);
	},

	/* the radios that are on, 2.4 GHz first */
	bands() {
		return (this.st.radios || []).filter((r) => !r.disabled).sort((a, b) => BANDS.indexOf(a.band) - BANDS.indexOf(b.band));
	},

	/* one row a network: on each band its strongest access point */
	networks() {
		const nets = new Map();

		for (const r of this.bands())
			for (const x of this.scan?.by[r.name] || []) {
				if (!x.ssid) continue;
				const k = `${secKind(x.encryption)} ${x.ssid}`;
				const n = nets.get(k) || { ssid: x.ssid, on: [] };
				const was = n.on.find((o) => o.radio == r.name), o = Object.assign({}, x, { radio: r.name, band: r.band });

				if (!was) n.on.push(o);
				else if ((x.signal ?? -100) > (was.signal ?? -100)) n.on[n.on.indexOf(was)] = o;
				nets.set(k, n);
			}

		return [ ...nets.values() ].map((n) => Object.assign(n, { best: n.on.reduce((a, b) => (b.signal ?? -100) > (a.signal ?? -100) ? b : a) }))
			.sort((a, b) => (b.best.signal ?? -100) - (a.best.signal ?? -100));
	},

	scanBox() {
		const scan = this.scan;
		const known = (n) => (this.st.uplinks || []).some((u) => u.ssid == n.ssid && n.on.some((o) => (u.bands || [ u ]).some((b) => b.radio == o.radio)));
		const failed = scan ? this.bands().filter((r) => scan.errors[r.name]) : [];
		const nets = this.networks();

		return set.box(_('Available Networks'), 'search', [
			E('div', { 'class': 'u-slinks' }, [ btn(this.scanning ? _('Scanning %s…').format(bandName(this.scanning)) : _('Scan'), () => this.doScan(), 'cbi-button-positive important') ]),
			...failed.map((r) => set.info(`${bandName(r.band)}: ${scan.errors[r.name]}`)),
			scan && (nets.length || !this.scanning) ? set.table([
				[ _('Network'), (n) => E('div', {}, [ n.ssid, E('span', { 'class': 'u-rp-less u-muted' }, [ _('%s, channel %s').format(bandsName(n.on.map((o) => o.band)), n.on.map((o) => o.channel ?? '-').join(' / ')) ]) ]) ],
				[ _('Signal'), (n) => `${bars(n.best.quality)}${n.best.signal ? ` (${n.best.signal} dBm)` : ''}` ],
				[ _('Band'), (n) => bandsName(n.on.map((o) => o.band)), 'u-rp-more' ],
				[ _('Channel'), (n) => n.on.map((o) => o.channel ?? '-').join(' / '), 'u-rp-more' ],
				[ _('Security'), (n) => [ ...new Set(n.on.map((o) => ENC[o.encryption] || o.encryption)) ].join(' / '), 'u-rp-more' ],
				[ '', (n) => known(n) ? set.chip(_('Saved'), 'ok') : '', 'u-rp-more' ]
			], nets, (n) => this.join(n), _('No networks found.')) : ''
		], [ [ _('Join Hidden Network'), () => this.join(null) ] ]);
	},

	/* every band, one after the other: each shows as soon as it is there, and the
	   router answers other pages in between */
	doScan() {
		if (this.scanning) return;
		const scan = this.scan = { by: {}, errors: {} };
		const next = (l) => {
			this.scanning = l[0]?.band || null;
			/* not under a list or form that is open */
			if (!cui.formDrawer?.isOpen) this.draw();
			if (!l.length) return;

			return L.resolveDefault(callScan(l[0].name), { results: [], error: _('Scan failed.') }).then((r) => {
				scan.by[l[0].name] = r.results || [];
				if (r.error) scan.errors[l[0].name] = r.error;
				return next(l.slice(1));
			});
		};

		return next(this.bands());
	},

	/* the one network that is on: the one just picked (it takes up to a minute
	   to join), else the one in use. None while the repeater is off */
	current() {
		const ups = this.st.uplinks || [], cur = this.st.station || {};

		if (!this.st.enabled) return null;
		if (this.picked && Date.now() < this.picked.until && ups.some((u) => u.id == this.picked.id)) return this.picked.id;

		const on = ups.filter((u) => u.active);

		return (on.find((u) => u.ssid == cur.ssid && u.radio == cur.radio) || on[0])?.id ?? null;
	},

	/* the saved networks as listed: by priority, else as the router has them. A
	   switch puts the chosen one first there at once: here the rows stay where
	   they are until it is connected */
	saved() {
		const last = (u) => u.prio || 9, cur = this.st.station || {}, h = this.held;
		const ups = (this.st.uplinks || []).slice();

		if (h && (!this.st.enabled || !ups.some((u) => netKey(u) == h.key) ||
			!this.busy && this.st.wwan?.up && ups.some((u) => netKey(u) == h.key && u.active && u.ssid == cur.ssid && u.radio == cur.radio)))
			this.held = null;
		if (this.held) {
			const at = (u) => { const i = this.held.order.indexOf(netKey(u)); return i < 0 ? 99 : i; };
			ups.sort((a, b) => at(a) - at(b));
		}
		return ups.sort((a, b) => last(a) - last(b));
	},

	/* on: switch to this network, the others go off. Off: the repeater stops
	   (the router would join the next saved network, or this one again) */
	pick(u, on) {
		if (this.busy) return;
		this.busy = true;
		this.held = on ? { key: netKey(u), order: this.saved().map(netKey) } : null;
		this.picked = on ? { id: u.id, until: Date.now() + 60000 } : null;
		if (on) this.st = Object.assign({}, this.st, { enabled: true });
		this.draw();

		return this.act((on ? callPrefer(u.id) : callEnable(false)).then((r) => {
			if (r?.ok === false) this.picked = this.held = null;
			/* (at the bottom: a notice on top moved the whole page down) */
			else if (on) set.toast('busy', _('Switching to %s…').format(u.ssid), 6000);
			return r;
		})).catch((e) => {
			this.picked = this.held = null;
			ui.addNotification(null, E('p', {}, [ e.message || String(e) ]), 'danger');
		}).finally(() => { this.busy = false; this.draw(); });
	},

	forget(u) {
		ui.showModal(_('Forget Network'), [
			E('p', {}, [ _('Forget %s? Its password is deleted from the router.').format(u.ssid) ]),
			this.current() == u.id ? E('p', {}, [ _('The repeater is using this network now and will disconnect from it.') ]) : '',
			E('div', { 'class': 'right' }, [
				btn(_('Cancel'), ui.hideModal), ' ',
				btn(_('Forget'), () => { ui.hideModal(); return this.act(callRemove(u.id)); }, 'cbi-button-negative important')
			])
		]);
	},

	savedBox() {
		const now = this.current(), ups = this.saved(), ranked = ups.some((u) => u.prio);
		const cur = this.st.station || {};
		const radio = (n) => bandName((this.st.radios || []).filter((r) => r.name == n)[0]?.band) || n;

		const band = (u) => !u.bands ? radio(u.radio) : u.active ? _('%s (Automatic)').format(radio(u.radio)) : _('Automatic');

		return set.box(_('Saved Networks'), 'list', [
			E('p', { 'class': 'u-muted' }, [ ranked ?
				_('The router joins the network with priority 1. When it goes down, it tries 2, then 3, and stays on the one that works until that goes down too. Networks without a number are joined only with their switch.') :
				_('The router joins the first saved network in range, top first. Give up to three of them a priority to set the order yourself.') ]),
			set.table([
				[ _('Network'), (u) => E('div', {}, [ set.status(u.ssid == cur.ssid && u.radio == cur.radio && this.st.wwan?.up, u.ssid), E('span', { 'class': 'u-rp-less u-muted' }, [ band(u) ]) ]) ],
				[ _('Band'), band, 'u-rp-more' ],
				[ _('Security'), (u) => [ ...new Set((u.bands || [ u ]).map((b) => ENC[b.encryption] || b.encryption)) ].join(' / '), 'u-rp-more' ],
				[ _('MAC Address'), (u) => u.macaddr ? _('Cloned: %s').format(u.macaddr) : _('Router'), 'u-rp-more' ],
				[ _('Priority'), (u) => E('select', { 'class': 'cbi-input-select u-rp-prio', 'aria-label': _('Priority of %s').format(u.ssid),
					'click': (ev) => ev.stopPropagation(), 'keydown': (ev) => ev.stopPropagation(),
					'change': (ev) => { const n = +ev.target.value; ev.target.blur(); return this.act(callPriority(u.id, n)); } },
					[ 0, 1, 2, 3 ].map((n) => E('option', { 'value': n, 'selected': n == (u.prio || 0) ? '' : null }, [ n ? String(n) : _('None') ]))) ],
				[ _('Connect'), (u) => E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': _('Connect to %s').format(u.ssid),
					'checked': u.id == now ? '' : null, 'disabled': this.busy ? '' : null,
					'click': (ev) => ev.stopPropagation(), 'keydown': (ev) => ev.stopPropagation(), 'change': (ev) => this.pick(u, ev.target.checked) }) ],
				[ '', (u) => E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Forget %s').format(u.ssid), 'data-tip': _('Forget'),
					'click': (ev) => { ev.stopPropagation(); this.forget(u); }, 'keydown': (ev) => ev.stopPropagation() }, [ cui.icon('trash-2') ]) ]
			], ups, (u) => this.edit(u), _('Scan and pick a network to join.'))
		]);
	},

	macField(f, val) {
		const choices = [ [ '', _('The router\'s own') ] ]
			.concat(this.leases.map((l) => [ l.macaddr.toLowerCase(), `${l.hostname || l.ipaddr} (${l.macaddr.toLowerCase()})` ]))
			.concat([ [ 'custom', _('Other…') ] ]);
		const inList = !val || choices.some(([ v ]) => v == val);

		f.select('mac', _('MAC Address'), inList ? (val || '') : 'custom', choices, {
			help: _('Hotels often allow a limited number of devices per room. Clone the MAC address of a phone or laptop that already logged in, and the whole router counts as that device.') });
		f.input('mac_custom', '', inList ? '' : val, { placeholder: '12:34:56:78:9a:bc', show: (v) => v.mac == 'custom',
			validate: (v, all) => all.mac != 'custom' || MAC.test(v) ? null : _('Enter a MAC address like 12:34:56:78:9a:bc.') });
	},

	macOf: (v) => v.mac == 'custom' ? v.mac_custom : v.mac,

	/* n: a network of the list, null: a hidden one */
	join(n) {
		const f = new set.Form();
		const on = n ? n.on.filter((o) => o.encryption != 'wep' && o.encryption != 'enterprise') : this.bands().map((r) => ({ radio: r.name, band: r.band }));

		if (!on.length)
			return ui.addNotification(null, E('p', {}, [ n ? _('%s networks are not supported.').format(ENC[n.best.encryption]) : _('Turn on a Wi-Fi network first.') ]), 'warning');

		/* 5 GHz where it is good enough, else the strongest */
		const five = on.find((o) => o.band == '5g' && (!n || (o.signal ?? -100) >= -70));
		const first = five || on.reduce((a, b) => (b.signal ?? -100) > (a.signal ?? -100) ? b : a);
		/* a network on several bands: the router chooses, and looks after it */
		const auto = (v) => !!n && on.length > 1 && v.radio == 'auto';
		const high = on.slice().sort((a, b) => BANDS.indexOf(b.band) - BANDS.indexOf(a.band));
		const at = (v) => on.find((o) => o.radio == v.radio) || first;
		/* 6 GHz has WPA3 and Enhanced Open only */
		const encOf = (v) => n ? at(v).encryption : at(v).band == '6g' ? v.encryption6 : v.encryption;
		const keyed = (v) => auto(v) ? on.some((o) => ![ 'none', 'owe' ].includes(o.encryption)) : ![ 'none', 'owe' ].includes(encOf(v));

		if (!n)
			f.input('ssid', _('Network Name'), '', { validate: (v) => v && v.length <= 32 ? null : _('Enter the network name (1-32 characters).') });
		if (on.length > 1)
			f.select('radio', _('Band'), n ? 'auto' : first.radio, (n ? [ [ 'auto', _('Automatic (%s)').format(high.map((o) => bandName(o.band).replace(' GHz', '')).join(_(', then '))) ] ] : []).concat(on.map((o) => [ o.radio, n ? _('%s, channel %s, %s dBm').format(bandName(o.band), o.channel ?? '-', o.signal ?? '-') : bandName(o.band) ])), n ? { help: _('Automatic joins the highest band with a good signal and stays on it. It changes the band only when the signal is nearly gone, and goes back once the higher band has been strong for a while.') } : {});
		if (!n) {
			f.select('encryption', _('Security'), 'psk2', [ 'psk2', 'sae-mixed', 'sae', 'psk-mixed', 'none', 'owe' ].map((e) => [ e, ENC[e] ]), { show: (v) => at(v).band != '6g' });
			f.select('encryption6', _('Security'), 'sae', [ 'sae', 'owe' ].map((e) => [ e, ENC[e] ]), { show: (v) => at(v).band == '6g' });
		}
		f.input('key', _('Password'), '', { password: true, show: keyed,
			help: _('The Wi-Fi password, not the room number: the room number goes into the login page afterwards.'),
			validate: (v, all) => !keyed(all) || /^[\x20-\x7e]{8,63}$/.test(v) || /^[0-9A-Fa-f]{64}$/.test(v) ? null : _('The password must be 8-63 characters.') });
		this.macField(f, '');
		if (n)
			f.check('lock', _('Access Point'), false, on.length > 1 ? _('Only the strongest access point of this band') : _('Only this access point (%s)').format(first.bssid), { show: (v) => !auto(v), help: _('Off: any access point with this name.') });

		cui.drawer(n ? n.ssid : _('Join Hidden Network'), (close) => E('div', {}, [ f.node,
			E('div', { 'class': 'u-slinks' }, [ btn(_('Join'), () => {
				if (!f.validate()) return;
				const v = f.values(), o = at(v);
				return this.act(callAdd(o.radio, n ? n.ssid : v.ssid, n && v.lock && !auto(v) ? o.bssid : '', encOf(v),
					v.key || '', this.macOf(v) || '', !n, auto(v) ? high.map((b) => ({ radio: b.radio, encryption: b.encryption })) : []), _('Joining… this takes up to a minute.')).then((r) => { if (r?.ok !== false) close(); });
			}, 'cbi-button-positive important') ]) ]));
		f.refresh();
	},

	edit(u) {
		const f = new set.Form();

		if (u.encryption != 'none' && u.encryption != 'owe')
			f.input('key', _('Password'), '', { password: true, placeholder: _('Unchanged'),
				validate: (v) => !v || /^[\x20-\x7e]{8,63}$/.test(v) || /^[0-9A-Fa-f]{64}$/.test(v) ? null : _('The password must be 8-63 characters.') });
		this.macField(f, u.macaddr || '');

		cui.drawer(u.ssid, (close) => E('div', {}, [ f.node,
			E('div', { 'class': 'u-slinks' }, [
				btn(_('Save'), () => {
					if (!f.validate()) return;
					const v = f.values();
					return this.act(callUpdate(u.id, v.key || '', this.macOf(v) || ''), _('Saved.')).then(() => close());
				}, 'cbi-button-positive important')
			]) ]));
		f.refresh();
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
