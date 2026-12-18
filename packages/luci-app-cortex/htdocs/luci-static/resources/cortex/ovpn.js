'use strict';
'require baseclass';
'require dom';
'require rpc';
'require uci';
'require ui';
'require cortex.set as set';
'require cortex.ui as cui';
'require cortex.data as data';

/*
 * Settings > VPN > OpenVPN: client tunnels (the router dials a server) from
 * an .ovpn configuration, as providers and company servers hand them out.
 * The file is checked and kept on the router (rpcd cortex.ovpn,
 * /etc/openvpn/<name>.ovpn: directives that start programs or write files
 * are dropped, the device is named after the interface); the interface
 * (proto openvpn, its username and password), its firewall zone and the LAN
 * forwarding are staged as UCI, so Apply Changes and its rollback cover them.
 * Route All, Kill Switch, failover, the measured MTU and the one-VPN rule
 * work as for WireGuard (neophoenix-ovpn answers for the tunnel).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.ovpn', method: 'status' });
const callParse = rpc.declare({ object: 'cortex.ovpn', method: 'parse', params: [ 'text' ] });
const callSave = rpc.declare({ object: 'cortex.ovpn', method: 'save', params: [ 'name', 'text' ] });

const tunnels = () => uci.sections('network', 'interface').filter((s) => s.proto == 'openvpn');
const zoneOf = (n) => uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0)[0];
/* its own name, else the country it exits in (cortex.extra vpn's names, as
   on every other page), else the interface */
const label = (s) => s.cortex_label || set.vpnNames?.[s['.name']] || s['.name'];
const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;
const transport = (p) => /^tcp/.test(p || '') ? 'TCP' : p ? 'UDP' : '-';

return baseclass.extend({
	render(host) {
		this.host = host;
		this.root = E('div', {}, [ E('div', { 'class': 'u-sempty' }, [ _('Loading…') ]) ]);
		L.resolveDefault(callStatus(), {}).then((s) => { this.st = s || {}; this.draw(); });
		return [ this.root ];
	},

	/* every 5 seconds while the tab is open (vpn.js) */
	tick() {
		return L.resolveDefault(callStatus(), null).then((s) => { if (s) { this.st = s; set.refreshLive(this.root); } });
	},

	draw() {
		const st = this.st || {}, live = st.tunnels || {};
		const rows = tunnels();
		const now = (s) => this.st?.tunnels?.[s['.name']];
		const on = (s) => s.disabled != '1' && !!live[s['.name']];

		/* "OpenVPN 2.7.10 aarch64-openwrt-linux-gnu [SSL (OpenSSL)]…": the heading says OpenVPN 2.7 */
		const ver = (/OpenVPN (\d+\.\d+)/.exec(st.version || '') || [])[1];
		dom.content(this.root, [ set.box(ver ? `OpenVPN ${ver}` : _('OpenVPN'), 'lock', [
			E('p', { 'class': 'u-muted' }, [ _('For VPN providers and company servers that offer OpenVPN. Import the .ovpn configuration from your provider. Where a provider also offers WireGuard (Proton VPN, NordVPN), WireGuard is faster.') ]),
			!st.installed ? set.info(_('OpenVPN is not installed in this firmware.')) : '',
			set.table([
				[ _('Name'), (s) => E('span', { 'data-tip': _('Interface: %s').format(s['.name']) }, [ set.status(on(s), label(s), s.route_allowed_ips == '0', s['.name']) ]) ],
				[ _('Server'), (s) => set.vpnServer(live[s['.name']]?.server || '-', () => this.host?.where?.[s['.name']]) ],
				[ _('Transport'), (s) => transport(live[s['.name']]?.proto) ],
				[ _('Connected'), (s) => set.live(() => { const t = now(s)?.up;
					return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Not connected'); }) ],
				[ _('Traffic'), (s) => set.live(() => now(s) ? `↓ ${bytes(now(s).rx)} ↑ ${bytes(now(s).tx)}` : '-') ],
				[ _('Enabled'), (s) => set.vpnEnabled(s['.name'], () => this.host?.vpnBusy?.('openvpn', s['.name'])) ],
				[ _('Route All'), (s) => set.vpnRouteAll(s['.name'], () => this.switchTo(s)) ],
				[ _('Kill Switch'), (s) => set.killSwitch(s['.name']) ],
				[ '', (s) => E('span', { 'class': 'u-acts-row' }, [
					E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Edit %s').format(label(s)),
						'data-tip': _('Edit'), 'click': () => this.edit(s) }, [ data.icon('pencil') ]),
					E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Remove %s').format(label(s)),
						'data-tip': _('Remove'), 'click': () => this.remove(s) }, [ data.icon('trash-2') ]) ]) ]
			], rows, null, _('No OpenVPN tunnels yet.')),
			/* the version alone (the build's [SSL] [EPOLL]… list says nothing to
			   people), and whether Kernel Acceleration can work (DCO in that list) */
			st.version ? E('p', { 'class': 'u-muted' }, [ [ (/OpenVPN [0-9.]+/.exec(st.version) || [ st.version ])[0],
				/\[DCO\]/.test(st.version) ? _('Kernel Acceleration available') : null ].filter(Boolean).join(' · ') ]) : ''
		], st.installed ? [ [ _('Import'), () => this.edit(null) ] ] : null) ]);
	},

	/* Another OpenVPN tunnel carrying all traffic: Route All moves to this one,
	   the other stays connected. Any other VPN running: refused. */
	async switchTo(s) {
		const sid = s['.name'];
		const busy = await this.host?.vpnBusy?.('openvpn', sid);
		const r = this.host?.vpn?.running;

		if (!busy || r?.kind != 'openvpn' || !uci.get('network', r.name)) return busy;
		set.vpnMove(r.name, sid, label(uci.get('network', r.name)), label(s));
		return null;
	},

	unstage(name) {
		uci.remove('network', name);
		const z = zoneOf(name);
		if (z) {
			uci.sections('firewall', 'forwarding').filter((x) => x.dest == z.name || x.src == z.name)
				.forEach((x) => uci.remove('firewall', x['.name']));
			uci.remove('firewall', z['.name']);
		}
	},

	remove(s) {
		const name = s['.name'], what = label(s);

		ui.showModal(_('Remove %s').format(what), [
			E('p', {}, [ _('Remove this OpenVPN tunnel (%s)? Save & Apply removes it from the router.').format(what) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': async () => {
					ui.hideModal();
					this.unstage(name);
					await uci.save();
					ui.changes.init();
					this.draw();
				} }, [ _('Remove') ])
			])
		]);
	},

	freeName() {
		for (let i = 0; ; i++)
			if (!uci.get('network', `ovpn${i}`)) return `ovpn${i}`;
	},

	edit(s) {
		const name = s?.['.name'];
		const f = new set.Form();
		const file = E('input', { 'type': 'file', 'accept': '.ovpn,.conf,.txt', 'style': 'display:none', 'change': (ev) => {
			const fl = ev.target.files[0];
			if (fl) fl.text().then((t) => {
				f.rows.filter((r) => r.key == 'conf')[0].set(t.trim());
				dom.content(picked, [ fl.name ]);
				f.changed();
			});
		} });

		f.input('label', _('Name'), s?.cortex_label || '', { placeholder: _('The server\'s country'),
			help: _('Empty: the country the tunnel exits in, once it has connected.') });

		const ta = E('textarea', { 'class': 'cbi-input-textarea', 'rows': 6, 'spellcheck': 'false', 'style': 'width:100%;font-family:monospace',
			'placeholder': s ? _('Unchanged. Paste a new configuration to replace it.') : 'client\ndev tun\nproto udp\nremote … 1194\n<ca>\n…\n</ca>',
			'input': () => f.changed() });
		const picked = E('span', { 'class': 'u-muted', 'style': 'margin-left:10px' });
		f.add({ key: 'conf', ctl: E('div', {}, [ E('div', { 'style': 'margin-bottom:8px' }, [
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => file.click() }, [ _('Import from File') ]), picked, file ]), ta ]),
			get: () => ta.value.trim(), set: (v) => { ta.value = v ?? ''; },
			help: _('The .ovpn file from your provider, or paste its text. Certificates and keys must be inside the file (<ca>…</ca>), as providers ship them.') }, _('Configuration'));

		f.input('username', _('Username'), s?.username || '', { autocomplete: 'off',
			help: _('If the server asks for one: the OpenVPN username from your provider\'s account page (Proton VPN and NordVPN have separate OpenVPN credentials, not your account login; Private Internet Access uses the account login).') });
		f.input('password', _('Password'), '', { password: true,
			placeholder: s?.password ? _('Unchanged') : '', help: _('Kept on this router, readable only by its administrators.') });
		f.check('dco', _('Kernel Acceleration'), s?.dco == '1', _('Run the tunnel inside the kernel'), { toggle: true,
			help: _('Faster: the encryption runs in the kernel, as with WireGuard, instead of in the OpenVPN program. Needs an AES-GCM or ChaCha20 cipher (most providers); with other ciphers the tunnel runs the normal way. Off by default while it is new.') });

		const done = (close) => () => { close(); this.refresh(); };
		const title = s ? label(s) : _('Import OpenVPN Tunnel');

		cui.drawer(title, (close) => set.editor({
			title,
			creating: !s,
			applyLabel: s ? null : _('Apply'),
			form: f,
			/* nothing to import: a plain prompt, not a form error */
			precheck: s ? null : (v) => {
				if (v.conf) return true;
				ui.showModal(_('No configuration file'), [
					E('p', {}, [ _('Select a configuration file first.') ]),
					E('div', { 'class': 'right' }, [
						E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
						E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => { ui.hideModal(); file.click(); } }, [ _('Import from File') ])
					])
				]);
				return false;
			},
			back: done(close),
			saved: done(close),
			save: async (v) => {
				const sid = name || this.freeName();
				const busy = !s ? await this.host?.vpnBusy?.('openvpn', sid) : null;
				let p = null;

				if (v.conf) {
					p = await callParse(v.conf);
					if (!p?.ok) throw new Error(p?.error || _('The configuration could not be read.'));
					if (p.auth && !(v.username || s?.username))
						throw new Error(_('This server asks for a username and password: enter them below.'));
					const r = await callSave(sid, v.conf);
					if (!r?.ok) throw new Error(r?.error || _('The configuration could not be stored.'));

					if (!s) {
						uci.add('network', 'interface', sid);
						uci.set('network', sid, 'proto', 'openvpn');
						uci.set('network', sid, 'config', `/etc/openvpn/${sid}.ovpn`);
						/* all traffic when Route All is on (the switch: route_allowed_ips) */
						uci.set('network', sid, 'cortex_route_all', '1');
						/* own zone: masquerade towards the tunnel, nothing in */
						const z = uci.add('firewall', 'zone');
						[ [ 'name', sid ], [ 'input', 'REJECT' ], [ 'output', 'ACCEPT' ], [ 'forward', 'REJECT' ], [ 'masq', '1' ], [ 'mtu_fix', '1' ] ]
							.forEach(([ k, val ]) => uci.set('firewall', z, k, val));
						uci.set('firewall', z, 'network', [ sid ]);
						const fw = uci.add('firewall', 'forwarding');
						uci.set('firewall', fw, 'src', 'lan');
						uci.set('firewall', fw, 'dest', sid);
						/* carrying all traffic when the configuration asks for it and no other VPN does */
						set.put('network', sid, 'route_allowed_ips', p.all && !busy ? null : '0');
						if (busy)
							ui.addNotification(null, E('p', {}, [ _('Imported with Route All off: %s').format(busy) ]), 'info');
					}
					if (p.dropped?.length)
						ui.addNotification(null, E('p', {}, [ _('Left out of the configuration, as the router handles them itself or they would run programs on it: %s').format(p.dropped.join(', ')) ]), 'info');
				}
				else if (!s)
					throw new Error(_('Paste or load a configuration.'));

				set.put('network', sid, 'cortex_label', (v.label || '').trim() || null);
				set.put('network', sid, 'username', (v.username || '').trim() || null);
				set.put('network', sid, 'dco', v.dco ? '1' : null);
				if (v.password) set.put('network', sid, 'password', v.password);
				else if (!(v.username || '').trim()) set.put('network', sid, 'password', null);
			},
			remove: s ? async () => this.unstage(name) : null,
			removeLabel: _('Remove Tunnel'),
			removeText: _('Remove this OpenVPN tunnel?')
		}));
	},

	refresh() {
		return Promise.all([ uci.load([ 'network', 'firewall' ]), L.resolveDefault(callStatus(), {}) ]).then(([ , s ]) => { this.st = s || {}; this.draw(); });
	}
});
