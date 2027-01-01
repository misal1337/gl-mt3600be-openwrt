'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require rpc';
'require request';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.hw as hw';
'require cortex.wan as wan';
'require cortex.vlanui as vui';
'require cortex.chanai as chanai';
'require cortex.update as upd';
'require cortex.speedtest as speedtest';
'require cortex.voice as voice';
'require cortex.tzcountry as tzc';

/*
 * The setup wizard (admin/setup): a guided first run through every area
 * Cortex configures. Each step explains what its settings do and why you
 * might change them, starts from the current values (a fresh router's
 * defaults; the performance features preselected on) and can be passed
 * with "Keep the default", which changes nothing in that step.
 *
 * Nothing is applied while you move through the steps, except the
 * administrator password: it is set through LuCI's setPassword as soon as
 * its step is confirmed, before anything else. The review step then stages
 * every change in this LuCI session (UCI, and the session-staged calls of
 * Channel AI, the update service, the speed test and the phone service),
 * plus cortex.setup.done, and applies them once with LuCI's Save & Apply
 * with rollback. If the LAN address changes, the browser could not confirm
 * the apply from the old address, so it applies without rollback and
 * follows the router to its new address, as LuCI's own pages advise.
 *
 * The hardware NAT switch (/etc/econet-ppe, read at boot) is written only
 * after the apply was confirmed (or, without rollback, just before it), and
 * takes effect at the next boot: the Ethernet driver and its packet engine
 * are never reloaded at runtime.
 *
 * The theme's menu script opens this page once per browser session after
 * login while cortex.setup.done is not 1 (see uci-defaults
 * 82_luci-cortex-setup); "Skip setup" marks it done; Settings › System ›
 * Maintenance opens it again. Licensed to the public under the Apache
 * License 2.0.
 */

const callStatus = rpc.declare({ object: 'cortex.setup', method: 'status', expect: { '': {} } });
const callDone = rpc.declare({ object: 'cortex.setup', method: 'set_done', params: [ 'state' ], expect: { '': {} } });
const callPpe = rpc.declare({ object: 'cortex.setup', method: 'set_ppe', params: [ 'enabled' ], expect: { '': {} } });
const callTimezones = rpc.declare({ object: 'luci', method: 'getTimezones', expect: { '': {} } });
const callCountries = rpc.declare({ object: 'iwinfo', method: 'countrylist', params: [ 'device' ], expect: { results: [] } });
const callSetPassword = rpc.declare({ object: 'luci', method: 'setPassword', params: [ 'username', 'password' ], expect: { result: false } });
const callReboot = rpc.declare({ object: 'system', method: 'reboot', expect: { result: 0 } });

/* sessionStorage: what the ready screen needs after LuCI reloads the page */
const RESULT = 'cortex.setup.result';

const BAND = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' };
const SEC = [
	[ 'sae-mixed', _('WPA2/WPA3 Personal (recommended)') ],
	[ 'psk2', _('WPA2 Personal (for older devices)') ],
	[ 'sae', _('WPA3 Personal (newer devices only)') ]
];
const SEC_NAME = { 'sae-mixed': 'WPA2/WPA3', psk2: 'WPA2', sae: 'WPA3' };
const HOST = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/;
const MASKS = [
	[ '24', _('255.255.255.0 (up to 253 devices)') ],
	[ '23', _('255.255.254.0 (up to 509 devices)') ],
	[ '22', _('255.255.252.0 (up to 1021 devices)') ],
	[ '16', _('255.255.0.0 (up to 65533 devices)') ]
];
const STRENGTH = [
	[ _('Too short'), _('Use at least 8 characters.') ],
	[ _('Weak'), _('Easy to guess. Use a longer password, or mix words, numbers and symbols.') ],
	[ _('Fair'), _('A longer password, or one with more kinds of characters, is safer.') ],
	[ _('Good'), _('Hard to guess.') ],
	[ _('Strong'), _('Very hard to guess.') ]
];

const on = (v) => v == '1' || v === true;
const personal = (e) => e == 'psk2' || e == 'sae-mixed' || e == 'sae';
const enc = (s) => String(s?.encryption || 'none').split('+')[0];
const bytes = (s) => new TextEncoder().encode(String(s ?? '')).length;
const pad = (n) => String(n).padStart(2, '0');

/* 0 (too short) .. 4 (strong): length, kinds of characters, the obvious ones */
function strength(pw) {
	pw = String(pw || '');

	if (pw.length < 8)
		return 0;

	const kinds = [ /[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/ ].filter((r) => r.test(pw)).length;
	const obvious = /^(.)\1*$/.test(pw) || /^(.{1,4})\1+$/.test(pw) ||
		/^(password|passw0rd|admin|root|openwrt|nokia|qwerty|letmein|welcome|iloveyou|12345678|123456789|87654321|abcdefgh)/i.test(pw);
	let s = 1 + (pw.length >= 12 ? 1 : 0) + (pw.length >= 16 ? 1 : 0) + (kinds >= 3 ? 1 : 0);

	if (kinds == 1 && pw.length < 12)
		s = 1;
	if (obvious)
		s = 1;

	return Math.min(s, 4);
}

function browserZone() {
	try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { return null; }
}

/* the phone port's tone region for a country code, when there is one */
function regionOf(country) {
	const c = String(country || '').toLowerCase();

	return c == 'gb' ? 'uk' : (voice.REGIONS?.[c] ? c : null);
}

function inSubnet(ip, net, bits) {
	const n = set.ip2n(ip), b = set.ip2n(net);
	const m = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0;

	return n != null && b != null && ((n & m) >>> 0) == ((b & m) >>> 0);
}

return view.extend({
	/* pure helpers, also used by the host smoke test */
	strength: strength,
	regionOf: regionOf,
	browserZone: browserZone,

	load() {
		const opt = (c) => set.quiet(uci.load(c), null);

		return Promise.all([
			set.useStyles(),
			set.quiet(callStatus(), null),
			Promise.all([ 'network', 'wireless', 'dhcp', 'firewall', 'system', 'cortex', 'luci', 'dropbear', 'adblock-fast', 'upnpd', 'neophoenix' ].map(opt)),
			set.quiet(callTimezones(), {}),
			set.radios(),
			set.ports(),
			set.ifaces(),
			set.quiet(data.load(false, { bandwidth: false }), null),
			chanai.status(),
			chanai.settings(),
			hw.offload(),
			upd.status(),
			speedtest.schedule(),
			voice.status(),
			set.pending()
		]).then((r) => {
			/* any radio will do, but one may be down (a wedged chip lists nothing): try each */
			const radios = uci.sections('wireless', 'wifi-device').map((d) => d['.name']);
			const next = (i) => i >= radios.length ? Promise.resolve([]) :
				set.quiet(callCountries(radios[i]), []).then((l) => l?.length ? l : next(i + 1));

			return next(0).then((countries) => r.concat([ countries ]));
		});
	},

	/*
	 * Everything the steps need, from the load results, without the DOM
	 * (the smoke test calls this with stub data).
	 */
	prepare([ , st, , zones, radios, ports, ifaces, snap, ai, aiSettings, off, us, sched, vs, pending, countries ]) {
		const sys = uci.sections('system', 'system')[0] || {};
		const lan = uci.get('network', 'lan');
		const cidr = lan?.proto == 'static' ? set.cidr(lan) : null;
		const [ lanIp, lanBits ] = (cidr || '').split('/');
		const dhcp = uci.sections('dhcp', 'dhcp').filter((d) => (d.interface || d['.name']) == 'lan')[0];
		const fwd = uci.sections('firewall', 'defaults')[0];
		const br = uci.sections('network', 'device').filter((d) => d.type == 'bridge' && d.name == String(lan?.device || 'br-lan').replace(/\.\d+$/, ''))[0];	/* br-lan.1 once VLANs exist */
		const globals = uci.sections('network', 'globals')[0];
		const langs = uci.get('luci', 'languages') || {};
		const ping = uci.sections('firewall', 'rule').filter((r) => r.name == 'Allow-Ping')[0];
		const db = uci.sections('dropbear', 'dropbear')[0];
		const w = wan.wans().filter((s) => /^(dhcp|static|pppoe)$/.test(s.proto))[0] || null;

		this.st = st || null;
		this.first = st ? !st.done : false;
		this.pwRequired = st ? !st.password_set : false;
		this.zones = zones || {};
		this.countries = (countries || []).filter((c) => c?.iso3166 && c.iso3166 != '00');
		this.rinfo = radios || {};
		this.portList = (ports || []).map((p) => p.device).filter(Boolean);
		this.live = {};
		(ifaces || []).forEach((i) => this.live[i.interface] = i);
		this.snap = snap;
		this.ai = ai;
		this.aiSettings = aiSettings;
		this.off = off;
		this.us = us;
		this.sched = sched;
		this.vs = vs;
		this.pendingBefore = pending || 0;
		this.radios = uci.sections('wireless', 'wifi-device').map((d) => Object.assign({}, d, {
			band: d.band || this.rinfo[d['.name']]?.config?.band || (/^11a/.test(d.hwmode) ? '5g' : '2g')
		}));
		this.dhcpSid = dhcp?.['.name'] || null;
		this.fwSid = fwd?.['.name'] || null;
		this.brSid = br?.['.name'] || null;
		this.globalsSid = globals?.['.name'] || null;
		this.sysSid = sys['.name'] || null;
		this.pingSid = ping?.['.name'] || null;
		this.dbSid = db?.['.name'] || null;
		this.dev = st?.flavour == 'dev';
		this.ppe = st?.ppe || { driver: false, active: false, next: null, recovered: false };

		const net = cidr ? (set.ip2n(lanIp) & ((0xffffffff << (32 - +lanBits)) >>> 0)) >>> 0 : null;
		const aps = this.radios.map((d) => this.apOf(d['.name']));
		const companion = w ? uci.get('network', `${w['.name']}6`) : null;
		const [ wport, wvid ] = String(w?.device || '').split('.');
		const [ waddr, wbits ] = w?.proto == 'static' ? (set.cidr(w) || '').split('/') : [];
		const ppeNext = this.ppe.next || (this.ppe.active ? 'on' : 'off');

		/* the current value of every setting the wizard offers */
		this.cur = {
			lang: langs['.name'] ? (uci.get('luci', 'main', 'lang') || 'auto') : null,
			langs: Object.keys(langs).filter((k) => k[0] != '.').map((k) => [ k, langs[k] ]),
			country: this.radios.map((d) => d.country).filter(Boolean)[0] || '',
			zonename: sys.zonename || 'UTC',
			hostname: sys.hostname || 'OpenWrt',
			wan: w,
			wport: wport || '',
			wvid: wvid || '',
			wproto: w?.proto || 'dhcp',
			waddr: waddr || '',
			wmask: wbits ? set.bits2mask(+wbits) : '',
			wgw: w?.gateway || '',
			wdns: L.toArray(w?.dns).join(' '),
			wuser: w?.username || '',
			wpass: w?.password || '',
			wv6: w ? (w.proto == 'pppoe' ? w.ipv6 == 'auto' || w.ipv6 == '1' : companion?.proto == 'dhcpv6') : true,
			lanStatic: !!cidr,
			lanIp: lanIp || '',
			lanBits: lanBits || '24',
			lanGw: lan?.gateway || '',
			lanDns: L.toArray(lan?.dns).join(' '),
			dhcpOn: !!dhcp && dhcp.ignore != '1',
			dhcpStart: net != null && dhcp ? set.n2ip(net + (+dhcp.start || 100)) : '',
			dhcpEnd: net != null && dhcp ? set.n2ip(net + (+dhcp.start || 100) + (+dhcp.limit || 150) - 1) : '',
			wifiOn: this.radios.some((d, i) => !on(d.disabled) && aps[i] && !on(aps[i].disabled)),
			wifiSplit: new Set(aps.filter(Boolean).map((s) => s.ssid)).size > 1,
			ssid: aps.filter(Boolean)[0]?.ssid || 'OpenWrt',
			ssids: Object.fromEntries(this.radios.map((d, i) => [ d['.name'], aps[i]?.ssid || '' ])),
			wkey: aps.filter((s) => s && personal(enc(s)))[0]?.key || '',
			wenc: personal(enc(aps.filter(Boolean)[0])) ? enc(aps.filter(Boolean)[0]) : 'sae-mixed',
			bands: this.radios.filter((d, i) => !on(d.disabled) && aps[i] && !on(aps[i].disabled)).map((d) => d['.name']),
			chanai: aiSettings ? !!aiSettings.enabled : null,
			offload: fwd?.flow_offloading == '1',
			hwnat: this.ppe.driver && ppeNext == 'on' && fwd?.flow_offloading == '1' && fwd?.flow_offloading_hw == '1',
			ppeNext: ppeNext,
			igmp: br?.igmp_snooping == '1',
			steering: globals?.packet_steering != '0',
			phone: vs?.service?.installed ? !!vs.service.enabled : null,
			region: vs?.voice?.region || '',
			updOn: !!us?.settings?.enabled,
			updAuto: !!us?.settings?.auto_install && !upd.isDev(us),
			updTime: us?.settings?.time || '04:00',
			stOn: !!sched?.enabled,
			stInterval: sched?.interval || 'daily',
			stHours: String(sched?.hours || 6),
			stWeekday: String(sched?.weekday ?? 0),
			stTime: sched?.time || '03:00',
			ssh: db ? db.enable != '0' : null,
			adblock: uci.get('adblock-fast', 'config') ? uci.get('adblock-fast', 'config', 'enabled') == '1' : null,
			upnp: uci.get('upnpd', 'config') ? uci.get('upnpd', 'config', 'enabled') == '1' : null,
			ping: ping ? set.ping(4) && set.ping(6) : null
		};

		this.steps = this.defs().filter((s) => !s.when || s.when());
		this.state = {};
		this.steps.forEach((s) => this.state[s.id] = { kept: false, values: null, visited: false });
		this.idx = 0;
		this.reach = 0;
		this.ppeChange = null;
		this.tasks = [];
	},

	/* the first access point (wifi-iface) on a radio */
	apOf(radio) {
		return uci.sections('wireless', 'wifi-iface').filter((s) => s.device == radio && (s.mode || 'ap') == 'ap')[0] || null;
	},

	/* the confirmed values of a step, or null when it was kept or not reached */
	val(id) {
		const s = this.state[id];

		return s && !s.kept ? s.values : null;
	},

	/* The steps. Each: id, label (stepper), icon, title, intro, when(),
	   defaults(), build(form, defaults), stage(values), review(values),
	   optional next(values) (runs when the step is confirmed) and required
	   (no "Keep the default"). */
	defs() {
		const c = this.cur;
		const keepLine = (label, from, to) => from == to ? null : [ label, to ];

		const password = {
			id: 'password', icon: 'lock',
			label: _('Password'),
			title: this.pwRequired ? _('First, protect your router') : _('Administrator password'),
			intro: this.pwRequired ?
				_('This router has no administrator password yet, so anyone on your network could open this page and change it. Choose a password now: you will use it to sign in here, and, if you use SSH, as the password of the user root. Nobody can recover it for you; if you forget it, you have to reset the router.') :
				_('The administrator password protects this page and SSH access (user root). Enter a new one only if you want to change it.'),
			required: this.pwRequired,
			defaults: () => ({ pw: '', pw2: '' }),
			build: (f) => {
				const meter = E('div', { 'class': 'u-wiz-meter', 'data-s': '0', 'aria-live': 'polite' }, [
					E('span'), E('span'), E('span'), E('span'), E('em', {}, [ '' ]) ]);
				const draw = () => {
					const pw = f.values().pw;
					const s = strength(pw);

					meter.setAttribute('data-s', pw ? String(s) : '');
					dom.content(meter.lastChild, pw ? `${STRENGTH[s][0]}. ${STRENGTH[s][1]}` : '');
				};

				f.input('pw', _('New password'), '', { password: true, trim: false,
					help: _('At least 8 characters. A few unrelated words make a long password that is easy to remember.'),
					validate: (v) => (!v && !this.pwRequired) || v.length >= 8 ? null : _('Use at least 8 characters.') });
				f.text(_('Strength'), meter, { show: (v) => !!v.pw });
				f.input('pw2', _('Confirm password'), '', { password: true, trim: false,
					validate: (v, a) => v == a.pw ? null : _('The passwords do not match.') });
				f.node.addEventListener('cortex-form-change', draw);
			},
			next: (v) => {
				if (!v.pw)
					return null;

				return callSetPassword('root', v.pw).then((ok) => {
					if (!ok)
						throw new Error(_('The password could not be set.'));

					this.pwDone = true;
					this.pwRequired = false;
					if (this.st) this.st.password_set = true;
				});
			},
			stage: () => {},
			review: () => this.pwDone ? [ [ _('Administrator password'), _('Set during setup') ] ] : []
		};

		const zoneList = Object.keys(this.zones).sort();
		const bz = this.browserZone();
		const clist = this.countries.map((x) => [ x.iso3166, `${x.country} (${x.iso3166})` ]);
		/* the country suggestion when none is set: from this browser's time zone
		 * (a far better hint than its language: en-GB is common in India), else
		 * from the router's own time zone once someone has set one */
		const zoneCountry = (z) => {
			const cc = z ? tzc.of(z) : null;

			return cc && (!clist.length || clist.some(([ k ]) => k == cc)) ? cc : null;
		};
		const guessZone = c.country ? null : [ bz, c.zonename != 'UTC' ? c.zonename : null ].find(zoneCountry) || null;
		const guess = guessZone ? zoneCountry(guessZone) : null;

		if (c.zonename && zoneList.indexOf(c.zonename) < 0)
			zoneList.unshift(c.zonename);

		const region = {
			id: 'region', icon: 'globe', label: _('Welcome'),
			title: _('Welcome to your router'),
			intro: _('This guide walks you through every part of your router in a few minutes. Each step explains what a setting does and why you might change it. The suggested choice is already filled in: if you are not sure, keep it. Nothing changes until you apply everything on the last step, and you can change any of it later under Settings. First, where is the router?'),
			defaults: () => ({
				lang: c.lang,
				country: c.country || guess || '',
				zonename: c.zonename == 'UTC' && bz && this.zones[bz] ? bz : c.zonename
			}),
			build: (f, d) => {
				if (c.lang != null && c.langs.length > 1)
					f.select('lang', _('Language'), d.lang, [ [ 'auto', _('Same as this browser') ] ].concat(c.langs), {
						help: _('The language of this web interface.') });

				if (this.radios.length) {
					const rules = _('WiFi has to follow the radio rules of the country it is used in: they decide which channels and how much transmit power are allowed. This is set on every radio.');
					const help = guess && d.country == guess ?
						`${(guessZone == bz ? _('Suggested from this browser\'s time zone (%s). If the router is in another country, choose that one.') : _('Suggested from the router\'s time zone (%s). If the router is in another country, choose that one.')).format(guessZone.replace(/_/g, ' '))} ${rules}` :
						`${rules} ${_('Choose the country the router is in.')}`;

					if (clist.length)
						f.select('country', _('Country'), d.country, [ [ '', _('Select a country') ] ].concat(clist), {
							help: help, validate: (v) => v ? null : _('Select the country the router is in.') });
					else
						f.input('country', _('Country'), d.country, { placeholder: 'IN', help: help,
							validate: (v) => /^[A-Z]{2}$/.test(v) ? null : _('Enter a two-letter country code, e.g. IN or DE.') });
				}

				f.select('zonename', _('Time zone'), d.zonename, zoneList.map((z) => [ z, z.replace(/_/g, ' ') ]), {
					help: d.zonename != c.zonename ? _('Suggested from this browser. Used for the clock, log times and schedules (updates, speed tests, Channel AI\'s night window). The router sets its clock from the Internet.') :
						_('Used for the clock, log times and schedules (updates, speed tests, Channel AI\'s night window). The router sets its clock from the Internet.') });
			},
			stage: (v) => {
				if (v.lang != null && c.lang != null && v.lang != c.lang)
					set.put('luci', 'main', 'lang', v.lang);

				if (v.country)
					this.radios.forEach((d) => set.put('wireless', d['.name'], 'country', v.country));

				if (v.zonename && v.zonename != c.zonename && this.sysSid) {
					set.put('system', this.sysSid, 'zonename', v.zonename);
					set.put('system', this.sysSid, 'timezone', this.zones[v.zonename]?.tzstring || 'UTC0');
				}
			},
			review: (v) => [
				v.lang != null && c.lang != null && v.lang != c.lang ? [ _('Language'), v.lang == 'auto' ? _('Same as this browser') : (c.langs.filter(([ k ]) => k == v.lang)[0]?.[1] || v.lang) ] : null,
				v.country && v.country != c.country ? [ _('WiFi country'), (clist.filter(([ k ]) => k == v.country)[0]?.[1] || v.country) ] : null,
				v.zonename && v.zonename != c.zonename ? [ _('Time zone'), v.zonename.replace(/_/g, ' ') ] : null
			].filter(Boolean)
		};

		const name = {
			id: 'name', icon: 'router', label: _('Name'),
			title: _('Name your router'),
			intro: _('Give the router a name you will recognise. It shows in the header of this page, in the browser tab, and in the device lists of other routers and apps.'),
			defaults: () => ({ hostname: c.hostname }),
			build: (f, d) => {
				f.input('hostname', _('Router name'), d.hostname, {
					help: _('Letters, digits and hyphens, up to 63 characters, e.g. home-router. Devices on your network can also reach this page at http://NAME.lan.'),
					validate: (v) => HOST.test(v) ? null : _('Use letters, digits and hyphens (not at the start or end), up to 63 characters.') });
			},
			stage: (v) => { if (this.sysSid) set.put('system', this.sysSid, 'hostname', v.hostname); },
			review: (v) => [ keepLine(_('Router name'), c.hostname, v.hostname) ].filter(Boolean)
		};

		const guarded = (p) => p && p !== c.wport && this.snap ? vui.wanGuard(this.snap, p) : null;
		const ports = new Set(this.portList);
		if (c.wport) ports.add(c.wport);
		const portUp = (p) => this.snap?.ports?.find((x) => x.device === p)?.up;
		const suggestPort = c.wport || Array.from(ports).reverse().filter((p) => !guarded(p))[0] || '';
		const isPort = (v) => v.mode == 'port';

		const internet = {
			id: 'internet', icon: 'cable', label: _('Internet'),
			title: _('Connect to the Internet'),
			intro: _('Tell the router how it reaches the Internet. Your provider tells you which type of connection to use; most modems and fibre boxes (ONTs) hand out an address automatically. No provider presets are built in yet, so enter what your provider gave you.'),
			defaults: () => ({
				mode: c.wan ? 'port' : (c.lanGw ? 'gw' : 'none'),
				port: suggestPort, override: false, proto: c.wproto,
				address: c.waddr, netmask: c.wmask || '255.255.255.0', gateway: c.wgw, dns: c.wdns,
				user: c.wuser, pass: c.wpass, tagged: !!c.wvid, vlan: c.wvid,
				gwaddr: c.lanGw, gwdns: c.lanDns, dhcpoff: c.lanGw ? !c.dhcpOn : true
			}),
			build: (f, d) => {
				f.cards('mode', _('How is the router connected?'), d.mode, [
					[ 'port', _('Ethernet port'), _('A modem, fibre box or another router\'s LAN port is cabled to this router.'), 'ethernet-port' ],
					[ 'gw', _('Behind another router'), _('This router joins your main router\'s network, like an access point.'), 'router' ],
					[ 'fibre', _('Fibre (GPON)'), _('Fibre straight into this router. Not available yet.'), 'cable', true ],
					c.wan || c.lanGw ? [ 'none', _('Keep the current connection'), _('Nothing about the Internet connection changes.'), 'circle-check' ] :
						[ 'none', _('Set it up later'), _('You can connect it later under Settings › Internet.'), 'clock' ]
				], { help: _('The port you pick for the Internet stops serving local devices. This firmware can watch the fibre signal but cannot connect over fibre yet: use your provider\'s fibre box on an Ethernet port instead.') });

				f.select('port', _('Internet port'), d.port, [ [ '', _('Select a port') ] ].concat(Array.from(ports, (p) =>
					[ p, portUp(p) ? _('%s (cable connected)').format(data.portLabel(p)) : data.portLabel(p) ])), {
					show: isPort, help: _('The port the cable from your modem or fibre box is plugged into.'),
					validate: (v, a) => !v ? _('Select the port connected to your modem or fibre box.') : a.override ? null : guarded(v) });
				f.check('override', _('Access warning'), false, _('I have another way to reach the router. Use this port anyway.'),
					{ show: (v) => isPort(v) && !!guarded(v.port) });
				f.cards('proto', _('Connection type'), d.proto, [
					[ 'dhcp', _('Automatic (DHCP)'), _('The modem gives the router its address. The most common choice.'), 'wand-sparkles' ],
					[ 'pppoe', 'PPPoE', _('Your provider gave you a user name and password.'), 'key-round' ],
					[ 'static', _('Static IP'), _('Your provider gave you a fixed address.'), 'map-pin' ]
				], { show: isPort });
				f.input('user', _('PPPoE user name'), d.user, { show: (v) => isPort(v) && v.proto == 'pppoe', validate: (v) => v ? null : _('Enter the user name from your provider.') });
				f.input('pass', _('PPPoE password'), d.pass, { show: (v) => isPort(v) && v.proto == 'pppoe', password: true, trim: false });
				f.input('address', _('IP address'), d.address, { show: (v) => isPort(v) && v.proto == 'static', validate: (v) => set.vIp(v, true) });
				f.input('netmask', _('Subnet mask'), d.netmask, { show: (v) => isPort(v) && v.proto == 'static',
					validate: (v) => set.IP4.test(v) && set.mask2bits(v) > 0 && set.bits2mask(set.mask2bits(v)) === v ? null : _('Enter a valid subnet mask, such as 255.255.255.0.') });
				f.input('gateway', _('Gateway'), d.gateway, { show: (v) => isPort(v) && v.proto == 'static', validate: (v) => set.vIp(v, true) });
				f.input('dns', _('DNS servers'), d.dns, { show: (v) => isPort(v) && v.proto == 'static', placeholder: '1.1.1.1 8.8.8.8',
					help: _('Optional. Separate addresses with a space.'),
					validate: (v) => wan.dnsServers(v).every((ip) => set.IP4.test(ip)) ? null : _('Enter IPv4 addresses.') });
				f.check('tagged', _('VLAN'), d.tagged, _('My provider gave me a VLAN ID'), { toggle: true, icon: 'tag', show: isPort,
					help: _('Some fibre providers send the Internet on a numbered VLAN. Leave this off unless your provider gave you a VLAN ID.') });
				f.input('vlan', _('VLAN ID'), d.vlan, { show: (v) => isPort(v) && v.tagged,
					validate: (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 4094 ? null : _('Enter a VLAN ID from 1 to 4094.') });

				f.input('gwaddr', _('Main router address'), d.gwaddr, { show: (v) => v.mode == 'gw', placeholder: '192.168.1.1',
					help: c.lanStatic ? _('The address of the router that connects your network to the Internet. It must be on this router\'s network (%s/%s).').format(c.lanIp, c.lanBits) : null,
					validate: (v) => set.vIp(v, true) || (c.lanStatic && !inSubnet(v, c.lanIp, +c.lanBits) ? _('This address is not on this router\'s network.') : null) });
				f.input('gwdns', _('DNS servers'), d.gwdns, { show: (v) => v.mode == 'gw', placeholder: _('the main router'),
					help: _('Optional. Leave empty to ask the main router.'),
					validate: (v) => wan.dnsServers(v).every((ip) => set.IP4.test(ip)) ? null : _('Enter IPv4 addresses.') });
				f.check('dhcpoff', _('Addresses'), d.dhcpoff, _('Let the main router hand out addresses (turn this router\'s DHCP server off)'), { toggle: true, icon: 'network',
					show: (v) => v.mode == 'gw', help: _('Two DHCP servers on one network hand out conflicting addresses. Keep this on unless the main router\'s DHCP server is off.') });
			},
			stage: (v) => {
				if (v.mode == 'port') {
					const n = c.wan?.['.name'] || null;

					wan.save(n, {
						port: v.port, tagged: v.tagged, vlan: v.vlan, proto: v.proto,
						address: v.address, netmask: v.netmask, gateway: v.gateway, user: v.user, pass: v.pass,
						dnsmode: v.proto == 'static' ? 'auto' : (c.wdns || c.wan?.peerdns == '0' ? 'manual' : 'auto'),
						dns: v.proto == 'static' ? v.dns : c.wdns,
						v6: c.wv6, mtu: c.wan?.mtu || '', name: n || wan.freeName()
					}, this.portList);

					/* a LAN gateway would compete with the new default route */
					if (c.lanGw) {
						set.put('network', 'lan', 'gateway', null);
						set.put('network', 'lan', 'dns', null);
					}
				}
				else if (v.mode == 'gw' && c.lanStatic) {
					const dns = wan.dnsServers(v.gwdns);

					set.put('network', 'lan', 'gateway', v.gwaddr);
					set.put('network', 'lan', 'dns', dns.length ? dns : [ v.gwaddr ]);
					if (this.dhcpSid)
						set.put('dhcp', this.dhcpSid, 'ignore', v.dhcpoff ? '1' : null);
				}
			},
			review: (v) => {
				if (v.mode == 'port') {
					const what = { dhcp: _('Automatic (DHCP)'), pppoe: 'PPPoE', static: _('Static IP %s').format(v.address) }[v.proto];
					const line = `${what} · ${data.portLabel(v.port)}${v.tagged ? ` · VLAN ${v.vlan}` : ''}`;
					const was = c.wan ? `${{ dhcp: _('Automatic (DHCP)'), pppoe: 'PPPoE', static: _('Static IP %s').format(c.waddr) }[c.wproto]} · ${data.portLabel(c.wport)}${c.wvid ? ` · VLAN ${c.wvid}` : ''}` : null;

					return line == was && v.user == c.wuser && v.pass == c.wpass && v.gateway == c.wgw && v.dns == c.wdns ? [] :
						[ [ _('Internet'), line ] ].concat(guarded(v.port) ? [ [ _('Warning'), _('This browser is connected through that port and loses access.') ] ] : []);
				}

				if (v.mode == 'gw') {
					const dns = wan.dnsServers(v.gwdns).join(', ') || v.gwaddr;

					return v.gwaddr == c.lanGw && v.gwdns == c.lanDns && v.dhcpoff == !c.dhcpOn ? [] : [
						[ _('Internet'), _('Through the main router %s (DNS %s)').format(v.gwaddr, dns) ],
						[ _('DHCP server'), v.dhcpoff ? _('Off: the main router hands out addresses') : _('On') ]
					];
				}

				return [];
			}
		};

		const ok80 = (d) => {
			const modes = this.rinfo[d['.name']]?.iwinfo?.htmodes || [];
			const caps = chanai.caps(chanai.radio(this.ai, d['.name']), this.rinfo[d['.name']]?.iwinfo, d.band, !!this.ai);
			const widths = modes.map((m) => +(/(\d+)$/.exec(m) || [])[1]).filter((x) => x && (d.band != '2g' || x <= 40) && (x <= 80 || caps?.w160.available));

			return { max: widths.length ? Math.max(...widths) : null, caps };
		};

		const wifi = {
			id: 'wifi', icon: 'wifi', label: _('WiFi'),
			title: _('Set up WiFi'),
			intro: _('Choose the name devices see when they look for WiFi, and the password they need to join. The router has one radio per band: 2.4 GHz reaches further and through walls, 5 GHz is faster nearby.'),
			when: () => this.radios.length > 0,
			defaults: () => ({
				on: this.first ? true : c.wifiOn,
				split: c.wifiSplit ? 'split' : 'one',
				ssid: c.ssid,
				key: c.wkey,
				enc: c.wenc,
				bands: c.bands.length ? c.bands : this.radios.map((d) => d['.name']),
				chanai: c.chanai == null ? null : (this.first ? true : c.chanai),
				...Object.fromEntries(this.radios.map((d) => [ `ssid_${d['.name']}`, (c.wifiSplit && c.ssids[d['.name']]) || (d.band == '2g' ? c.ssid : `${c.ssid}-${(BAND[d.band] || d.band).replace(/[ .]|GHz/g, '')}G`) ]))
			}),
			build: (f, d) => {
				const bandName = (r) => BAND[this.radios.filter((x) => x['.name'] == r)[0]?.band] || r;
				const ssidOk = (v) => v && bytes(v) <= 32 ? null : _('Enter a name of 1 to 32 bytes.');

				f.check('on', _('WiFi'), d.on, _('Broadcast WiFi'), { toggle: true, icon: 'wifi', help: _('Off: only devices on a cable can connect.') });
				f.cards('split', _('Network names'), d.split, [
					[ 'one', _('One name (recommended)'), _('Each device picks the best band by itself and switches as you move around.'), 'wifi' ],
					[ 'split', _('A name for each band'), _('Choose a band yourself, for example to keep an old device on 2.4 GHz.'), 'split' ]
				], { show: (v) => v.on && this.radios.length > 1 });
				f.input('ssid', _('WiFi name'), d.ssid, { show: (v) => v.on && (v.split == 'one' || this.radios.length < 2), validate: ssidOk,
					help: _('The name is visible to everyone nearby; avoid personal details.') });
				this.radios.forEach((r) => f.input(`ssid_${r['.name']}`, _('Name on %s').format(bandName(r['.name'])), d[`ssid_${r['.name']}`], {
					show: (v) => v.on && v.split == 'split' && this.radios.length > 1 && v.bands.includes(r['.name']), validate: ssidOk }));
				f.input('key', _('WiFi password'), d.key, { show: (v) => v.on, password: true, trim: false,
					help: _('At least 8 characters. Devices ask for it once, then remember it.'),
					validate: (v) => (v == c.wkey && /^[a-fA-F0-9]{64}$/.test(v)) || (bytes(v) >= 8 && bytes(v) <= 63) ? null : _('Enter a password of 8 to 63 characters.') });
				f.multi('bands', _('Bands'), d.bands, this.radios.map((r) => [ r['.name'], bandName(r['.name']) ]), { show: (v) => v.on && this.radios.length > 1,
					validate: (v) => v.length ? null : _('Select at least one band.') });

				const lines = this.radios.map((r) => {
					const { max, caps } = ok80(r);
					const t = [ `${bandName(r['.name'])}: ${max ? _('channels up to %d MHz wide').format(max) : _('channel widths not reported')}` ];

					if (caps) t.push(caps.dfs.text, caps.w160.text);

					return E('li', {}, [ t.join(' ') ]);
				});

				f.text(_('This router\'s radios'), E('ul', { 'class': 'u-wiz-caps' }, lines), { show: (v) => v.on,
					help: _('What the hardware and the radio rules allow here. Channels and widths are chosen automatically; you can fine-tune them later under Settings › WiFi.') });

				if (d.chanai != null)
					f.check('chanai', _('Channel AI'), d.chanai, _('Keep each radio on the quietest channel'), { toggle: true, icon: 'sparkles', show: (v) => v.on,
						help: _('Checks the channels at night and moves a radio to a quieter one when it clearly helps, but never while a device is busy or a call is going on. Recommended where many neighbours have WiFi.') });

				f.fold(_('Security'));
				f.select('enc', _('Security'), d.enc, SEC, { adv: true, show: (v) => v.on,
					help: _('WPA2/WPA3 works with old and new devices and uses the stronger WPA3 where it can.') });
			},
			stage: (v) => {
				for (const r of this.radios) {
					const name = r['.name'];
					const ap = this.apOf(name);
					const use = v.on && (this.radios.length < 2 || v.bands.includes(name));

					if (!use) {
						if (ap)
							set.put('wireless', ap['.name'], 'disabled', '1');
						continue;
					}

					set.put('wireless', name, 'disabled', null);

					const sid = ap ? ap['.name'] : uci.add('wireless', 'wifi-iface');
					const put = (k, x) => set.put('wireless', sid, k, x);

					if (!ap) {
						put('device', name);
						put('mode', 'ap');
					}
					if (!ap?.network)
						put('network', 'lan');

					put('ssid', v.split == 'split' && this.radios.length > 1 ? v[`ssid_${name}`] : v.ssid);
					if (enc(ap) != v.enc) {
						put('encryption', v.enc);
						put('ieee80211w', null);
					}
					put('key', v.key);
					put('disabled', null);
				}

				if (v.chanai != null && c.chanai != null && v.on && v.chanai != c.chanai)
					this.tasks.push(() => chanai.setSettings({ enabled: v.chanai }));
			},
			review: (v) => {
				if (!v.on)
					return c.wifiOn ? [ [ _('WiFi'), _('Off') ] ] : [];

				const used = this.radios.filter((r) => this.radios.length < 2 || v.bands.includes(r['.name']));
				const names = v.split == 'split' && this.radios.length > 1 ?
					used.map((r) => `${v[`ssid_${r['.name']}`]} (${BAND[r.band] || r.band})`).join(', ') :
					`${v.ssid} (${used.map((r) => BAND[r.band] || r.band).join(', ')})`;
				const out = [ [ _('WiFi'), names ] ];

				if (v.key != c.wkey) out.push([ _('WiFi password'), _('Changed') ]);
				if (v.enc != c.wenc) out.push([ _('WiFi security'), SEC_NAME[v.enc] ]);
				if (v.chanai != null && c.chanai != null && v.chanai != c.chanai) out.push([ _('Channel AI'), v.chanai ? _('On') : _('Off') ]);

				const same = c.wifiOn && v.key == c.wkey && v.enc == c.wenc && JSON.stringify(used.map((r) => r['.name'])) == JSON.stringify(c.bands) &&
					used.every((r) => c.ssids[r['.name']] == (v.split == 'split' && this.radios.length > 1 ? v[`ssid_${r['.name']}`] : v.ssid));

				return same ? out.slice(1) : out;
			}
		};

		const gwOff = () => { const i = this.val('internet'); return i?.mode == 'gw' && i.dhcpoff; };

		const local = {
			id: 'local', icon: 'network', label: _('Local network'),
			title: _('Your local network'),
			intro: _('Devices at home get addresses from the router on its own network. The defaults suit almost every home; change them only if they clash with another network you connect to, such as a VPN or another router.'),
			when: () => c.lanStatic,
			defaults: () => ({ address: c.lanIp, mask: MASKS.some(([ b ]) => b == c.lanBits) ? c.lanBits : '24', dhcp: c.dhcpOn, start: c.dhcpStart, end: c.dhcpEnd }),
			build: (f, d) => {
				let last = [ d.address, d.mask ];
				const rows = {};

				f.input('address', _('Router address'), d.address, {
					help: _('The address of this page on your network. Changing it disconnects every device until it reconnects.'),
					validate: (v, a) => {
						if (!set.IP4.test(v)) return _('Enter a valid IPv4 address.');
						const n = set.ip2n(v), m = (0xffffffff << (32 - +a.mask)) >>> 0;
						return (n & ~m) == 0 || (n | ~m) >>> 0 == n ? _('This is the network or broadcast address; choose another, e.g. one ending in .1.') : null;
					} });
				f.select('mask', _('Network size'), d.mask, MASKS.concat(MASKS.some(([ b ]) => b == d.mask) ? [] : [ [ d.mask, `/${d.mask}` ] ]),
					{ help: _('How many addresses the network has. 253 devices is plenty for a home.') });
				f.text('', E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
					_('After applying, this page moves to the new address, and devices need to reconnect (unplug and replug the cable, or rejoin WiFi). This change is applied without the automatic rollback, because the browser cannot confirm it from the old address.') ]) ]),
					{ show: (v) => v.address != c.lanIp || v.mask != c.lanBits });
				f.check('dhcp', _('DHCP server'), d.dhcp, _('Hand out addresses to devices automatically'), { toggle: true, icon: 'network', show: () => !gwOff(),
					help: _('Recommended. Turn it off only if another device on this network already hands out addresses.') });
				f.text(_('DHCP server'), _('Off: the main router hands out addresses (chosen in the Internet step).'), { show: () => gwOff() });
				const range = (v, a) => {
					if (!set.IP4.test(v)) return _('Enter a valid IPv4 address.');
					if (!inSubnet(v, a.address, +a.mask)) return _('This address is not on the network %s/%s.').format(a.address, a.mask);
					if (v == a.address) return _('This is the router\'s own address.');
					return null;
				};
				rows.start = f.input('start', _('First address'), d.start, { show: (v) => v.dhcp && !gwOff(), validate: range,
					help: _('The range of addresses devices get. Keep fixed addresses you assign by hand outside it.') });
				rows.end = f.input('end', _('Last address'), d.end, { show: (v) => v.dhcp && !gwOff(),
					validate: (v, a) => range(v, a) || (set.ip2n(v) < set.ip2n(a.start) ? _('The range ends before it starts.') : null) });

				/* a new network: move the range along with the same offsets */
				f.node.addEventListener('cortex-form-change', () => {
					const v = f.values();

					if (!set.IP4.test(v.address) || (v.address == last[0] && v.mask == last[1]))
						return;

					const oldNet = (set.ip2n(last[0]) & ((0xffffffff << (32 - +last[1])) >>> 0)) >>> 0;
					const newNet = (set.ip2n(v.address) & ((0xffffffff << (32 - +v.mask)) >>> 0)) >>> 0;
					const size = 2 ** (32 - +v.mask);

					[ 'start', 'end' ].forEach((k) => {
						const n = set.ip2n(v[k]);

						if (n != null && set.IP4.test(last[0]) && inSubnet(v[k], last[0], +last[1]) && (n - oldNet) < size)
							rows[k].set(set.n2ip((newNet + (n - oldNet)) >>> 0));
					});

					last = [ v.address, v.mask ];
				});
			},
			stage: (v) => {
				if (v.address != c.lanIp || v.mask != c.lanBits) {
					set.put('network', 'lan', 'ipaddr', v.address);
					set.put('network', 'lan', 'netmask', set.bits2mask(+v.mask));
				}

				if (!this.dhcpSid || gwOff())
					return;

				const net = (set.ip2n(v.address) & ((0xffffffff << (32 - +v.mask)) >>> 0)) >>> 0;

				set.put('dhcp', this.dhcpSid, 'ignore', v.dhcp ? null : '1');

				if (v.dhcp && (v.start != c.dhcpStart || v.end != c.dhcpEnd || v.address != c.lanIp || v.mask != c.lanBits)) {
					set.put('dhcp', this.dhcpSid, 'start', String(set.ip2n(v.start) - net));
					set.put('dhcp', this.dhcpSid, 'limit', String(set.ip2n(v.end) - set.ip2n(v.start) + 1));
				}
			},
			review: (v) => [
				v.address != c.lanIp || v.mask != c.lanBits ? [ _('Router address'), `${v.address}/${v.mask}` ] : null,
				!gwOff() && v.dhcp != c.dhcpOn ? [ _('DHCP server'), v.dhcp ? _('On') : _('Off') ] : null,
				!gwOff() && v.dhcp && (v.start != c.dhcpStart || v.end != c.dhcpEnd) ? [ _('Address range'), `${v.start} – ${v.end}` ] : null
			].filter(Boolean)
		};

		const recovered = this.ppe.recovered && !this.ppe.active;
		const perf = {
			id: 'perf', icon: 'gauge', label: _('Performance'),
			title: _('Performance'),
			intro: _('These features let the router forward more traffic with less work. They are measured improvements and are on by default; each has an off switch in case a device or service misbehaves with it.'),
			when: () => !!this.fwSid || !!this.brSid,
			defaults: () => this.first ? {
				offload: true, hwnat: this.ppe.driver && !recovered ? true : c.hwnat, igmp: true, steering: true
			} : { offload: c.offload, hwnat: c.hwnat, igmp: c.igmp, steering: c.steering },
			build: (f, d) => {
				if (this.fwSid)
					f.check('offload', _('Flow offloading'), d.offload, _('Take a shortcut for established connections'), { toggle: true, icon: 'zap',
						help: _('Once the firewall has checked a connection, its packets skip the firewall rules and routing lookup. Lowers the processor load for Internet traffic.') });

				if (this.fwSid && this.ppe.driver) {
					f.check('hwnat', _('Hardware NAT'), d.hwnat, _('Let the packet engine forward connections'), { toggle: true, icon: 'cpu',
						show: (v) => v.offload,
						help: [
							_('The router\'s packet engine forwards wired Internet traffic in hardware, at full speed, without the processor. WiFi traffic stays on the faster software path.'),
							' ', E('strong', {}, [ _('Switching it on or off takes effect at the next restart of the router.') ]),
							this.ppe.active ? ` ${_('It is on now.')}` : recovered ? ` ${_('It was switched off automatically after a boot that did not shut down cleanly (see /etc/econet-ppe-recovery.log).')}` : ` ${_('It is off now.')}`
						] });
				}

				if (this.brSid)
					f.check('igmp', _('Multicast snooping'), d.igmp, _('Send multicast only where it is wanted (IGMP/MLD)'), { toggle: true, icon: 'tv',
						help: _('Streams sent to many devices at once, like IPTV, then go only to the ports and WiFi radios whose devices asked for them, instead of flooding every device.') });

				f.check('steering', _('Packet steering'), d.steering, _('Spread network work over the processor cores'), { toggle: true, icon: 'layers',
					help: _('Shares the work of receiving packets between the processor\'s cores instead of one doing it all.') });
			},
			stage: (v) => {
				const hw = !!(v.offload && v.hwnat && this.ppe.driver);

				if (this.fwSid && (!!v.offload != c.offload || hw != c.hwnat)) {
					set.put('firewall', this.fwSid, 'flow_offloading', v.offload ? '1' : '0');
					set.put('firewall', this.fwSid, 'flow_offloading_hw', hw ? '1' : null);
					/* an explicit choice: 96-g2425g-ppe must not override it later */
					if (this.sysSid)
						set.put('system', this.sysSid, 'g2425g_ppe_default', '1');
				}

				if (this.ppe.driver && hw != (c.ppeNext == 'on'))
					this.ppeChange = hw;

				if (this.brSid && v.igmp != null && !!v.igmp != c.igmp) {
					set.put('network', this.brSid, 'igmp_snooping', v.igmp ? '1' : '0');
					if (v.igmp && uci.get('network', this.brSid, 'multicast_querier') == null)
						set.put('network', this.brSid, 'multicast_querier', '1');
				}

				if (!!v.steering != c.steering) {
					const sid = this.globalsSid || uci.add('network', 'globals', 'globals');
					set.put('network', sid, 'packet_steering', v.steering ? '1' : '0');
				}
			},
			review: (v) => {
				const hw = !!(v.offload && v.hwnat && this.ppe.driver);
				const sw = (x) => x ? _('On') : _('Off');

				return [
					this.fwSid && !!v.offload != c.offload ? [ _('Flow offloading'), sw(v.offload) ] : null,
					this.ppe.driver && (hw != c.hwnat || hw != (c.ppeNext == 'on')) ? [ _('Hardware NAT'), `${sw(hw)} · ${_('after the next restart')}` ] : null,
					this.brSid && v.igmp != null && !!v.igmp != c.igmp ? [ _('Multicast snooping'), sw(v.igmp) ] : null,
					!!v.steering != c.steering ? [ _('Packet steering'), sw(v.steering) ] : null
				].filter(Boolean);
			}
		};

		const regions = Object.keys(voice.REGIONS || {}).sort((x, y) => voice.REGIONS[x].localeCompare(voice.REGIONS[y])).map((k) => [ k, `${voice.REGIONS[k]} (${k})` ]);
		const missing = this.vs?.service?.firmware_missing || [];
		const phone = {
			id: 'phone', icon: 'phone', label: _('Phone'),
			title: _('Phone line'),
			intro: _('Plug an ordinary telephone into the router\'s phone port to make calls over the Internet. Calls go through an account from a phone (SIP) provider, which you add under Settings › Phone after setup.'),
			when: () => !!this.vs,
			defaults: () => ({ service: c.phone, region: c.region || regionOf(this.val('region')?.country || c.country) || 'us' }),
			build: (f, d) => {
				if (missing.length)
					f.text('', E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
						_('The phone port needs firmware files (%s) that cannot be shipped with this image. Settings › Phone explains how to add them.').format(missing.join(', ')) ]) ]));

				if (d.service != null)
					f.check('service', _('Phone service'), d.service, _('Run the phone service, now and at every start'), { toggle: true, icon: 'phone-call',
						help: _('Off: the phone port stays silent and uses no resources. Turn it on if you plan to connect a phone.') });

				f.select('region', _('Tone region'), d.region, regions, {
					help: _('The dial, ringing and busy tones your phone plays. Pick your country so they sound familiar.') });
			},
			stage: (v) => {
				if (v.service != null && c.phone != null && !!v.service != c.phone)
					this.tasks.push(() => voice.setService(v.service));
				if (v.region && v.region != c.region)
					this.tasks.push(() => voice.setRegion(v.region));
			},
			review: (v) => [
				v.service != null && c.phone != null && !!v.service != c.phone ? [ _('Phone service'), v.service ? _('On') : _('Off') ] : null,
				v.region && v.region != c.region ? [ _('Tone region'), voice.REGIONS[v.region] || v.region ] : null
			].filter(Boolean)
		};

		const dev = this.us ? upd.isDev(this.us) : true;
		const updates = {
			id: 'updates', icon: 'download', label: _('Updates'),
			title: _('Updates and maintenance'),
			intro: _('New firmware brings fixes and security updates. The router can look for them every day and install them for you; settings are kept, and a new firmware that does not start properly falls back to the previous one by itself.'),
			when: () => !!this.us || !!this.sched,
			defaults: () => ({
				upd: this.first ? true : c.updOn, auto: c.updAuto, utime: c.updTime,
				st: c.stOn, interval: c.stInterval, hours: c.stHours, weekday: c.stWeekday, stime: c.stTime
			}),
			build: (f, d) => {
				if (this.us) {
					f.head(_('Firmware updates'));
					f.check('upd', _('Check for updates'), d.upd, _('Look for a new release every day'), { toggle: true, icon: 'download',
						help: _('Asks GitHub once a day; you are told when a new release is ready.') });
					if (dev)
						f.text(_('Install automatically'), _('Not available on a development build: install updates by hand under Settings › System › Firmware.'), { show: (v) => v.upd });
					else
						f.check('auto', _('Install automatically'), d.auto, _('Install new releases at the check time'), { toggle: true, icon: 'refresh-cw', show: (v) => v.upd,
							help: _('The router restarts to install, for about three minutes. Leave it off if you prefer to choose when.') });
					f.input('utime', _('Check time'), d.utime, { type: 'time', show: (v) => v.upd,
						help: _('A quiet time, for example at night. The router waits a few extra minutes so routers do not all ask at once.'),
						validate: (v) => TIME.test(v) ? null : _('Enter a time (HH:MM).') });
				}

				if (this.sched) {
					f.head(_('Speed test'));
					f.check('st', _('Automatic speed test'), d.st, _('Measure the Internet speed on a schedule'), { toggle: true, icon: 'gauge',
						help: _('Builds a history of your connection\'s speed on the dashboard. Each test uses some of your data allowance.') });
					f.select('interval', _('Repeat'), d.interval, [ [ 'daily', _('Every day') ], [ 'weekly', _('Every week') ], [ 'hours', _('Every few hours') ] ], { show: (v) => v.st });
					f.select('weekday', _('Day'), d.weekday, speedtest.DAYS.map((x, i) => [ String(i), x ]), { show: (v) => v.st && v.interval == 'weekly' });
					f.input('stime', _('Time'), d.stime, { type: 'time', show: (v) => v.st && v.interval != 'hours',
						validate: (v) => TIME.test(v) ? null : _('Enter a time (HH:MM).') });
					f.select('hours', _('Every'), d.hours, [ 1, 2, 3, 4, 6, 8, 12 ].map((h) => [ String(h), h == 1 ? _('hour') : _('%d hours').format(h) ]),
						{ show: (v) => v.st && v.interval == 'hours' });
				}
			},
			stage: (v) => {
				if (this.us && (!!v.upd != c.updOn || (!dev && !!v.auto != c.updAuto) || v.utime != c.updTime))
					this.tasks.push(() => upd.setSettings(v.upd, !dev && v.upd && v.auto, v.utime));

				if (this.sched && (!!v.st != c.stOn || (v.st && (v.interval != c.stInterval || v.hours != c.stHours || v.weekday != c.stWeekday || v.stime != c.stTime))))
					this.tasks.push(() => speedtest.setSchedule({ enabled: v.st, interval: v.interval, hours: v.hours, time: v.stime, weekday: v.weekday }));
			},
			review: (v) => {
				const out = [];

				if (this.us && (!!v.upd != c.updOn || (!dev && !!v.auto != c.updAuto) || v.utime != c.updTime))
					out.push([ _('Firmware updates'), !v.upd ? _('Off') : (!dev && v.auto) ? _('Checked and installed daily at %s').format(v.utime) : _('Checked daily at %s').format(v.utime) ]);

				if (this.sched && (!!v.st != c.stOn || (v.st && (v.interval != c.stInterval || v.hours != c.stHours || v.weekday != c.stWeekday || v.stime != c.stTime))))
					out.push([ _('Speed test'), !v.st ? _('Off') : v.interval == 'hours' ? _('Every %s hours').format(v.hours) :
						v.interval == 'weekly' ? `${speedtest.DAYS[+v.weekday]} ${v.stime}` : _('Every day at %s').format(v.stime) ]);

				return out;
			}
		};

		const fwds = uci.sections('firewall', 'redirect').filter((s) => s.enabled != '0').length;
		const security = {
			id: 'security', icon: 'shield', label: _('Security'),
			title: _('Security and privacy'),
			intro: _('The firewall already blocks every connection from the Internet that a device at home did not start. These options control what else can reach the router, and what your network looks up.'),
			defaults: () => ({ ssh: c.ssh, adblock: c.adblock, upnp: c.upnp, ping: c.ping }),
			build: (f, d) => {
				f.text(_('Firewall'), fwds ? _('On. %d port forward(s) let the Internet reach devices at home (Settings › Firewall & Security).').format(fwds) :
					_('On. Nothing at home can be reached from the Internet.'));

				if (this.dev)
					f.text(_('SSH'), _('Development build: SSH is set up by the image and is not changed here.'));
				else if (d.ssh != null)
					f.cards('ssh', _('SSH access'), d.ssh ? 'on' : 'off', [
						[ 'on', _('On'), _('From the local network only.'), 'square-terminal' ],
						[ 'off', _('Off'), _('No command-line access.'), 'lock' ]
					], {
						help: _('SSH is command-line access for advanced users (user root, with the administrator password). The firewall keeps it closed to the Internet. Turn it off if you never use it; this page keeps working.') });

				if (d.adblock != null)
					f.check('adblock', _('Ad blocking'), d.adblock, _('Block ads and trackers for every device'), { toggle: true, icon: 'ban',
						help: _('The router refuses to look up the names of known ad and tracking servers. Block lists are downloaded from the Internet. A few sites may not work; you can allow them under Settings.') });

				if (d.upnp != null)
					f.check('upnp', _('Automatic port opening'), d.upnp, _('Let devices open ports themselves (UPnP and NAT-PMP)'), { toggle: true, icon: 'plug',
						help: _('Some game consoles and calling apps work better with it. But any program on your network could then open a port to the Internet without asking, so it is off unless you need it.') });

				if (d.ping != null)
					f.check('ping', _('Ping'), d.ping, _('Answer pings from the Internet'), { toggle: true, icon: 'activity',
						help: _('Lets your provider and online tools check that your connection is up. Turning it off hides the router a little, but makes troubleshooting harder.') });
			},
			stage: (v) => {
				if (!this.dev && this.dbSid && v.ssh != null && (v.ssh == 'on') != c.ssh)
					set.put('dropbear', this.dbSid, 'enable', v.ssh == 'on' ? null : '0');
				if (v.adblock != null && !!v.adblock != c.adblock)
					set.put('adblock-fast', 'config', 'enabled', v.adblock ? '1' : '0');
				if (v.upnp != null && !!v.upnp != c.upnp)
					set.put('upnpd', 'config', 'enabled', v.upnp ? '1' : '0');
				if (this.pingSid && v.ping != null && !!v.ping != c.ping)
					[ 4, 6 ].forEach((n) => set.setPing(n, !!v.ping));
			},
			review: (v) => [
				!this.dev && v.ssh != null && (v.ssh == 'on') != c.ssh ? [ _('SSH access'), v.ssh == 'on' ? _('On, from the local network') : _('Off') ] : null,
				v.adblock != null && !!v.adblock != c.adblock ? [ _('Ad blocking'), v.adblock ? _('On') : _('Off') ] : null,
				v.upnp != null && !!v.upnp != c.upnp ? [ _('Automatic port opening'), v.upnp ? _('On') : _('Off') ] : null,
				v.ping != null && !!v.ping != c.ping ? [ _('Ping from the Internet'), v.ping ? _('Answered') : _('Ignored') ] : null
			].filter(Boolean)
		};

		const review = { id: 'review', icon: 'list-checks', label: _('Review'), title: _('Review and apply'), review: () => [], stage: () => {} };
		return (this.pwRequired ? [ password, region ] : [ region, password ])
			.concat([ name, internet, wifi, local, perf, phone, updates, security, review ]);
	},

	/* ---- staging (no DOM) ---- */

	/* the LAN address changes: apply without rollback, then follow it */
	lanChange() {
		const v = this.val('local');

		return v && (v.address != this.cur.lanIp || v.mask != this.cur.lanBits) ? v.address : null;
	},

	/* stage every confirmed step and the done marker in uci (not saved) */
	stageAll() {
		this.tasks = [];
		this.ppeChange = null;

		for (const s of this.steps) {
			const v = this.val(s.id);

			if (v && s.stage)
				s.stage(v);
		}

		if (!uci.get('cortex', 'setup'))
			uci.add('cortex', 'setup', 'setup');

		set.put('cortex', 'setup', 'done', '1');
		set.put('cortex', 'setup', 'how', 'completed');
		/* the reloaded page knows the apply was confirmed (a rollback undoes it) */
		set.put('cortex', 'setup', 'stamp', this.stamp || null);
	},

	/* [ { step, kept, lines } ] for the review */
	summary() {
		return this.steps.filter((s) => s.id != 'review').map((s) => {
			const st = this.state[s.id];
			const v = this.val(s.id);

			return { step: s, kept: st.kept || !v, lines: v ? s.review(v) : [] };
		});
	},

	/* ---- the page ---- */

	render(r) {
		this.prepare(r);

		this.root = E('div', { 'class': 'u-set u-wiz-page' });

		let res = null;

		try { res = JSON.parse(sessionStorage.getItem(RESULT) || 'null'); sessionStorage.removeItem(RESULT); } catch (e) {}

		if (res && res.stamp && uci.get('cortex', 'setup', 'stamp') == res.stamp) {
			/* the apply was confirmed: the PPE switch for the next boot now */
			const ppe = res.ppe != null && this.ppe.driver ? set.quiet(callPpe(!!res.ppe), null) : Promise.resolve(null);

			ppe.then(() => this.ready(res));
			return this.root;
		}

		if (res)
			this.notice = _('The settings were not applied: the router could not be reached to confirm them, so it went back to how it was. Check the steps and try again.');

		this.draw();
		return this.root;
	},

	draw() {
		const s = this.steps[this.idx];
		const st = this.state[s.id];
		const total = this.steps.length;

		st.visited = true;
		this.reach = Math.max(this.reach, this.idx);

		const rail = E('ol', { 'class': 'u-wiz-steps', 'aria-label': _('Setup steps') }, this.steps.map((x, i) => {
			const xs = this.state[x.id];
			const cls = i == this.idx ? 'cur' : i < this.idx || (xs.visited && i <= this.reach) ? 'done' : '';
			const reachable = i <= this.reach && !(this.pwRequired && i > this.steps.findIndex((y) => y.id == 'password'));

			return E('li', { 'class': cls }, [ E('button', { 'type': 'button', 'disabled': reachable && i != this.idx ? null : '',
				'aria-current': i == this.idx ? 'step' : null, 'click': () => this.go(i) }, [
				E('span', { 'class': 'u-wiz-dot', 'aria-hidden': 'true' }, [ data.icon(x.icon), cls == 'done' ? E('i', {}, [ data.icon('check') ]) : '' ]),
				E('span', {}, [ x.label ]),
				cls == 'done' && x.id != 'review' ? E('small', {}, [ xs.kept ? _('Default') : '' ]) : ''
			]) ]);
		}));
		const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
		const body = s.id == 'review' ? this.reviewBody(msg) : this.stepBody(s);
		const pct = Math.round(this.idx / (total - 1) * 100);
		const back = E('button', { 'type': 'button', 'class': 'btn', 'disabled': this.idx ? null : '', 'click': () => this.go(this.idx - 1) }, [ _('Back') ]);
		const keep = s.id == 'review' || s.required ? '' : E('button', { 'type': 'button', 'class': 'btn', 'click': () => this.next(true, msg) },
			[ this.first ? _('Keep the default') : _('Keep as it is') ]);
		const next = s.id == 'review' ?
			E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': (ev) => this.apply(ev.currentTarget, msg) }, [ _('Apply settings') ]) :
			E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => this.next(false, msg) }, [ _('Next') ]);

		dom.content(this.root, E('div', { 'class': 'u-wiz' }, [
			E('aside', { 'class': 'u-wiz-side' }, [
				E('div', { 'class': 'u-wiz-brand' }, [ _('Router setup') ]),
				rail,
				E('button', { 'type': 'button', 'class': 'u-link u-wiz-skip', 'click': () => this.skip() }, [ _('Skip setup') ])
			]),
			E('section', { 'class': 'u-wiz-main', 'aria-labelledby': 'u-wiz-title' }, [
				E('div', { 'class': 'u-wiz-prog' }, [
					E('span', {}, [ _('Step %d of %d').format(this.idx + 1, total) ]),
					E('div', { 'class': 'u-wiz-bar', 'role': 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) },
						[ E('i', { 'style': `width:${pct}%` }) ]),
					E('button', { 'type': 'button', 'class': 'u-link u-wiz-skip-sm', 'click': () => this.skip() }, [ _('Skip setup') ])
				]),
				this.notice ? E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [ this.notice ]) ]) : '',
				E('div', { 'class': 'u-wiz-head' }, [
					E('span', { 'class': 'u-wiz-ic' }, [ data.icon(s.icon) ]),
					E('div', {}, [ E('h2', { 'id': 'u-wiz-title', 'tabindex': '-1' }, [ s.title ]), s.intro ? E('p', {}, [ s.intro ]) : '' ])
				]),
				E('div', { 'class': 'u-setup-editor u-wiz-body' }, [ body ]),
				E('div', { 'class': 'u-ebar u-wiz-actions' }, [ msg, back, keep, next ])
			])
		]));

		requestAnimationFrame(() => document.getElementById('u-wiz-title')?.focus({ preventScroll: false }));
	},

	stepBody(s) {
		const st = this.state[s.id];

		if (!st.form) {
			const f = new set.Form();

			s.build(f, s.defaults());
			st.form = f;
		}

		st.form.refresh();

		return st.form.node;
	},

	go(i) {
		if (i < 0 || i >= this.steps.length)
			return;

		this.notice = null;
		this.idx = i;
		this.draw();
		window.scrollTo?.(0, 0);
	},

	async next(keep, msg) {
		const s = this.steps[this.idx];
		const st = this.state[s.id];
		const fail = (e) => { dom.content(msg, [].concat(e?.message || String(e))); msg.className = 'u-ebar-msg u-bad'; };

		if (keep) {
			st.kept = true;
			return this.go(this.idx + 1);
		}

		if (!st.form.validate())
			return fail(new Error(_('Check the highlighted fields.')));

		const v = st.form.values();

		try {
			dom.content(msg, s.id == 'password' && v.pw ? _('Setting the password…') : '');
			msg.className = 'u-ebar-msg';
			await s.next?.(v);
		}
		catch (e) {
			return fail(e);
		}

		st.kept = false;
		st.values = v;

		/* the password is set now: the form must not set it twice */
		if (s.id == 'password' && v.pw) {
			st.values = { pw: '', pw2: '' };
			st.form = null;
		}

		this.go(this.idx + 1);
	},

	reviewBody() {
		const rows = this.summary();
		const lan = this.lanChange();
		const changes = rows.reduce((n, r) => n + r.lines.length, 0);

		return E('div', { 'class': 'u-wiz-review' }, [
			E('div', { 'class': 'u-form' }, rows.map((r) => E('div', { 'class': 'u-wiz-rrow' }, [
				E('div', { 'class': 'u-wiz-rhead' }, [
					E('span', { 'class': 'u-wiz-ric' }, [ data.icon(r.step.icon) ]), E('strong', {}, [ r.step.label ]),
					E('span', { 'class': `u-chip${r.lines.length ? '' : ' off'}` }, [ r.lines.length ? data.icon('circle-check') : '', r.lines.length ? _('Changes') : r.kept ? _('Default') : _('No changes') ]),
					E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.go(this.steps.indexOf(r.step)) }, [ _('Edit') ])
				]),
				r.lines.length ? E('dl', {}, [].concat(...r.lines.map(([ k, v ]) => [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ]))) : ''
			]))),
			set.info(lan ?
				_('The router\'s address changes to %s. After applying, this page follows it there and you sign in again. Reconnect devices (replug the cable, or rejoin WiFi) if they lose the connection. This apply has no automatic rollback.').format(lan) :
				_('Applying takes about a minute and restarts the parts that changed, so devices may lose the connection for a moment. If this page cannot reach the router afterwards, for example because you are on WiFi and changed its name or password, rejoin within %d seconds, or the router goes back to the previous settings by itself.').format(L.env.apply_rollback || 90)),
			this.pendingBefore ? set.info(_('%d other unsaved change(s) from the Settings pages are applied together with these.').format(this.pendingBefore)) : '',
			changes ? '' : E('p', { 'class': 'u-muted' }, [ _('Nothing to change: applying just finishes setup.') ])
		]);
	},

	async apply(btn, msg) {
		const lan = this.lanChange();

		btn.disabled = true;
		this.stamp = String(Date.now());
		dom.content(msg, _('Saving…'));
		msg.className = 'u-ebar-msg';

		try {
			this.stageAll();
			await uci.save();

			for (const t of this.tasks) {
				const r = await t();

				if (r && typeof r == 'object' && r.ok === false)
					throw new Error(r.error || _('The router refused a change.'));
			}

			await ui.changes.init();
		}
		catch (e) {
			btn.disabled = false;
			dom.content(msg, [].concat(e?.message || String(e)));
			msg.className = 'u-ebar-msg u-bad';
			return;
		}

		if (lan) {
			/* no rollback: the browser could not confirm from the old address */
			if (this.ppeChange != null)
				await set.quiet(callPpe(this.ppeChange), null);

			const r = await request.request(L.url('admin/uci/apply_unchecked'), { method: 'post', query: { sid: L.env.sessionid, token: L.env.token } }).catch((e) => e);

			if (r?.status != 204 && r?.status != 200) {
				btn.disabled = false;
				dom.content(msg, _('The router did not accept the changes (%s).').format(r?.status ?? r?.message ?? '?'));
				msg.className = 'u-ebar-msg u-bad';
				return;
			}

			ui.showModal(_('Your network is ready'), [
				E('p', {}, [ _('The router is moving to %s. This page follows it as soon as it answers there; sign in again with your administrator password.').format(lan) ]),
				this.readyFacts(lan),
				E('p', { 'class': 'spinning' }, [ _('Waiting for http://%s/ …').format(lan) ]),
				E('p', { 'class': 'u-muted' }, [ _('If nothing happens within two minutes, unplug and replug this computer\'s cable (or rejoin WiFi), then open http://%s/ yourself.').format(lan) ])
			]);
			ui.awaitReconnect(lan);
			return;
		}

		try {
			sessionStorage.setItem(RESULT, JSON.stringify({ ppe: this.ppeChange, phone: !!this.val('phone'), stamp: this.stamp }));
		}
		catch (e) {}

		dom.content(msg, '');
		ui.changes.apply(true);
	},

	skip() {
		const close = () => ui.hideModal();

		ui.showModal(_('Skip setup?'), [
			E('p', {}, [ _('The router keeps its current settings, and this guide will not open by itself again. You can run it any time from Settings › System › Maintenance.') ]),
			this.pwRequired ? E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
				_('No administrator password is set: anyone on your network can change this router. Set one under Settings › System › Password.') ]) ]) : '',
			E('div', { 'class': 'button-row' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Continue setup') ]),
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
					set.quiet(callDone('skipped'), null).then(() => { location.href = L.url('admin/dashboard'); });
				} }, [ _('Skip setup') ])
			])
		]);
	},

	/* key facts of the (staged or applied) configuration */
	readyFacts(newIp) {
		const host = uci.get('system', this.sysSid, 'hostname') || this.cur.hostname;
		const lan = uci.get('network', 'lan');
		const ip = newIp || (set.cidr(lan) || '').split('/')[0] || location.hostname;
		const nets = this.radios.map((d) => {
			const ap = this.apOf(d['.name']);

			return ap && !on(ap.disabled) && !on(uci.get('wireless', d['.name'], 'disabled')) ? `${ap.ssid} (${BAND[d.band] || d.band})` : null;
		}).filter(Boolean);
		const w = wan.wans()[0];
		const live = w ? this.live[w['.name']] : null;
		const gw = this.snap?.uplink;
		const inet = newIp ? null : live?.up ? _('Connected (%s, %s)').format(data.connName(w['.name']), (live['ipv4-address'] || [])[0]?.address || '-') :
			w ? _('Not connected yet: check the cable to your modem or fibre box, or the details from your provider.') :
			gw ? _('Through %s').format(gw.gateway) : _('Not set up');
		const kv = (k, v) => [ E('dt', {}, [ k ]), E('dd', {}, [ v ]) ];

		return E('dl', { 'class': 'u-wiz-facts' }, [].concat(
			kv(_('Router name'), host),
			kv(_('Address'), [ E('a', { 'href': `${location.protocol}//${ip}/` }, [ `${location.protocol}//${ip}/` ]), ` · ${host}.lan` ]),
			this.radios.length ? kv(_('WiFi'), nets.length ? nets.join(', ') : _('Off')) : [],
			inet ? kv(_('Internet'), inet) : [],
			kv(_('Administrator password'), this.st?.password_set || this.pwDone ? _('Set') : _('Not set'))
		));
	},

	/* the ready screen, after LuCI confirmed the apply and reloaded */
	ready(res) {
		const restart = res.ppe != null;
		const nets = this.radios.map((d) => this.apOf(d['.name'])).filter((ap) => ap && !on(ap.disabled)).map((ap) => ap.ssid);
		const next = [
			nets.length ? _('Connect your phones and laptops to the WiFi network “%s” with the password you chose.').format(Array.from(new Set(nets)).join('” / “')) : null,
			restart ? [ _('Restart the router to switch hardware NAT %s.').format(res.ppe ? _('on') : _('off')), ' ',
				E('button', { 'type': 'button', 'class': 'u-link', 'click': () => this.reboot() }, [ _('Restart now') ]) ] : null,
			res.phone ? [ _('Add your phone provider\'s SIP account under '), E('a', { 'href': L.url('admin/settings/hardware/phone') }, [ _('Settings › Phone') ]), '.' ] : null,
			[ _('Watch devices and traffic on the '), E('a', { 'href': L.url('admin/dashboard') }, [ _('Dashboard') ]), '.' ],
			[ _('Change anything later under '), E('a', { 'href': L.url('admin/settings') }, [ _('Settings') ]), _(', or run this guide again from Settings › System › Maintenance.') ]
		].filter(Boolean);

		dom.content(this.root, E('div', { 'class': 'u-wiz-ready' }, [
			E('span', { 'class': 'u-wiz-ok' }, [ data.icon('circle-check') ]),
			E('h2', { 'tabindex': '-1' }, [ _('Your network is ready') ]),
			E('p', { 'class': 'u-muted' }, [ _('All settings are applied. Here is what your network looks like now.') ]),
			this.readyFacts(),
			E('h3', {}, [ _('What to do next') ]),
			E('ul', { 'class': 'u-wiz-next' }, next.map((n) => E('li', {}, [].concat(n)))),
			E('div', { 'class': 'u-sact' }, [ E('a', { 'class': 'btn cbi-button-positive important', 'href': L.url('admin/dashboard') }, [ _('Go to the Dashboard') ]) ])
		]));
	},

	reboot() {
		ui.showModal(_('Restart the router?'), [
			E('p', {}, [ _('Every device loses its connection for about two minutes.') ]),
			E('div', { 'class': 'button-row' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]),
				E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => callReboot().then((r) => {
					if (r != 0) throw new Error(_('The restart command failed with code %d').format(r));
					ui.showModal(_('Restarting…'), [ E('p', { 'class': 'spinning' }, [ _('Waiting for the router to come back…') ]) ]);
					window.setTimeout(() => ui.awaitReconnect(), 15000);
				}).catch((e) => { ui.hideModal(); ui.addNotification(null, E('p', {}, [ e.message ])); }) }, [ _('Restart') ])
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
