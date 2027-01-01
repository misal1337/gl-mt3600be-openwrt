'use strict';
'require baseclass';
'require uci';
'require rpc';
'require cortex.set as set';
'require cortex.wg as wg';
'require cortex.tailscale as tailscale';
'require cortex.zerotier as zerotier';
'require cortex.awg as awg';
'require cortex.vpnpro as vpnpro';
'require cortex.ovpn as ovpn';
'require cortex.vpnlogos as vpnlogos';

/*
 * Every client VPN of this router as rows with their switches, for the
 * pages that list them (the VPN page's Summary and Overview): mixin is taken
 * into the page, which has root, ifs (interfaces), vpn (cortex.extra vpn),
 * vl (vpn_lights), where and hasTs. Licensed to the public under the Apache
 * License 2.0.
 */

const callVpn = rpc.declare({ object: 'cortex.extra', method: 'vpn' });
/* "AmneziaWG awgin", "Tailscale exit node" */
/* the tunnel's own name when it has one (AmneziaWG: "India · Navi Mumbai") */
const vpnName = (k, n) => k == 'tailscale' ? _('Tailscale exit node') :
	`${{ proton: 'Proton VPN', nord: 'NordVPN', pia: 'PIA VPN', mullvad: 'Mullvad VPN' }[uci.get('network', n, 'cortex_provider')] || { wireguard: 'WireGuard', amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[k] || k} "${uci.get('network', n, 'cortex_label') || set.vpnNames?.[n] || n}"`;
const full = (p) => L.toArray(p.allowed_ips).some((a) => a == '0.0.0.0/0' || a == '::/0');

return baseclass.extend({ vpnName, mixin: {
	/* the VPNs in the order of the VPN page's tabs; s2s(s): a Site-to-Site
	   tunnel, which takes only its subnets (no Route All). Tailscale's and
	   ZeroTier's rows have their cells in ts */
	vpnRows() {
		const rows = uci.sections('network', 'interface').filter((s) => s.proto == 'amneziawg' || s.proto == 'openvpn' || (s.proto == 'wireguard' && !s.listen_port));
		const order = (s) => s.zt ? 3 : s.ts ? 2 : { mullvad: 1, proton: 5, nord: 6, pia: 7 }[s.cortex_provider] || { wireguard: 1, openvpn: 4, amneziawg: 8 }[s.proto];
		const s2s = (s) => !s.ts && s.proto == 'wireguard' && !wg.peers(s['.name']).some(full);

		awg.host = ovpn.host = vpnpro.host = zerotier.host = this;
		if (this.hasTs) rows.push({ ts: tailscale.renderRow(this) });
		if (zerotier.joined()) rows.push({ zt: true, ts: Object.assign({ all: '-' }, zerotier.row()) });
		rows.sort((a, b) => order(a) - order(b));
		return { rows, s2s };
	},

	/* logo, light, flag and name */
	vpnCell(s) {
		const logo = s.zt ? 'zerotier' : s.ts ? 'tailscale' : set.vpnProvider(s) || { amneziawg: 'amnezia', openvpn: 'openvpn' }[s.proto] || 'wireguard';
		const cc = () => s.proto == 'amneziawg' ? awg.where(s['.name'])?.cc : this.where?.[s['.name']] || (s.cortex_provider ? vpnpro.cc(s) : null);
		let el = s.ts?.name;

		if (!el) {
			const part = s.route_allowed_ips == '0' || s.proto == 'wireguard' && !wg.peers(s['.name']).some(full);

			el = E('span', { 'class': 'u-vname' }, [ set.status(s.disabled != '1' && (this.ifs || []).some((i) => i.interface == s['.name'] && i.up), null, part, s['.name']) ]);
			el.firstChild.lastChild.replaceWith(set.vpnServer(set.netLabel(s['.name'], this.vpn?.names), cc));
		}
		return E('span', { 'class': 'u-vcell' }, [ vpnlogos.logo(logo), el ]);
	},

	/* the columns Enabled, Route All and Kill Switch */
	vpnSwitches(s2s) {
		const mod = (s) => s.proto == 'amneziawg' ? awg : s.proto == 'openvpn' ? ovpn : s.cortex_provider ? vpnpro : null;

		return [
			[ _('Enabled'), (s) => s.ts ? s.ts.on : set.vpnEnabled(s['.name'], s2s(s) ? null : () => this.vpnBusy(s.proto, s['.name'])) ],
			[ _('Route All'), (s) => s.ts ? s.ts.all : s2s(s) ? '-' : s.cortex_provider ? vpnpro.routeAll(s) :
				set.vpnRouteAll(s['.name'], () => mod(s) ? mod(s).switchTo(s) : this.switchTo(s['.name'])) ],
			[ _('Kill Switch'), (s) => s.ts ? '-' : set.killSwitch(s['.name']) ]
		];
	},

	tunnelState(s) {
		const n = s['.name'], v = this.vpn, r = v?.running, dead = this.vl?.dead || [];
		const all = r?.kind == s.proto && r?.name == n;
		const up = (this.ifs || []).filter((i) => i.interface == n)[0]?.up;

		/* a server waits for its clients: no handshake is no fault there */
		return !up || (dead.indexOf(n) >= 0 && !s.listen_port) || (all && (v?.dead || v?.fallback)) ? 'down' : all ? 'all' : 'up';
	},

	/* 'down' once a VPN has been down for 15 seconds (kept over the reload
	   after Save & Apply), '' before */
	downFor(id, down) {
		const k = `cortex-vpn-down-${id}`;

		try {
			if (!down) { sessionStorage.removeItem(k); return ''; }
			const t = +sessionStorage.getItem(k) || Date.now();
			sessionStorage.setItem(k, String(t));
			return Date.now() - t >= 15000 ? 'down' : '';
		} catch (e) { return down ? 'down' : ''; }
	},

	lights() {
		this.root?.querySelectorAll('.u-vlight').forEach((el) => {
			const st = this.light(el.dataset.vpn);

			el.hidden = !st;
			el.classList.toggle('up', st == 'all');
			el.classList.toggle('part', st == 'up');
			el.setAttribute('title', st == 'all' ? _('Connected, Route All on') : st == 'up' ? _('Connected, Route All off') : st ? _('Enabled, not connected') : '');
		});
		/* the dot of each tunnel's row: the same colors */
		this.root?.querySelectorAll('.u-dot[data-tun]').forEach((el) => {
			const n = el.dataset.tun, s = uci.get('network', n);
			const st = !s || s.disabled == '1' || s.auto == '0' ? '' : this.tunnelState(s);
			const down = this.downFor(`row-${n}`, st == 'down');

			[ [ 'ok', st == 'all' ], [ 'info', st == 'up' ], [ 'bad', !!down ] ].forEach(([ c, on ]) => el.classList.toggle(c, on));
		});
		/* the Test buttons: which VPN carries all traffic decides */
		this.root?.querySelectorAll('.u-vtest').forEach((el) => el.cxShow?.());
	},

	/* the error to show when kind/name may not start now (another VPN runs), else null */
	async vpnBusy(kind, name) {
		this.vpn = await L.resolveDefault(callVpn(), this.vpn);
		set.vpnNames = this.vpn?.names || {};
		const r = this.vpn?.running;

		return r && !(r.kind == kind && r.name == name) ?
			_('Only one VPN can carry all traffic at a time, and %s does now. Turn it off first, or keep Route All off for this one.').format(vpnName(r.kind, r.name)) : null;
	},

	/* Route All on while another VPN carries all traffic: it moves to this one */
	async switchTo(sid) {
		await this.vpnBusy('wireguard', sid);
		return set.vpnTake(sid, this.vpn?.running);
	}
} });
