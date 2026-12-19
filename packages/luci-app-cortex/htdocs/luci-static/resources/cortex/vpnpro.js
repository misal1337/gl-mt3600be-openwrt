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
 * Settings > VPN > Proton VPN, NordVPN and PIA VPN: client tunnels to a VPN
 * provider, one row per server (country), each a plain WireGuard interface
 * (proto wireguard, cortex_provider proton|nord|pia) with one peer carrying all
 * traffic, its own firewall zone (masquerade, nothing in) and the LAN
 * forwarding, staged as UCI so Apply Changes and its rollback cover them.
 * Enabled, Route All and Kill Switch are the switches every VPN tab has;
 * one VPN at a time (neophoenix-vpnguard) as for the others.
 *  - Proton VPN: WireGuard configuration files from the Proton account
 *    (Downloads > WireGuard configuration), one per server; several can be
 *    imported at once.
 *  - NordVPN: an access token from the Nord Account gives the NordLynx key
 *    once (rpcd cortex.vpnpro asks NordVPN's API; the token is not kept);
 *    a country is then a click: the recommended server there is looked up
 *    again whenever the row is refreshed.
 *  - Private Internet Access: the account signs in once, then a region is a
 *    click: the router makes a key and registers it at a server there. PIA
 *    drops keys that are not used: neophoenix-pia makes a new one then.
 *    Configuration files can be imported as well.
 *  - Mullvad VPN and any other provider: their configuration files, imported
 *    on the WireGuard tab (importFiles), where the tunnels are listed too.
 * Licensed to the public under the Apache License 2.0.
 */

const callNordKey = rpc.declare({ object: 'cortex.vpnpro', method: 'nord_key', params: [ 'token' ] });
const callNordCountries = rpc.declare({ object: 'cortex.vpnpro', method: 'nord_countries' });
const callNordServer = rpc.declare({ object: 'cortex.vpnpro', method: 'nord_server', params: [ 'country' ] });
const callPiaStatus = rpc.declare({ object: 'cortex.vpnpro', method: 'pia_status' });
const callPiaRegions = rpc.declare({ object: 'cortex.vpnpro', method: 'pia_regions' });
const callPiaSignin = rpc.declare({ object: 'cortex.vpnpro', method: 'pia_signin', params: [ 'username', 'password', 'keep' ] });
const callPiaConnect = rpc.declare({ object: 'cortex.vpnpro', method: 'pia_connect', params: [ 'region' ] });
const callPiaSignout = rpc.declare({ object: 'cortex.vpnpro', method: 'pia_signout' });

const KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const NORD_DNS = [ '103.86.96.100', '103.86.99.100' ];

const PRO = {
	proton: { name: 'Proton VPN', prefix: 'proton' },
	nord: { name: 'NordVPN', prefix: 'nord' },
	pia: { name: 'PIA VPN', prefix: 'pia' },
	/* imported on the WireGuard tab (cortex_provider mullvad, or file: any other) */
	mullvad: { name: 'Mullvad VPN', prefix: 'mullvad' },
	file: { name: 'WireGuard', prefix: 'wgc' }
};
const FILES = [ 'mullvad', 'file' ];

const zoneOf = (n) => uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0)[0];
/* of each provider, all connected at the same time, one of them with Route All */
const MAX = 5;
const peerOf = (n) => uci.sections('network', `wireguard_${n}`)[0];
const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;
/* the country in a server's name, before the router has looked it up: Proton
   NL-FREE#1, US-CA#12, CH-US#1 (Secure Core: out in the second one); Nord us1234.nordvpn.com */
const serverCc = (kind, n) => {
	const m = kind == 'proton' ? /^([A-Z]{2})(?:-([A-Z]{2})(?=#))?/.exec(n || '') : /^([a-z]{2})(?:-([a-z]{2}))?\d/.exec(n || '');
	const c = (m?.[2] && (kind != 'proton' || /^(CH|IS|SE)$/.test(m[1])) ? m[2] : m?.[1] || '').toUpperCase();

	return c == 'UK' ? 'GB' : c;
};
const country = (cc) => { try { return new Intl.DisplayNames([ L.env.lang || 'en', 'en' ], { type: 'region' }).of(cc.toUpperCase()); } catch (e) { return cc; } };

/* wg-quick text -> { key, addresses, dns, mtu, peer: { key, psk, ips, host, port }, server } */
function parseConf(text) {
	const r = { addresses: [], dns: [], peer: { ips: [] } };
	let sec = '';

	for (let line of String(text).split(/\r?\n/)) {
		line = line.trim();
		const sect = /^\[(\w+)\]$/.exec(line);
		if (sect) { sec = sect[1].toLowerCase(); continue; }
		/* Proton names the server in a comment under [Peer]: "# NL#14", "# CH-NL#1", "# NL-FREE#123" */
		const cm = /^#\s*([A-Z]{2}(?:-[A-Z]{2})?(?:-FREE)?#\d+)\s*$/.exec(line);
		if (cm && sec == 'peer') { r.server = cm[1]; continue; }
		const kv = /^([A-Za-z]+)\s*=\s*(.*)$/.exec(line);
		if (!kv || line[0] == '#') continue;
		const k = kv[1].toLowerCase(), v = kv[2].trim();
		const list = () => v.split(',').map((x) => x.trim()).filter(Boolean);

		if (sec == 'interface') {
			if (/^(jc|jmin|jmax|[sh][1-4]|i[1-5])$/.test(k)) throw new Error(_('This is an AmneziaWG configuration: import it on the AmneziaWG tab.'));
			if (k == 'privatekey') r.key = v;
			else if (k == 'address') r.addresses.push(...list());
			else if (k == 'dns') r.dns.push(...list());
			else if (k == 'mtu') r.mtu = v;
		}
		else if (sec == 'peer') {
			if (k == 'publickey') r.peer.key = v;
			else if (k == 'presharedkey') r.peer.psk = v;
			else if (k == 'allowedips') r.peer.ips.push(...list().map((x) => x == '::0/0' ? '::/0' : x));	/* (as Mullvad writes it) */
			else if (k == 'endpoint') {
				const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(v);
				if (m) { r.peer.host = m[1]; r.peer.port = m[2]; }
			}
		}
	}

	if (!KEY.test(r.key || '')) throw new Error(_('The configuration has no valid PrivateKey.'));
	if (!KEY.test(r.peer.key || '')) throw new Error(_('The configuration has no valid PublicKey.'));
	if (!r.peer.host) throw new Error(_('The configuration has no Endpoint.'));
	if (!r.addresses.length) throw new Error(_('The configuration has no Address.'));
	if (!r.peer.ips.length) r.peer.ips = [ '0.0.0.0/0', '::/0' ];

	return r;
}

/* Mullvad's files: named after the server (se-got-wg-001.conf), its DNS server
   and the addresses it gives are its own */
const mullvadOf = (file) => /(?:^|[^a-z])([a-z]{2})-([a-z]{3})(?:-(?:wg-)?\d{3})?(?:[ _(-].*)?(?:\.conf)?$/i.exec(file || '');
const isMullvad = (c, file) => c.addresses.some((a) => /^fc00:bbbb:bbbb:bb01:/i.test(a)) || /(^|[^a-z])[a-z]{2}-[a-z]{3}-wg-\d{3}/i.test(file || '') ||
	(c.dns.indexOf('10.64.0.1') >= 0 && c.addresses.some((a) => /^10\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)));

/* the country of a Proton server: "NL#14" -> Netherlands, "CH-NL#1" (Secure Core) -> Netherlands via Switzerland,
   "NL-FREE#1" -> Netherlands */
function protonLabel(server, file) {
	const m = /^([A-Z]{2})(?:-([A-Z]{2})(?![A-Z]))?/.exec(server || '') ||
		/(?:^|[-_ ])([A-Z]{2})(?:-([A-Z]{2}))?(?:-FREE)?[-_#]\d+(?:\.conf)?$/i.exec(file || '');
	if (!m) return '';
	/* Secure Core enters in Switzerland, Iceland or Sweden; "US-CA#12" is a state */
	const core = m[2] && /^(CH|IS|SE)$/i.test(m[1]);
	const exit = core ? m[2] : m[1];
	return core ? _('%s via %s').format(country(exit), country(m[1])) : country(exit);
}

return baseclass.extend({
	/* host: the VPN page (live WireGuard state, vpnBusy); kind: proton | nord | pia */
	render(host, kind) {
		this.host = host;
		this.kind = kind;
		this.root = E('div', {});
		this.draw();
		return [ this.root ];
	},

	/* the country a server's name gives, before the router has looked it up */
	cc: (s) => s.cortex_provider == 'file' ? '' : s.cortex_provider == 'mullvad' ? (/^([a-z]{2})-/.exec(s.cortex_server || '')?.[1] || '').toUpperCase() : s.cortex_provider == 'pia' ? s.cortex_pia_cc || '' : serverCc(s.cortex_provider, s.cortex_server),

	tunnels() {
		return uci.sections('network', 'interface').filter((s) => s.proto == 'wireguard' && (this.kind == 'file' ? FILES.indexOf(s.cortex_provider) >= 0 : s.cortex_provider == this.kind));
	},

	/* the WireGuard tab (the VPN page's own): Import, and one row's Remove */
	importFiles(host) { this.host = host; this.kind = 'file'; this.importConf(); },
	removeFile(host, s) { this.host = host; this.kind = 'file'; this.remove(s); },
	imported: (s) => FILES.indexOf(s.cortex_provider) >= 0,

	draw() {
		if (this.kind == 'file') return this.host.draw();
		const p = PRO[this.kind], rows = this.tunnels();
		const live = this.host.live || {};
		/* (asked again by the page's poll: set.live) */
		const lp = (s) => (this.host.live?.[s['.name']]?.peers || [])[0];
		const kind = this.kind, full = rows.length >= MAX;
		const about = {
			proton: _('Proton VPN through WireGuard. Import the WireGuard configuration files from your Proton account, one for each server or country you want: up to %d. All of them can be connected at the same time, and one of them can have Route All.'),
			nord: _('NordVPN through NordLynx (WireGuard). Sign in once with an access token from your Nord Account, then add the countries you want: up to %d. All of them can be connected at the same time, and one of them can have Route All.'),
			pia: _('Private Internet Access through WireGuard. Sign in with your PIA account, then add the regions you want: up to %d. All of them can be connected at the same time, and one of them can have Route All.')
		};
		const none = { proton: _('No Proton VPN servers yet. Import a configuration file to add one.'), nord: _('No NordVPN countries yet.'), pia: _('No Private Internet Access regions yet.') };
		const adds = {
			proton: [ [ _('Import'), () => this.importConf() ] ],
			nord: [ [ _('Add Country'), () => this.addNord() ] ],
			pia: [ [ _('Add Region'), () => this.addPia() ], [ _('Import'), () => this.importConf() ] ]
		};

		dom.content(this.root, [ set.box(p.name, 'shield', [
			E('p', { 'class': 'u-muted' }, [ about[kind].format(MAX) ]),
			set.table([
				[ kind == 'pia' ? _('Region') : _('Country'), (s) => E('span', { 'data-tip': _('Interface: %s').format(s['.name']) }, [
					set.status(s.disabled != '1' && !!live[s['.name']], s.cortex_label || s['.name'], s.route_allowed_ips == '0', s['.name']) ]) ],
				[ _('Server'), (s) => { const pe = peerOf(s['.name']) || {};
					const ep = lp(s)?.endpoint && lp(s).endpoint != '(none)' ? lp(s).endpoint : pe.endpoint_host ? `${pe.endpoint_host}:${pe.endpoint_port || 51820}` : '-';
					return set.vpnServer(ep, () => this.host?.where?.[s['.name']] || this.cc(s), () => s.cortex_server); } ],
				[ _('Last Handshake'), (s) => set.live(() => { const t = +(lp(s)?.latest_handshake || 0);
					return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Never'); }) ],
				[ _('Traffic'), (s) => set.live(() => lp(s) ? `↓ ${bytes(+lp(s).transfer_rx || 0)} ↑ ${bytes(+lp(s).transfer_tx || 0)}` : '-') ],
				[ _('Enabled'), (s) => set.vpnEnabled(s['.name'], () => this.host?.vpnBusy?.('wireguard', s['.name'])) ],
				[ _('Route All'), (s) => this.routeAll(s) ],
				[ _('Kill Switch'), (s) => set.killSwitch(s['.name']) ],
				[ '', (s) => E('span', { 'style': 'display:inline-flex;gap:2px;white-space:nowrap' }, [
					kind == 'nord' || s.cortex_pia_region ? E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('New server for %s').format(s.cortex_label || s['.name']),
						'data-tip': kind == 'pia' ? _('Get a new key at another server of this region') : _('Pick the least busy server in this country again'),
						'click': (ev) => { ev.stopPropagation(); kind == 'pia' ? this.renewPia(s) : this.renew(s); } }, [ data.icon('refresh-cw') ]) : '',
					E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Remove %s').format(s.cortex_label || s['.name']),
						'data-tip': _('Remove'), 'click': (ev) => { ev.stopPropagation(); this.remove(s); } }, [ data.icon('trash-2') ]) ]) ]
			], rows, null, none[kind]),
			kind == 'pia' ? this.piaAccount() : '',
			full ? set.info(_('%d of %d tunnels are in use: remove one to import another.').format(rows.length, MAX)) : '',
		], full ? null : adds[kind]) ]);
	},

	/* Route All on a WireGuard tunnel: the interface flag (vpnguard, kill switch) and the peer's routes */
	routeAll(s) {
		const sid = s['.name'];
		return set.vpnSwitch(_('Route All'), _('Send all Internet traffic of the networks behind this router through this tunnel. Only one VPN can do this at a time.'),
			() => uci.get('network', sid, 'route_allowed_ips') != '0',
			(v) => {
				set.put('network', sid, 'route_allowed_ips', v ? null : '0');
				const pe = peerOf(sid);
				if (pe) set.put('network', pe['.name'], 'route_allowed_ips', v ? '1' : '0');
			},
			(v) => v && uci.get('network', sid, 'disabled') != '1' ? this.switchTo(s) : null, (v) => set.routeDone(sid, v));
	},

	/* Route All on while another VPN carries all traffic: it moves to this one */
	async switchTo(s) {
		await this.host?.vpnBusy?.('wireguard', s['.name']);
		return set.vpnTake(s['.name'], this.host?.vpn?.running);
	},

	freeName(kind) {
		const p = PRO[kind].prefix;
		for (let i = 0; ; i++)
			if (!uci.get('network', `${p}${i}`)) return `${p}${i}`;
	},

	/* a new tunnel: interface, its peer, zone and LAN forwarding (staged);
	   carrying all traffic unless another VPN already does */
	async create(c, label, server, extra, next) {
		const kind = c.kind || this.kind, sid = this.freeName(kind);
		const busy = next || await this.host?.vpnBusy?.('wireguard', sid);

		uci.add('network', 'interface', sid);
		uci.set('network', sid, 'proto', 'wireguard');
		uci.set('network', sid, 'private_key', c.key);
		uci.set('network', sid, 'addresses', c.addresses);
		/* the provider's DNS answers inside the tunnel only: used while Route All
		   is on (neophoenix-vpnguard), never as one of the connections' servers */
		if (c.dns.length) uci.set('network', sid, 'cortex_dns', c.dns);
		/* the file's MTU is a ceiling: neophoenix-vpnmtu fits the tunnel to the
		   connection below it (a set mtu would never be measured) */
		if (c.mtu) uci.set('network', sid, 'cortex_mtu_max', String(c.mtu));
		uci.set('network', sid, 'cortex_provider', kind);
		uci.set('network', sid, 'cortex_label', label || sid);
		if (server) uci.set('network', sid, 'cortex_server', server);
		Object.entries(extra || {}).forEach(([ k, v ]) => uci.set('network', sid, k, v));
		if (busy) uci.set('network', sid, 'route_allowed_ips', '0');

		const pe = uci.add('network', `wireguard_${sid}`);
		uci.set('network', pe, 'description', label || sid);
		uci.set('network', pe, 'public_key', c.peer.key);
		if (c.peer.psk) uci.set('network', pe, 'preshared_key', c.peer.psk);
		uci.set('network', pe, 'allowed_ips', c.peer.ips);
		uci.set('network', pe, 'endpoint_host', c.peer.host);
		uci.set('network', pe, 'endpoint_port', c.peer.port || '51820');
		uci.set('network', pe, 'persistent_keepalive', '25');
		uci.set('network', pe, 'route_allowed_ips', busy ? '0' : '1');

		const z = uci.add('firewall', 'zone');
		[ [ 'name', sid ], [ 'input', 'REJECT' ], [ 'output', 'ACCEPT' ], [ 'forward', 'REJECT' ], [ 'masq', '1' ], [ 'mtu_fix', '1' ] ]
			.forEach(([ k, v ]) => uci.set('firewall', z, k, v));
		uci.set('firewall', z, 'network', [ sid ]);
		const fw = uci.add('firewall', 'forwarding');
		uci.set('firewall', fw, 'src', 'lan');
		uci.set('firewall', fw, 'dest', sid);

		return { sid, busy };
	},

	drop(sid) {
		uci.sections('network', `wireguard_${sid}`).forEach((p) => uci.remove('network', p['.name']));
		uci.remove('network', sid);
		const z = zoneOf(sid);
		if (z) {
			uci.sections('firewall', 'forwarding').filter((x) => x.dest == z.name || x.src == z.name)
				.forEach((x) => uci.remove('firewall', x['.name']));
			uci.remove('firewall', z['.name']);
		}
	},

	remove(s) {
		const sid = s['.name'], what = s.cortex_label || sid;

		ui.showModal(_('Remove %s').format(what), [
			E('p', {}, [ _('Remove this %s server (%s)? Save & Apply removes it from the router.').format(PRO[s.cortex_provider]?.name || PRO[this.kind].name, what) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': async () => {
					ui.hideModal();
					this.drop(sid);
					await uci.save();
					ui.changes.init();
					this.draw();
				} }, [ _('Remove') ])
			])
		]);
	},

	saved: async function(note) {
		await uci.save();
		ui.changes.init();
		if (note) ui.addNotification(null, E('p', {}, [ note ]), 'info');
		this.draw();
	},

	/* Proton VPN, PIA: one or more .conf files, or a pasted configuration */
	importConf() {
		const f = new set.Form(), pia = this.kind == 'pia', any = this.kind == 'file', pname = PRO[this.kind].name;
		let files = [];
		const names = E('div', { 'class': 'u-muted' });
		const file = E('input', { 'type': 'file', 'accept': '.conf,.txt', 'multiple': '', 'style': 'display:none', 'change': async (ev) => {
			files = await Promise.all([ ...ev.target.files ].map(async (fl) => ({ name: fl.name, text: await fl.text() })));
			dom.content(names, files.map((x) => E('div', {}, [ x.name ])));
			f.changed();
		} });

		if (pia) f.text(_('When to use this'), E('div', {}, [ _('For a WireGuard configuration you already have for your PIA account. Add Region is easier and lasts longer: PIA drops a key that is not used for a while, and the router can make a new one only for regions added there. For the .ovpn files of PIA use the OpenVPN tab.') ]));
		else if (any) f.text(_('How to get them'), E('div', { 'style': 'display:grid;gap:6px' }, [
			E('div', {}, [ E('strong', {}, [ 'Mullvad VPN' ]), ': ', _('sign in at '), E('a', { 'href': 'https://mullvad.net/account/wireguard-config', 'target': '_blank', 'rel': 'noopener' }, [ 'mullvad.net' ]),
				_(', open WireGuard configuration, choose Linux, generate a key, pick a country, city and server, and download the file.') ]),
			E('div', {}, [ _('Any other provider: download its WireGuard configuration (.conf). Proton VPN, NordVPN and PIA VPN have tabs of their own.') ])
		]));
		else f.text(_('How to get them'), E('ol', { 'style': 'margin:0;padding-left:18px;display:grid;gap:4px' }, [
			E('li', {}, [ _('Sign in at '), E('a', { 'href': 'https://account.protonvpn.com/downloads', 'target': '_blank', 'rel': 'noopener' }, [ 'account.protonvpn.com' ]),
				_(' and open Downloads, WireGuard configuration.') ]),
			E('li', {}, [ _('Choose Router as the platform, pick a country or server and select Create. The default options are fine; NetShield blocks ads and malware.') ]),
			E('li', {}, [ _('Download the .conf file. Repeat for each country you want, then select all the files below.') ])
		]));
		f.add({ key: 'files', ctl: E('div', {}, [ E('button', { 'type': 'button', 'class': 'btn', 'click': () => file.click() }, [ _('Choose Files…') ]), file, names ]),
			get: () => files.length, help: any ? _('Each file is one server: up to %d of Mullvad VPN and %d of other providers.').format(MAX, MAX) : pia ? _('Each file is one server.') : _('Each file is one Proton VPN server. Proton shows its private key only once: keep the files if you need them again.') }, _('Configuration Files'));
		const ta = E('textarea', { 'class': 'cbi-input-textarea', 'rows': 8, 'spellcheck': 'false', 'style': 'width:100%;font-family:monospace',
			'placeholder': '[Interface]\nPrivateKey = …\nAddress = 10.2.0.2/32\nDNS = 10.2.0.1\n\n[Peer]\n# NL#14\nPublicKey = …\nAllowedIPs = 0.0.0.0/0\nEndpoint = …:51820', 'input': () => f.changed() });
		f.add({ key: 'conf', ctl: ta, get: () => ta.value.trim(), help: _('Or paste the text of one configuration.') }, _('Configuration'));
		f.input('label', _('Name'), '', { placeholder: any ? _('The server\'s country or the file\'s name') : pia ? _('The file\'s name') : _('The server\'s country'),
			help: pia || any ? _('For a pasted configuration or a single file.') : _('For a pasted configuration or a single file. Empty: the country Proton names in the file.') });

		const title = _('Import %s').format(pname);
		cui.drawer(title, (close) => set.editor({
			title, creating: true, applyLabel: _('Import'), form: f,
			back: () => { close(); this.draw(); },
			saved: () => { close(); this.draw(); },
			save: async (v) => {
				const list = files.length ? files : v.conf ? [ { name: '', text: v.conf } ] : [];
				if (!list.length) throw new Error(_('Choose the configuration files, or paste one.'));
				const parsed = list.map((x) => {
					try { return { x, c: parseConf(x.text) }; }
					catch (e) { throw new Error(x.name ? `${x.name}: ${e.message}` : e.message); }
				});
				if (any) for (const { x, c } of parsed) {
					/* a tunnel to some subnets only needs no provider and no Route All */
					if (!c.peer.ips.some((i) => i == '0.0.0.0/0' || i == '::/0'))
						throw new Error(`${x.name ? `${x.name}: ` : ''}${_('This configuration is for some addresses only, not for all traffic. Create it in LuCI, under Network > Interfaces (Manage).')}`);
					c.kind = isMullvad(c, x.name) ? 'mullvad' : 'file';
					if (c.kind == 'mullvad') {
						const m = mullvadOf(x.name);
						c.server = m ? x.name.slice(m.index).replace(/^[^a-z]/i, '').replace(/\.conf$/i, '').toLowerCase() : null;
						c.label = m ? country(m[1]) : '';
					}
				}
				/* the WireGuard tab has Mullvad's and the others': each kind counts by itself */
				for (const k of any ? FILES : [ this.kind ]) {
					const have = this.tunnels().filter((s) => s.cortex_provider == k).length, more = parsed.filter(({ c }) => (c.kind || this.kind) == k).length;
					if (more && have + more > MAX)
						throw new Error(k == 'file' ? _('%d tunnels are the most: %d more can be added.').format(MAX, Math.max(0, MAX - have)) :
							_('%d %s tunnels are the most: %d more can be added.').format(MAX, PRO[k].name, Math.max(0, MAX - have)));
				}
				/* the same key at the same server twice: they would cut each other off */
				const slot = (key, host, port) => `${key} ${host}:${port || 51820}`;
				const seen = {};
				this.tunnels().forEach((s) => { const pe = peerOf(s['.name']) || {}; seen[slot(s.private_key, pe.endpoint_host, pe.endpoint_port)] = s.cortex_label || s['.name']; });
				for (const { x, c } of parsed) {
					const k = slot(c.key, c.peer.host, c.peer.port);
					if (seen[k]) throw new Error(_('This configuration is already imported (%s).').format(seen[k]));
					seen[k] = x.name || c.server || c.peer.host;
				}
				let busy = null;
				for (const { x, c } of parsed) {
					const label = (list.length == 1 && (v.label || '').trim()) || (any ? c.label : pia ? '' : protonLabel(c.server, x.name)) || x.name.replace(/\.conf$/i, '') || PRO[c.kind || this.kind].name;
					/* the first one carries all traffic (unless another VPN does), the rest connect next to it */
					const first = c === parsed[0].c;
					const r = await this.create(c, label, c.server, null, !first);
					if (first) busy = r.busy;
				}
				if (busy) ui.addNotification(null, E('p', {}, [ _('Imported with Route All off: %s').format(busy) ]), 'info');
				else if (parsed.length > 1) ui.addNotification(null, E('p', {}, [ _('%d servers imported: the first has Route All, the others are connected next to it.').format(parsed.length) ]), 'info');
			}
		}));
	},

	/* NordVPN: the key from a token (first time only), then a country */
	async addNord() {
		const have = this.tunnels().filter((s) => KEY.test(s.private_key || ''))[0];
		const cl = await L.resolveDefault(callNordCountries(), {});
		if (!cl?.ok) { ui.addNotification(null, E('p', {}, [ cl?.error || _('NordVPN could not be reached.') ]), 'danger'); return; }
		const f = new set.Form();
		const used = this.tunnels().map((s) => s.cortex_nord_country);
		const choices = [ [ '0', _('Recommended (fastest server anywhere)') ] ].concat(cl.countries
			.filter((c) => used.indexOf(String(c.id)) < 0)
			.sort((a, b) => a.name.localeCompare(b.name)).map((c) => [ String(c.id), c.name ]));

		if (!have) {
			f.text(_('How to get a token'), E('ol', { 'style': 'margin:0;padding-left:18px;display:grid;gap:4px' }, [
				E('li', {}, [ _('Sign in at '), E('a', { 'href': 'https://my.nordaccount.com/dashboard/nordvpn/access-tokens/', 'target': '_blank', 'rel': 'noopener' }, [ 'my.nordaccount.com' ]),
					_(' and open NordVPN, Access token (under Advanced settings).') ]),
				E('li', {}, [ _('Select Generate new token. Choose a token that does not expire, and turn on multi-factor authentication for your Nord Account.') ]),
				E('li', {}, [ _('Copy the token (Nord shows it only once) and paste it below.') ])
			]));
			f.input('token', _('Access Token'), '', { password: true, placeholder: _('Paste the token'),
				help: _('Used once, to get this account\'s NordLynx key. It is not stored on the router.'),
				validate: (v) => /^[A-Za-z0-9_-]{16,128}$/.test(v) ? null : _('Paste the access token from the Nord Account.') });
		}
		f.select('country', _('Country'), '0', choices, { help: _('The least busy NordVPN server in this country. Add more countries (up to %d) to switch between them.').format(MAX) });

		const title = _('Add NordVPN Country');
		cui.drawer(title, (close) => set.editor({
			title, creating: true, applyLabel: _('Add'), form: f,
			back: () => { close(); this.draw(); },
			saved: () => { close(); this.draw(); },
			save: async (v) => {
				let key = have?.private_key;
				if (!key) {
					const k = await callNordKey(v.token);
					if (!k?.ok) throw new Error(k?.error || _('NordVPN did not return a key.'));
					key = k.key;
				}
				const srv = await callNordServer(+v.country);
				if (!srv?.ok) throw new Error(srv?.error || _('NordVPN could not be reached.'));
				const label = +v.country ? srv.country || choices.filter((c) => c[0] == v.country)[0]?.[1] : _('Recommended');
				const { busy } = await this.create({ key, addresses: [ '10.5.0.2/32' ], dns: NORD_DNS,
					peer: { key: srv.key, host: srv.ip, port: '51820', ips: [ '0.0.0.0/0' ] } }, label, srv.host,
					{ cortex_nord_country: String(+v.country) });
				if (busy) ui.addNotification(null, E('p', {}, [ _('Added with Route All off: %s').format(busy) ]), 'info');
			}
		}));
	},

	/* NordVPN: the recommended server in the row's country now (servers come and go) */
	async renew(s) {
		const srv = await L.resolveDefault(callNordServer(+(s.cortex_nord_country || 0)), {});
		if (!srv?.ok) { ui.addNotification(null, E('p', {}, [ srv?.error || _('NordVPN could not be reached.') ]), 'danger'); return; }
		const pe = peerOf(s['.name']);
		if (!pe) return;
		if (pe.endpoint_host == srv.ip && pe.public_key == srv.key) {
			ui.addNotification(null, E('p', {}, [ _('%s is still the recommended server.').format(srv.host) ]), 'info');
			return;
		}
		set.put('network', pe['.name'], 'public_key', srv.key);
		set.put('network', pe['.name'], 'endpoint_host', srv.ip);
		set.put('network', s['.name'], 'cortex_server', srv.host);
		await this.saved(_('New server %s (load %d%%): Save & Apply to connect to it.').format(srv.host, srv.load ?? 0));
	},

	/* Private Internet Access: who is signed in, and the way out */
	piaAccount() {
		const el = E('div', { 'class': 'u-muted', 'style': 'margin-top:10px' });

		L.resolveDefault(callPiaStatus(), {}).then((r) => {
			if (!r?.signed_in) return;
			dom.content(el, [
				r.kept ? _('Signed in as %s.').format(r.user) : _('Signed in as %s for a day at most, or until the router restarts.').format(r.user), ' ',
				E('button', { 'type': 'button', 'class': 'btn', 'data-tip': _('Deletes the account from the router. Tunnels keep working until PIA drops their keys.'),
					'click': async () => {
						await L.resolveDefault(callPiaSignout(), {});
						this.draw();
					} }, [ _('Sign Out') ]) ]);
		});
		return el;
	},

	/* Private Internet Access: the account (first time only), then a region */
	async addPia() {
		const [ rl, st ] = await Promise.all([ L.resolveDefault(callPiaRegions(), {}), L.resolveDefault(callPiaStatus(), {}) ]);
		if (!rl?.ok) { ui.addNotification(null, E('p', {}, [ rl?.error || _('Private Internet Access could not be reached.') ]), 'danger'); return; }
		const f = new set.Form();
		const used = this.tunnels().map((s) => s.cortex_pia_region);
		const regions = rl.regions.filter((r) => used.indexOf(r.id) < 0).sort((a, b) => a.name.localeCompare(b.name));
		let signed = !!st?.signed_in;

		if (!signed) {
			f.input('username', _('Username'), '', { placeholder: 'p1234567', help: _('Your Private Internet Access account, as in its app.'),
				validate: (v) => /^[A-Za-z0-9_.@+-]{2,128}$/.test(String(v).trim()) ? null : _('Enter your PIA username.') });
			f.input('password', _('Password'), '', { password: true, trim: false, validate: (v) => v ? null : _('Enter your PIA password.') });
			f.check('keep', _('Stay Signed In'), true, _('Keep the account on this router'), { toggle: true, help: _('Keeps the username and password on this router, readable by its administrator only and part of its backups. PIA drops keys that are not used for a while: the router can then make a new one by itself. Without this, sign in again when a region stops connecting.') });
		}
		f.select('region', _('Region'), '', [ [ '', _('Choose a region') ] ].concat(regions.map((r) => [ r.id, r.geo ? _('%s (virtual location)').format(r.name) : r.name ])),
			{ help: _('Virtual locations have an address of that country, but the server is elsewhere. Add more regions (up to %d) to switch between them.').format(MAX) });

		const title = _('Add PIA VPN Region');
		cui.drawer(title, (close) => set.editor({
			title, creating: true, applyLabel: _('Add'), form: f,
			back: () => { close(); this.draw(); },
			saved: () => { close(); this.draw(); },
			save: async (v) => {
				if (!v.region) throw new Error(_('Choose a region.'));
				if (!signed) {
					const a = await callPiaSignin(v.username.trim(), v.password, !!v.keep);
					if (!a?.ok) throw new Error(a?.error || _('Private Internet Access could not be reached.'));
					signed = true;
				}
				const r = await callPiaConnect(v.region);
				if (!r?.ok) throw new Error(r?.error || _('Private Internet Access could not be reached.'));
				const { busy } = await this.create({ key: r.key, addresses: [ `${r.address}/32` ], dns: r.dns || [],
					peer: { key: r.server_key, host: r.ip, port: String(r.port), ips: [ '0.0.0.0/0' ] } }, r.name, r.host,
					{ cortex_pia_region: r.region, cortex_pia_cc: r.code });
				if (busy) ui.addNotification(null, E('p', {}, [ _('Added with Route All off: %s').format(busy) ]), 'info');
			}
		}));
	},

	/* Private Internet Access: a new key at a server of the row's region */
	async renewPia(s) {
		const sid = s['.name'], r = await L.resolveDefault(callPiaConnect(s.cortex_pia_region), {});
		if (!r?.ok) { ui.addNotification(null, E('p', {}, [ r?.error || _('Private Internet Access could not be reached.') ]), 'danger'); return; }
		const pe = peerOf(sid);
		if (!pe) return;
		set.put('network', sid, 'private_key', r.key);
		set.put('network', sid, 'addresses', [ `${r.address}/32` ]);
		if (r.dns?.length) set.put('network', sid, 'cortex_dns', r.dns);
		set.put('network', sid, 'cortex_server', r.host);
		set.put('network', pe['.name'], 'public_key', r.server_key);
		set.put('network', pe['.name'], 'endpoint_host', r.ip);
		set.put('network', pe['.name'], 'endpoint_port', String(r.port));
		await this.saved(_('New key at %s: Save & Apply to connect to it.').format(r.host));
	}
});
