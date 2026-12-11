'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';

/*
 * Settings > Router Mode: Router (the default: its own network, NAT,
 * firewall, DHCP) or Access Point (Wi-Fi and the ports join the network of
 * the router in front, which hands out the addresses; cortex.tools
 * mode_set, applied at once), the Extender (Repeater page) and, in Router
 * mode, a DMZ host (/etc/config/neophoenix dmz, staged; neophoenix-tools).
 * Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });
const callMode = rpc.declare({ object: 'cortex.tools', method: 'mode_set', params: [ 'mode' ], expect: { '': {} } });

return baseclass.extend({
	load() {
		/* the mode is in /etc/config/neophoenix; cortex.tools status (~100 ms,
		   it runs neophoenix-tools and scans the drives) only for the address
		   an Access Point got from the router in front */
		const st = set.quiet(uci.load('neophoenix'), null).then(() => uci.get('neophoenix', 'mode', 'mode') == 'ap'
			? set.quiet(callStatus(), {}) : { mode: 'router' });
		return Promise.all([ set.useStyles(), null, uci.load('network'), uci.load('system'), st, data.hints() ]);
	},

	render([ , , , , st, hints ]) {
		this.st = st || {};
		this.hints = hints || {};
		this.root = E('div', { 'class': 'u-set-in' });
		this.draw();

		return this.root;
	},

	switchMode(mode) {
		const ap = mode == 'ap';
		const host = uci.get('system', '@system[0]', 'hostname');

		ui.showModal(ap ? _('Switch to Access Point?') : _('Switch back to Router?'), [
			E('p', {}, [ ap ?
				_('The WAN port becomes a LAN port. Plug it into the router in front: that router then gives every device its address, and this router gets one from it too. This page stops answering at this address.') :
				_('The router-mode settings from before the switch come back: its own network, DHCP and firewall. Plug the router in front into the WAN port again.') ]),
			ap ? E('p', {}, [ _('Find this router afterwards in the client list of the router in front (named "%s"), or plug a PC straight into it and open http://169.254.8.1.').format(host || 'OpenWrt') ]) : '',
			ap ? E('p', { 'class': 'u-muted' }, [ _('Back to Router mode: from this page, or hold the Reset button for more than 5 seconds (factory settings: everything else is reset too).') ]) : '',
			E('div', { 'class': 'button-row' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => { ui.hideModal(); this.draw(); } }, [ _('Cancel') ]),
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
					callMode(mode).then((r) => {
						if (!r?.ok) throw new Error(r?.error || _('Failed.'));
						ui.showModal(_('Switching…'), [
							E('p', { 'class': 'spinning' }, [ ap ?
								_('The network restarts. Open this router at its new address (see the router in front), or at http://169.254.8.1 from a PC plugged straight into it.') :
								_('The network restarts. This router answers at its own address again in a minute.') ])
						]);
						if (!ap) window.setTimeout(() => ui.awaitReconnect(), 10000);
					}).catch((e) => { ui.hideModal(); ui.addNotification(null, E('p', {}, [ e.message ])); });
				} }, [ ap ? _('Switch to Access Point') : _('Switch to Router') ])
			])
		]);
	},

	draw() {
		const ap = this.st.mode == 'ap';
		const cur = ap ? 'ap' : 'router';
		const pick = new set.Form(() => {
			const v = pick.values().mode;
			if (v == 'extender') { location.href = L.url('admin/settings/repeater'); return; }
			if (v != cur) this.switchMode(v);
		});

		pick.cards('mode', _('Mode'), cur, [
			[ 'router', _('Router'), _('Its own network behind NAT, with firewall, DHCP and every feature of this firmware. The WAN port goes to the modem or the router in front.'), 'router' ],
			[ 'ap', _('Access Point'), _('Wi-Fi and the ports join the network of the router in front (plugged into the WAN port), which hands out the addresses. No NAT, no double firewall.'), 'wifi' ],
			[ 'extender', _('Extender'), _('Takes the Internet from another Wi-Fi (hotel, café) and shares it: set it up on the Repeater page.'), 'radio-tower' ]
		]);
		pick.refresh();

		const box = [ pick.node ];
		if (ap)
			box.push(set.info(_('Access Point mode: this router\'s address is %s (from the router in front). Rescue address for a PC plugged in directly: 169.254.8.1.').format(this.st.ap_addr || _('not known yet'))));

		dom.content(this.root, [
			set.box(_('Router Mode'), 'router', box),
			ap ? '' : this.dmz()
		]);
	},

	dmz() {
		const d = uci.get('neophoenix', 'dmz') || {};
		const lan = uci.get('network', 'lan') || {};
		const subnet = set.subnet(lan);
		const known = Object.entries(this.hints).map(([ mac, h ]) => [ L.toArray(h.ipaddrs || h.ipv4)[0], h.name || mac ]).filter(([ ip ]) => ip && set.IP4.test(ip));
		const f = new set.Form();

		f.check('enabled', _('DMZ Host'), d.enabled == '1', _('Send unrequested connections from the Internet to one device'), { toggle: true });
		f.input('ip', _('Device Address'), d.ip || '', { show: (v) => v.enabled, placeholder: '192.168.8.100',
			help: [ _('IPv4 only. Port forwards still go where they point, and the ports this router opens itself (VPN server, WAN Access, Tailscale) stay with the router. Give the device a fixed address (DHCP reservation).'),
				known.length ? E('div', { 'class': 'u-slinks' }, known.slice(0, 8).map(([ ip, n ]) => E('button', { 'type': 'button', 'class': 'u-link', 'click': (ev) => {
					ev.currentTarget.closest('.u-fctl').querySelector('input').value = ip;
					f.changed();
				} }, [ `${n} (${ip})` ]))) : '' ],
			validate: (v, a) => {
				if (!a.enabled) return null;
				if (!set.IP4.test(v)) return _('Enter a valid IPv4 address.');
				if (subnet) {
					const [ net, bits ] = subnet.split('/');
					const m = bits == 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
					if (((set.ip2n(v) & m) >>> 0) != set.ip2n(net)) return _('Use an address in the LAN (%s).').format(subnet);
				}
				return null;
			} });

		return set.box(_('DMZ'), 'shield', [
			E('p', { 'class': 'u-muted' }, [ _('For a game console or server that needs every port open. The device is then fully exposed to the Internet: keep it up to date.') ]),
			set.editor({
				flat: true,
				form: f,
				back: () => { uci.unload('neophoenix'); uci.load('neophoenix').then(() => this.draw()); },
				save: (v) => {
					if (!uci.get('neophoenix', 'dmz'))
						uci.add('neophoenix', 'dmz', 'dmz');
					set.put('neophoenix', 'dmz', 'enabled', v.enabled ? '1' : '0');
					set.put('neophoenix', 'dmz', 'ip', v.enabled ? v.ip : (d.ip || null));
				}
			})
		], null, 'mode-dmz');
	},

});
