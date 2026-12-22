'use strict';
'require view';
'require dom';
'require rpc';
'require uci';
'require cortex.set as set';
'require cortex.page.parental as parental';
'require cortex.ui as cui';

/*
 * Settings > CyberSecure (UniFi Network 11.1): Threat Management, Content
 * Filter and Traffic Logging. Ad Blocking is adblock-fast (switch staged as
 * UCI, status from its rpcd plugin); features this router has no package
 * for say so and why. Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'luci.adblock-fast', method: 'getInitStatus', params: [ 'name' ], expect: { 'adblock-fast': {} } });
/* Region Blocking (banIP); rc init starts and stops the service */
const callRegion = rpc.declare({ object: 'cortex.extra', method: 'region' });
const callRegionSet = rpc.declare({ object: 'cortex.extra', method: 'region_set', params: [ 'on', 'countries', 'both' ] });
const callInit = rpc.declare({ object: 'rc', method: 'init', params: [ 'name', 'action' ] });
/* procd's view of the DoH proxy: one instance per resolver */
const callDoh = rpc.declare({ object: 'service', method: 'list', params: [ 'name' ], expect: { 'https-dns-proxy': {} } });

/* DoH providers: resolver URL and the IPv4 + IPv6 addresses the proxy
   uses to look up the resolver's own name (bootstrap), so DNS over HTTPS
   works on either IP version */
/* the type of a DoH server that is switched off */
const DOH_OFF = 'neophoenix_off';

const PROVIDERS = [
	[ 'cloudflare', 'Cloudflare', 'https://cloudflare-dns.com/dns-query', '1.1.1.1,1.0.0.1,2606:4700:4700::1111,2606:4700:4700::1001' ],
	[ 'cloudflare-security', _('Cloudflare (malware blocking)'), 'https://security.cloudflare-dns.com/dns-query', '1.1.1.2,1.0.0.2,2606:4700:4700::1112,2606:4700:4700::1002' ],
	[ 'cloudflare-family', _('Cloudflare (malware and adult content blocking)'), 'https://family.cloudflare-dns.com/dns-query', '1.1.1.3,1.0.0.3,2606:4700:4700::1113,2606:4700:4700::1003' ],
	[ 'google', 'Google', 'https://dns.google/dns-query', '8.8.8.8,8.8.4.4,2001:4860:4860::8888,2001:4860:4860::8844' ],
	[ 'quad9', _('Quad9 (malware blocking)'), 'https://dns.quad9.net/dns-query', '9.9.9.9,149.112.112.112,2620:fe::fe,2620:fe::9' ],
	[ 'adguard', _('AdGuard (ad blocking)'), 'https://dns.adguard-dns.com/dns-query', '94.140.14.14,94.140.15.15,2a10:50c0::ad1:ff,2a10:50c0::ad2:ff' ],
	[ 'quad9-plain', _('Quad9 (no blocking)'), 'https://dns10.quad9.net/dns-query', '9.9.9.10,149.112.112.10,2620:fe::10,2620:fe::fe:10' ],
	[ 'adguard-family', _('AdGuard (ads and adult content blocking)'), 'https://family.adguard-dns.com/dns-query', '94.140.14.15,94.140.15.16,2a10:50c0::bad1:ff,2a10:50c0::bad2:ff' ],
	[ 'controld', 'Control D', 'https://freedns.controld.com/p0', '76.76.2.0,76.76.10.0,2606:1a40::,2606:1a40:1::' ],
	[ 'controld-ads', _('Control D (ads and malware blocking)'), 'https://freedns.controld.com/p2', '76.76.2.2,76.76.10.2,2606:1a40::2,2606:1a40:1::2' ],
	[ 'dns4eu', _('DNS4EU (malware blocking)'), 'https://protective.joindns4.eu/dns-query', '86.54.11.1,86.54.11.201,2a13:1001::86:54:11:1,2a13:1001::86:54:11:201' ],
	[ 'dns4eu-ads', _('DNS4EU (ads and malware blocking)'), 'https://noads.joindns4.eu/dns-query', '86.54.11.13,86.54.11.213,2a13:1001::86:54:11:13,2a13:1001::86:54:11:213' ],
	[ 'cleanbrowsing', _('CleanBrowsing (malware blocking)'), 'https://doh.cleanbrowsing.org/doh/security-filter/', '185.228.168.9,185.228.169.9,2a0d:2a00:1::2,2a0d:2a00:2::2' ],
	[ 'cleanbrowsing-family', _('CleanBrowsing (family filter)'), 'https://doh.cleanbrowsing.org/doh/family-filter/', '185.228.168.168,185.228.169.168,2a0d:2a00:1::,2a0d:2a00:2::' ],
	[ 'opendns', 'OpenDNS', 'https://doh.opendns.com/dns-query', '208.67.222.222,208.67.220.220,2620:119:35::35,2620:119:53::53' ]
];
/* servers their owner has switched off for good: not offered, and said so where one is still in the list */
const CLOSED = [ [ /^https:\/\/([a-z]+\.)?dns\.mullvad\.net\//, 'Mullvad' ] ];
const closed = (url) => CLOSED.filter((c) => c[0].test(url || ''))[0];
const providerOf = (url) => PROVIDERS.filter((p) => p[2] == url)[0];
const hostOf = (url) => (/^https:\/\/([^/:]+)/.exec(url || '') || [])[1] || url || '';
const nameOf = (url) => providerOf(url)?.[1] || closed(url)?.[1] || hostOf(url);
const IP6 = /^[0-9a-fA-F:]+$/;
const isIp = (a) => set.IP4.test(a) || (IP6.test(a) && a.indexOf(':') >= 0);

const STATUS = {
	statusSuccess: _('Active'), statusStopped: _('Stopped'), statusFail: _('Failed'), statusDownloading: _('Downloading lists'),
	statusProcessing: _('Processing lists'), statusRestarting: _('Restarting'), statusPaused: _('Paused'), statusStarting: _('Starting')
};

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('adblock-fast'), null), set.quiet(callStatus('adblock-fast'), {}), set.quiet(uci.load('firewall'), null),
			set.quiet(uci.load('https-dns-proxy'), null), set.quiet(callDoh('https-dns-proxy'), null), set.quiet(uci.load('cortex'), null), set.quiet(callRegion(), null), parental.load(), set.quiet(uci.load('dhcp'), null) ]);
	},

	render([ , , st, , , doh, , region, pc ]) {
		this.pc = pc;
		this.st = st || {};
		this.region = region || {};
		this.doh = doh;
		this.root = E('div', { 'class': 'u-set' });
		this.draw();

		return this.root;
	},

	na(text, why) {
		return E('div', {}, [ set.chip(text, 'off'), E('div', { 'class': 'u-fhelp' }, [ why ]) ]);
	},

	/* resolver sections of https-dns-proxy, the ones switched off too. The
	   proxy has no switch per server and starts every section of its own type:
	   one that is off keeps its settings under another type (DOH_OFF). In the
	   order of their ports, so a row stays where it is */
	dohServers() {
		return uci.sections('https-dns-proxy', 'https-dns-proxy').concat(uci.sections('https-dns-proxy', DOH_OFF))
			.sort((a, b) => (+a.listen_port || 0) - (+b.listen_port || 0));
	},

	dohIsOn(s) {
		return s['.type'] != DOH_OFF;
	},

	/* a server on or off: its section under the other type */
	dohSwitch(url, on) {
		const s = this.dohServers().filter((x) => x.resolver_url == url)[0];

		if (!s || this.dohIsOn(s) == on) return;
		const sid = uci.add('https-dns-proxy', on ? 'https-dns-proxy' : DOH_OFF);
		Object.keys(s).filter((k) => k[0] != '.').forEach((k) => uci.set('https-dns-proxy', sid, k, s[k]));
		uci.remove('https-dns-proxy', s['.name']);
	},

	/* Encrypted DNS (https-dns-proxy): the switch, its state and the
	   servers. The switch is cortex.doh.enabled, applied by
	   /etc/init.d/cortex-doh (see there why not in https-dns-proxy). */
	encDns() {
		const redir = uci.get('firewall', 'cortex_dns_redirect');
		/* dnsmasq (the router's DNS server), both off by default:
		   - Query All DNS Servers (allservers): every query goes to all of
		     its upstream servers at once and the first answer is used;
		   - DNSSEC (dnssec): answers of signed domains are checked, forged
		     or broken ones are refused (dnsmasq-full; the clock check waits
		     for the time sync after boot). */
		const dm = uci.sections('dhcp', 'dnsmasq')[0];
		const dnsmasqOpts = (f) => {
			if (!dm) return;
			f.check('allservers', _('Query All DNS Servers'), dm.allservers == '1', _('Ask every DNS server at once and use the fastest answer'), { toggle: true,
				help: _('The router sends each lookup to all of its DNS servers (Encrypted DNS servers, or the ones the Internet connection gives) at the same time and uses whichever answers first. Faster when one server is slow; more queries go out.') });
			f.check('dnssec', _('DNSSEC'), dm.dnssec == '1', _('Check that DNS answers are genuine'), { toggle: true,
				help: _('For domains that sign their records, the router checks the signatures and refuses forged or damaged answers. A DNS server that strips signatures then makes those domains fail to load.') });
		};
		const saveDnsmasq = (v) => {
			if (!dm || v.allservers == null) return;
			set.put('dhcp', dm['.name'], 'allservers', v.allservers ? '1' : null);
			set.put('dhcp', dm['.name'], 'dnssec', v.dnssec ? '1' : null);
			set.put('dhcp', dm['.name'], 'dnsseccheckunsigned', v.dnssec ? '1' : null);
		};
		const redirect = (f) => {
			dnsmasqOpts(f);
			if (!redir) return;
			f.check('redirect', _('Redirect DNS'), redir.enabled == '1', _('Answer every device\'s DNS from the router'), { toggle: true,
				help: _('Devices with a hard-coded DNS server (8.8.8.8, say) are answered by the router instead, over IPv4 and IPv6, so Encrypted DNS and Ad Blocking cover them too. DNS over TLS (port 853) is blocked so they fall back to normal DNS. Apps that use DNS over HTTPS are not affected.') });
		};
		const saveRedirect = (v) => {
			saveDnsmasq(v);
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
		if (on && !servers.some((s) => this.dohIsOn(s)))
			f.text('', set.info(_('No DoH server is configured: add one, or DNS stops working.')));
		servers.filter((s) => closed(s.resolver_url)).forEach((s) => f.text('', set.info(_('%s has closed this DNS service, so it answers nothing any more. Add another server, then turn it off.').format(nameOf(s.resolver_url)))));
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
					[ _('DoH Server'), (s) => E('span', {}, [ E('strong', {}, [ nameOf(s.resolver_url) ]), s.force_http3 == '1' ? E('span', { 'class': 'u-muted' }, [ ' · HTTP/3' ]) : '', E('div', { 'class': 'u-muted' }, [ s.resolver_url || '-' ]) ]) ],
					[ _('Bootstrap DNS'), (s) => E('span', { 'class': 'u-addrs' }, (s.bootstrap_dns || '').split(/[\s,]+/).filter(Boolean).map((a) => E('span', {}, [ a ]))) ],
					[ _('Status'), (s) => {
						const i = all.filter((x) => (x.command || []).indexOf(s.resolver_url) >= 0)[0];
						return set.status(!!i?.running, !on || !this.dohIsOn(s) ? _('Off') : i?.running ? _('Running') : _('Stopped'));
					} ],
					[ _('Use'), (s) => set.vpnSwitch(_('Use %s').format(nameOf(s.resolver_url)), _('Send DNS lookups to this server. Off: it stays in the list with its settings.'),
						() => this.dohServers().some((x) => x.resolver_url == s.resolver_url && this.dohIsOn(x)),
						(v) => this.dohSwitch(s.resolver_url, v),
						(v) => !v && on && this.dohServers().filter((x) => this.dohIsOn(x)).length < 2 ?
							_('This is the only server in use. Turn on another one first, or turn Encrypted DNS off.') : null,
						(v) => {
							/* the proxy restarts with the servers in use */
							window.setTimeout(() => this.reload(), 4000);
							return [ 'ok', (v ? _('%s is used for DNS lookups.') : _('%s is no longer used.')).format(nameOf(s.resolver_url)) ];
						}) ]
				], servers, (s) => this.editServer(s), _('No DoH servers.')),
				E('button', { 'type': 'button', 'class': 'btn u-doh-add', 'click': () => this.editServer(null) }, [ _('Add DoH Server') ])
			])
		];
	},

	/* one resolver section in the drawer: a known provider or a custom URL */
	editServer(s) {
		const f = new set.Form();
		const known = s ? providerOf(s.resolver_url) : PROVIDERS[0];
		const used = this.dohServers().filter((x) => x['.name'] != s?.['.name']).map((x) => x.resolver_url);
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
		/* https-dns-proxy -q: libcurl asks over QUIC first and takes HTTP/2 where
		   that gets no answer */
		f.check('h3', _('HTTP/3'), s?.force_http3 == '1', _('Use DNS over HTTP/3 (DoH3)'), { toggle: true,
			help: _('Lookups go over QUIC (UDP port 443), which copes better with lost packets on WiFi and mobile connections. Where the server or the network does not allow it, the router uses normal DNS over HTTPS.') });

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
				set.put('https-dns-proxy', sid, 'force_http3', v.h3 ? '1' : null);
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

	/*
	 * Region Blocking: banIP's country feed. The address ranges of the
	 * chosen countries (ipdeny.com, refreshed when banIP restarts) sit in
	 * nftables sets; only the first packet of a connection is checked, so
	 * the CPU cost is small. Inbound blocks connections from those
	 * countries to this router and its forwarded ports; both directions
	 * also stops devices here from reaching them. Saved at once.
	 */
	threats() {
		const r = this.region;

		if (!r.installed)
			return E('div', { 'class': 'u-form' }, [ E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ _('Region Blocking') ]),
				E('div', { 'class': 'u-fctl' }, [ this.na(_('Not installed'), _('banIP is not installed in this firmware.')) ]) ]) ]);

		const names = {};
		(r.list || []).forEach(([ c, n ]) => names[c] = n);
		let picked = (r.countries || []).filter((c) => names[c]);
		const row = (label, ctl) => E('div', { 'class': 'u-frow' }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl' }, ctl) ]);
		const on = E('input', { 'type': 'checkbox', 'class': 'u-toggle', 'role': 'switch', 'checked': r.on ? '' : null });
		const chips = E('div', { 'class': 'u-rgn-chips' });
		const add = E('select', { 'class': 'cbi-input-select', 'aria-label': _('Add a country') });
		const dir = (v, t) => E('label', { 'class': 'u-fcheck' }, [ E('input', { 'type': 'radio', 'name': 'u-rgn-dir', 'value': v, 'checked': (v == 'both') == !!r.both ? '' : null }), E('span', {}, [ t ]) ]);
		const dirs = E('div', { 'class': 'u-fradios' }, [ dir('in', _('Incoming only')), dir('both', _('Both directions')) ]);
		const msg = E('div', { 'class': 'u-fhelp', 'role': 'status', 'style': 'margin-top:8px' });
		const say = (t, bad) => { msg.style.color = bad ? 'var(--u-red)' : ''; dom.content(msg, [ t ]); };
		const fill = () => {
			dom.content(chips, picked.length ? picked.map((c) => E('span', { 'class': 'u-chip u-rgn-chip' }, [ `${names[c]} (${c.toUpperCase()})`,
				E('button', { 'type': 'button', 'class': 'u-rgn-x', 'aria-label': _('Remove %s').format(names[c]),
					'click': () => { picked = picked.filter((x) => x != c); fill(); } }, [ '×' ]) ])) :
				[ E('span', { 'class': 'u-muted' }, [ _('No countries yet.') ]) ]);
			dom.content(add, [ E('option', { 'value': '' }, [ _('Add a country…') ]) ].concat((r.list || []).filter(([ c ]) => picked.indexOf(c) < 0)
				.sort((x, y) => x[1].localeCompare(y[1])).map(([ c, n ]) => E('option', { 'value': c }, [ `${n} (${c.toUpperCase()})` ]))));
		};
		add.addEventListener('change', () => { if (add.value) { picked.push(add.value); fill(); } });
		fill();

		const state = () => r.on ? (r.active ? set.chip(_('Active'), 'on') : set.chip(_('Starting'), 'off')) : set.chip(_('Off'), 'off');
		const save = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => {
			const v = { on: on.checked, countries: picked, both: dirs.querySelector('input:checked')?.value == 'both' };
			if (v.on && !v.countries.length) return say(_('Pick at least one country.'), true);
			save.disabled = true;
			say(v.on ? _('Saving and loading the country lists…') : _('Saving…'));
			callRegionSet(v.on, v.countries, v.both).then((res) => {
				if (!res?.ok) throw new Error(res?.error || _('No answer.'));
				return (res.run ? callInit('banip', 'enable').then(() => callInit('banip', 'restart')) :
					callInit('banip', 'stop').then(() => callInit('banip', 'disable'))).then(() => res);
			}).then(() => {
				/* banIP loads the lists after the call returns: ask until the sets are there */
				let n = 0;
				const poll = () => callRegion().then((x) => {
					this.region = x || {};
					if (v.on && !x?.active && ++n < 30) return new Promise((ok) => setTimeout(ok, 2000)).then(poll);
					save.disabled = false;
					this.draw();
				});
				return poll();
			}).catch((e) => { save.disabled = false; say(e.message || String(e), true); });
		} }, [ _('Save') ]);

		return E('div', { 'class': 'u-form' }, [
			row(_('Region Blocking'), [ E('label', { 'class': 'u-fcheck u-ftoggle' }, [ E('span', {}, [ _('Block traffic from the countries below') ]), on ]),
				E('div', { 'class': 'u-fhelp' }, [ _('Uses the address ranges of each country (ipdeny.com), updated when the service restarts. Only the first packet of a connection is checked, so it costs little CPU. The lists take a few MB of memory for large countries.') ]) ]),
			row(_('Status'), [ state() ]),
			row(_('Countries'), [ chips, E('div', { 'style': 'margin-top:8px;max-width:360px' }, [ add ]) ]),
			row(_('Direction'), [ dirs, E('div', { 'class': 'u-fhelp' }, [ _('Incoming only: nobody in these countries can reach this router or its forwarded ports. Both directions: devices here cannot reach them either.') ]) ]),
			row('', [ save, msg ])
		]);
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
				E('p', { 'class': 'u-muted' }, [ _('Block traffic from chosen countries.') ]),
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
			/* Parental Controls (was its own page) */
			this.pcNode ??= parental.render(this.pc),
			set.box(_('Traffic Logging'), 'scroll-text', [
				E('p', { 'class': 'u-muted' }, [ _('Traffic per device and application, and the router\'s event log.') ])
			], [ [ _('Insights'), L.url('admin/insights') ], [ _('Logs'), L.url('admin/status/logs/events') ] ])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
