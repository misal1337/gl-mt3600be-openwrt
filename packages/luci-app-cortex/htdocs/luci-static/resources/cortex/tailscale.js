'use strict';
'require baseclass';
'require dom';
'require rpc';
'require ui';
'require cortex.set as set';
'require cortex.data as data';

/*
 * Settings > VPN > Tailscale. Talks to rpcd object cortex.tailscale
 * (package cortex-tailscale): the official static arm64 build is
 * downloaded from pkgs.tailscale.com into /usr/sbin, so "tailscale update"
 * works in the shell too. Every action runs at once (no UCI staging).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tailscale', method: 'status' });
const callCheck = rpc.declare({ object: 'cortex.tailscale', method: 'check' });
const callJob = rpc.declare({ object: 'cortex.tailscale', method: 'job', params: [ 'action' ] });
const callLogin = rpc.declare({ object: 'cortex.tailscale', method: 'login', params: [ 'authkey', 'hostname' ] });
const callLogout = rpc.declare({ object: 'cortex.tailscale', method: 'logout' });
const callConnect = rpc.declare({ object: 'cortex.tailscale', method: 'connect', params: [ 'up' ] });
const callSet = rpc.declare({ object: 'cortex.tailscale', method: 'set',
	params: [ 'advertise_exit_node', 'advertise_routes', 'accept_routes',
		'accept_dns', 'hostname', 'shields_up', 'ssh', 'auto_update' ] });
const callExit = rpc.declare({ object: 'cortex.tailscale', method: 'exit', params: [ 'node', 'on' ] });
const callApiKey = rpc.declare({ object: 'cortex.tailscale', method: 'api_key', params: [ 'key' ] });
const callSetIp = rpc.declare({ object: 'cortex.tailscale', method: 'set_ip', params: [ 'ipv4' ] });
const callKeep = rpc.declare({ object: 'cortex.tailscale', method: 'keep', params: [ 'on' ] });
const callViaWan = rpc.declare({ object: 'cortex.tailscale', method: 'via_wan', params: [ 'on' ] });
const callService = rpc.declare({ object: 'cortex.tailscale', method: 'service', params: [ 'enabled' ] });
const callNetcheck = rpc.declare({ object: 'cortex.tailscale', method: 'netcheck', params: [ 'fresh' ], expect: { '': {} } });

/* the router measures in the background and says busy until it is done
   (up to 45 s); null when it never is */
async function slowCall(start, again) {
	const end = Date.now() + 45000;
	let r = await start();

	while (r?.busy && Date.now() < end) {
		await new Promise((ok) => setTimeout(ok, 1000));
		r = await again();
	}
	return r?.busy ? null : r;
}
const callBoard = rpc.declare({ object: 'system', method: 'board' });
/* the default Tailscale name: the router's hostname in lower case (beryl7,
   berylax), read once */
let tsDefault = '';
L.resolveDefault(callBoard(), {}).then((b) => { tsDefault = String(b?.hostname || '').toLowerCase(); });

const v4 = (ips) => (ips || []).filter((a) => a.indexOf(':') < 0)[0] || '';
const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;
const btn = (label, fn, cls) => E('button', { 'type': 'button', 'class': `btn${cls ? ` ${cls}` : ''}`, 'click': fn }, [ label ]);

return baseclass.extend({
	/* host: the page (draw() re-renders it); returns the tab's nodes */
	render(host) {
		this.host = host;
		this.row = null;
		this.root = this.page = this.page || E('div', {}, [ E('div', { 'class': 'u-sempty' }, [ _('Loading…') ]) ]);
		this.refresh();
		return [ this.root ];
	},

	/* the last status of this session (with the kept pages: gone at sign-out
	   and after changes), shown until the router answered */
	recall() {
		try { this.s ??= JSON.parse(sessionStorage.getItem('cxs:tailscale') || 'null') || undefined; } catch (e) {}
	},

	/* its row in the Info tab's list: the cells, filled by drawRow() */
	renderRow(host) {
		/* (blank until the router answered) */
		const cell = (cls) => E('span', { 'class': cls || null }, []);

		this.host = host;
		this.row = { ip4: cell(), ip6: cell(), on: cell(), all: cell() };
		this.root = cell('u-vname');
		dom.content(this.root, [ set.status(false, 'Tailscale') ]);
		this.rowShown = false;
		if (this.s?.backend) {
			this.drawRow();
			this.drawn = true;
		}
		this.refresh();
		return Object.assign({ name: this.root }, this.row);
	},

	drawRow() {
		const s = this.s, b = s.backend || {}, p = s.prefs || {}, r = this.row, ips = b.self?.ips || [];
		const up = s.running && b.state == 'Running', on = !!(p.exit_node_id || p.exit_node_ip);
		const [ pick, all ] = this.exitControls(up);

		dom.content(this.root, [ set.status(up, 'Tailscale', !on), up ? this.exitFlag(this.exitNow) : '', up ? pick : '',
			s.running && b.state == 'NeedsLogin' ? E('span', { 'class': 'u-muted' }, [ _('Not bound to an account') ]) : '' ]);
		dom.content(r.ip4, [ up && v4(ips) || '-' ]);
		dom.content(r.ip6, [ up && ips.filter((a) => a.indexOf(':') >= 0)[0] || '-' ]);
		dom.content(r.on, [ s.installed ? this.enabledSwitch() : '-' ]);
		dom.content(r.all, [ all || '-' ]);
		if (!this.rowShown) {
			this.rowShown = true;
			if (this.root.isConnected) [ ...[ ...this.root.children ].slice(1), r.ip4, r.ip6, r.on, r.all ].forEach((x) => set.appear(x));
		}
		/* (in its own row: the table may not be in the page yet) */
		this.root.closest('tr')?.querySelector('.u-vtest')?.cxShow?.();
	},

	/* the picked exit node's address, while it can be reached (the Test button) */
	exitAddr() {
		return this.exitNow?.online && v4(this.exitNow.ips) || null;
	},

	stop() {
		clearTimeout(this.timer);
		this.timer = null;
	},

	refresh() {
		this.stop();
		return L.resolveDefault(callStatus(), {}).then((s) => {
			const prev = this.s?.backend?.state;
			this.s = s || {};
			if (this.row && s?.backend) try { sessionStorage.setItem('cxs:tailscale', JSON.stringify(s)); } catch (e) {}
			/* a redraw replaces every field: skip it while one is being edited
			 * (focused, or typed into; not a switch just used, which is disabled
			 * while it applies), unless the state itself moved on */
			const editing = this.drawn && prev == s?.backend?.state && [ ...this.root.querySelectorAll('input, select, textarea') ].some((e) => !e.disabled && (
				e === document.activeElement || (e.type == 'checkbox' ? e.checked != e.defaultChecked : e.tagName == 'SELECT' ? false : e.value != e.defaultValue)));
			if ((this.root.isConnected || !this.drawn) && !editing)
				this.draw();
			/* poll while something moves: an install, a login, starting up */
			const busy = s?.job?.state == 'running' || (s?.running && s?.backend?.state != 'Running');
			if (this.root.isConnected || !this.drawn)
				this.timer = setTimeout(() => this.refresh(), busy ? 2000 : 10000);
		});
	},

	/* run an action, show its error, then refresh */
	act(p, ok) {
		return p.then((r) => {
			if (r && r.ok === false)
				ui.addNotification(null, E('p', {}, [ r.error || _('Failed.') ]), 'danger');
			else if (ok)
				ui.addNotification(null, E('p', {}, [ ok ]), 'info');
			return this.refresh();
		}).catch((e) => ui.addNotification(null, E('p', {}, [ e.message || String(e) ]), 'danger'));
	},

	draw() {
		this.drawn = true;
		if (this.row) return this.drawRow();
		const s = this.s;
		const nodes = [];

		if (s.job?.state == 'running')
			nodes.push(this.jobBox());
		else if (!s.installed)
			nodes.push(this.installBox());
		else {
			nodes.push(this.statusBox());
			const st = s.backend?.state;
			if (s.running && (st == 'NeedsLogin' || st == 'NoState' || st == 'NeedsMachineAuth'))
				nodes.push(this.bindBox());
			if (s.running && s.prefs && (st == 'Running' || st == 'Stopped')) {
				if (st == 'Running') nodes.push(this.netBox());
				nodes.push(this.settingsBox());
				nodes.push(this.ipBox());
				if (this.s.keep_state) nodes.push(this.keepBox());
				nodes.push(this.devicesBox());
			}
		}
		if (s.job?.state == 'failed')
			nodes.unshift(set.info(_('The last Tailscale job failed: %s').format(s.job.message || '?')));

		dom.content(this.root, nodes);
	},

	jobBox() {
		const j = this.s.job;
		return set.box(_('Tailscale'), 'download', [
			E('p', {}, [ E('span', { 'class': 'spinning' }, [ _('Working on Tailscale…') ]) ]),
			E('p', { 'class': 'u-muted' }, [ j.message || '' ])
		]);
	},

	installBox() {
		return set.box(_('Tailscale'), 'waypoints', [
			E('p', {}, [ _('Tailscale connects this router to your tailnet: reach your LAN from anywhere, use another device as an exit node, or offer this router as one.') ]),
			E('p', { 'class': 'u-muted' }, [ _('Installs the latest official arm64 build from pkgs.tailscale.com (about 35 MB on flash). It is kept over firmware upgrades and can be updated here or with "tailscale update" in the shell.') ]),
			E('div', { 'class': 'u-slinks' }, [ btn(_('Install Tailscale'), () => this.act(callJob('install')), 'cbi-button-positive important') ])
		]);
	},

	statusBox() {
		const s = this.s, b = s.backend || {}, self = b.self || {};
		const up = s.running && b.state == 'Running';
		/* the same table as AmneziaWG and WireGuard: Name (with the state),
		   Address, Tailnet, Traffic */
		const state = !s.running ? (s.enabled ? _('Not running') : _('Turned off')) :
			{ Running: null, Stopped: _('Disconnected'), NeedsLogin: _('Not bound to an account'),
				NeedsMachineAuth: _('Waiting for approval in the admin console'), Starting: _('Starting') }[b.state] ?? b.state;
		const [ pick, all ] = this.exitControls(up);
		const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;
		const table = set.table([
			[ _('Name'), () => set.status(up, state ? `${self.name || this.s.prefs?.hostname || tsDefault || '-'} (${state})` : self.name || '-', !(s.prefs?.exit_node_id || s.prefs?.exit_node_ip)) ],
			[ _('Address'), () => (self.ips || []).join(', ') || '-' ],
			[ _('Tailnet'), () => b.tailnet || '-' ],
			[ _('Traffic'), () => s.traffic ? `↓ ${bytes(s.traffic.rx)} ↑ ${bytes(s.traffic.tx)}` : '-' ],
			/* one switch, as AmneziaWG and WireGuard have, for the old Turn Off and Disconnect */
			[ _('Enabled'), () => this.enabledSwitch() ]
		], [ {} ], null, '');
		/* received files go onto a USB drive only (the flash is too small) */
		const taildrop = !s.taildrop ? '' : s.taildrop.drive ?
			set.info(_('Taildrop: files sent to this router are stored in %s%s.').format(s.taildrop.folder,
				s.taildrop.files ? ` (${_('%d files').format(s.taildrop.files)})` : '')) :
			set.info(_('Taildrop is off, files sent to this router are refused: its own storage is too small. To receive files, plug in a USB drive with FAT32, NTFS or ext4; they are stored in its Taildrop folder. Your other devices list this router as a target either way.'));
		const version = E('p', { 'class': 'u-muted' }, [ `Tailscale ${s.version || '-'}`, s.latest && s.version && s.latest != s.version.split('-')[0] ?
			E('span', {}, [ ' · ', set.chip(_('%s available').format(s.latest), 'warn'), ' ',
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.act(callJob('install'), _('Updating Tailscale…')) }, [ _('Update') ]) ]) : '' ]);
		const health = (b.health || []).map((h) => set.info(h));

		const links = [
			s.running && (b.state == 'Running' || b.state == 'Stopped') ? [ _('Unbind'), () => this.confirm(_('Unbind'),
				_('Log this router out of the tailnet? It disappears from your devices until it is bound again.'), () => this.act(callLogout())) ] : null,
			[ _('Check for Update'), () => this.act(slowCall(callCheck, callCheck)) ],
			[ _('Remove'), () => this.confirm(_('Remove Tailscale'),
				_('Remove the Tailscale programs? The login state in /etc/tailscale is kept, so installing again binds the router back to the same tailnet.'),
				() => this.act(callJob('remove'))) ]
		];

		return set.box(_('Tailscale'), 'waypoints', [
			E('p', { 'class': 'u-muted' }, [ _('Connects this router to your tailnet: reach your LAN from anywhere, use another device as an exit node, or offer this router as one.') ]),
			table, up ? E('div', { 'class': 'u-tsexit' }, [ E('span', {}, [ _('Exit Node') ]), this.exitFlag(this.exitNow), pick, all ? E('span', {}, [ _('Route All') ]) : '', all ]) : '', ...health, taildrop, version
		], links);
	},

	/*
	 * Bind, two ways: a login link (made by itself as soon as this box
	 * shows: "Log in with Tailscale" opens it, and approving it on
	 * tailscale.com binds the router), or an auth key.
	 */
	bindBox() {
		const b = this.s.backend || {};
		const url = b.auth_url;
		const name = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'value': this.s.prefs?.hostname || tsDefault, 'placeholder': tsDefault, 'aria-label': _('Device Name') });
		const key = E('input', { 'type': 'password', 'class': 'cbi-input-password', 'placeholder': 'tskey-auth-…', 'autocomplete': 'off', 'aria-label': _('Auth Key') });
		const host = () => /^[A-Za-z0-9-]{1,63}$/.test(name.value.trim()) ? name.value.trim() : '';

		/* the link is asked for once per page view; "New Link" asks again */
		if (!url && !this.linkAsked) {
			this.linkAsked = true;
			callLogin('', host()).then(() => setTimeout(() => this.refresh(), 1500));
		}

		const open = () => {
			if (url) { window.open(url, '_blank', 'noopener'); return; }
			/* no link yet: open the tab now (a popup must come from the click)
			 * and point it at the link once tailscaled has one */
			const w = window.open('about:blank', '_blank');
			const wait = (n) => L.resolveDefault(callStatus(), {}).then((s) => {
				const u = s?.backend?.auth_url;
				if (u && w) { w.location.href = u; this.refresh(); }
				else if (n > 0) setTimeout(() => wait(n - 1), 1500);
				else if (w) w.close();
			});
			callLogin('', host()).then(() => wait(20));
		};

		return set.box(_('Bind to Tailscale Account'), 'key-round', [
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Device Name') ]), E('div', {}, [ name,
				E('div', { 'class': 'u-fhelp' }, [ _('How the router appears in your tailnet.') ]) ]) ]),
			E('h4', { 'class': 'u-ts-opt' }, [ _('Log in with Tailscale') ]),
			E('p', { 'class': 'u-muted' }, [ _('Opens the Tailscale login page: sign in and approve the router. This page notices it by itself.') ]),
			E('div', { 'class': 'u-slinks' }, [
				btn(_('Log in with Tailscale'), open, 'cbi-button-positive important'),
				url ? E('a', { 'href': url, 'target': '_blank', 'rel': 'noopener noreferrer', 'class': 'u-ts-url' }, [ url ]) :
					E('span', { 'class': 'u-muted spinning' }, [ _('Getting a login link…') ]),
				url ? btn(_('New Link'), () => { this.linkAsked = true; return this.act(callLogin('', host())); }) : ''
			]),
			E('h4', { 'class': 'u-ts-opt' }, [ _('Or use an auth key') ]),
			E('p', { 'class': 'u-muted' }, [ _('Make one under Settings › Keys in the Tailscale admin console. The router binds without a login page.') ]),
			E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Auth Key') ]), E('div', {}, [ key ]) ]),
			E('div', { 'class': 'u-slinks' }, [ btn(_('Bind with Key'), () => {
				const k = key.value.trim();
				if (!/^tskey-[A-Za-z0-9-]+$/.test(k))
					return ui.addNotification(null, E('p', {}, [ _('An auth key starts with tskey-auth-.') ]), 'danger');
				return this.act(callLogin(k, host()), _('Binding… the router joins the tailnet in a few seconds.'));
			}) ])
		]);
	},

	settingsBox() {
		const p = this.s.prefs;
		const f = new set.Form();

		f.check('advertise_exit_node', _('Offer as Exit Node'), p.advertise_exit_node, _('Let tailnet devices use this router as their exit node'),
			{ help: _('Approve it once in the Tailscale admin console.') });
		f.input('advertise_routes', _('Share Subnets'), (p.advertise_routes || []).join(', '), { placeholder: '192.168.8.0/24',
			help: _('LAN subnets tailnet devices may reach through this router (subnet router). Approve them in the admin console.'),
			validate: (v) => !v || v.split(/[\s,]+/).filter(Boolean).every((x) => /^[0-9a-fA-F.:]+\/\d{1,3}$/.test(x)) ? null : _('Enter subnets like 192.168.8.0/24.') });
		f.check('accept_routes', _('Use Shared Subnets'), p.accept_routes, _('Reach subnets other routers share'));
		f.check('accept_dns', _('Tailscale DNS'), p.accept_dns, _('Use MagicDNS on the router'),
			{ help: _('Off by default on routers: the router keeps its own DNS for the LAN.') });
		f.input('hostname', _('Device Name'), p.hostname, { validate: (v) => !v || /^[A-Za-z0-9-]{1,63}$/.test(v) ? null : _('Use letters, digits and hyphens.') });
		f.check('ssh', _('Tailscale SSH'), p.ssh, _('Allow SSH to this router over Tailscale'));
		f.check('shields_up', _('Shields Up'), p.shields_up, _('Block incoming connections from the tailnet'));
		f.check('auto_update', _('Auto-Update'), p.auto_update, _('Let Tailscale update itself'));
		/* NeoPhoenix: Tailscale's own packets stay on the WAN while a VPN carries all traffic */
		if (this.s.via_wan != null)
			f.check('via_wan', _('Always via the WAN'), this.s.via_wan, _('Keep Tailscale on the Internet connection while a VPN carries all traffic'),
				{ help: _('You can still reach the router over Tailscale when the VPN server stops answering (also with the Kill Switch), and direct connections work. Tailscale and your tailnet devices then see your real address, not the VPN\'s; the traffic of the devices behind the router still goes through the VPN.') });

		const apply = () => {
			if (!f.validate()) return;
			const v = f.values();
			const both = Promise.all([ callSet(v.advertise_exit_node,
				v.advertise_routes.split(/[\s,]+/).filter(Boolean), v.accept_routes, v.accept_dns, v.hostname,
				v.shields_up, v.ssh, v.auto_update),
				this.s.via_wan != null && !!v.via_wan != !!this.s.via_wan ? callViaWan(!!v.via_wan) : null ]).then(([ r ]) => r);

			return this.act(both, _('Tailscale settings applied.'));
		};

		return set.box(_('Settings'), 'settings', [ f.node,
			E('div', { 'class': 'u-slinks' }, [ btn(_('Apply Changes'), apply, 'cbi-button-positive important') ]) ], null, 'ts-settings');
	},

	ipBox() {
		const self = this.s.backend?.self || {};
		const f = new set.Form();

		f.input('ip', _('Tailscale IPv4'), v4(self.ips), { placeholder: '100.64.0.1',
			help: _('Give this router another address in your tailnet (100.64.0.0 – 100.127.255.255). Uses the Tailscale API.'),
			validate: (v) => {
				const n = set.ip2n(v);
				return n != null && (n >>> 22) == (set.ip2n('100.64.0.0') >>> 22) ? null : _('Enter an address from 100.64.0.0 to 100.127.255.255.');
			} });
		f.input('key', _('API Access Token'), '', { password: true,
			placeholder: this.s.api_key ? _('Saved (enter a new one to replace it)') : 'tskey-api-…',
			help: _('Create one under Settings > Keys in the Tailscale admin console. Stored on the router only and sent only to api.tailscale.com.') });

		/* the result next to the button: a notification would open at the top
		 * of the page, out of sight of this box */
		const msg = E('div', { 'class': 'u-fhelp', 'role': 'status', 'style': 'margin-top:8px' });
		const say = (text, bad) => {
			msg.style.color = bad ? 'var(--u-red)' : '';
			dom.content(msg, [ text ]);
		};
		const go = btn(_('Change IP'), async () => {
			if (!f.validate()) return;
			const v = f.values();

			if (!v.key && !this.s.api_key)
				return say(_('Enter an API access token first (it starts with tskey-api-), or use Change in Admin Console.'), true);
			if (v.ip == v4(self.ips))
				return say(_('That is already the address of this router.'));
			go.disabled = true;
			say(_('Changing…'));
			try {
				if (v.key) {
					const k = await callApiKey(v.key.trim());
					if (k?.ok === false) return say(k.error, true);
				}
				const r = await callSetIp(v.ip);
				if (r?.ok === false) return say(r.error, true);
				say(_('Address changed to %s. Devices may need a minute to see it; reconnect to the new address if this page was opened over Tailscale.').format(v.ip));
				window.setTimeout(() => this.refresh(), 4000);
			} catch (e) {
				say(e.message || String(e), true);
			} finally {
				go.disabled = false;
			}
		}, 'cbi-button-positive important');

		return set.box(_('Change IP Address'), 'pencil', [ f.node,
			E('div', { 'class': 'u-slinks' }, [
				go,
				this.s.api_key ? btn(_('Forget Token'), () => this.act(callApiKey(''))) : '',
				E('a', { 'class': 'btn', 'href': `https://login.tailscale.com/admin/machines/${v4(self.ips) || ''}`, 'target': '_blank', 'rel': 'noopener noreferrer' }, [ _('Change in Admin Console') ])
			]), msg ], null, 'ts-ip');
	},

	/* keep the login through factory resets and flashes without settings */
	keepBox() {
		const k = this.s.keep_state || {};
		const msg = E('div', { 'class': 'u-fhelp', 'role': 'status', 'style': 'margin-top:8px' }, [
			this.s.keep && k.saved ? (k.time ? _('Saved %s.').format(new Date(k.time * 1000).toLocaleString()) : _('Saved.')) :
			this.s.keep ? _('Not saved yet: it is saved within a few minutes.') : _('Off.')
		]);
		const f = new set.Form();

		f.check('keep', _('Keep Login'), !!this.s.keep, _('Keep the Tailscale login through factory resets and firmware flashes'), {
			help: _('A copy of this router\'s Tailscale login is kept in a small flash area that a factory reset or a flash does not erase. Afterwards the router reinstalls Tailscale once online and returns as the same device, with the same name and Tailscale IP. While this is on, a factory reset does not remove the router from your tailnet: before you sell or give it away, turn this off, or remove the router in the Tailscale admin console. The GL.iNet recovery page (U-Boot) may erase it.') });

		return set.box(_('Factory Reset'), 'refresh-cw', [ f.node,
			E('div', { 'class': 'u-slinks' }, [
				btn(_('Save'), async (ev) => {
					const on = !!f.values().keep;
					ev.target.disabled = true;
					dom.content(msg, [ on ? _('Saving…') : _('Erasing…') ]);
					try {
						const r = await callKeep(on);
						if (r?.ok === false) { msg.style.color = 'var(--u-red)'; return dom.content(msg, [ r.error ]); }
						/* the flash write runs in the background (up to about a
						   minute): ask until it is done */
						if (r?.pending) {
							dom.content(msg, [ on ? _('Saving… (writing to flash, up to a minute)') : _('Erasing…') ]);
							let job = 'running';
							for (let i = 0; i < 60 && job == 'running'; i++) {
								await new Promise((ok) => window.setTimeout(ok, 3000));
								job = (await L.resolveDefault(callStatus(), {}))?.keep_job || 'running';
							}
							if (job != 'ok') {
								msg.style.color = 'var(--u-red)';
								return dom.content(msg, [ job == 'failed' ? (on ? _('Saving the login failed (see the system log).') : _('Erasing the saved login failed.')) :
									_('Still writing after 3 minutes; check the system log.') ]);
							}
							dom.content(msg, [ on ? _('Saved.') : _('Erased.') ]);
						}
						this.refresh();
					} catch (e) {
						msg.style.color = 'var(--u-red)';
						dom.content(msg, [ e.message || String(e) ]);
					} finally { ev.target.disabled = false; }
				}, 'cbi-button-positive important') ]), msg ], null, 'ts-keep');
	},

	/*
	 * Network check (tailscale netcheck, about 5 s): the home relay, the
	 * two nearest other relays, UDP and the router's public addresses.
	 * The router keeps the last result 10 minutes, so the tab shows it at
	 * once; Check Again always measures afresh.
	 */
	netcheck(fresh) {
		if (this.ncBusy) return;
		this.ncBusy = true;
		this.ncRedraw?.();
		slowCall(() => callNetcheck(!!fresh), () => callNetcheck(false)).catch(() => null).then((r) => {
			r ??= { error: _('No answer from the router.') };
			this.nc = r;
			this.ncTime = r?.time ? r.time * 1000 : Date.now();
		}).finally(() => {
			this.ncBusy = false;
			this.ncRedraw?.();
		});
	},

	netBox() {
		const body = E('div', {});
		const yes = (on, txt) => set.status(on, txt || (on ? _('Yes') : _('No')));
		const kv = (k, v, tip) => E('div', { 'class': 'u-kv' }, [ E('span', { 'data-tip': tip || null }, [ k ]), E('span', {}, [ v ]) ]);
		const msF = (n) => n == null ? '-' : `${Math.round(n)} ms`;

		this.ncRedraw = () => {
			const n = this.nc;

			if (!n) {
				dom.content(body, [ E('div', { 'class': 'u-sempty' }, [ E('span', { 'class': 'spinning' }, [ _('Checking the connection… (about 5 seconds)') ]) ]) ]);
				return;
			}
			if (n.error) {
				dom.content(body, [ set.info(_('The network check failed: %s').format(n.error)) ]);
				return;
			}

			const near = (n.relays || []).filter((r) => r.code != n.home?.code).slice(0, 2);

			dom.content(body, [ E('div', { 'class': 'u-ts-nc' }, [
				kv(_('Home Relay'), n.home ? `${n.home.name} (${n.home.code}) · ${msF(n.home.ms)}` : '-',
					_('The relay (DERP server) this router is connected to, used when no direct connection is possible.')),
				near.length ? kv(_('Nearest Other Relays'), E('span', { 'class': 'u-ts-ep' }, near.map((r) => E('span', {}, [ `${r.name} (${r.code}) · ${msF(r.ms)}` ]))),
					_('The next fastest relays from this router.')) : '',
				kv(_('UDP'), yes(n.udp), _('Direct connections need UDP.')),
				kv(_('IPv4'), yes(n.ipv4, n.ipv4 ? (n.public_v4 || _('Yes')) : _('No'))),
				kv(_('IPv6'), yes(n.ipv6, n.ipv6 ? (n.public_v6 || _('Yes')) : _('No'))),
				n.captive ? kv(_('Captive Portal'), yes(false, _('Detected: log in to the network first'))) : ''
			]), E('p', { 'class': 'u-muted' }, [ _('Checked at %s.').format(new Date(this.ncTime).toLocaleTimeString()) ]) ]);

		};

		this.ncRedraw();
		if (!this.nc && !this.ncBusy) this.netcheck();

		return set.box(_('Network Check'), 'activity', [ body ], [
			[ this.ncBusy ? _('Checking…') : _('Check Again'), () => { this.nc = null; this.netcheck(true); } ]
		], 'ts-netcheck');
	},

	devicesBox() {
		const peers = this.s.backend?.peers || [];

		return set.box(_('Tailnet Devices'), 'users', [
			set.table([
				[ _('Name'), (x) => E('span', { 'data-tip': x.host && x.host != x.name ? _('Device name: %s').format(x.host) : null }, [ set.status(x.online, x.name) ]) ],
				[ _('Tailscale IP'), (x) => v4(x.ips) ],
				[ _('OS'), (x) => x.os || '-' ],
				[ _('Connection'), (x) => !x.online ? '-' : x.direct ? _('Direct') : x.relay ? _('Relay (%s)').format(x.relay) : '-' ],
				[ _('Traffic'), (x) => `↓ ${bytes(x.rx)} ↑ ${bytes(x.tx)}` ],
				[ _('Exit Node'), (x) => E('span', { 'class': 'u-vsrv' }, [ this.exitFlag(x), x.exit_node ? set.chip(_('In use'), 'ok') : x.exit_node_option ? _('Available') : '-' ]) ]
			], peers, null, _('No other devices in the tailnet.'))
		], null, 'ts-devices');
	},

	/*
	 * The exit node (a dropdown) and its Route All switch, as the other VPNs
	 * have: on sends all traffic through the node picked; only one VPN can do
	 * that at a time. Applied at once; the choice is kept while off.
	 */
	/* where an exit node is: its own word (Mullvad), else as found when it was used */
	exitFlag(x) { return x?.exit_node_option ? set.flag(x.country || this.host?.where?.[`exit:${x.id}`]) : ''; },

	exitControls(up) {
		this.exitNow = null;
		const s = this.s, p = s.prefs || {}, exits = (s.backend?.peers || []).filter((x) => x.exit_node_option);
		if (!up || !exits.length)
			return [ E('span', { 'class': 'u-muted u-ts-none' }, [ _('None offered in your tailnet') ]), '' ];

		const isOn = (x) => !!(x?.exit_node_id || x?.exit_node_ip);
		let on = isOn(p);
		const cur = exits.filter((x) => on ? x.id == p.exit_node_id || x.ips.indexOf(p.exit_node_ip) >= 0 : x.id == s.exit_node)[0] || (!on && exits.length == 1 ? exits[0] : null);
		this.exitNow = cur;
		const run = (node, v) => {
			sel.disabled = sw.disabled = true;
			/* another VPN carries all traffic: it hands it over */
			return Promise.resolve(v && !on ? this.host?.vpnBusy?.('tailscale', 'exit-node') : null).then((busy) => busy ? set.vpnGive(this.host?.vpn?.running) : null).then((err) => this.act(err ? Promise.resolve({ ok: false, error: err }) : callExit(node, v)))
				/* not redrawn (something else on the page is being edited): usable again */
				.then(() => { sw.checked = sw.defaultChecked = on = isOn(this.s?.prefs); sel.disabled = sw.disabled = false; })
				/* the lights and the line above follow (the guard has run by then) */
				.then(() => window.setTimeout(() => this.root.isConnected && Promise.resolve(this.host?.vpnBusy?.('tailscale', 'exit-node')).then(() => this.host?.draw?.()), 2500));
		};
		const sel = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Exit Node'),
			'change': () => run(sel.value, on) }, [
			cur ? '' : E('option', { 'value': '', 'selected': '', 'disabled': '' }, [ _('Select a server') ]),
			...exits.map((x) => E('option', { 'value': x.id, 'selected': x == cur ? '' : null, 'disabled': x.online || x == cur ? null : '' }, [ `${x.name}${x.online ? '' : ` (${_('offline')})`}` ])) ]);
		const sw = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': _('Route All'),
			'checked': on ? '' : null, 'disabled': on || cur ? null : '', 'change': () => run(sel.value, sw.checked) });

		return [ sel, E('label', { 'class': 'u-ks', 'data-tip': on || cur ? _('Send all Internet traffic of this router and the networks behind it through this exit node. Only one VPN can do this at a time.') : _('Select a server first') }, [ sw ]) ];
	},

	/*
	 * Enabled: Tailscale on (the service runs at boot and is connected) or
	 * off (the service stopped and not started at boot; the login is kept,
	 * so switching it on again reconnects without binding). Applied at once,
	 * no Save & Apply. Off while this page is opened over Tailscale asks
	 * first: the page goes away with it.
	 */
	enabledSwitch() {
		const s = this.s, b = s.backend || {};
		const on = !!(s.enabled && s.running && b.state != 'Stopped');
		const viaTs = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(location.hostname) || /\.ts\.net$/.test(location.hostname);
		const c = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'aria-label': _('Enabled'),
			'checked': on ? '' : null, 'data-tip': _('Connect this router to the tailnet'),
			'change': (ev) => {
				const v = ev.target.checked;
				const go = () => {
					c.disabled = true;
					/* on: start the service if it is off, then connect if it was disconnected */
					const p = v ? (s.enabled && s.running ? Promise.resolve({}) : callService(true)).then((r) => r?.ok === false || b.state != 'Stopped' ? r : callConnect(true))
						: callService(false);
					return this.act(p).finally(() => { c.disabled = false; });
				};
				if (!v && viaTs) {
					c.checked = true;
					return this.confirm(_('Turn Off'), _('This page is open over Tailscale: turning it off cuts this connection. Open the router over its LAN or another way to turn it on again.'), () => { c.checked = false; go(); });
				}
				go();
			} });

		return E('label', { 'class': 'u-ks' }, [ c ]);
	},

	confirm(title, text, fn) {
		ui.showModal(title, [
			E('p', {}, [ text ]),
			E('div', { 'class': 'right' }, [
				btn(_('Cancel'), ui.hideModal), ' ',
				btn(title, () => { ui.hideModal(); fn(); }, 'cbi-button-negative important')
			])
		]);
	}
});
