'use strict';
'require baseclass';
'require dom';
'require rpc';
'require uci';
'require cortex.set as set';

/*
 * WireGuard helpers for Settings > VPN: keys through luci-proto-wireguard's
 * rpc (luci.wireguard), the UCI model of servers, tunnels and peers, free
 * subnets and addresses, and the client configuration (text, download,
 * copy, QR code drawn with luci-lib-uqr, MIT). Licensed to the public under
 * the Apache License 2.0.
 */

const callKeys = rpc.declare({ object: 'luci.wireguard', method: 'generateKeyPair', expect: { keys: {} } });
const callPub = rpc.declare({ object: 'luci.wireguard', method: 'getPublicAndPrivateKeyFromPrivate', params: [ 'privkey' ], expect: { keys: {} } });
const callPsk = rpc.declare({ object: 'luci.wireguard', method: 'generatePsk', expect: { psk: '' } });
const callInst = rpc.declare({ object: 'luci.wireguard', method: 'getWgInstances', expect: { '': {} } });

const KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

/* "a.b.c.d/n" -> [ first, size ] of the network, or null */
function range(cidr) {
	const m = /^([\d.]+)(?:\/(\d+))?$/.exec(cidr || '');
	const n = m && set.ip2n(m[1]);

	if (n == null || (m[2] != null && +m[2] > 32))
		return null;

	const b = m[2] == null ? 32 : +m[2];
	const size = 2 ** (32 - b);

	return [ n - n % size, size ];
}

const overlap = (a, b) => a && b && a[0] < b[0] + b[1] && b[0] < a[0] + a[1];

return baseclass.extend({
	KEY: KEY,
	range: range,

	keys() {
		return callKeys().then((k) => {
			if (!KEY.test(k?.priv || '') || !KEY.test(k?.pub || ''))
				throw new Error(_('The router could not generate a WireGuard key pair.'));

			return k;
		});
	},

	psk() {
		return callPsk().then((k) => {
			if (!KEY.test(k || ''))
				throw new Error(_('The router could not generate a preshared key.'));

			return k;
		});
	},

	pub: (priv) => set.quiet(callPub(priv), {}).then((k) => KEY.test(k?.pub || '') ? k.pub : ''),
	instances: () => set.quiet(callInst(), {}),

	/* WireGuard interfaces: servers listen on a port, tunnels dial out */
	all: () => uci.sections('network', 'interface').filter((s) => s.proto == 'wireguard'),
	servers() { return this.all().filter((s) => s.listen_port); },
	tunnels() { return this.all().filter((s) => !s.listen_port); },
	peers: (iface) => uci.sections('network', `wireguard_${iface}`),
	v4: (s) => L.toArray(s?.addresses).filter((a) => a.indexOf(':') < 0)[0] || '',
	v6: (s) => L.toArray(s?.addresses).filter((a) => a.indexOf(':') >= 0)[0] || '',

	/* "192.168.7.0/24" for "192.168.7.1/24" */
	net(cidr) {
		const r = range(cidr);

		return r ? `${set.n2ip(r[0])}/${32 - Math.log2(r[1])}` : null;
	},

	/* what is up now (data.ifaces) and ZeroTier's address, set by the VPN page:
	   an Internet connection's network is known only while it is up */
	live: [],
	zt: null,

	/* error text when cidr overlaps a local network, an Internet connection or
	   another VPN */
	clash(cidr, skip) {
		const r = range(cidr);
		const lan = set.lans().filter((s) => s.proto == 'static' && overlap(r, range(set.subnet(s))))[0];
		const vpn = uci.sections('network', 'interface').filter((s) => /^(wireguard|amneziawg)$/.test(s.proto || '') && s['.name'] != skip &&
			L.toArray(s.addresses).some((a) => overlap(r, range(a))))[0];
		const up = L.toArray(this.live).filter((i) => i.interface != skip && i.interface != 'loopback' && L.toArray(i['ipv4-address']).some((a) => overlap(r, range(`${a.address}/${a.mask}`))))[0];

		if (lan) return _('This subnet overlaps the network %s.').format(lan['.name'].toUpperCase());
		if (vpn) return _('This subnet overlaps the VPN %s.').format(vpn['.name']);
		if (up) return _('This subnet overlaps the network %s.').format(up.interface.toUpperCase());
		if (this.zt && overlap(r, range(this.zt))) return _('This subnet overlaps the VPN %s.').format('ZeroTier');

		return null;
	},

	freeSubnet() {
		for (let i = 7; i < 255; i++) {
			const c = `192.168.${i}.1/24`;

			if (!this.clash(c))
				return c;
		}

		return '';
	},

	freeName() {
		for (let i = 0; ; i++)
			if (!uci.get('network', `wg${i}`))
				return `wg${i}`;
	},

	/* addresses in the server's subnet already taken (router and peers) */
	used(srv) {
		return [ this.v4(srv) ].concat(...this.peers(srv['.name']).map((p) => L.toArray(p.allowed_ips)))
			.map((a) => set.ip2n(a.split('/')[0])).filter((n) => n != null);
	},

	/* IPv6 from the LAN's /64 (cortex-ip6share): the LAN's current global
	   prefix ("2001:db8:1:2"), from the interface dump, or '' */
	lanPrefix(ifaces) {
		const l = (ifaces || []).filter((i) => i.interface == 'lan')[0];
		const a = (l?.['ipv6-address'] || []).concat(...(l?.['ipv6-prefix-assignment'] || []).map((p) => p['local-address'] ? [ p['local-address'] ] : []))
			.filter((x) => x.mask == 64 && !/^f[cd]/i.test(x.address))[0];

		return a ? set.v6expand(a.address).split(':').slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') : '';
	},

	/* the next free cortex_v6_id of a server's peers */
	nextV6Id(srv) {
		const used = this.peers(srv['.name']).map((p) => +p.cortex_v6_id).filter((n) => n > 0);

		for (let n = 1; n < 65536; n++)
			if (used.indexOf(n) < 0)
				return n;

		return null;
	},

	/* a peer's IPv6 address from the LAN prefix: <prefix>::f:0:<id> */
	v6addr: (pfx, id) => pfx && id ? `${pfx}::f:0:${(+id).toString(16)}` : '',

	nextIp(srv) {
		const r = range(this.v4(srv));
		const used = this.used(srv);

		for (let n = r ? r[0] + 1 : 0; r && n < r[0] + r[1] - 1; n++)
			if (used.indexOf(n) < 0)
				return set.n2ip(n);

		return null;
	},

	/* the client's wg-quick configuration. MTU 1280: a phone or laptop
	   connects from anywhere, and hotel, guest and mobile networks often
	   carry less than the 1500 bytes wg-quick's default 1420 assumes; big
	   packets would then vanish and pages stall after connecting */
	conf(o) {
		return [
			'[Interface]',
			`PrivateKey = ${o.priv}`,
			`Address = ${o.address}`,
			o.dns ? `DNS = ${o.dns}` : null,
			'MTU = 1280',
			'',
			'[Peer]',
			`PublicKey = ${o.pub}`,
			o.psk ? `PresharedKey = ${o.psk}` : null,
			`AllowedIPs = ${o.allowed || '0.0.0.0/0, ::/0'}`,
			`Endpoint = ${o.host.indexOf(':') >= 0 ? `[${o.host}]` : o.host}:${o.port}`,
			'PersistentKeepalive = 25',
			''
		].filter((l) => l != null).join('\n');
	},

	/* the configuration with Download, Copy and its QR code */
	confNode(text, file) {
		const ta = E('textarea', { 'class': 'u-mono', 'readonly': '', 'rows': 11, 'spellcheck': 'false', 'style': 'width:100%;font-size:11px' }, [ text ]);
		const qr = E('div', { 'style': 'max-width:300px;margin:12px auto 0;background:#fff;border-radius:4px' });
		const msg = E('span', { 'class': 'u-muted', 'role': 'status' });

		L.require('uqr').then((uqr) => {
			/* border 4: the quiet zone QR readers need around the code */
			const svg = E(uqr.renderSVG(text, { pixelSize: 4, border: 4, whiteColor: 'white', blackColor: 'black' }));
			/* uqr gives a fixed width and height but no viewBox: scaled by CSS
			   the browser cut the code off at the box edge (a WireGuard
			   configuration is ~70 modules, 280 px at 4 px), so it could not be
			   read; with the viewBox it scales to the box */
			const w = svg.getAttribute('width'), h = svg.getAttribute('height');

			svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
			svg.removeAttribute('width');
			svg.removeAttribute('height');
			svg.setAttribute('shape-rendering', 'crispEdges');
			svg.setAttribute('style', 'width:100%;height:auto;display:block');
			svg.setAttribute('aria-label', _('QR code of the configuration'));
			dom.content(qr, svg);
		}).catch(() => qr.remove());

		return E('div', {}, [
			set.info(_('Import this into the WireGuard app on the device, or scan the QR code. It holds the client\'s private key: share it only with that device.')),
			ta,
			E('div', { 'class': 'u-slinks' }, [
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => {
					const url = URL.createObjectURL(new Blob([ text ], { type: 'text/plain' }));
					const a = E('a', { 'href': url, 'download': file });

					document.body.appendChild(a);
					a.click();
					a.remove();
					setTimeout(() => URL.revokeObjectURL(url), 1000);
				} }, [ _('Download') ]),
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => {
					const done = () => dom.content(msg, _('Copied'));

					if (navigator.clipboard && window.isSecureContext)
						return navigator.clipboard.writeText(text).then(done);

					ta.select();
					if (document.execCommand('copy')) done();
				} }, [ _('Copy') ]),
				msg
			]),
			qr
		]);
	}
});
