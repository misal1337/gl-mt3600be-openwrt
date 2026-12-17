'use strict';
'require baseclass';
'require dom';
'require rpc';
'require ui';
'require cortex.set as set';

/*
 * Settings > VPN > ZeroTier. Talks to rpcd object cortex.zerotier; the work
 * is done by neophoenix-zerotier on the router (one network, IPv4, its
 * address ranges checked against every other network here). Every action
 * runs at once (no UCI staging).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.zerotier', method: 'status' });
const callJoin = rpc.declare({ object: 'cortex.zerotier', method: 'join', params: [ 'network', 'lan' ] });
const callLeave = rpc.declare({ object: 'cortex.zerotier', method: 'leave' });
/* (one at a time: an empty value is refused by the router) */
const callEnable = rpc.declare({ object: 'cortex.zerotier', method: 'set', params: [ 'enabled' ] });
const callLan = rpc.declare({ object: 'cortex.zerotier', method: 'set', params: [ 'lan' ] });

const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;
const btn = (label, fn, cls) => E('button', { 'type': 'button', 'class': `btn${cls ? ` ${cls}` : ''}`, 'click': fn }, [ label ]);
/* what the page shows: traffic counts on, the rest decides about a redraw */
const key = (s) => JSON.stringify(Object.assign({}, s, { traffic: null }));

return baseclass.extend({
	status() {
		return L.resolveDefault(callStatus(), null);
	},

	/* joined, so that it belongs into the lists */
	joined() {
		return !!(this.s?.installed && this.s.network);
	},

	up() {
		return !!this.s?.enabled && this.s.live?.state == 'up';
	},

	/* for the light on the tab: '' (off), up or down */
	light() {
		return !this.joined() || !this.s.enabled ? '' : this.up() ? 'up' : 'down';
	},

	/* asked again by the VPN page's poll; quicker while something moves */
	tick(s) {
		const old = this.s;
		if (s) this.s = s;
		clearTimeout(this.timer);
		const st = this.s?.live?.state, moving = this.s?.enabled && (!st || [ 'starting', 'offline', 'asking', 'approve' ].indexOf(st) >= 0);
		const inRow = this.cells?.name.isConnected;
		if (moving && (inRow || this.node?.isConnected))
			this.timer = setTimeout(() => this.status().then((n) => this.tick(n)), 2000);
		if (inRow && s && key(old) != key(s)) this.drawRow();
		if (!this.node?.isConnected) return;
		if (old && s && key(old) == key(s)) {
			const t = this.node.querySelector('.u-zttr');
			if (t) dom.content(t, this.traffic());
			return;
		}
		/* not while a field is being filled in */
		if ([ ...this.node.querySelectorAll('input') ].some((e) => !e.disabled && (e === document.activeElement && e.type != 'checkbox' || (e.type == 'checkbox' ? e.checked != e.defaultChecked : e.value != e.defaultValue)))) return;
		this.draw();
	},

	render(host) {
		this.host = host;
		this.node = E('div', {});
		this.draw();
		/* (the node is in the page only after this) */
		window.setTimeout(() => this.status().then((s) => this.tick(s)), 0);
		return [ this.node ];
	},

	act(p, ok) {
		return p.then((r) => {
			if (r?.ok === false) ui.addNotification(null, E('p', {}, [ r.error || _('Failed.') ]), 'danger');
			else if (ok) ui.addNotification(null, E('p', {}, [ ok ]), 'info');
			return this.status();
		}).then((s) => {
			if (s) this.s = s;
			if (this.node?.isConnected) this.draw();
			if (this.cells?.name.isConnected) this.drawRow();
			this.tick();
			this.host?.lights?.();
		}).catch((e) => ui.addNotification(null, E('p', {}, [ e.message || String(e) ]), 'danger'));
	},

	confirm(title, text, fn) {
		ui.showModal(title, [
			E('p', {}, [ text ]),
			E('div', { 'class': 'right' }, [ btn(_('Cancel'), ui.hideModal), ' ',
				btn(title, () => { ui.hideModal(); fn(); }, 'cbi-button-negative important') ])
		]);
	},

	/* this page opened at the router's ZeroTier address */
	here() {
		return this.s?.live?.address && location.hostname == this.s.live.address;
	},

	toggle(label, on, change, warn) {
		const c = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': label, 'checked': on ? '' : null, 'change': () => {
			const want = c.checked;
			const go = () => { c.checked = want; c.disabled = true; this.act(change(want)).then(() => { c.disabled = false; }); };
			if (!want && this.here()) {
				c.checked = true;
				return this.confirm(_('Turn Off'), warn, go);
			}
			go();
		} });
		return E('label', { 'class': 'u-ks' }, [ c ]);
	},

	enabledSwitch() {
		return this.toggle(_('Enabled'), this.s.enabled, (v) => callEnable(v),
			_('This page is open over ZeroTier: turning it off cuts this connection. Open the router over its LAN or another way to turn it on again.'));
	},

	traffic() {
		const t = this.s.traffic;
		return [ t ? `↓ ${bytes(t.rx)} ↑ ${bytes(t.tx)}` : '-' ];
	},

	stateText() {
		const s = this.s, st = s.live?.state;
		return !s.enabled ? _('Turned off') : { up: null, starting: _('Starting'), asking: _('Connecting'), offline: _('Looking for ZeroTier\'s servers'), approve: _('Waiting for approval'),
			notfound: _('Network not found'), noaddress: _('No address yet'), clash: _('Not used: same addresses as another network'), error: _('ZeroTier reported an error') }[st] ?? (st == 'up' ? null : _('Starting'));
	},

	/* its row in the Summary tab's list: the cells, filled again by tick() */
	row() {
		this.cells = { name: E('span', { 'class': 'u-vname' }), ip4: E('span', {}), on: E('span', {}) };
		this.drawRow();
		window.setTimeout(() => this.tick(), 0);
		return this.cells;
	},

	drawRow() {
		const c = this.cells, t = this.stateText(), ip = this.up() && this.s.live.address || '-', was = c.ip4.textContent;
		dom.content(c.name, [ set.status(this.up(), 'ZeroTier', true), t ? E('span', { 'class': 'u-muted' }, [ t ]) : '' ]);
		dom.content(c.on, [ this.enabledSwitch() ]);
		if (was == ip) return;
		dom.content(c.ip4, [ ip ]);
		if (was && ip != '-') set.appear(c.ip4);
	},

	draw() {
		const s = this.s;
		dom.content(this.node, !s ? [ set.info(_('The router did not answer. Reload the page.')) ] :
			!s.installed ? [ set.info(_('ZeroTier is not part of this firmware.')) ] :
			!s.network ? [ this.joinBox() ] : [ this.statusBox(), this.accessBox() ]);
	},

	joinBox() {
		const f = new set.Form(), id = (v) => v.replace(/[\s-]/g, '').toLowerCase();

		f.input('network', _('Network ID'), '', { placeholder: '8056c2e21c000001',
			help: _('16 characters, shown next to your network on ZeroTier\'s website.'),
			validate: (v) => /^[0-9a-f]{16}$/.test(id(v)) ? null : _('A Network ID has 16 characters: digits and the letters a to f.') });
		f.check('lan', _('Access'), false, _('Let the devices of this network open this router and your LAN'),
			{ help: _('Anyone you approve in the network gets in. You can change this later.') });

		return set.box(_('ZeroTier'), 'waypoints', [
			E('p', { 'class': 'u-muted' }, [ _('Connects this router to your ZeroTier network, so your devices reach each other from anywhere. Internet traffic keeps its usual way.') ]),
			f.node,
			E('div', { 'class': 'u-slinks' }, [ btn(_('Join Network'), () => {
				if (!f.validate()) return;
				const v = f.values();
				return this.act(callJoin(id(v.network), !!v.lan));
			}, 'cbi-button-positive important') ])
		]);
	},

	statusBox() {
		const s = this.s, l = s.live || {}, t = this.stateText();
		const note = !s.enabled ? '' : l.state == 'approve' ? set.info(_('Approve this router on ZeroTier\'s website: open the network, find the device with the address %s under Members and authorize it. This page notices it by itself.').format(l.node || '…')) :
			l.state == 'notfound' ? set.info(_('ZeroTier does not know this network. Check the Network ID, leave this one and join again.')) :
			l.state == 'noaddress' ? set.info(_('The network gave this router no IPv4 address. Turn on IPv4 Auto-Assign for the network on ZeroTier\'s website.')) : '';

		return set.box(_('ZeroTier'), 'waypoints', [
			set.table([
				[ _('Network'), () => set.status(this.up(), `${l.name || s.network}${t ? ` (${t})` : ''}`, true) ],
				[ _('Address'), () => this.up() ? l.address : '-' ],
				[ _('Range'), () => (l.ranges || []).join(', ') || '-' ],
				[ _('Traffic'), () => E('span', { 'class': 'u-zttr' }, this.traffic()) ],
				[ _('Enabled'), () => this.enabledSwitch() ]
			], [ {} ], null, ''),
			note,
			l.public && s.enabled ? set.info(_('This network is public: everyone who knows its Network ID is in it. Make it private on ZeroTier\'s website.')) : '',
			E('p', { 'class': 'u-muted' }, [ [ l.version ? `ZeroTier ${l.version}` : '', _('Network ID %s').format(s.network), l.node ? _('this router is %s').format(l.node) : '' ].filter(Boolean).join(' · ') ])
		], [ [ _('Leave Network'), () => this.confirm(_('Leave Network'), this.here() ?
			_('This page is open over ZeroTier: leaving the network cuts this connection. Open the router over its LAN or another way afterwards.') :
			_('Disconnect this router from the network? Its ZeroTier address stays the same, so joining again needs no new approval.'), () => this.act(callLeave())) ] ]);
	},

	accessBox() {
		return set.box(_('Access'), 'shield', [
			E('div', { 'class': 'u-sinfo u-vkeep' }, [ E('span', {}, [ E('strong', {}, [ _('Let ZeroTier devices in') ]), E('br'),
				_('On: the devices of the network can open this router and the devices in your LAN. Off: only this router and your LAN can start a connection.') ]),
				this.toggle(_('Let ZeroTier devices in'), this.s.lan, (v) => callLan(v),
					_('This page is open over ZeroTier: turning this off cuts this connection. Open the router over its LAN or another way to turn it on again.')) ]),
			E('p', { 'class': 'u-muted' }, [ _('To reach LAN devices by their own addresses, the network also needs a managed route on ZeroTier\'s website: your LAN\'s range via %s. Without it, the devices reach this router only.').format(this.s.live?.address || _('this router\'s ZeroTier address')) ])
		]);
	}
});
