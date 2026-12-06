'use strict';
'require view';
'require dom';
'require rpc';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';

/*
 * Settings > CyberSecure (UniFi Network 11.1): Threat Management, Content
 * Filter and Traffic Logging. Ad Blocking is adblock-fast (switch staged as
 * UCI, status from its rpcd plugin); features this router has no package
 * for say so and why. Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'luci.adblock-fast', method: 'getInitStatus', params: [ 'name' ], expect: { 'adblock-fast': {} } });
/* procd's view of the DoH proxy: one instance per resolver */
const callDoh = rpc.declare({ object: 'service', method: 'list', params: [ 'name' ], expect: { 'https-dns-proxy': {} } });

/* DoH providers: resolver URL and the IPv4 + IPv6 addresses the proxy
   uses to look up the resolver's own name (bootstrap), so DNS over HTTPS
   works on either IP version */
const PROVIDERS = [
	[ 'cloudflare', 'Cloudflare', 'https://cloudflare-dns.com/dns-query', '1.1.1.1,1.0.0.1,2606:4700:4700::1111,2606:4700:4700::1001' ],
	[ 'cloudflare-security', _('Cloudflare (malware blocking)'), 'https://security.cloudflare-dns.com/dns-query', '1.1.1.2,1.0.0.2,2606:4700:4700::1112,2606:4700:4700::1002' ],
	[ 'cloudflare-family', _('Cloudflare (malware and adult content blocking)'), 'https://family.cloudflare-dns.com/dns-query', '1.1.1.3,1.0.0.3,2606:4700:4700::1113,2606:4700:4700::1003' ],
	[ 'google', 'Google', 'https://dns.google/dns-query', '8.8.8.8,8.8.4.4,2001:4860:4860::8888,2001:4860:4860::8844' ],
	[ 'quad9', _('Quad9 (malware blocking)'), 'https://dns.quad9.net/dns-query', '9.9.9.9,149.112.112.112,2620:fe::fe,2620:fe::9' ],
	[ 'adguard', _('AdGuard (ad blocking)'), 'https://dns.adguard-dns.com/dns-query', '94.140.14.14,94.140.15.15,2a10:50c0::ad1:ff,2a10:50c0::ad2:ff' ],
	[ 'mullvad', 'Mullvad', 'https://dns.mullvad.net/dns-query', '194.242.2.2,2a07:e340::2' ],
	[ 'opendns', 'OpenDNS', 'https://doh.opendns.com/dns-query', '208.67.222.222,208.67.220.220,2620:119:35::35,2620:119:53::53' ]
];
const providerOf = (url) => PROVIDERS.filter((p) => p[2] == url)[0];
const hostOf = (url) => (/^https:\/\/([^/:]+)/.exec(url || '') || [])[1] || url || '';
const nameOf = (url) => providerOf(url)?.[1] || hostOf(url);
const IP6 = /^[0-9a-fA-F:]+$/;
const isIp = (a) => set.IP4.test(a) || (IP6.test(a) && a.indexOf(':') >= 0);

const STATUS = {
	statusSuccess: _('Active'), statusStopped: _('Stopped'), statusFail: _('Failed'), statusDownloading: _('Downloading lists'),
	statusProcessing: _('Processing lists'), statusRestarting: _('Restarting'), statusPaused: _('Paused'), statusStarting: _('Starting')
};

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('adblock-fast'), null), set.quiet(callStatus('adblock-fast'), {}), set.quiet(uci.load('firewall'), null),
			set.quiet(uci.load('https-dns-proxy'), null), set.quiet(callDoh('https-dns-proxy'), null), set.quiet(uci.load('cortex'), null) ]);
	},

	render([ , , st, , , doh ]) {
		this.st = st || {};
		this.doh = doh;
		this.root = E('div', { 'class': 'u-set' });
		this.draw();

		return this.root;
	},

	na(text, why) {
		return E('div', {}, [ set.chip(text, 'off'), E('div', { 'class': 'u-fhelp' }, [ why ]) ]);
	},

	/* resolver sections of https-dns-proxy */
	dohServers() {
		return uci.sections('https-dns-proxy', 'https-dns-proxy');
	},

	/* Encrypted DNS (https-dns-proxy): the switch, its state and the
	   servers. The switch is cortex.doh.enabled, applied by
	   /etc/init.d/cortex-doh (see there why not in https-dns-proxy). */
	encDns() {
		const redir = uci.get('firewall', 'cortex_dns_redirect');
		const redirect = (f) => {
			if (!redir) return;
			f.check('redirect', _('Redirect DNS'), redir.enabled == '1', _('Answer every device\'s DNS from the router'), { toggle: true,
				help: _('Devices with a hard-coded DNS server (8.8.8.8, say) are answered by the router instead, over IPv4 and IPv6, so Encrypted DNS and Ad Blocking cover them too. DNS over TLS (port 853) is blocked so they fall back to normal DNS. Apps that use DNS over HTTPS are not affected.') });
		};
		const saveRedirect = (v) => {
			if (!redir || v.redirect == null) return;
			set.put('firewall', 'cortex_dns_redirect', 'enabled', v.redirect ? '1' : '0');
			if (uci.get('firewall', 'cortex_dot_block'))
				set.put('firewall', 'cortex_dot_block', 'enabled', v.redirect ? '1' : '0');
		};

		if (!uci.get('https-dns-proxy', 'config')) {
			const f = new set.Form();
			f.text(_('Encrypted DNS'), this.na(_('Not installed'), _('Needs https-dns-proxy (with libcares and libev, about 0.15 MB more in the image).')));
			redirect(f);
			return [ redir ? set.editor({ flat: true, form: f, back: () => this.reload(), saved: () => this.reload(), save: saveRedirect }) : f.node ];
		}

		const on = uci.get('cortex', 'doh', 'enabled') != '0';
		const servers = this.dohServers();
		const all = Object.values(this.doh?.instances || {});
		const up = all.filter((i) => i.running).length;
		const f = new set.Form();

		f.check('doh', _('Encrypted DNS'), on, _('Send DNS lookups over HTTPS'), { toggle: true,
			help: _('The router answers every device\'s DNS queries and forwards them encrypted (DNS over HTTPS), over IPv4 and IPv6, so the ISP cannot read or change them. Off: lookups go in plain text to the DNS servers the ISP hands out.') });
		f.text(_('Status'), set.status(on && up > 0, !on ? _('Off') : up == 0 ? _('Stopped') :
			up < all.length ? _('Active (%d of %d servers)').format(up, all.length) : _('Active')));
		if (on && !servers.length)
			f.text('', set.info(_('No DoH server is configured: add one, or DNS stops working.')));
		redirect(f);

		return [
			set.editor({
				flat: true,
				form: f,
				back: () => this.reload(),
				saved: () => this.reload(),
				save: (v) => {
					if (!uci.get('cortex', 'doh'))
						uci.add('cortex', 'doh', 'doh');
					set.put('cortex', 'doh', 'enabled', v.doh ? '1' : '0');
					saveRedirect(v);
				}
			}),
			E('div', { 'class': 'u-doh-list' }, [
				set.table([
					[ _('DoH Server'), (s) => E('span', {}, [ E('strong', {}, [ nameOf(s.resolver_url) ]), E('div', { 'class': 'u-muted' }, [ s.resolver_url || '-' ]) ]) ],
					[ _('Bootstrap DNS'), (s) => E('span', { 'class': 'u-addrs' }, (s.bootstrap_dns || '').split(/[\s,]+/).filter(Boolean).map((a) => E('span', {}, [ a ]))) ],
					[ _('Status'), (s) => {
						const i = all.filter((x) => (x.command || []).indexOf(s.resolver_url) >= 0)[0];
						return set.status(!!i?.running, !on ? _('Off') : i?.running ? _('Running') : _('Stopped'));
					} ]
				], servers, (s) => this.editServer(s), _('No DoH servers.')),
				E('button', { 'type': 'button', 'class': 'btn u-doh-add', 'click': () => this.editServer(null) }, [ _('Add DoH Server') ])
			])
		];
	},

	/* one resolver section in the drawer: a known provider or a custom URL */
	editServer(s) {
		const f = new set.Form();
		const known = s ? providerOf(s.resolver_url) : PROVIDERS[0];
		const used = this.dohServers().filter((x) => x !== s).map((x) => x.resolver_url);
		const title = s ? nameOf(s.resolver_url) : _('Add DoH Server');

		f.select('provider', _('Provider'), known ? known[0] : 'custom',
			PROVIDERS.map((p) => [ p[0], p[1] ]).concat([ [ 'custom', _('Custom') ] ]), {
				validate: (v) => v != 'custom' && used.indexOf(PROVIDERS.filter((p) => p[0] == v)[0][2]) >= 0 ? _('This server is already in the list.') : null
			});
		f.input('url', _('Server URL'), known ? '' : s?.resolver_url || '', {
			placeholder: 'https://dns.example.com/dns-query',
			show: (v) => v.provider == 'custom',
			validate: (v, a) => {
				if (a.provider != 'custom') return null;
				if (!/^https:\/\/[a-zA-Z0-9.-]+(:\d{1,5})?\/\S*$/.test(v)) return _('Enter an https:// URL, e.g. https://dns.example.com/dns-query.');
				return used.indexOf(v) >= 0 ? _('This server is already in the list.') : null;
			}
		});
		f.input('boot', _('Bootstrap DNS'), known ? '' : s?.bootstrap_dns || '', {
			placeholder: '9.9.9.9, 2620:fe::fe',
			show: (v) => v.provider == 'custom',
			help: _('IPv4 and IPv6 addresses of plain DNS servers, used only to look up the server\'s own name. Separate them with commas. Empty: Cloudflare and Google.'),
			validate: (v, a) => a.provider != 'custom' || !v || v.split(/[\s,]+/).filter(Boolean).every(isIp) ? null : _('Enter IPv4 or IPv6 addresses, separated by commas.')
		});

		cui.drawer(title, (close) => set.editor({
			title: title, creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.reload(); },
			saved: () => { close(); this.reload(); },
			save: (v) => {
				const p = PROVIDERS.filter((x) => x[0] == v.provider)[0];
				let sid = s?.['.name'];

				if (!sid) {
					/* the next free listener port (dnsmasq forwards to it) */
					const ports = this.dohServers().map((x) => +x.listen_port).filter(Boolean);
					let port = 5053;
					while (ports.indexOf(port) >= 0) port++;
					sid = uci.add('https-dns-proxy', 'https-dns-proxy');
					set.put('https-dns-proxy', sid, 'listen_port', String(port));
				}
				set.put('https-dns-proxy', sid, 'resolver_url', p ? p[2] : v.url);
				set.put('https-dns-proxy', sid, 'bootstrap_dns', p ? p[3] : v.boot.split(/[\s,]+/).filter(Boolean).join(',') || null);
			},
			remove: s ? () => uci.remove('https-dns-proxy', s['.name']) : null,
			removeLabel: _('Remove Server')
		}));
	},

	reload() {
		for (const c of [ 'https-dns-proxy', 'cortex', 'firewall' ]) uci.unload(c);
		return Promise.all([ uci.load('https-dns-proxy'), uci.load('cortex'), set.quiet(uci.load('firewall'), null), set.quiet(callDoh('https-dns-proxy'), null) ])
			.then(([ , , , doh ]) => { this.doh = doh; this.draw(); });
	},

	threats() {
		const f = new set.Form();

		f.text(_('Region Blocking'), this.na(_('Not installed'), _('Needs banIP with GeoIP country sets (packages banip, gawk, libreadline8; about 0.4 MB more in the image, plus the country lists in RAM).')));
		f.text(_('Intrusion Prevention'), this.na(_('Unavailable'), _('This router has no intrusion detection engine. Snort 3 alone needs about 8 MB of flash and far more memory than this router has.')));

		return f.node;
	},

	content() {
		const cfg = uci.get('adblock-fast', 'config');

		if (!cfg)
			return [ set.info(_('Ad Blocking needs the adblock-fast package, which is not installed.')) ];

		const on = cfg.enabled == '1';
		const lists = uci.sections('adblock-fast', 'file_url');
		const used = lists.filter((l) => l.enabled != '0' && (l.action || 'block') == 'block').length;
		const st = this.st;
		const f = new set.Form();

		f.check('adblock', _('Ad Blocking'), on, _('Block ads and trackers for every device'), { toggle: true,
			help: _('Answers DNS queries for listed domains with nothing, through the router\'s DNS server. Devices with their own DNS server bypass it unless Redirect DNS (under DNS) is on.') });
		f.text(_('Status'), E('span', {}, [
			set.status(st.status == 'statusSuccess', STATUS[st.status] || (st.status ? st.status : _('Unknown'))),
			+st.entries ? ` · ${_('%d blocked domains').format(+st.entries)}` : ''
		]));
		f.text(_('Blocklists'), E('span', {}, [ _('%d of %d enabled').format(used, lists.length) ]));
		f.text(_('Allowed Domains'), E('span', {}, [ String(L.toArray(cfg.allowed_domain).length) ]));
		f.text(_('Blocked Domains'), E('span', {}, [ String(L.toArray(cfg.blocked_domain).length) ]));
		if (!used)
			f.text('', set.info(_('No blocklist is enabled yet: turn one on under Manage, or Ad Blocking has nothing to block.')));
		if (st.status != 'statusSuccess')
			f.text('', set.info(_('While the service is stopped, a change here takes effect at its next start: the next WAN connection or a reboot.')));

		return [ set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload('adblock-fast'); uci.load('adblock-fast').then(() => this.draw()); },
			saved: () => this.draw(),
			save: (v) => set.put('adblock-fast', 'config', 'enabled', v.adblock ? '1' : '0')
		}) ];
	},

	draw() {
		const installed = !!uci.get('adblock-fast', 'config');

		dom.content(this.root, [
			set.box(_('Threat Management'), 'shield', [
				E('p', { 'class': 'u-muted' }, [ _('Threat detection, Region Blocking and Intrusion Prevention.') ]),
				this.threats()
			]),
			set.box(_('DNS'), 'lock', [
				E('p', { 'class': 'u-muted' }, [ _('Encrypted DNS (DNS over HTTPS) for the router and every device, and DNS redirection for devices with their own DNS server.') ]),
				...this.encDns()
			]),
			set.box(_('Content Filter'), 'ban', [
				E('p', { 'class': 'u-muted' }, [ _('Block domains with DNS-level lists and Ad Blocking.') ]),
				...this.content()
			], installed ? [ [ _('Manage'), L.url('admin/services/adblock-fast') ] ] : null),
			set.box(_('Traffic Logging'), 'scroll-text', [
				E('p', { 'class': 'u-muted' }, [ _('Traffic per device and application, and the router\'s event log.') ])
			], [ [ _('Insights'), L.url('admin/insights') ], [ _('Logs'), L.url('admin/status/logs/events') ] ])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
