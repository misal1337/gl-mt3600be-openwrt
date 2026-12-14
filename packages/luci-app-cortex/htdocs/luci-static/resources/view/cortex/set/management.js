'use strict';
'require view';
'require dom';
'require uci';
'require ui';
'require rpc';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.slot as slot';
'require cortex.update as upd';
'require cortex.brand as brand';
'require cortex.voice as voice';
'require cortex.speedtest as speedtest';

/*
 * Settings > Management (11.1 layout): memory, one staged form (name, time
 * zone, country, language, NTP, SSH), backups, Advanced, TR-069 (the
 * provider's management server: what the router takes from it and the
 * record of what it pushed, cortex/voice.js) and Controls (slots, setup
 * wizard, restart). Firmware updates: Settings › Updates.
 * Old System links (#password, #backups, ...) land on their section.
 * Licensed to the public under the Apache License 2.0.
 */

const callTimezones = rpc.declare({ object: 'luci', method: 'getTimezones', expect: { '': {} } });
const callRootPassword = rpc.declare({ object: 'cortex.tools', method: 'root_password', params: [ 'old', 'new' ] });
const callReboot = rpc.declare({ object: 'system', method: 'reboot', expect: { result: 0 } });
const callFactoryReset = rpc.declare({ object: 'cortex.update', method: 'factory_reset', params: [ 'mode' ] });
const callInfo = rpc.declare({ object: 'system', method: 'info', expect: { '': {} } });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: { '': {} } });
const callLeds = rpc.declare({ object: 'cortex.extra', method: 'leds' });
const callLedsSet = rpc.declare({ object: 'cortex.extra', method: 'leds_set', params: [ 'mode', 'low' ] });
const callIspSet = rpc.declare({ object: 'cortex.isp', method: 'set_settings', params: [ 'enabled' ], expect: { '': {} } });
const callCountries = rpc.declare({ object: 'iwinfo', method: 'countrylist', params: [ 'device' ], expect: { results: [] } });
const callTools = rpc.declare({ object: 'cortex.tools', method: 'status', expect: { '': {} } });

const DAYS = [ [ '1', _('Mon') ], [ '2', _('Tue') ], [ '3', _('Wed') ], [ '4', _('Thu') ], [ '5', _('Fri') ], [ '6', _('Sat') ], [ '0', _('Sun') ] ];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/* the regulatory countries the radios know: any radio will do, but one may list nothing */
function countries() {
	return set.quiet(uci.load('wireless'), null).then(() => {
		const radios = uci.sections('wireless', 'wifi-device').map((d) => d['.name']);
		const next = (i) => i >= radios.length ? Promise.resolve([]) :
			set.quiet(callCountries(radios[i]), []).then((l) => l?.length ? l : next(i + 1));

		return next(0);
	});
}

const mb = (n) => n >= 1073741824 ? _('%.2f GB').format(n / 1073741824) : _('%d MB').format(Math.round(n / 1048576));

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load('system'), set.quiet(callTimezones(), {}), slot.status(), data.deviceIcons(), upd.status(),
			set.quiet(uci.load('luci'), null), countries(), set.quiet(uci.load('dropbear'), null), set.quiet(callInfo(), {}), data.board(), voice.status(),
			set.quiet(callIsp(), {}), set.quiet(uci.load('neophoenix'), null), set.quiet(callTools(), {}), set.quiet(uci.load('network'), null), set.quiet(uci.load('cortex'), null),
			speedtest.history(100) ]);
	},

	render([ , , zones, st, devIcons, us, , cl, , info, board, vs, isp, , tools, , , hist ]) {
		this.tools = tools || {};
		this.stHist = hist || [];
		this.stConn = '';
		/* System › Firmware moved to Updates; a trial boot keeps it here */
		if (location.hash == '#firmware' && us && !slot.isTrial(st)) {
			location.replace(L.url('admin/settings/updates'));
			return E('div');
		}

		this.zones = zones || {};
		this.devIcons = devIcons;
		this.ispOn = isp?.enabled !== false;
		this.slot = st;
		this.info = info || {};
		this.board = board || {};
		this.voice = vs;
		this.countries = (cl || []).filter((c) => c?.iso3166 && c.iso3166 != '00');
		this.root = E('div', { 'class': 'u-set u-mgmt' });
		this.draw();
		window.addEventListener('hashchange', () => this.jump());
		requestAnimationFrame(() => this.jump());

		return this.root;
	},

	/* #section -> scroll there (and open the password form) */
	jump() {
		const id = { '#password': 'password', '#backups': 'backups', '#maintenance': 'controls', '#firmware': 'controls', '#branding': 'advanced',
			'#cwmp': 'cwmp', '#tr069': 'cwmp' }[location.hash];
		const node = id && this.root.querySelector(`[data-sec="${id}"]`);

		if (id == 'password')
			this.pwOpen(true);

		node?.scrollIntoView({ block: 'start' });
	},

	/*
	 * 11.1's Memory Usage card, with RAM and storage each as Used / Free /
	 * Total. RAM: used is what programs hold (total less MemAvailable);
	 * free is MemAvailable, which includes the file cache the kernel gives
	 * back on demand (shown in grey on the bar and named in the key).
	 * Storage: the writable flash (/overlay: settings and added packages),
	 * from statvfs in KiB; free is what is available to new files.
	 */
	memory() {
		const m = this.info.memory, r = this.info.root;

		if (!m?.total)
			return '';

		const cache = Math.min((m.buffered || 0) + (m.cached || 0), m.available ?? Infinity);
		const avail = m.available ?? Math.min(m.total, (m.free || 0) + cache);
		const used = Math.max(0, m.total - avail);
		const bar = (total, parts) => E('div', { 'class': 'u-mem' }, parts.map(([ cls, n ]) =>
			E('span', { 'class': cls, 'style': `width:${Math.max(0, Math.min(100, n * 100 / total)).toFixed(1)}%` })));
		const key = (items) => E('div', { 'class': 'u-mem-key' }, items.map(([ cls, t ]) =>
			E('span', {}, [ E('i', cls ? { 'class': cls } : {}), t ])));
		const head = (t) => E('div', { 'class': 'u-mem-h' }, [ t ]);
		const out = [
			head(_('RAM')),
			bar(m.total, [ [ 'u-mem-used', used ], [ 'u-mem-cache', cache ] ]),
			key([ [ 'u-mem-used', _('Used %s').format(mb(used)) ],
				[ 'u-mem-free', cache ? _('Free %s (%s of it cache)').format(mb(avail), mb(cache)) : _('Free %s').format(mb(avail)) ],
				[ '', _('Total %s').format(mb(m.total)) ] ])
		];

		if (r?.total) {
			const total = r.total * 1024, free = (r.avail ?? r.free) * 1024, rused = Math.max(0, total - free);

			out.push(head(_('Storage')),
				bar(total, [ [ 'u-mem-used', rused ] ]),
				key([ [ 'u-mem-used', _('Used %s').format(mb(rused)) ], [ 'u-mem-free', _('Free %s').format(mb(free)) ], [ '', _('Total %s').format(mb(total)) ] ]));
		}

		return set.box(E('span', {}, [ _('Memory and Storage'), ' ', E('span', { 'class': 'u-muted' }, [ this.board.model || '' ]) ]), null, out, null, 'mgmt-mem');
	},

	draw() {
		const sys = uci.sections('system', 'system')[0] || {};
		const ntp = uci.get('system', 'ntp') || {};
		const f = new set.Form();
		const zn = Object.keys(this.zones).sort();
		/* the WiFi country of every radio and the LuCI language. Radios that
		 * disagree show '*' until a country is picked, which then goes to all */
		const radios = uci.sections('wireless', 'wifi-device');
		const ccs = [ ...new Set(radios.map((d) => d.country || '')) ];
		const cl = this.countries.map((x) => [ x.iso3166, `${x.country} (${x.iso3166})` ]);
		const cc = ccs.length > 1 ? (cl.length ? '*' : '') : ccs[0] || '';
		const lang = uci.get('luci', 'main') ? uci.get('luci', 'main', 'lang') || 'auto' : null;
		const langs = Object.entries(Object.assign({ en: 'English' }, uci.get('luci', 'languages'))).filter(([ k ]) => k[0] != '.');
		const ssh = uci.sections('dropbear', 'dropbear');
		const sshOn = ssh.some((d) => d.enable != '0');

		if (sys.zonename && zn.indexOf(sys.zonename) < 0) zn.unshift(sys.zonename);

		f.input('hostname', _('Name'), sys.hostname || '', { validate: (v) => /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(v) ? null : _('Letters, digits and hyphens; up to 63 characters.') });
		/* Automatic (cortex-tz): the region of the Internet connection, never a VPN's; a zone picked here is kept (tz_auto "0") */
		const tzA = uci.get('cortex', 'ui', 'tz_auto');
		const tzAuto = tzA == null ? (sys.zonename || 'UTC') == 'UTC' : tzA == '1';
		const tzName = (z) => z.replace(/_/g, ' ');

		f.select('zonename', _('Location / Time Zone'), tzAuto ? 'auto' : sys.zonename || 'UTC',
			[ [ 'auto', tzAuto && sys.zonename && sys.zonename != 'UTC' ? _('Automatic (%s)').format(tzName(sys.zonename)) : _('Automatic') ] ].concat(zn.map((z) => [ z, tzName(z) ])),
			{ help: _('Automatic follows the region of the Internet connection (from the ISP lookup), not a VPN. A zone picked here stays until Automatic is chosen again.') });
		/* the top bar's dot-matrix clock (cortex/clock.js): the router's time, for every browser */
		f.check('clock', _('Clock'), uci.get('cortex', 'ui', 'clock') != '0', _('Show the router time in the top bar'));
		f.select('clock_24h', _('Clock Format'), uci.get('cortex', 'ui', 'clock_24h') == '1' ? '1' : '0',
			[ [ '0', _('12-hour (AM/PM)') ], [ '1', _('24-hour') ] ], { show: (v) => v.clock });
		/* the interface font (luci-theme-cortex: html[data-cx-font]); shown at once, kept with Save */
		const FONTS = [ [ 'inter', 'Inter' ], [ 'geist', 'Geist' ], [ 'google', 'Google Sans' ] ];
		const fontOk = (v) => FONTS.some(([ k ]) => k == v) ? v : 'inter';
		const fontNow = fontOk(uci.get('cortex', 'ui', 'font'));
		const showFont = (v) => document.documentElement.setAttribute('data-cx-font', fontOk(v));
		const fontF = f.select('font', _('Font'), fontNow, FONTS,
			{ help: _('The font of this web interface. A choice shows at once; Save keeps it for every browser.') });
		fontF.ctl.addEventListener('change', () => showFont(fontF.ctl.value));
		if (radios.length && cl.length)
			f.select('country', _('Country/Region'), cc, [ [ '', _('Not set') ] ].concat(cc == '*' ? [ [ cc, _('Different on each radio') ] ] : [],
				cc && cc != '*' && !cl.some(([ k ]) => k == cc) ? [ [ cc, cc ] ] : [], cl),
				{ help: _('Sets the WiFi radio rules (channels and transmit power) on every radio.') });
		else if (radios.length)
			f.input('country', _('Country/Region'), cc, { placeholder: 'IN',
				validate: (v) => !v || /^[A-Z]{2}$/.test(v) ? null : _('Use a two-letter code, e.g. DE.') });
		if (lang != null)
			f.select('lang', _('Language'), lang, [ [ 'auto', _('Same as this browser') ] ].concat(langs));
		f.check('ntp', _('Network Time Protocol (NTP)'), ntp.enabled != '0', _('Auto'));
		f.input('servers', _('NTP Servers'), L.toArray(ntp.server).join(' '), { show: (v) => v.ntp,
			validate: (v) => v.split(/\s+/).filter(Boolean).length ? null : _('Enter at least one server.') });
		f.check('ntpd', _('NTP Server for Clients'), ntp.enable_server == '1', _('Answer time requests from the local network'), { show: (v) => v.ntp });
		if (ssh.length)
			f.check('ssh', _('SSH'), sshOn, _('SSH server (dropbear)'), { help: _('Turning it off also stops SSH logins with a key. Changes apply with Apply Changes.') });

		const general = set.editor({
			flat: true,
			form: f,
			back: () => { showFont(fontNow); [ 'system', 'dropbear', 'luci', 'wireless' ].forEach((c) => uci.unload(c)); Promise.all([ uci.load('system'), set.quiet(uci.load('dropbear'), null),
				set.quiet(uci.load('luci'), null), set.quiet(uci.load('wireless'), null) ]).then(() => this.draw()); },
			save: (v) => {
				const sid = sys['.name'];

				set.put('system', sid, 'hostname', v.hostname);

				if (v.country != null && v.country != cc)
					radios.forEach((d) => set.put('wireless', d['.name'], 'country', v.country));

				if (v.lang != null && v.lang != lang)
					set.put('luci', 'main', 'lang', v.lang);

				if (!uci.get('cortex', 'ui'))
					uci.add('cortex', 'ui', 'ui');
				set.put('cortex', 'ui', 'tz_auto', v.zonename == 'auto' ? '1' : '0');
				set.put('cortex', 'ui', 'clock', v.clock ? null : '0');
				set.put('cortex', 'ui', 'font', fontOk(v.font) == 'inter' ? null : v.font);
				if (v.clock_24h != null)
					set.put('cortex', 'ui', 'clock_24h', v.clock_24h == '1' ? '1' : null);

				if (v.zonename != 'auto' && v.zonename != (sys.zonename || 'UTC')) {
					set.put('system', sid, 'zonename', v.zonename);
					set.put('system', sid, 'timezone', this.zones[v.zonename]?.tzstring || 'UTC0');
				}

				if (v.ssh != null && v.ssh != sshOn)
					ssh.forEach((d) => set.put('dropbear', d['.name'], 'enable', v.ssh ? (d.enable == '1' ? '1' : null) : '0'));

				if (!uci.get('system', 'ntp'))
					uci.add('system', 'timeserver', 'ntp');

				set.put('system', 'ntp', 'enabled', v.ntp ? (ntp.enabled == '1' ? '1' : null) : '0');
				set.put('system', 'ntp', 'server', v.ntp ? v.servers.split(/\s+/).filter(Boolean) : L.toArray(ntp.server));
				set.put('system', 'ntp', 'enable_server', v.ntp && v.ntpd ? '1' : (ntp.enable_server == '0' ? '0' : null));
			}
		});

		dom.content(this.root, [
			this.memory(),
			general,
			this.section('backups', null, this.backups()),
			this.section('speedtests', _('Speed Test History'), this.speedtests()),
			this.section('advanced', _('Advanced'), this.advanced()),
			this.section('cwmp', _('TR-069'), this.cwmp()),
			this.section('schedules', _('Schedules and Side Switch'), this.schedules()),
			this.section('controls', _('Controls'), this.controls())
		]);
	},

	/*
	 * Every stored speed test (cortex-speedtest keeps the last 100), newest
	 * first, with the connection it ran on: a test from the dashboard's
	 * connection picker (Internet 1, 2, ...) names it; one without took the
	 * router's primary route (Automatic). A filter shows one connection.
	 */
	speedtests() {
		const f = speedtest.fmt, all = this.stHist;
		const conn = (r) => r.conn || '';
		const name = (k) => k ? k.toUpperCase() : _('Automatic');
		const conns = [ ...new Set(all.map(conn)) ];
		const wrap = E('div');
		const draw = () => {
			const rows = this.stConn == '' ? all : all.filter((r) => conn(r) == this.stConn.slice(1));
			const ok = rows.filter((r) => !r.error && r.down != null);
			const avg = (k) => ok.length ? f.mbps(ok.reduce((a, r) => a + (+r[k] || 0), 0) / ok.length) : '-';

			dom.content(wrap, [
				ok.length ? E('p', { 'class': 'u-muted' }, [ _('%d tests · average ↓ %s ↑ %s').format(ok.length, avg('down'), avg('up')) ]) : '',
				set.table([
					[ _('Time'), (r) => E('span', { 'title': new Date(r.time * 1000).toLocaleString() }, [ f.when(r.time) ]) ],
					[ _('Connection'), (r) => name(conn(r)) ],
					[ _('Download'), (r) => r.error ? E('span', { 'class': 'u-bad' }, [ _('Failed') ]) : E('span', { 'class': 'u-down' }, [ '↓ ', f.mbps(r.down) ]) ],
					[ _('Upload'), (r) => r.error ? E('span', { 'class': 'u-muted' }, [ r.error ]) : E('span', { 'class': 'u-up' }, [ '↑ ', f.mbps(r.up) ]) ],
					[ _('Latency'), (r) => r.latency != null ? `${r.latency} ms` : '-' ],
					[ _('Server'), (r) => f.server(r.server), 'hide-sm' ],
					[ _('Path'), (r) => f.path(r) || '-', 'hide-sm' ],
					[ _('Started By'), (r) => r.trigger == 'schedule' ? _('Schedule') : _('Manual'), 'hide-sm' ]
				], rows, null, _('No speed tests yet. Run one from the dashboard.'))
			]);
		};
		const pick = conns.length > 1 ? E('select', { 'class': 'cbi-input-select', 'aria-label': _('Connection'),
			'change': (ev) => { this.stConn = ev.target.value; draw(); } },
			[ E('option', { 'value': '' }, [ _('All connections') ]) ].concat(conns.map((k) =>
				E('option', { 'value': `=${k}`, 'selected': this.stConn == `=${k}` ? '' : null }, [ name(k) ])))) : null;

		draw();

		return [ pick ? this.row(_('Connection'), pick) : '', wrap ];
	},

	/*
	 * Scheduled restart, LEDs off at night and what the side switch does
	 * (/etc/config/neophoenix reboot, leds, switch; staged, carried out by
	 * /usr/sbin/neophoenix-tools). Times are the router's time zone.
	 */
	schedules() {
		if (!uci.get('neophoenix', 'reboot') && !this.tools.have)
			return [ this.row(_('Schedules'), E('span', { 'class': 'u-muted' }, [ _('Not included in this firmware.') ])) ];

		const rb = uci.get('neophoenix', 'reboot') || {};
		const ld = uci.get('neophoenix', 'leds') || {};
		const sw = uci.get('neophoenix', 'switch') || {};
		const vpns = uci.sections('network', 'interface').filter((s) => /^(wireguard|amneziawg|openvpn)$/.test(s.proto || ''));
		const pos = this.tools.switch;
		const f = new set.Form();

		f.check('rb', _('Scheduled Restart'), rb.enabled == '1', _('Restart the router at a set time'), { toggle: true });
		f.input('rbtime', _('Restart At'), rb.time || '04:00', { type: 'time', show: (v) => v.rb,
			validate: (v) => TIME.test(v) ? null : _('Enter a time, e.g. 04:00.') });
		f.multi('rbdays', _('On'), L.toArray(rb.days).length ? L.toArray(rb.days) : DAYS.map(([ k ]) => k), DAYS, { show: (v) => v.rb,
			validate: (v, a) => !a.rb || v.length ? null : _('Pick at least one day.') });
		f.check('ld', _('LED Night Mode'), ld.enabled == '1', _('Turn the LEDs off at night'), { toggle: true });
		f.input('ldoff', _('LEDs Off At'), ld.off || '22:00', { type: 'time', show: (v) => v.ld,
			validate: (v) => TIME.test(v) ? null : _('Enter a time, e.g. 22:00.') });
		f.input('ldon', _('LEDs On At'), ld.on || '07:00', { type: 'time', show: (v) => v.ld,
			validate: (v, a) => !TIME.test(v) ? _('Enter a time, e.g. 07:00.') : v == a.ldoff ? _('Use two different times.') : null });
		if (this.tools.have?.switch !== false) {
			f.select('sw', _('Side Switch'), sw.action || 'none', [
				[ 'none', _('Does nothing') ],
				[ 'wifi', _('Wi-Fi on / off') ],
				[ 'leds', _('LEDs on / off') ]
			].concat(vpns.length ? [ [ 'vpn', _('VPN tunnel on / off') ] ] : []), {
				help: _('Position now: %s. "On" is the position the switch is in when it shows On here; moving it applies the setting at once, and the position counts again at every start.')
					.format(pos == 'on' ? _('On') : pos == 'off' ? _('Off') : _('not known')) });
			if (vpns.length)
				f.select('swif', _('Tunnel'), sw.iface || vpns[0]['.name'], vpns.map((s) => [ s['.name'], `${s['.name']} (${{ amneziawg: 'AmneziaWG', openvpn: 'OpenVPN' }[s.proto] || 'WireGuard'})` ]),
					{ show: (v) => v.sw == 'vpn' });
		}

		const ed = set.editor({
			flat: true,
			form: f,
			back: () => { uci.unload('neophoenix'); uci.load('neophoenix').then(() => this.draw()); },
			save: (v) => {
				[ [ 'reboot', 'schedule' ], [ 'leds', 'schedule' ], [ 'switch', 'switch' ] ].forEach(([ sid, t ]) => {
					if (!uci.get('neophoenix', sid)) uci.add('neophoenix', t, sid);
				});
				set.put('neophoenix', 'reboot', 'enabled', v.rb ? '1' : '0');
				set.put('neophoenix', 'reboot', 'time', v.rbtime);
				set.put('neophoenix', 'reboot', 'days', v.rbdays.length == 7 ? null : v.rbdays);
				set.put('neophoenix', 'leds', 'enabled', v.ld ? '1' : '0');
				set.put('neophoenix', 'leds', 'off', v.ldoff);
				set.put('neophoenix', 'leds', 'on', v.ldon);
				if (v.sw != null) {
					set.put('neophoenix', 'switch', 'action', v.sw);
					set.put('neophoenix', 'switch', 'iface', v.sw == 'vpn' ? v.swif : null);
				}
			}
		});

		return [ ed ];
	},

	section(id, title, rows) {
		return E('div', { 'class': 'u-form', 'data-sec': id }, [ title ? E('div', { 'class': 'u-fhead' }, [ title ]) : '' ].concat(rows));
	},

	row(label, ctl, cls) {
		return E('div', { 'class': `u-frow${cls ? ` ${cls}` : ''}` }, [ E('div', { 'class': 'u-flabel' }, [ label ]), E('div', { 'class': 'u-fctl u-fstatic' }, Array.isArray(ctl) ? ctl : [ ctl ]) ]);
	},

	link(icon, label, o) {
		return E(o.href ? 'a' : 'button', Object.assign({ 'class': 'u-link u-bk-act' }, o.href ? { 'href': o.href } : { 'type': 'button', 'click': o.click }),
			[ icon ? data.icon(icon) : '', E('span', {}, [ label ]) ]);
	},

	/*
	 * Backup Files: Download streams LuCI's configuration archive
	 * (cgi-backup, as System › Backup / Flash Firmware does); Restore goes to
	 * LuCI's restore, which checks the archive and asks before it reboots.
	 * OpenWrt keeps no automatic backups.
	 */
	backups() {
		const download = (ev) => {
			const form = E('form', { 'method': 'post', 'action': `${L.env.cgi_base}/cgi-backup`, 'enctype': 'application/x-www-form-urlencoded' },
				E('input', { 'type': 'hidden', 'name': 'sessionid', 'value': rpc.getSessionID() }));

			ev.currentTarget.parentNode.appendChild(form);
			form.submit();
			form.remove();
		};

		return [
			this.row(_('Automatic Backups'), E('label', { 'class': 'u-fcheck u-fdis', 'data-tip': _('OpenWrt keeps no automatic configuration backups.') }, [
				E('input', { 'type': 'checkbox', 'disabled': '' }), E('span', { 'class': 'u-muted' }, [ _('Off') ]) ])),
			this.row(_('Backup Files'), E('div', { 'class': 'u-bk-col' }, [
				this.link(null, _('Download Backup'), { click: download }),
				this.link(null, _('Restore from Backup'), { href: L.url('admin/system/flash') }),
				E('p', { 'class': 'u-fhelp' }, [ _('Backups are downloaded to this computer and are not stored on the router. Restoring a backup reboots the router.') ])
			]))
		];
	},

	pwOpen(on) {
		if (this.pw) this.pw.hidden = !on;
		if (on) this.pw?.querySelector('input')?.focus();
	},

	/* password (applied at once through rpcd, like LuCI's own page), appearance, logo */
	advanced() {
		const nopw = !!document.querySelector('.u-setpw');
		const pf = new set.Form();
		const pmsg = E('div', { 'class': 'u-acts-msg', 'role': 'status' });

		/* the old password first (blank when none is set), then the new one:
		   any length, blank removes it; the bar shows how strong it is */
		const meter = set.pwMeter();

		pf.input('old', _('Current Password'), '', { password: true, trim: false, autocomplete: 'current-password',
			placeholder: nopw ? _('None set: leave blank') : '' });
		pf.input('pw', _('New Password'), '', { password: true, trim: false,
			help: _('A few unrelated words make a long password that is easy to remember. Leave blank for no password.') });
		pf.text(_('Strength'), meter.node);
		pf.input('pw2', _('Confirm Password'), '', { password: true, trim: false, validate: (v, a) => v == a.pw ? null : _('The passwords do not match.') });
		pf.node.addEventListener('cortex-form-change', () => meter.draw(pf.values().pw));
		meter.draw('');

		const btn = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive', 'click': () => {
			if (!pf.validate()) return;

			const v = pf.values();
			btn.disabled = true;
			dom.content(pmsg, '');
			callRootPassword(v.old, v.pw).then((r) => {
				const ok = !!r?.ok;

				dom.content(pmsg, ok ? (r.blank ? _('Password removed. No password is needed to sign in now.') : _('Password changed. Use it to sign in here and for SSH (user root).'))
					: (r?.error ? _(r.error) : _('The password could not be set.')));
				pmsg.className = `u-acts-msg ${ok ? 'u-ok' : 'u-bad'}`;
				if (ok) {
					pf.node.querySelectorAll('.u-pw input').forEach((i) => { i.value = ''; });
					meter.draw('');
				}
				else if (r?.wrong_old)
					pf.node.querySelector('input')?.focus();
			}).catch(() => {
				dom.content(pmsg, _('The password could not be set.'));
				pmsg.className = 'u-acts-msg u-bad';
			}).finally(() => { btn.disabled = false; });
		} }, [ _('Change Password') ]);
		pf.text('', btn);
		pf.refresh();
		this.pw = E('div', { 'class': 'u-mgmt-pw', 'data-sec': 'password', 'hidden': nopw ? null : '' }, [
			E('p', { 'class': 'u-muted' }, [ _('One password for this web interface and SSH (user root).') ]), pf.node, pmsg ]);

		const mode = document.documentElement.getAttribute('data-cx-mode') || 'auto';
		const af = new set.Form(() => {
			const v = af.values();

			window.cortexSetMode?.(v.mode);

			/* applied at once, for every browser (cortex-clientid) */
			if (v.devIcons != this.devIcons)
				data.setDeviceIcons(v.devIcons).then((on) => { this.devIcons = on; }).catch(() => {});
			if (v.ispOn != this.ispOn)
				callIspSet(!!v.ispOn).then((r) => { this.ispOn = r?.enabled !== false; }).catch(() => {});
		});

		af.radios('mode', _('Theme'), mode, [ [ 'light', _('Light') ], [ 'dark', _('Dark') ], [ 'auto', _('System') ] ],
			{ helpPopover: true, help: _('Saved in this browser.') });
		af.check('devIcons', _('Device icons from ui.com'), this.devIcons, _('Show product pictures of clients'), {
			help: _('Client pictures are loaded by the browser from Ubiquiti\'s server (static.ui.com); the router downloads Ubiquiti\'s device list once a day to match clients. Off: the built-in icons only, nothing is fetched.')
		});
		af.check('ispOn', _('ISP lookup'), this.ispOn, _('Show the name and logo of your Internet provider'), {
			help: _('The router asks Ubiquiti\'s service (geo.svc.ui.com, the one UniFi gateways use) through each Internet connection once a day, and when a connection changes, and shows the ISP name it gives, as UniFi does. If it does not answer: Cloudflare (speed.cloudflare.com) for the AS number and the internet registry (RDAP) for the name. The browser loads the logo from Ubiquiti\'s server (static.ui.com). Off: nothing is fetched.')
		});
		af.text(_('Custom Logo'), brand.control(), { help: _('Shown in the header and on the login page. SVG or PNG, up to 64 KB; SVGs with scripts or external links are refused. Kept over firmware upgrades.') });

		return [
			this.row(_('Password'), [
				nopw ? set.info(_('No administrator password is set. Anyone on your network can sign in and change this router.')) : '',
				this.link(null, _('Change Password'), { click: () => this.pwOpen(this.pw.hidden) })
			], nopw ? 'warn' : null),
			this.pw,
			af.node,
			this.row(_('LED'), this.ledControl()),
			this.row(_('More'), E('div', { 'class': 'u-bk-col' }, [
				this.link(null, _('Scheduled Tasks'), { href: L.url('admin/system/crontab') }),
				this.link(null, _('All system settings (LuCI)'), { href: L.url('admin/system/system') })
			]))
		];
	},

	/*
	 * The status LED (cortex.extra leds / leds_set, applied at once): the
	 * Beryl 7 has a blue and a white LED, each only on or off, so the
	 * colour is blue, white or both, and "Low" dims by blinking faster than
	 * the eye sees. Default is the firmware's own (blue on).
	 */
	ledControl() {
		const box = E('div', { 'class': 'u-led' }, [ E('span', { 'class': 'u-muted spinning' }, [ _('Loading…') ]) ]);

		L.resolveDefault(callLeds(), null).then((st) => {
			if (!st?.leds?.some((l) => l.present))
				return dom.content(box, E('span', { 'class': 'u-muted' }, [ _('This router has no LED that can be set.') ]));

			const msg = E('span', { 'class': 'u-ebar-msg', 'role': 'status' });
			const f = new set.Form();
			const apply = () => {
				const v = f.values();
				callLedsSet(v.mode, v.mode != 'off' && v.mode != 'default' && !!v.low).then((r) => {
					dom.content(msg, r?.ok ? _('Applied.') : (r?.error || _('Failed.')));
					msg.className = `u-ebar-msg ${r?.ok ? 'u-ok' : 'u-bad'}`;
				});
			};
			f.radios('mode', _('Colour'), st.mode, [ [ 'default', _('Default') ], [ 'blue', _('Blue') ], [ 'white', _('White') ], [ 'both', _('Blue + White') ], [ 'off', _('Off') ] ]);
			f.radios('low', _('Brightness'), st.low ? '1' : '', [ [ '', _('High') ], [ '1', _('Low') ] ], {
				show: (v) => v.mode != 'off' && v.mode != 'default',
				help: _('The LEDs can only be on or off; Low blinks them faster than the eye sees.') });
			f.refresh();
			f.node.addEventListener('change', apply);

			dom.content(box, [ f.node, E('div', { 'class': 'u-slinks' }, [
				E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
					callLedsSet('default', false).then(() => { box.replaceWith(this.ledControl()); });
				} }, [ _('Reset to Default') ]), msg ]) ]);
		});

		return box;
	},

	/* TR-069 (g2425g-cwmp through cortex.voice): settings, status, record */
	cwmp() {
		const st = this.voice;

		if (!st?.cwmp?.installed)
			return [ this.row(_('TR-069'), E('span', { 'class': 'u-muted' }, [ _('Not included in this firmware.') ])) ];

		return [
			voice.bar(),
			...voice.management(st),
			set.box(_('TR-069 Status'), 'server-cog', voice.session(st), null, 'mgmt-cwmp-status'),
			set.box(_('Settings Pushed by the Provider'), 'list-checks', voice.record(st), null, 'mgmt-cwmp-record')
		];
	},

	/* firmware slots, the setup wizard and a restart with a confirmation */
	controls() {
		const reboot = (ev) => {
			const opener = ev.currentTarget;
			const close = () => { ui.hideModal(); opener.focus(); };
			const cancel = E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Cancel') ]);

			ui.showModal(_('Restart the router?'), [
				E('p', {}, [ _('The router restarts now. Every device loses its connection for about two minutes.') ]),
				E('div', { 'class': 'button-row' }, [ cancel,
					E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => callReboot().then((r) => {
						if (r != 0) throw new Error(_('The reboot command failed with code %d').format(r));

						ui.showModal(_('Rebooting…'), [ E('p', { 'class': 'spinning' }, [ _('Waiting for the router to come back…') ]) ]);
						window.setTimeout(() => ui.awaitReconnect(), 15000);
					}).catch((e) => { ui.hideModal(); ui.addNotification(null, E('p', {}, [ e.message ])); }) }, [ _('Restart') ])
				])
			]);
			requestAnimationFrame(() => requestAnimationFrame(() => {
				if (cancel.isConnected && document.body.classList.contains('modal-overlay-active'))
					cancel.focus();
			}));
		};

		/* factory reset: everything, or everything but the Tailscale login and SSL certificates */
		const reset = (ev) => {
			const opener = ev.currentTarget;
			const close = () => { ui.hideModal(); opener.focus(); };
			const f = new set.Form();

			f.radios('mode', _('Reset'), 'essentials', [
				[ 'essentials', _('Reset (preserve Tailscale login and SSL certificates)') ],
				[ 'all', _('Factory Reset (clear all settings)') ]
			], { help: _('Wi-Fi, passwords, networks and every other setting return to the defaults. The router restarts at https://192.168.8.1 with its default Wi-Fi.') });

			ui.showModal(_('Reset the router?'), [
				E('div', { 'class': 'u-fstack' }, [ f.node ]),
				E('div', { 'class': 'button-row' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': close }, [ _('Cancel') ]), ' ',
					E('button', { 'type': 'button', 'class': 'btn cbi-button-negative important', 'click': () => {
						const mode = f.values().mode;

						L.resolveDefault(callFactoryReset(mode), null).then((r) => {
							if (!r?.ok)
								throw new Error(r?.error || _('The router did not answer.'));

							ui.showModal(_('Resetting…'), [
								E('p', { 'class': 'spinning' }, [ _('Restoring the defaults, then restarting. This takes a few minutes.') ]),
								E('p', { 'class': 'u-muted' }, [ mode == 'essentials' ? _('The Tailscale login and SSL certificates are kept. Connect to the router again and open https://192.168.8.1.') :
									_('Connect to the router again and open https://192.168.8.1.') ])
							]);
							window.setTimeout(() => ui.awaitReconnect(window.location.host, '192.168.8.1'), 15000);
						}).catch((e) => { ui.hideModal(); ui.addNotification(null, E('p', {}, [ e.message ])); });
					} }, [ _('Reset') ]) ])
			]);
		};

		return [
			this.slot ? set.box(_('Firmware slots'), 'hard-drive', slot.card(this.slot, (s) => { this.slot = s; this.draw(); })) : '',
			this.row(_('Firmware'), this.link(null, _('Updates') + ' ›', { href: L.url('admin/settings/updates') })),
			this.row(_('Setup'), this.link('list-checks', _('Run setup again'), { href: L.url('admin/setup') })),
			this.row(_('Restart'), E('button', { 'type': 'button', 'class': 'btn u-danger', 'click': reboot }, [ data.icon('power'), ' ', _('Restart') ])),
			this.row(_('Factory Reset'), E('button', { 'type': 'button', 'class': 'btn u-danger', 'click': reset }, [ data.icon('rotate-ccw'), ' ', _('Factory Reset') ]))
		];
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
