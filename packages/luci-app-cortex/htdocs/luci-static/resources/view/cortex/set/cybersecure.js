'use strict';
'require view';
'require dom';
'require poll';
'require rpc';
'require uci';
'require cortex.set as set';
'require cortex.page.parental as parental';
'require cortex.ui as cui';
'require cortex.doh as doh';

/*
 * Settings > CyberSecure: DNS, Threat Management, Content Filter and Traffic
 * Logging. Ad Blocking is adblock-fast (switch staged as
 * UCI, status from its rpcd plugin); features this router has no package
 * for say so and why. Licensed to the public under the Apache License 2.0.
 */

const callStatus = rpc.declare({ object: 'luci.adblock-fast', method: 'getInitStatus', params: [ 'name' ], expect: { 'adblock-fast': {} } });
/* Region Blocking (banIP); rc init starts and stops the service */
const callRegion = rpc.declare({ object: 'cortex.extra', method: 'region' });
const callRegionSet = rpc.declare({ object: 'cortex.extra', method: 'region_set', params: [ 'on', 'countries', 'both' ] });
const callInit = rpc.declare({ object: 'rc', method: 'init', params: [ 'name', 'action' ] });
/* the DNS servers in use and how each is asked; the connections' own */
const callDns = rpc.declare({ object: 'cortex.dns', method: 'status', expect: { '': {} } });
const callDump = rpc.declare({ object: 'network.interface', method: 'dump', expect: { 'interface': [] } });

/* the type of a DoH server that is switched off */
const DOH_OFF = 'neophoenix_off';

const { PROVIDERS, OWN, ownId, closed, providerOf, nameOf, hostOf } = doh;
const IP6 = /^[0-9a-fA-F:]+$/;
const isIp = (a) => set.IP4.test(a) || (IP6.test(a) && a.indexOf(':') >= 0);

const STATUS = {
	statusSuccess: _('Active'), statusStopped: _('Stopped'), statusFail: _('Failed'), statusDownloading: _('Downloading lists'),
	statusProcessing: _('Processing lists'), statusRestarting: _('Restarting'), statusPaused: _('Paused'), statusStarting: _('Starting')
};

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), set.quiet(uci.load('adblock-fast'), null), set.quiet(callStatus('adblock-fast'), {}), set.quiet(uci.load('firewall'), null),
			set.quiet(uci.load('https-dns-proxy'), null), set.quiet(callDns(), {}), set.quiet(uci.load('cortex'), null), set.quiet(callRegion(), null), parental.load(), set.quiet(uci.load('dhcp'), null), set.quiet(callDump(), []) ]);
	},

	render([ , , st, , , dns, , region, pc, , dump ]) {
		this.pc = pc;
		this.st = st || {};
		this.region = region || {};
		this.dns = dns || {};
		this.dump = dump || [];
		this.root = E('div', { 'class': 'u-set' });
		this.draw();
		/* the state of the DNS servers follows by itself. Only that box, and not
		   while a switch is being applied: the rest may hold unsaved input */
		poll.add(() => set.quiet(callDns(), null).then((d) => {
			if (!d?.servers || document.documentElement.classList.contains('u-switching') || this.dnsEl?.querySelector('.u-spin')) return;
			if (this.dnsKey(d) == this.dnsKey(this.dns)) return;
			this.dns = d;
			this.dnsDraw();
		}), 5);

		return this.root;
	},

	dnsKey: (d) => JSON.stringify([ d?.fallback, d?.connecting, (d?.servers || []).map((s) => [ s.url, s.proto, s.up, s.addr, s.peers ]) ]),

	/* what has the keyboard focus keeps it */
	dnsDraw() {
		const all = () => [ ...this.dnsEl.querySelectorAll('input, button') ], at = all().indexOf(document.activeElement);
		dom.content(this.dnsEl, this.dnsSection());
		if (at >= 0) all()[at]?.focus({ preventScroll: true });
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

	/*
	 * DNS: how the router asks for names. One protocol at a time: the
	 * connections' own servers, or the list below over HTTPS (DoH), HTTP/3
	 * (DoH3) or TLS (DoT). cortex.doh.enabled and cortex.doh.proto, applied
	 * by /etc/init.d/cortex-doh; HTTP/3 is an option of each server in
	 * https-dns-proxy, set for all of them with the switch.
	 */
	proto() {
		if (uci.get('cortex', 'doh', 'enabled') == '0' || !uci.get('https-dns-proxy', 'config')) return 'plain';
		const p = uci.get('cortex', 'doh', 'proto');
		if (p) return p;
		/* set before there was a choice: HTTP/3 was a setting of each server */
		const used = this.dohServers().filter((s) => this.dohIsOn(s));
		return used.length && used.every((s) => s.force_http3 == '1') ? 'doh3' : 'doh';
	},

	canDot(s) {
		return !!providerOf(s.resolver_url) || !!(s.dot_host && s.dot_addr);
	},

	/* why server s must stay as it is: without it nothing in use could be asked
	   the way chosen, and DNS went out unencrypted (the DNS guard's fallback) */
	lastOne(s) {
		const p = this.proto();
		return p != 'plain' && this.dohIsOn(s) && !this.dohServers().some((x) => x['.name'] != s['.name'] && this.dohIsOn(x) && (p != 'dot' || this.canDot(x))) ?
			_('This is the only server in use. Turn on another one first, or switch to Automatic.') : null;
	},

	setProto(p) {
		if (!uci.get('cortex', 'doh')) uci.add('cortex', 'doh', 'doh');
		set.put('cortex', 'doh', 'enabled', p == 'plain' ? '0' : '1');
		if (p == 'plain') return;
		set.put('cortex', 'doh', 'proto', p);
		if (p != 'dot') this.dohServers().forEach((s) => set.put('https-dns-proxy', s['.name'], 'force_http3', p == 'doh3' ? '1' : null));
	},

	/* after a switch: do the servers answer the way that was chosen? */
	async dnsWorks(p) {
		const names = { plain: _('without encryption'), doh: _('over HTTPS'), doh3: _('over HTTP/3'), dot: _('over TLS') };
		let d = {};

		for (let i = 0; i < 12; i++) {
			await new Promise((ok) => window.setTimeout(ok, 1500));
			d = await L.resolveDefault(callDns(), {});
			const l = d.servers || [];
			const good = d.connecting ? [] : l.filter((x) => x.up && (p == 'plain' ? !x.url : p == 'dot' ? x.proto == 'dot' : x.proto == 'doh' || x.proto == 'doh3'));
			if (good.length && good.length == l.length) {
				await this.reload();
				return p == 'doh3' && good.every((x) => x.peer && x.proto == 'doh') ?
					[ 'ok', _('DNS is encrypted. HTTP/3 does not get through now, so the servers are asked over HTTP/2 (DoH).') ] :
					[ 'ok', _('DNS lookups go out %s now.').format(names[p]) ];
			}
		}
		await this.reload();
		return [ 'warn', _('Saved, but the DNS servers do not answer this way yet. If it stays so, choose another protocol: this network may block it.') ];
	},

	dnsRow(title, badge, text, servers, sw, on) {
		return E('div', { 'class': `u-dnsr${on ? ' on' : ''}` }, [
			E('div', { 'class': 'u-dnsr-t' }, [ E('strong', {}, [].concat(title, badge || '')), E('div', {}, [ text ]) ]),
			servers ? E('div', { 'class': 'u-dnsr-s' }, servers.map((s) => E('span', {}, [ s ]))) : '',
			sw
		]);
	},

	dnsSection() {
		const have = !!uci.get('https-dns-proxy', 'config');
		const now = this.proto(), servers = this.dohServers(), used = servers.filter((s) => this.dohIsOn(s));
		const live = this.dns.servers || [];
		const short = (s) => nameOf(s.resolver_url).replace(/ \(.*\)$/, '');
		const uniq = (l) => l.filter((x, i) => x && l.indexOf(x) == i);
		/* the connections' own servers, of tunnels none */
		const own = uniq([].concat(...this.dump.filter((i) => i.up && (i.route || []).some((r) => r.mask === 0) && !/^(wireguard|amneziawg|openvpn)$/.test(i.proto)).map((i) => i['dns-server'] || [])));
		const names = (l) => l.length ? uniq(l.map(short)) : [ _('No server') ];
		const vpn = now == 'plain' && live.some((x) => x.proto == 'vpn');
		const state = (p) => {
			if (p != now) return '';
			if (p == 'plain') return set.chip(vpn ? _('Through the VPN') : _('In use'), vpn ? 'off' : null);
			if (!used.length) return set.chip(_('No server: plain DNS meanwhile'), 'bad');
			if (this.dns.connecting) return set.chip(_('Connecting…'), 'off');
			if (this.dns.fallback) return set.chip(_('Not answering: plain DNS meanwhile'), 'bad');
			return live.some((x) => x.up && x.url) ? E('span', { 'class': 'u-chip' }, [ _('In use') ]) : set.chip(_('Not running'), 'bad');
		};
		const sw = (p, name) => set.vpnSwitch(name, p == 'plain' ? _('Use the DNS servers of your Internet connection') : _('Use %s for all DNS lookups. The other protocols turn off.').format(name),
			() => this.proto() == p,
			(v) => this.setProto(v ? p : 'plain'),
			(v) => {
				if (p == 'plain') return v ? null : _('One way has to stay on. To encrypt DNS, turn on DoH, DoH3 or DoT.');
				if (!v) return null;
				if (!this.dohServers().some((s) => this.dohIsOn(s))) return _('No DNS server is in use. Add one or turn one on in the list below first.');
				if (p == 'dot' && !this.dohServers().some((s) => this.dohIsOn(s) && this.canDot(s)))
					return _('None of the servers in use has its DNS over TLS name and addresses. Open one in the list below and enter them.');
				return null;
			},
			(v) => this.dnsWorks(v ? p : 'plain'));
		const row = (p, title, name, text, l) => this.dnsRow([ p == 'plain' ? '' : cui.icon('lock'), title ], state(p), text, l, sw(p, name), p == now);
		const out = [
			E('div', { 'class': 'u-dnsl' }, [
				row('plain', _('Automatic (not encrypted)'), _('Automatic'),
					_('The DNS servers your provider hands out, or the ones you set in Settings › Internet. Your provider can read and change every name you look up.'),
					own.length ? own : [ _('None right now') ]),
				...(have ? [
					row('doh', _('DoH · DNS over HTTPS'), 'DoH', _('Encrypted, and looks like normal web traffic, so it works on almost every network. The best choice for most people.'), names(used)),
					row('doh3', _('DoH3 · DNS over HTTP/3'), 'DoH3', _('DoH over the newer HTTP/3. Quicker on weak WiFi and mobile connections. Where HTTP/3 is blocked, or while Zapret Unblocking is on, DoH is used instead.'), names(used)),
					row('dot', _('DoT · DNS over TLS'), 'DoT', _('Encrypted on a port of its own (853). As private as DoH, but hotels, offices and some providers block that port.'), names(used.filter((s) => this.canDot(s))))
				] : [])
			])
		];

		if (!have) out.push(set.info(_('Encrypted DNS needs https-dns-proxy, which is not installed.')));
		else out.push(
			E('div', { 'class': 'u-dnsh' }, [ _('Encrypted DNS Servers') ]),
			E('p', { 'class': 'u-muted' }, [ _('Used by DoH, DoH3 and DoT. Each one answers for IPv4 and IPv6 websites alike, and is reached at all the addresses shown: if one does not answer, the next is used. Green: connected now. The others are backups. With two or more servers, a whole provider can fail and names still open.') ]),
			...servers.filter((s) => closed(s.resolver_url)).map((s) => set.info(_('%s has closed this DNS service, so it answers nothing any more. Add another server, then turn it off.').format(nameOf(s.resolver_url)))),
			E('div', { 'class': 'u-doh-list', 'style': 'margin-top:0' }, [
				set.table([
					[ _('Server'), (s) => E('span', {}, [ E('strong', {}, [ nameOf(s.resolver_url) ]), E('div', { 'class': 'u-muted' }, [ hostOf(s.resolver_url) || '-' ]) ]) ],
					[ _('Addresses'), (s) => {
						const x = now != 'plain' && this.dohIsOn(s) ? live.filter((y) => y.url == s.resolver_url)[0] : null;
						const l = doh.addrs(s, now, s.force_ip_family);
						if (!l.length) return E('span', { 'class': 'u-muted' }, [ x?.peer || _('Looked up by name') ]);
						const line = (name, want) => {
							const a = l.filter((y) => (y.indexOf(':') >= 0) == want);
							return a.length ? E('div', { 'class': 'u-dnsad' }, [ E('span', { 'class': 'u-muted' }, [ name ]), E('span', {}, a.map((y) => E('span', (x?.peers || [ x?.peer ]).includes(y) ? { 'class': 'on', 'data-tip': _('Connected now') } : {}, [ y ]))) ]) : '';
						};
						return E('div', {}, [ line('IPv4', false), line('IPv6', true) ]);
					} ],
					[ _('Status'), (s) => {
						if (now == 'plain' || !this.dohIsOn(s)) return set.status(false, _('Off'));
						if (now == 'dot' && !this.canDot(s)) return set.status(false, _('Not with DoT'));
						const x = live.filter((y) => y.url == s.resolver_url)[0];
						return set.status(!!x?.up, x?.up ? _('Running') : _('Stopped'));
					} ],
					[ _('Use'), (s) => set.vpnSwitch(_('Use %s').format(nameOf(s.resolver_url)), _('Send DNS lookups to this server. Off: it stays in the list with its settings.'),
						() => this.dohServers().some((x) => x.resolver_url == s.resolver_url && this.dohIsOn(x)),
						(v) => this.dohSwitch(s.resolver_url, v),
						(v) => v ? null : this.lastOne(this.dohServers().filter((x) => x.resolver_url == s.resolver_url)[0] || s),
						async (v) => {
							/* the servers in use are started again */
							await new Promise((ok) => window.setTimeout(ok, now == 'plain' ? 0 : 4000));
							await this.reload();
							return [ 'ok', (v ? _('%s is used for DNS lookups.') : _('%s is no longer used.')).format(nameOf(s.resolver_url)) ];
						}) ]
				], servers, (s) => this.editServer(s), _('No servers yet.')),
				E('button', { 'type': 'button', 'class': 'btn u-doh-add', 'click': () => this.editServer(null) }, [ _('Add DNS Server') ])
			]));

		return out.concat(this.dnsOptions());
	},

	/* what goes with every protocol. Redirect DNS: firewall rules; the other two
	   are dnsmasq's (allservers; dnssec, whose clock check waits for the time
	   sync after boot) */
	dnsOptions() {
		const redir = uci.get('firewall', 'cortex_dns_redirect'), dm = uci.sections('dhcp', 'dnsmasq')[0];
		const now = this.proto();
		const opt = (title, text, on, put, badge) => this.dnsRow(title, badge, text, null, set.vpnSwitch(title, title, on, put, null,
			async () => { await this.reload(); return [ 'ok', _('Saved. Your changes are active.') ]; }));
		const rows = [];

		if (redir) rows.push(opt(_('Redirect DNS'),
			now == 'plain' ? _('Devices with a DNS server of their own (8.8.8.8, say) are answered by this router too, so Ad Blocking covers them. DNS over TLS from devices is blocked. Apps with their own DNS over HTTPS are not affected.') :
				_('Devices with a DNS server of their own are answered by this router too. An encrypted protocol already does this; the switch keeps it on with Automatic as well.'),
			() => uci.get('firewall', 'cortex_dns_redirect', 'enabled') == '1',
			(v) => [ 'cortex_dns_redirect', 'cortex_dot_block' ].forEach((r) => { if (uci.get('firewall', r)) set.put('firewall', r, 'enabled', v ? '1' : '0'); })));
		if (now != 'plain') rows.push(opt(_('Encrypted DNS Only'),
			_('Never uses plain DNS: until the encrypted servers answer, no names open. Off: after a minute without an answer the servers of your connection are asked meanwhile, and at once where a hotel or café shows its login page. With this on, such a login page may not open.'),
			() => uci.get('cortex', 'doh', 'strict') == '1', (v) => set.put('cortex', 'doh', 'strict', v ? '1' : null)));
		if (dm) {
			const get = (o) => uci.sections('dhcp', 'dnsmasq')[0]?.[o] == '1';
			rows.push(opt(_('DNSSEC'), _('Checks the signature of names that have one and refuses forged answers. With a DNS server that strips signatures those names stop opening.'),
				() => get('dnssec'), (v) => { set.put('dhcp', dm['.name'], 'dnssec', v ? '1' : null); set.put('dhcp', dm['.name'], 'dnsseccheckunsigned', v ? '1' : null); }));
			rows.push(opt(_('Query All DNS Servers'), _('Asks every DNS server at once and takes the first answer. Quicker when one is slow, but more queries go out.'),
				() => get('allservers'), (v) => set.put('dhcp', dm['.name'], 'allservers', v ? '1' : null)));
		}

		return rows.length ? [ E('div', { 'class': 'u-dnsh' }, [ _('Options') ]), E('div', { 'class': 'u-dnsl' }, rows) ] : [];
	},

	/* one server in the drawer: a known provider or the user's own */
	editServer(s) {
		const f = new set.Form(() => fams());
		const known = s ? providerOf(s.resolver_url) : PROVIDERS[0], mine = s ? ownId(s.resolver_url) : null;
		const used = this.dohServers().filter((x) => x['.name'] != s?.['.name']).map((x) => x.resolver_url);
		const title = s ? nameOf(s.resolver_url) : _('Add DNS Server');
		const own = { show: (v) => v.provider == 'custom' };
		const ips = (v) => v.split(/[\s,]+/).filter(Boolean);

		f.select('provider', _('Provider'), known ? known[0] : mine ? 'controld-own' : 'custom',
			PROVIDERS.filter((p) => used.indexOf(p[2]) < 0).map((p) => [ p[0], p[1] ]).concat([ [ 'controld-own', _('Control D (my profile)') ], [ 'custom', _('Custom') ] ]));
		/* the ID alone, or the whole address as Control D shows it */
		const idOf = (v) => (/^(?:https:\/\/dns\.controld\.com\/)?([a-z0-9]{4,32})(?:\.dns\.controld\.com)?\/?$/i.exec(v) || [])[1] || null;
		f.input('cdid', _('Resolver ID'), mine || '', {
			show: (v) => v.provider == 'controld-own', placeholder: 'abcd1234',
			help: _('Shown in your Control D account at the endpoint (device) you made for this router. Its filters and rules then apply to your whole network.'),
			validate: (v, a) => a.provider != 'controld-own' ? null : !idOf(v) ? _('Enter the resolver ID: letters and digits only.') : used.indexOf(OWN.url(idOf(v))) >= 0 ? _('This server is already in the list.') : null
		});
		/* IPv4 and IPv6, each with the addresses the chosen protocol uses */
		const now = this.proto() == 'plain' ? 'doh' : this.proto(), fam0 = s?.force_ip_family;
		const urlOf = (v) => v == 'controld-own' ? OWN.url('0000') : PROVIDERS.filter((p) => p[0] == v)[0]?.[2];
		const fam = [ [ 'IPv4', 'ipv4' ], [ 'IPv6', 'ipv6' ] ].map(([ name, id ]) => ({ id,
			box: E('input', { 'type': 'checkbox', 'checked': fam0 != 'ipv4' && fam0 != 'ipv6' || fam0 == id ? '' : null, 'change': () => f.changed() }), name, text: E('div', { 'class': 'u-muted' }) }));
		const famNote = E('div', { 'class': 'u-fhelp' });
		const famNow = () => { const l = fam.filter((x) => x.box.checked).map((x) => x.id); return l.length == 1 ? l[0] : l.length ? 'both' : ''; };
		const fams = () => {
			const url = urlOf(f.values().provider), h3 = providerOf(url)?.[4]?.h3 || (url && ownId(url) ? 'no' : null);
			fam.forEach((x) => dom.content(x.text, [ url ? doh.addrs({ resolver_url: url }, now, x.id).join(', ') || _('Not offered by this server with this protocol') : '' ]));
			dom.content(famNote, [ now != 'doh3' || !h3 ? _('Both: the router uses the one that connects first and changes over by itself. Either way names of IPv4 and IPv6 websites are found.') :
				h3 == 'no' ? _('This server has no HTTP/3: DoH3 asks it over HTTP/2 (DoH), just as encrypted.') :
					_('This server has HTTP/3 only over IPv4: with both ticked DoH3 uses IPv4. With IPv6 alone it is asked over HTTP/2 (DoH), just as encrypted.') ]);
		};
		f.add({ key: 'fam', show: (v) => v.provider != 'custom', get: famNow, set: () => {},
			ctl: E('div', {}, [ E('div', { 'class': 'u-fradios', 'role': 'group', 'aria-label': _('Connect Over') }, fam.map((x) => E('label', { 'class': 'u-fcheck u-dnsfam' }, [ x.box, E('span', {}, [ x.name, x.text ]) ]))), famNote ]),
			validate: (v, a) => a.provider == 'custom' ? null : !v ? _('Tick at least one.') :
				v != 'both' && !doh.addrs({ resolver_url: urlOf(a.provider) }, now, v).length ? _('This server is not offered this way. Tick the other one too.') : null }, _('Connect Over'));
		fams();
		f.input('url', _('Server URL'), known || mine ? '' : s?.resolver_url || '', Object.assign({
			placeholder: 'https://dns.example.com/dns-query',
			help: _('For DoH and DoH3.'),
			validate: (v, a) => {
				if (a.provider != 'custom') return null;
				if (!/^https:\/\/[a-zA-Z0-9.-]+(:\d{1,5})?\/\S*$/.test(v)) return _('Enter an https:// URL, e.g. https://dns.example.com/dns-query.');
				return used.indexOf(v) >= 0 ? _('This server is already in the list.') : null;
			}
		}, own));
		f.input('boot', _('Bootstrap DNS'), known || mine ? '' : s?.bootstrap_dns || '', Object.assign({
			placeholder: '9.9.9.9, 2620:fe::fe',
			help: _('IPv4 and IPv6 addresses of plain DNS servers, used only to look up the server\'s own name. Separate them with commas. Empty: Cloudflare and Google.'),
			validate: (v, a) => a.provider != 'custom' || !v || ips(v).every(isIp) ? null : _('Enter IPv4 or IPv6 addresses, separated by commas.')
		}, own));
		f.input('dhost', _('DoT Name'), known || mine ? '' : s?.dot_host || '', Object.assign({
			placeholder: 'dns.example.com',
			help: _('Only for DoT: the server\'s name, as in its certificate. Leave this and the addresses empty if it has no DoT.'),
			validate: (v, a) => a.provider != 'custom' ? null : v && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(v) ? _('Enter a name, e.g. dns.example.com.') : null
		}, own));
		f.input('daddr', _('DoT Addresses'), known || mine ? '' : s?.dot_addr || '', Object.assign({
			placeholder: '192.0.2.53, 2001:db8::53',
			help: _('The server\'s own IPv4 and IPv6 addresses, separated by commas.'),
			validate: (v, a) => a.provider != 'custom' ? null : !v != !a.dhost ? _('DoT needs both the name and the addresses.') : ips(v).every(isIp) ? null : _('Enter IPv4 or IPv6 addresses, separated by commas.')
		}, own));

		cui.drawer(title, (close) => set.editor({
			title: title, creating: !s, noLater: true, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.reload(); },
			saved: () => { close(); this.reload(); window.setTimeout(() => this.reload(), 5000); },
			save: (v) => {
				const p = PROVIDERS.filter((x) => x[0] == v.provider)[0];
				let sid = s?.['.name'];

				const id = v.provider == 'controld-own' ? idOf(v.cdid) : null;

				if (s && !p && !id && !v.dhost && this.proto() == 'dot' && this.lastOne(s))
					throw new Error(_('This is the only server in use, and DoT is on: it needs its DoT name and addresses.'));
				if (!sid) {
					/* the next free listener port (dnsmasq forwards to it) */
					const ports = this.dohServers().map((x) => +x.listen_port).filter(Boolean);
					let port = 5053;
					while (ports.indexOf(port) >= 0) port++;
					sid = uci.add('https-dns-proxy', 'https-dns-proxy');
					set.put('https-dns-proxy', sid, 'listen_port', String(port));
					if (this.proto() == 'doh3') set.put('https-dns-proxy', sid, 'force_http3', '1');
				}
				set.put('https-dns-proxy', sid, 'resolver_url', p ? p[2] : id ? OWN.url(id) : v.url);
				set.put('https-dns-proxy', sid, 'force_ip_family', v.provider != 'custom' && v.fam != 'both' ? v.fam : null);
				set.put('https-dns-proxy', sid, 'bootstrap_dns', p ? p[3] : id ? OWN.addrs : ips(v.boot).join(',') || null);
				set.put('https-dns-proxy', sid, 'dot_host', p ? null : id ? OWN.dot(id) : v.dhost || null);
				set.put('https-dns-proxy', sid, 'dot_addr', p ? null : id ? OWN.addrs : ips(v.daddr).join(',') || null);
			},
			remove: s ? () => {
				const why = this.lastOne(s);
				if (why) throw new Error(why);
				uci.remove('https-dns-proxy', s['.name']);
			} : null,
			removeLabel: _('Remove Server')
		}));
	},

	reload() {
		for (const c of [ 'https-dns-proxy', 'cortex', 'firewall', 'dhcp' ]) uci.unload(c);
		return Promise.all([ set.quiet(callDns(), {}), set.quiet(callDump(), []), uci.load('https-dns-proxy'), uci.load('cortex'), set.quiet(uci.load('firewall'), null), set.quiet(uci.load('dhcp'), null) ])
			.then(([ dns, dump ]) => { this.dns = dns || {}; this.dump = dump || []; this.draw(); });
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
			set.box(_('DNS'), 'lock', [
				E('p', { 'class': 'u-muted' }, [ _('DNS finds the address of every site and app you open. Choose how this router asks for them; it answers all your devices.') ]),
				this.dnsEl = E('div', { 'style': 'display:contents' }, this.dnsSection())
			]),
			set.box(_('Threat Management'), 'shield', [
				E('p', { 'class': 'u-muted' }, [ _('Block traffic from chosen countries.') ]),
				this.threats()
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
