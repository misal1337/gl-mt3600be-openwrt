'use strict';
'require view';
'require dom';
'require uci';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Settings > VPN Routes: send chosen devices, or traffic to chosen
 * domains and addresses, through a VPN tunnel (WireGuard, AmneziaWG,
 * Tailscale exit node), or around it over a plain connection. Each route
 * is a pbr policy (/etc/config/pbr, staged): src_addr = the devices (MAC
 * addresses), dest_addr = domains and addresses (domains need dnsmasq's
 * nftset, dnsmasq-full), interface = where it goes. The VPN kill switch
 * lets a device through that a route sends over a plain connection.
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });
const callHints = rpc.declare({ object: 'luci-rpc', method: 'getHostHints', expect: { '': {} } });

const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const DEST = /^(([0-9]{1,3}\.){3}[0-9]{1,3}(\/\d{1,2})?|[0-9a-fA-F:]+:[0-9a-fA-F:]*(\/\d{1,3})?|([A-Za-z0-9-]+\.)+[A-Za-z]{2,})$/;

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('pbr'), null), uci.load('network'), uci.load('firewall'), set.quiet(callStatus(), {}), set.quiet(callHints(), {}) ]);
	},

	render([ , pbr, , , st, hints ]) {
		this.st = st || {};
		this.hints = hints || {};
		this.root = E('div', { 'class': 'u-set' });
		if (!uci.get('pbr', 'config'))
			dom.content(this.root, set.box(_('VPN Routes'), 'waypoints', [ set.info(_('pbr is not installed in this firmware.')) ]));
		else
			this.list();

		return this.root;
	},

	/* where a route can go: VPN tunnels first, then the plain connections */
	targets() {
		const vpn = uci.sections('network', 'interface').filter((s) => /^(wireguard|amneziawg)$/.test(s.proto || '') || s['.name'] == 'tailscale')
			.map((s) => [ s['.name'], s['.name'] == 'tailscale' ? _('Tailscale (exit node)') : `${s['.name']} (${s.proto == 'amneziawg' ? 'AmneziaWG' : 'WireGuard'})`, true ]);
		const plain = set.wans().filter((s) => s.proto != 'dhcpv6').map((s) => [ s['.name'], _('%s (no VPN)').format(s['.name']), false ]);

		return vpn.concat(plain);
	},

	name(mac) {
		const h = this.hints[mac.toUpperCase()] || {};

		return h.name || mac.toUpperCase();
	},

	list() {
		const rules = uci.sections('pbr', 'policy');
		const t = Object.fromEntries(this.targets().map(([ k, l ]) => [ k, l ]));
		const who = (s) => L.toArray(s.src_addr).join(' ').split(/\s+/).filter(Boolean).map((a) => MAC.test(a) ? this.name(a) : a).join(', ');
		const what = (s) => L.toArray(s.dest_addr).join(' ').split(/\s+/).filter(Boolean).join(', ');

		dom.content(this.root, [
			set.box(_('VPN Routes'), 'waypoints', [
				E('p', { 'class': 'u-muted' }, [ _('Send some devices or websites through a VPN and leave the rest on the normal connection, or the other way round.') ]),
				this.st.have?.nftset === false ? set.info(_('This firmware\'s dnsmasq has no nftset support: routes by domain name will not work, only by address.')) : '',
				set.table([
					[ _('Name'), (s) => E('strong', {}, [ s.name || s['.name'] ]) ],
					[ _('Devices'), (s) => who(s) || _('All') ],
					[ _('Destinations'), (s) => what(s) || _('Everything') ],
					[ _('Goes Through'), (s) => t[s.interface] || s.interface ],
					[ _('Status'), (s) => set.status(s.enabled != '0') ]
				], rules, (s) => this.edit(s), _('No routes yet: everything follows the normal routing (a VPN that takes all traffic takes it all).')),
				set.links([ [ _('Create New Route'), () => this.edit(null) ], [ _('Advanced (LuCI)'), L.url('admin/services/pbr') ] ])
			])
		]);
	},

	edit(s) {
		const creating = !s;
		const f = new set.Form();
		const targets = this.targets();
		const srcs = L.toArray(s?.src_addr).join(' ').split(/\s+/).filter(Boolean);
		const macs = srcs.filter((a) => MAC.test(a)).map((a) => a.toLowerCase());
		const other = srcs.filter((a) => !MAC.test(a));
		const known = Object.keys(this.hints).filter((m) => MAC.test(m)).map((m) => m.toLowerCase());
		const choices = [ ...new Set(macs.concat(known)) ].map((m) => [ m, this.name(m) == m.toUpperCase() ? m.toUpperCase() : `${this.name(m)} (${m.toUpperCase()})` ])
			.sort((a, b) => a[1].localeCompare(b[1]));

		if (!targets.length) {
			dom.content(this.root, set.box(_('VPN Routes'), 'waypoints', [ set.info(_('Set up a VPN client first (VPN, AmneziaWG or Tailscale).')) ]));
			return;
		}

		f.input('name', _('Name'), s?.name || '', { placeholder: _('e.g. TV through VPN'), validate: (v) => v && !/['"]/.test(v) ? null : _('Enter a name.') });
		f.check('enabled', _('Enabled'), s ? s.enabled != '0' : true, _('This route is on'), { toggle: true });
		f.select('iface', _('Goes Through'), s?.interface || targets[0][0], targets.map(([ k, l ]) => [ k, l ]),
			{ help: _('Tailscale works only while an exit node is chosen on the Tailscale page.') });
		f.multi('mac', _('Devices'), macs, choices, { help: _('None ticked: every device.') });
		f.input('src', _('Other Sources'), other.join(' '), { placeholder: '192.168.8.50 AA:BB:CC:DD:EE:FF',
			help: _('More devices by IP address, subnet or MAC address, separated by spaces.'),
			validate: (v) => v.split(/\s+/).filter(Boolean).every((a) => MAC.test(a) || /^([0-9]{1,3}\.){3}[0-9]{1,3}(\/\d{1,2})?$/.test(a)) ? null : _('Enter IP addresses, subnets or MAC addresses.') });
		f.input('dest', _('Destinations'), L.toArray(s?.dest_addr).join(' '), { placeholder: 'netflix.com 203.0.113.0/24',
			help: _('Domains (their subdomains too) or addresses, separated by spaces. Empty: everything these devices send.'),
			validate: (v, a) => {
				const l = v.split(/\s+/).filter(Boolean);
				if (l.some((x) => !DEST.test(x))) return _('Enter domain names or IP addresses.');
				return l.length || a.mac.length || a.src.trim() ? null : _('Pick devices or enter destinations (or both).');
			} });

		dom.content(this.root, set.editor({
			title: creating ? _('Create New Route') : (s.name || s['.name']),
			creating,
			form: f,
			back: () => this.list(),
			save: (v) => {
				const sid = s ? s['.name'] : uci.add('pbr', 'policy');
				const src = v.mac.concat(v.src.split(/\s+/).filter(Boolean));

				set.put('pbr', sid, 'name', v.name);
				set.put('pbr', sid, 'enabled', v.enabled ? '1' : '0');
				set.put('pbr', sid, 'interface', v.iface);
				set.put('pbr', sid, 'src_addr', src.join(' ') || null);
				set.put('pbr', sid, 'dest_addr', v.dest.split(/\s+/).filter(Boolean).join(' ') || null);
				this.global(v.iface);
			},
			remove: s ? () => { uci.remove('pbr', s['.name']); this.global(); } : null,
			removeLabel: _('Remove Route')
		}));
	},

	/* pbr itself: on while a route exists; Tailscale (proto none) must be
	   listed as a supported interface */
	global(iface) {
		const any = uci.sections('pbr', 'policy').length > 0;
		set.put('pbr', 'config', 'enabled', any ? '1' : '0');
		if (iface == 'tailscale') {
			const sup = L.toArray(uci.get('pbr', 'config', 'supported_interface'));
			if (sup.indexOf('tailscale') < 0)
				set.put('pbr', 'config', 'supported_interface', sup.concat([ 'tailscale' ]));
		}
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
