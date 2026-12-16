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
 * Settings > VPN > AmneziaWG: client tunnels (the router dials a server) from
 * an Amnezia config. Import a .conf file, paste its text, or paste a vpn://
 * key from the Amnezia app (base64url: 4-byte length + zlib JSON, decoded
 * here in the browser). The obfuscation and key part is kept verbatim on the
 * router (rpcd cortex.awg, /etc/amneziawg/<name>.conf); the interface
 * (proto amneziawg), its firewall zone and the LAN forwarding are staged
 * as UCI, so Apply Changes and its rollback cover them.
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.awg', method: 'status' });
const callParse = rpc.declare({ object: 'cortex.awg', method: 'parse', params: [ 'text' ] });
const callSave = rpc.declare({ object: 'cortex.awg', method: 'save', params: [ 'name', 'text' ] });
const callRemove = rpc.declare({ object: 'cortex.awg', method: 'remove', params: [ 'name' ] });

/* as many at the same time, one of them with Route All */
const MAX = 5;
const tunnels = () => uci.sections('network', 'interface').filter((s) => s.proto == 'amneziawg');
const zoneOf = (n) => uci.sections('firewall', 'zone').filter((z) => L.toArray(z.network).indexOf(n) >= 0)[0];
/* the name shown: the one given, else the exit's country, else the interface */
const label = (s, w) => s.cortex_label || w?.country || s['.name'];
const bytes = (n) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round((n || 0) / 1e3)} kB`;

/* vpn://... from the Amnezia app -> the wg-quick text of its AmneziaWG container */
async function fromVpnKey(key) {
	let b = key.trim().replace(/^vpn:\/\//, '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
	b += '='.repeat((4 - b.length % 4) % 4);
	const raw = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
	let text;

	try {
		/* Qt qCompress: big-endian length, then a zlib stream */
		const s = new Blob([ raw.slice(4) ]).stream().pipeThrough(new DecompressionStream('deflate'));
		text = await new Response(s).text();
	}
	catch (e) {
		text = new TextDecoder().decode(raw);	/* older keys: plain JSON */
	}

	const j = JSON.parse(text);
	const found = [];
	const walk = (o) => {
		if (!o || typeof o != 'object') return;
		for (const [ k, v ] of Object.entries(o)) {
			if (k == 'last_config' && typeof v == 'string') {
				try { const c = JSON.parse(v); if (c.config) found.push(c.config); } catch (e) {}
			}
			else if (k == 'config' && typeof v == 'string' && /\[Interface\]/.test(v))
				found.push(v);
			else walk(v);
		}
	};
	walk(j.containers?.filter((c) => /awg|amnezia/i.test(c.container || '')) || j);

	if (!found.length)
		throw new Error(_('This key has no AmneziaWG configuration. In the Amnezia app, share the connection as "AmneziaWG native format" or as a full-access key.'));

	return { text: found[0], name: j.description || j.hostName || '' };
}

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

	/* where a tunnel exits; one that is off now: where it did last */
	where(n) { return this.st?.tunnels?.[n]?.where || this.st?.places?.[n]; },

	draw() {
		const st = this.st || {}, live = st.tunnels || {};
		const rows = tunnels();
		const peer = (n) => this.st?.tunnels?.[n]?.peers?.[0];
		const at = (s) => this.where(s['.name']);

		/* "amneziawg-tools v3.1.20260812 - …": the heading says AmneziaWG 3.1 */
		const ver = (/v(\d+\.\d+)/.exec(st.version || '') || [])[1];
		dom.content(this.root, [ set.box(ver ? `AmneziaWG ${ver}` : _('AmneziaWG'), 'shield', [
			E('p', { 'class': 'u-muted' }, [ _('WireGuard with traffic obfuscation, for networks that block VPNs. Import the configuration from your Amnezia server or provider: up to %d, each with its own server or country. All of them can be connected at the same time, and one of them can have Route All.').format(MAX) ]),
			!st.installed ? set.info(_('AmneziaWG is not installed in this firmware.')) : '',
			set.table([
				[ _('Country'), (s) => E('span', { 'data-tip': _('Interface: %s').format(s['.name']) }, [
					set.status(s.disabled != '1' && !!live[s['.name']], set.live(() => label(s, at(s))), s.route_allowed_ips == '0') ]) ],
				/* the server's address; its city and provider (looked up through the tunnel) as the tip */
				[ _('Server'), (s) => set.vpnServer(peer(s['.name'])?.endpoint || '-', () => at(s)?.cc,
					() => [ at(s)?.city, at(s)?.isp ].filter(Boolean).join(' · ')) ],
				[ _('Address'), (s) => L.toArray(s.addresses).join(', ') || '-' ],
				[ _('Last Handshake'), (s) => set.live(() => { const t = +(peer(s['.name'])?.latest_handshake || 0);
					return t ? _('%t ago').format(Math.max(0, Date.now() / 1000 - t)) : _('Never'); }) ],
				[ _('Traffic'), (s) => set.live(() => peer(s['.name']) ? `↓ ${bytes(peer(s['.name']).rx)} ↑ ${bytes(peer(s['.name']).tx)}` : '-') ],
				[ _('Enabled'), (s) => set.vpnEnabled(s['.name'], () => this.host?.vpnBusy?.('amneziawg', s['.name'])) ],
				[ _('Route All'), (s) => set.vpnRouteAll(s['.name'], () => this.switchTo(s)) ],
				[ _('Kill Switch'), (s) => set.killSwitch(s['.name']) ],
				/* one window only (Import): a tunnel is renamed by its country
				   and replaced by importing again, so a row only offers Remove */
				[ '', (s) => E('button', { 'type': 'button', 'class': 'u-iconbtn', 'aria-label': _('Remove %s').format(label(s, at(s))),
					'data-tip': _('Remove'), 'click': () => this.remove(s) }, [ data.icon('trash-2') ]) ]
			], rows, null, _('No AmneziaWG tunnels yet.')),
			rows.length ? set.info(_('Kill Switch: while the tunnel is enabled, the networks behind this router never use the plain Internet connection for what the tunnel carries (all traffic, or only its subnets when Route All is off), even when the tunnel is down. The router itself and Tailscale are not blocked.')) : '',
			rows.length >= MAX ? set.info(_('%d of %d tunnels are in use: remove one to import another.').format(rows.length, MAX)) : '',
			st.version ? E('p', { 'class': 'u-muted' }, [ st.version ]) : ''
		], st.installed && rows.length < MAX ? [ [ _('Import'), () => this.edit(null) ] ] : null) ]);
	},

	/* Route All on while another Amnezia server (country) carries all traffic:
	   it moves to this one, the other stays connected. Any other VPN: refused. */
	async switchTo(s) {
		const sid = s['.name'];
		const busy = await this.host?.vpnBusy?.('amneziawg', sid);
		const r = this.host?.vpn?.running;

		if (!busy || r?.kind != 'amneziawg' || !uci.get('network', r.name)) return busy;
		set.vpnMove(r.name, sid, label(uci.get('network', r.name), this.where(r.name)), label(s, this.where(sid)));
		return null;
	},

	remove(s) {
		const name = s['.name'], what = label(s, this.where(name));

		ui.showModal(_('Remove %s').format(what), [
			E('p', {}, [ _('Remove this AmneziaWG tunnel (%s)? Save & Apply removes it from the router.').format(what) ]),
			E('div', { 'class': 'right' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': async () => {
					ui.hideModal();
					await callRemove(name);
					uci.remove('network', name);
					const z = zoneOf(name);
					if (z) {
						uci.sections('firewall', 'forwarding').filter((x) => x.dest == z.name || x.src == z.name)
							.forEach((x) => uci.remove('firewall', x['.name']));
						uci.remove('firewall', z['.name']);
					}
					await uci.save();
					ui.changes.init();
					this.draw();
				} }, [ _('Remove') ])
			])
		]);
	},

	freeName() {
		for (let i = 0; ; i++)
			if (!uci.get('network', `awg${i}`)) return `awg${i}`;
	},

	edit(s) {
		const name = s?.['.name'];
		const f = new set.Form();
		const file = E('input', { 'type': 'file', 'accept': '.conf,.txt,.vpn', 'style': 'display:none', 'change': (ev) => {
			const fl = ev.target.files[0];
			if (fl) fl.text().then((t) => { f.rows.filter((r) => r.key == 'conf')[0].set(t.trim()); f.changed(); });
		} });

		/* a name people read (the interface gets awg0, awg1…) */
		f.input('label', _('Name'), s?.cortex_label || '', { placeholder: _('The server\'s country'),
			help: _('Empty: the country where this VPN exits, found once it connects. Each Amnezia configuration is one server: import one per country, then turn Route All on for the one that carries all traffic.') });
		/* Enabled, Route All and Kill Switch are the switches in the table */

		const ta = E('textarea', { 'class': 'cbi-input-textarea', 'rows': 10, 'spellcheck': 'false', 'style': 'width:100%;font-family:monospace',
			'placeholder': s ? _('Unchanged. Paste a new configuration to replace it.') : '[Interface]\nPrivateKey = …\nAddress = …\nJc = …\n\n[Peer]\n…\n\nvpn://…',
			'input': () => f.changed() });
		f.add({ key: 'conf', ctl: E('div', {}, [ ta, E('div', {}, [ E('button', { 'type': 'button', 'class': 'u-link', 'click': () => file.click() }, [ _('Load from File…') ]), file ]) ]),
			get: () => ta.value.trim(), set: (v) => { ta.value = v ?? ''; },
			help: _('A .conf file or its text (with Jc, Jmin, S1, H1… from the Amnezia app or server), or a vpn:// key.'),
			validate: (v) => !s && !v ? _('Paste or load a configuration.') : null }, _('Configuration'));

		const done = (close) => () => { close(); this.refresh(); };

		const title = s ? label(s, this.where(name)) : _('Import AmneziaWG Tunnel');
		cui.drawer(title, (close) => set.editor({
			title,
			creating: !s,
			applyLabel: s ? null : _('Import'),
			form: f,
			back: done(close),
			saved: done(close),
			save: async (v) => {
				if (!s && tunnels().length >= MAX) throw new Error(_('%d tunnels are the most: remove one first.').format(MAX));
				const sid = name || this.freeName();
				let text = v.conf;

				/* one VPN at a time: a tunnel that carries all traffic may not start next to another VPN */
				/* imported enabled, carrying all traffic, unless another VPN
				   already does (then only its own networks; Route All in the
				   table switches over later) */
				const busy = !s ? await this.host?.vpnBusy?.('amneziawg', sid) : null;

				let keyName = '';
				if (/^vpn:\/\//.test(text)) { const k = await fromVpnKey(text); text = k.text; keyName = k.name; }

				if (text) {
					const p = await callParse(text);
					if (!p?.ok) throw new Error(p?.error || _('The configuration could not be read.'));
					const r = await callSave(sid, text);
					if (!r?.ok) throw new Error(r?.error || _('The configuration could not be stored.'));

					if (!s) {
						uci.add('network', 'interface', sid);
						uci.set('network', sid, 'proto', 'amneziawg');
						/* own zone: masquerade towards the tunnel, nothing in */
						const z = uci.add('firewall', 'zone');
						[ [ 'name', sid ], [ 'input', 'REJECT' ], [ 'output', 'ACCEPT' ], [ 'forward', 'REJECT' ], [ 'masq', '1' ], [ 'mtu_fix', '1' ] ]
							.forEach(([ k, val ]) => uci.set('firewall', z, k, val));
						uci.set('firewall', z, 'network', [ sid ]);
						const fw = uci.add('firewall', 'forwarding');
						uci.set('firewall', fw, 'src', 'lan');
						uci.set('firewall', fw, 'dest', sid);
					}
					set.put('network', sid, 'addresses', p.addresses);
					/* used only while Route All is on (amneziawg.sh): a provider's
					   server mostly answers inside its tunnel only */
					set.put('network', sid, 'cortex_dns', p.dns?.length ? p.dns : null);
					set.put('network', sid, 'dns', null);
					/* the file's MTU is a ceiling for the measured one (neophoenix-vpnmtu) */
					set.put('network', sid, 'mtu', null);
					set.put('network', sid, 'cortex_mtu_max', p.mtu ? String(p.mtu) : null);
				}
				else if (!s)
					throw new Error(_('Paste or load a configuration.'));

				set.put('network', sid, 'cortex_label', (v.label || '').trim() || (!s && keyName) || null);
				if (!s) {
					set.put('network', sid, 'route_allowed_ips', busy ? '0' : null);
					if (busy)
						ui.addNotification(null, E('p', {}, [ _('Imported with Route All off: %s').format(busy) ]), 'info');
				}
			},
			remove: s ? async () => {
				await callRemove(name);
				uci.remove('network', name);
				const z = zoneOf(name);
				if (z) {
					uci.sections('firewall', 'forwarding').filter((x) => x.dest == z.name || x.src == z.name)
						.forEach((x) => uci.remove('firewall', x['.name']));
					uci.remove('firewall', z['.name']);
				}
			} : null,
			removeLabel: _('Remove Tunnel'),
			removeText: _('Remove this AmneziaWG tunnel?')
		}));
	},

	refresh() {
		return Promise.all([ uci.load([ 'network', 'firewall' ]), L.resolveDefault(callStatus(), {}) ]).then(([ , s ]) => { this.st = s || {}; this.draw(); });
	}
});
