'use strict';
'require baseclass';
'require dom';
'require fs';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.wan as wan';
'require cortex.ddns as ddns';
'require cortex.vpnlogos as vpnlogos';
'require rpc';

/*
 * Settings › Internet: the WAN connection editor. build(s) lays out the
 * form (connection, then Advanced Auto | Manual with MAC clone, Smart
 * Queues, UPnP, Dynamic DNS, MTU and the PPPoE and DHCP client options,
 * then the IPv4 and IPv6 configuration), every field initialised from
 * UCI by wan.read(). save() stages the interface through wan.save() and
 * the connection's queue (sqm), UPnP (upnpd) and Dynamic DNS services
 * (ddns), each only when its fields changed. The fibre (PON) port is
 * offered next to the Ethernet ports as "pon0", the netdev the GPON
 * datapath will create (notes/research/gpon.md §6); this firmware only
 * receives on it, so a connection there stays down for now and the editor
 * says so. Licensed to the public under the Apache License 2.0.
 */

/* the fibre port's network device (GPON datapath plan) */
const PON = 'pon0';
/* the port menu's Wi-Fi repeater entry (never a real device name) */
const REPEATER = '@repeater';

/* Dynamic DNS: Cloudflare (ddns-scripts-cloudflare), and the providers whose
   API token also proves a domain to acme.sh: [ dnsapi hook, its variable ] */
const CF = 'cloudflare.com-v4';
/* as Cloudflare: a zone and an API token; the record's name in it is the
   user name ('@': the zone itself) */
const ZONED = [ 'hetzner.cloud', 'gandi.net-v2' ];
const zoned = (s) => s == CF || ZONED.indexOf(s) >= 0;
/* one token and no user name: the field says so (their update addresses have
   no [USERNAME]). deSEC wants the hostname as the user name: filled in */
const DESEC = 'desec.io', DUCK = 'duckdns.org';
const TOKENS = [ DUCK, DESEC, 'afraid.org-v2-token', 'apertodns.com-token', 'dynv6.com', 'freemyip.com', 'ionos.com', 'ipv64.net', 'netcup.com-v2', 'njal.la', 'regfish.de' ];
const tokened = (s) => zoned(s) || TOKENS.indexOf(s) >= 0;
/* a password but no user name either */
const NOUSER = [ 'ddo.jp', 'duiadns.net', 'he.net', 'moniker.com', 'afraid.org-keyauth' ];
/* an update address of one's own (ddns-scripts: update_url, no service_name) */
const CUSTOM = 'custom';
/* Duck DNS is asked for the name before .duckdns.org only; typed either way */
const duckName = (h) => String(h || '').trim().toLowerCase().replace(/\.duckdns\.org$/, '').split('.').pop();
const duckHost = (h) => {
	h = String(h || '').trim().toLowerCase();
	return !h || /\.duckdns\.org$/.test(h) ? h : `${h}.duckdns.org`;
};
/* not offered for new entries: duiadns.net's update server only answers with
   errors; dnsomatic.com closed in November 2026; dyndns.org is dyn.com again, and
   afraid.org's two old ways have a newer one */
const DD_HIDE = [ 'duiadns.net', 'dnsomatic.com', 'dyndns.org', 'afraid.org-basicauth', 'afraid.org-keyauth' ];
const DD_NAME = ddns.NAMES;
const SSL_DNS = { 'cloudflare.com-v4': [ 'dns_cf', 'CF_Token' ], 'duckdns.org': [ 'dns_duckdns', 'DuckDNS_Token' ], 'dynv6.com': [ 'dns_dynv6', 'DYNV6_TOKEN' ] };
const callDump = rpc.declare({ object: 'network.interface', method: 'dump', expect: { interface: [] } });
const callEab = rpc.declare({ object: 'cortex.extra', method: 'acme_eab', params: [ 'email', 'kid', 'hmac' ] });
const callDdnsCheck = rpc.declare({ object: 'cortex.extra', method: 'ddns_check', params: [ 'service', 'zone', 'token' ] });
const callDdnsState = rpc.declare({ object: 'cortex.extra', method: 'ddns_state' });
const callMtu = rpc.declare({ object: 'cortex.extra', method: 'mtu_probe', params: [ 'iface' ] });
const callCerts = rpc.declare({ object: 'cortex.extra', method: 'certs', expect: { certs: [] } });
const callCertExport = rpc.declare({ object: 'cortex.extra', method: 'cert_export', params: [ 'domain' ] });
const callCertImport = rpc.declare({ object: 'cortex.extra', method: 'cert_import', params: [ 'domain', 'cert', 'key', 'web' ] });

/* save text as a file in the browser's download folder */
function saveFile(name, text) {
	const a = E('a', { 'href': URL.createObjectURL(new Blob([ text ], { type: 'application/x-pem-file' })), 'download': name });

	document.body.appendChild(a);
	a.click();
	window.setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const HEX = /^[0-9a-f]{2}([:-]?[0-9a-f]{2})*$/i;
const INT = /^\d+$/;
const OPT4 = /^(\d{1,3}|0x[0-9a-f]{1,2}|[a-z][a-z0-9]*):\S+$/i;
const OPT6 = /^(\d{1,5}|0x[0-9a-f]{1,4}|[a-z][a-z0-9]*):\S+$/i;
const CODES4 = [ [ '43', 'Vendor-Specific' ], [ '77', 'User Class' ], [ '124', 'V-I Vendor Class' ], [ '125', 'V-I Vendor-Specific' ] ];
const CODES6 = [ [ '15', 'User Class' ], [ '16', 'Vendor Class' ], [ '17', 'Vendor-Specific' ], [ '39', 'Client FQDN' ] ];
const words = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);

function ip6(a) {
	if (!/^[0-9a-f:.]+$/i.test(a || '') || (a.match(/::/g) || []).length > 1)
		return false;

	const g = a.split(':');
	const v4 = g[g.length - 1].indexOf('.') >= 0 ? g.pop() : null;
	const dbl = a.indexOf('::') >= 0;
	const n = g.filter((x) => x !== '').length + (v4 ? 2 : 0);

	if (v4 && !set.IP4.test(v4) || !g.every((x) => /^[0-9a-f]{0,4}$/i.test(x)))
		return false;
	if (!dbl && (a[0] == ':' || a[a.length - 1] == ':' || g.some((x) => x === '')))
		return false;
	if (dbl && (/^:[^:]/.test(a) || /[^:]:$/.test(a)))
		return false;

	return dbl ? n <= 7 : n == 8;
}

const ip6net = (v) => { const m = /^(.+)\/(\d{1,3})$/.exec(v); return !!m && ip6(m[1]) && +m[2] <= 128; };
const ip4net = (v) => { const m = /^([\d.]+)(?:\/(\d{1,2}))?$/.exec(v); return !!m && set.IP4.test(m[1]) && (m[2] == null || +m[2] <= 32); };
const rng = (lo, hi) => (v) => !v || INT.test(v) && +v >= lo && +v <= hi ? null : _('Enter a number from %d to %d.').format(lo, hi);
const vRate = (v) => /^\d+(\.\d{1,3})?$/.test(v) && +v <= 10000 ? null : _('Enter a rate in Mbit/s, up to 10000.');
const vIp4s = (req) => (v) => (words(v).length || !req) && words(v).every((a) => set.IP4.test(a)) ? null : _('Enter a valid IPv4 address.');
const vIp6s = (req) => (v) => (words(v).length || !req) && words(v).every(ip6) ? null : _('Enter a valid IPv6 address.');

return baseclass.extend({
	/* the IPv6 checks, for the repeater's editor */
	valid: { words, ip6, ip6net, vIp6s },

	have: {},
	providers: [],

	/* the optional configs (sqm-scripts, miniupnpd, ddns-scripts) and the
	   installed DDNS providers; a missing one only hides its fields */
	load() {
		const opt = (c) => L.resolveDefault(uci.load(c), null).then((r) => { this.have[c] = !!r; });
		const names = (l) => (l || []).map((e) => e.name).filter((x) => /\.json$/.test(x)).map((x) => x.slice(0, -5));

		return Promise.all([ opt('sqm'), opt('upnpd'), opt('ddns'),
			L.resolveDefault(fs.list('/usr/share/ddns/default'), []), L.resolveDefault(fs.list('/usr/share/ddns/custom'), []),
			opt('acme'), opt('uhttpd'), opt('ttyd'), L.resolveDefault(callDump(), []) ])
			.then((r) => { this.providers = Array.from(new Set(names(r[3]).concat(names(r[4])))).sort(); this.ifs = r[8] || []; this.certs = null; });
	},

	PON: PON,

	/*
	 * A Dynamic DNS name's certificate: ok (issued, green padlock), run (being
	 * requested, or waiting for Save & Apply: yellow padlock with moving
	 * dots), fail (the last request failed: red), or null (no SSL).
	 */
	sslCert(i) {
		return (this.certs || []).filter((c) => c.domain == i.host)[0] || null;
	},

	sslState(i) {
		const c = this.sslCert(i);

		if (!i.ssl && !i.manual)
			return null;
		if (c?.running)
			return 'run';
		if (c?.failed)
			return 'fail';
		return c?.exists ? 'ok' : 'run';
	},

	sslLock(i) {
		const st = this.sslState(i);
		/* installed: the logo of who issued it, as on the Dashboard */
		const c = st == 'ok' ? this.sslCert(i) : null, logo = c ? ddns.caLogo(c) : null, ca = c ? ddns.ca(c) : '';
		const tip = { ok: ca ? _('SSL certificate installed: %s').format(ca) : _('SSL certificate installed'), run: _('Getting the SSL certificate…'), fail: _('The SSL certificate request failed') }[st];

		return st ? E('span', { 'class': `u-wssl ${st}`, 'data-tip': tip, 'aria-label': tip }, [ logo ? vpnlogos.logo(logo, 'cx-icon') : data.icon('lock'),
			st == 'run' ? E('span', { 'class': 'u-wssl-dots', 'aria-hidden': 'true' }, [ E('i'), E('i'), E('i') ]) : '' ]) : '';
	},

	/* the failure line under the table; a click hides it (remembered per failure) */
	sslFail(i, redraw) {
		const f = this.sslState(i) == 'fail' ? this.sslCert(i)?.failed : null;
		const key = `cortex.sslfail.${i.host}`;

		if (!f) return null;
		try { if (localStorage.getItem(key) == String(f.time)) return null; } catch (e) {}

		return E('button', { 'type': 'button', 'class': 'u-wssl-fail', 'data-tip': _('Click to hide'), 'click': () => {
			try { localStorage.setItem(key, String(f.time)); } catch (e) {}
			redraw();
		} }, [ data.icon('triangle-alert'), E('span', {}, [ _('SSL for %s failed%s').format(i.host, f.reason ? `: ${f.reason}` : '.') ]) ]);
	},

	/* an entry's state in words, under the table: its record, its certificate */
	ddnsLines(i) {
		const s = i.sid && i.enabled ? this.ddnsState?.states?.[i.sid] : null, c = this.sslState(i) == 'ok' ? this.sslCert(i) : null, st = this.sslState(i);
		const line = (cls, text) => E('div', { 'class': 'u-wddns-st' }, [ E('span', { 'class': `u-dot ${cls}` }), E('span', {}, [ text ]) ]);
		const day = (t) => { const d = new Date(t); return isNaN(d) ? '' : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }); };
		const at = s?.at ? new Date(s.at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';

		return [
			!s ? null : s.error ? line('bad', _('DNS record not updated: %s').format(s.error)) :
				s.ok ? line('ok', _('DNS record up to date since %s%s').format(at, s.ip ? `: ${s.ip}` : '')) : line('warn', _('Updating the DNS record…')),
			!i.sid || !st || st == 'fail' ? null : st == 'run' ? line('warn', _('Getting the SSL certificate: this takes a minute or two.')) :
				line('ok', i.manual ? _('SSL certificate uploaded, valid until %s').format(day(c?.expires)) : _('SSL certificate installed, valid until %s. Renewed by itself.').format(day(c?.expires)))
		].filter(Boolean);
	},
	REPEATER: REPEATER,

	/* a port's name for people: the fibre port, else the Ethernet label */
	portLabel: (p) => p == PON ? _('Fibre (PON)') : data.portLabel(p),

	/* the device a queue shapes: the PPP interface for PPPoE */
	sqmIface: (proto, name, dev) => proto == 'pppoe' ? `pppoe-${name}` : dev,

	/* sqm/upnpd values of connection s, before any change */
	extras(s, n) {
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const q = iface ? uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0] : null;
		const u = uci.sections('upnpd', 'upnpd')[0];
		const mb = (k) => INT.test(k || '') ? String(+k / 1000) : '';

		return { q: q?.['.name'] || null, sqm: q?.enabled == '1', sqmdown: mb(q?.download), sqmup: mb(q?.upload),
			upnp: !!s && u?.enabled == '1' && (!u.external_iface || u.external_iface == n) };
	},

	/*
	 * A list of strings: rows with a remove button and an add line.
	 * o: { code: [[code, name]] (a code box), placeholder, addLabel, item(v) -> message }
	 */
	list(f, key, label, items, o) {
		const cur = items.slice();
		const id = `u-wl-${key}-${Math.random().toString(36).slice(2, 7)}`;
		const rows = E('div', { 'class': 'u-wlist-items' });
		const code = o.code ? E('input', { 'type': 'text', 'class': 'cbi-input-text u-wlist-code', 'placeholder': _('Code'),
			'aria-label': _('Option code'), 'list': id, 'autocomplete': 'off' }) : null;
		const val = E('input', { 'type': 'text', 'class': 'cbi-input-text', 'placeholder': o.placeholder || '',
			'aria-label': o.code ? _('Option value') : label, 'autocomplete': 'off' });
		const pending = () => !!(val.value.trim() || code?.value.trim());
		const add = () => {
			let x = val.value.trim();

			if (code) x = `${code.value.trim()}:${x}`;
			if (o.norm) x = o.norm(x);

			const msg = o.item(x);

			dom.content(fld.err, [].concat(msg || ''));
			fld.row.classList.toggle('u-invalid', !!msg);
			if (msg) return;
			if (cur.indexOf(x) < 0) cur.push(x);
			val.value = '';
			if (code) code.value = '';
			draw();
			f.changed();
		};
		const enter = (ev) => { if (ev.key == 'Enter') { ev.preventDefault(); add(); } };
		const draw = () => dom.content(rows, cur.map((x, i) => E('div', { 'class': 'u-wlist-item' }, [
			E('span', { 'class': 'u-mono' }, [ x ]),
			E('button', { 'type': 'button', 'class': 'u-link', 'aria-label': _('Remove %s').format(x), 'click': () => {
				cur.splice(i, 1);
				draw();
				f.changed();
			} }, [ data.icon('x') ])
		])));

		val.addEventListener('keydown', enter);
		code?.addEventListener('keydown', enter);
		draw();

		const fld = f.add(Object.assign({}, o, {
			key, get: () => cur.slice(),
			ctl: E('div', { 'class': 'u-wlist' }, [ rows, E('div', { 'class': 'u-wlist-add' }, [
				code || '', code ? E('datalist', { 'id': id }, o.code.map(([ c, t ]) => E('option', { 'value': c, 'label': t }))) : '', val,
				E('button', { 'type': 'button', 'class': 'btn', 'click': add }, [ o.addLabel || _('Add') ]) ]) ]),
			validate: (v) => pending() ? _('Select Add, or clear the new entry.') : v.map(o.item).filter(Boolean)[0] || null
		}), label);

		return fld;
	},

	/*
	 * Dynamic DNS services bound to connection n (or its IPv6 companion),
	 * UniFi style: Cloudflare takes a hostname, its zone and an API token
	 * (ddns-scripts cloudflare.com-v4: domain "host@zone", username
	 * "Bearer"); each entry updates the IPv4 (A) or IPv6 (AAAA) record, and
	 * "IPv4 + IPv6" makes one of each. Without a public address (RFC 1918,
	 * CGNAT 100.64/10, link-local or ULA) it can be set up all the same, with
	 * a warning: ddns-scripts never sends a private address (upd_privateip 0),
	 * it waits and updates the record once there is a public one. An entry can also ask for an SSL certificate for its hostname
	 * (acme.sh, DNS validation through the same provider: Cloudflare,
	 * DuckDNS, dynv6) from Let's Encrypt, ZeroSSL or Google Trust Services,
	 * used for the router's web page once issued (hotplug.d/acme).
	 */
	ddns(f, n, show) {
		const keys = [ 'service', 'host', 'zone', 'token', 'user', 'pass', 'url', 'enabled', 'ipv', 'ssl', 'ca', 'email', 'web', 'kid', 'hmac', 'follow', 'iface' ];
		const pub = this.publicOf(n);
		const certOf = (h) => h ? uci.sections('acme', 'cert').filter((c) => L.toArray(c.domains)[0] == h)[0] : null;
		const email0 = uci.sections('acme', 'acme')[0]?.account_email || '';
		const mine = (d) => !!n && [ n, `${n}6`, `${n}_6` ].some((i) => d.interface == i || d.ip_network == i);
		const toItem = (d) => {
			const cf = d.service_name == CF;
			const dom = String(d.domain || '');
			const at = dom.indexOf('@');
			const zone = zoned(d.service_name) && !cf ? dom : cf && at >= 0 ? dom.slice(at + 1) : '';
			const zt = !cf && zoned(d.service_name);
			const host = zt ? (d.username && d.username != '@' ? `${d.username}.${dom}` : dom) : d.service_name == DUCK ? duckHost(dom || d.lookup_host) : cf ? (d.lookup_host || (at > 0 ? `${dom.slice(0, at)}.${zone}` : zone)) : (d.domain || d.lookup_host || '');
			const c = certOf(host);
			const tk = tokened(d.service_name);
			const sample = host == 'yourhost.example.com' && d.enabled != '1';
			const it = { sid: d['.name'], iface: d.interface || n, service: d.service_name || (d.update_url && !sample ? CUSTOM : ''), host, zone,
				token: tk ? (d.password || '') : '', user: cf || zt ? '' : (d.username || ''), pass: tk ? '' : (d.password || ''),
				enabled: d.enabled == '1', url: d.service_name || sample ? '' : (d.update_url || ''), ipv: d.use_ipv6 == '1' ? '6' : '4',
				ssl: !!c && c.cortex_manual != '1', manual: c?.cortex_manual == '1', ca: c?.acme_server || 'letsencrypt', email: email0, web: c ? c.cortex_web == '1' : true, renew: c?.cortex_renew_before ?? '5', kid: '', hmac: '' };

			it.follow = d.cortex_fixed != '1';
			/* OpenWrt's sample entry, untouched */
			it.sample = sample;
			it.was = Object.assign({}, it);
			return it;
		};
		/* an example (Cloudflare) while the connection has no entry: opened, it is
		   filled in and becomes a real one; removed, it stays away (kept with the
		   names, neophoenix-labels: nothing reloads). Never saved as it is.
		   OpenWrt's own sample (yourhost.example.com) is not shown */
		const EX = { host: 'home.example.com', zone: 'example.com' };
		const example = { sid: null, iface: n, service: CF, host: EX.host, zone: EX.zone, token: '', user: '', pass: '', url: '', enabled: false, ipv: pub.v4 || !pub.v6 ? '4' : '6',
			ssl: false, manual: false, ca: 'letsencrypt', email: email0, web: true, renew: '5', kid: '', hmac: '', follow: true, example: true };
		const gone = () => !!n && uci.get('neophoenix-labels', 'ddns_noexample', n) == '1';
		const saved = () => uci.sections('ddns', 'service').filter(mine).map(toItem).filter((i) => !i.sample);
		let noEx = gone(), hide = false, saving = false;
		const items = saved();
		/* what differs from the router's settings, for saveExtras() */
		const todo = () => items.filter((i) => !i.sid || i.del || keys.some((k) => i[k] !== i.was[k])).map((i) => Object.assign({ sid: i.sid, del: !!i.del, was: i.was || null },
			Object.fromEntries(keys.map((k) => [ k, i[k] ])))).concat(hide ? [ { noexample: true } ] : []);
		/* entries of other connections, to use here (with their certificate) */
		const others = () => uci.sections('ddns', 'service').filter((d) => !mine(d) && !items.some((i) => i.sid == d['.name'])).map(toItem).filter((i) => !i.sample);
		/* a warning, not a lock: a private IPv4 (another router or CGNAT in
		   front), or no public IPv6 */
		const why4 = pub.v4 ? null : pub.addr ? _('IPv4 DDNS will not work with your private IP (%s). Switch to a public IP: the record is then updated by itself.').format(pub.addr) :
			_('IPv4 DDNS will not work now: this connection has no public IPv4 address. The record is updated by itself once it has one.');
		const why6 = pub.v6 ? null : _('IPv6 DDNS will not work now: this connection has no public IPv6 address. The record is updated by itself once it has one.');
		const wrap = E('div', { 'class': 'u-wddns' });
		/* an entry is saved by itself, at once: the connection's own fields have
		   nothing to do with it. (A new connection: together with it.) Not saved:
		   it stays in the list, for another try with Apply Changes */
		const done = async () => {
			ui.hideModal();
			const list = todo();
			if (!n || !list.length) { draw(); f.changed(); return; }
			saving = true;
			draw();
			this.saveExtras(n, { ddns: list }, {}, '');
			const ok = await set.commit().then(() => true, () => false);
			const now = saved();
			saving = false;
			if (ok || list.every((d) => d.noexample ? gone() : d.del ? !now.some((i) => i.sid == d.sid) : now.some((i) => i.host == d.host && i.ipv == d.ipv))) {
				items.splice(0, items.length, ...now);
				noEx = gone();
				hide = false;
			}
			draw();
			f.changed();
			ask();
		};
		const label = (s) => DD_NAME[s] || s;
		/* the certificates and the records' state, then the table anew */
		const ask = () => Promise.all([ L.resolveDefault(callCerts(), null), L.resolveDefault(callDdnsState(), null) ]).then(([ c, d ]) => {
			if (c) this.certs = c;
			if (d?.states) this.ddnsState = d;
			if (!saving) draw();
		});
		const draw = () => {
			/* the example only while there is nothing else */
			const own = items.filter((i) => !i.del), shown = own.length || noEx ? own : [ example ];
			const unsaved = !saving && todo().length > 0;

			dom.content(wrap, [
				shown.length ? set.table([
					[ _('Service'), (i) => i.service ? label(i.service) : '-' ],
					[ _('Hostname'), (i) => E('span', { 'class': 'u-wddns-host', 'title': i.host || null }, [ i.host || '-' ]) ],
					[ _('Address'), (i) => E('span', { 'class': 'u-wssl-a' }, [ this.sslLock(i), `${i.ipv == '6' ? 'IPv6' : 'IPv4'}${i.example ? ` · ${_('Example')}` : i.enabled ? '' : ` · ${_('Off')}`}` ]) ],
					[ _('SSL'), (i) => i.manual ? _('Uploaded') : i.ssl ? ({ letsencrypt: "Let's Encrypt", zerossl: 'ZeroSSL', google: 'Google' }[i.ca] || i.ca) : '-' ]
				], shown, (i) => edit(i)) : E('div', { 'class': 'u-muted' }, [ _('No Dynamic DNS service uses this connection.') ]),
				shown[0]?.example ? E('div', { 'class': 'u-muted', 'style': 'margin-top:6px' }, [ _('An example, not in use. Select it to enter your own hostname and token.') ]) : '',
				saving ? E('div', { 'class': 'u-muted spinning', 'style': 'margin-top:6px' }, [ _('Saving…') ]) : '',
				unsaved ? set.info(n ? _('Not saved yet: select Apply Changes at the bottom.') : _('Saved together with the connection.')) : '',
				...(saving ? [] : shown.flatMap((i) => this.ddnsLines(i))),
				/* a failed certificate request, until clicked away */
				...shown.map((i) => this.sslFail(i, draw)).filter(Boolean),
				...[ own.some((i) => i.ipv != '6') && why4, own.some((i) => i.ipv == '6') && why6 ].filter(Boolean).map((w) => E('div', { 'class': 'u-muted', 'style': 'margin-top:6px' }, [ w ])),
				set.links([ [ _('Create New'), () => edit(null) ], ...(n && others().length ? [ [ _('Use Existing'), () => use() ] ] : []) ])
			]);
			/* while a request runs, ask again every 5 s */
			window.clearTimeout(this.sslTimer);
			const wait = (i) => { const s = this.ddnsState?.states?.[i.sid]; return i.sid && (this.sslState(i) == 'run' || i.enabled && s && !s.ok); };
			if (shown.some(wait))
				this.sslTimer = window.setTimeout(() => { if (wrap.isConnected) ask(); }, 5000);
		};
		/* the certificates (~50 ms) only when the editing pane opens, not
		   with the Internet page */
		this.certs ||= [];
		ask();
		/* Google's command prints [b64MacKey: … keyId: …]: what was copied along goes */
		const eab = (t) => String(t || '').replace(/^[\s\["']*(?:(?:b64MacKey|keyId)\s*:)?[\s"']*/, '').replace(/[\s\]"',]+$/, '');
		const google = (all) => all.ssl && !!SSL_DNS[all.service] && all.ca == 'google';
		const edit = (it) => {
			/* the example is filled in like a new entry */
			const ex = !!it?.example, neu = !it || ex;
			const m = new set.Form();
			/* this router has its account with Google: no key needed any more */
			const known = () => !!this.ddnsState?.google;
			const name = (p) => label(p).toLowerCase();
			const provs = [ CF ].concat(this.providers.filter((p) => p != CF && (DD_HIDE.indexOf(p) < 0 || p == it?.service)).sort((a, b) => name(a) < name(b) ? -1 : 1)).concat(it?.service && this.providers.indexOf(it.service) < 0 && it.service != CF && it.service != CUSTOM ? [ it.service ] : [], [ CUSTOM ]);
			const cf = (v) => zoned(v.service);
			const dnsOk = (v) => !!SSL_DNS[v.service];
			const ssl = (v) => dnsOk(v) && v.ssl;
			const ipvs = [ [ '4', 'IPv4' ], [ '6', 'IPv6' ], neu ? [ 'both', _('IPv4 + IPv6') ] : null ].filter(Boolean);

			m.select('service', _('Service'), it?.service || CF, provs.map((p) => [ p, label(p) ]),
				{ validate: (v) => v ? null : _('Select a provider.') });
			m.input('host', _('Hostname'), it?.host || '', { placeholder: 'home.example.com', helpPopover: true,
				help: _('The full name to keep pointed at this connection.'),
				validate: (v) => ex && v == EX.host ? _('Enter your own hostname: this one is the example.') : /^@?[A-Za-z0-9*_-]+([.@][A-Za-z0-9_-]+)*$/.test(v) ? null : _('Enter a host name, such as home.example.com.') });
			m.input('url', _('Update URL'), it?.url || '', { show: (v) => v.service == CUSTOM, trim: true, helpPopover: true, placeholder: 'https://example.com/update?host=[DOMAIN]&token=[PASSWORD]&ip=[IP]',
				help: _('The address your provider gives for updates. The router fills in [DOMAIN] with the hostname, [IP] with the address, and [USERNAME] and [PASSWORD] with the fields below.'),
				validate: (v, all) => all.service != CUSTOM || /^https?:\/\/\S+$/i.test(v) ? null : _('Enter an address that starts with https:// or http://, without spaces.') });
			m.input('zone', _('Zone Name'), it?.zone || '', { show: cf, placeholder: 'example.com', helpPopover: true,
				help: _('The domain as it is named at the provider (the zone the hostname is in).'),
				validate: (v, all) => !cf(all) || (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(v) && (all.host == v || all.host.endsWith(`.${v}`))) ? null : _('Enter the zone the hostname belongs to, such as example.com.') });
			m.input('token', _('Token'), it?.token || '', { show: (v) => tokened(v.service), password: true, trim: true, helpPopover: true,
				help: _('Cloudflare: an API token with Zone › DNS › Edit for this zone (My Profile › API Tokens); it also proves the domain for an SSL certificate. Hetzner: an API token of the project in the Hetzner Console, with Read & Write. Gandi: a Personal Access Token that may manage the domain. Other providers: the token (or update key) from their website.'),
				validate: (v, all) => !tokened(all.service) || v ? null : _('Enter the token.') });
			m.text('', set.info(_('Porkbun: the API key is the user name and the secret key the password. API Access must be on for the domain.')), { show: (v) => v.service == 'porkbun.com-v3' });
			m.input('user', _('Username'), it?.user || '', { show: (v) => !tokened(v.service) && NOUSER.indexOf(v.service) < 0,
				validate: (v, all) => all.service == CUSTOM && /\[USERNAME\]/.test(all.url) && !v ? _('The update URL needs a user name.') : null });
			m.input('pass', _('Password'), it?.pass || '', { show: (v) => !tokened(v.service), password: true, trim: false,
				validate: (v, all) => all.service == CUSTOM && /\[PASSWORD\]/.test(all.url) && !v ? _('The update URL needs a password or token.') : null });
			m.radios('ipv', _('Address'), it?.ipv || (pub.v4 || !pub.v6 ? '4' : '6'), ipvs, { help: _('Which record it keeps up to date: A (IPv4) or AAAA (IPv6).') });
			if (why4) m.text('', set.info(why4), { show: (v) => v.ipv != '6' });
			if (why6) m.text('', set.info(why6), { show: (v) => v.ipv != '4' });
			m.check('enabled', _('Status'), neu ? true : it.enabled, _('Enabled'));
			m.check('follow', '', it ? it.follow : true, _('Follow the active Internet connection'),
				{ help: _('When the connection in use changes (another port, USB, failover), the record moves to it. Off: it stays on this connection.') });

			m.head(_('SSL Certificate'), { show: dnsOk });
			m.check('ssl', '', it ? it.ssl : false, _('Get an SSL certificate for this hostname'), { show: dnsOk,
				help: _('Proven through the DNS provider above, so no port is opened. Renewed by itself.') });
			m.select('ca', _('Certificate Authority'), it?.ca || 'letsencrypt', [ [ 'letsencrypt', "Let's Encrypt" ], [ 'zerossl', 'ZeroSSL' ], [ 'google', 'Google Trust Services' ] ], { show: ssl });
			m.input('email', _('E-mail'), it?.email || email0, { show: ssl, placeholder: 'you@example.com',
				help: _('For the certificate authority\'s account and expiry notices.'),
				validate: (v, all) => !ssl(all) || /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/.test(v) ? null : _('Enter an e-mail address.') });
			/* acme.sh renews 30 days after issue by default; this moves it to N days
			   before the real expiry (/usr/libexec/neophoenix-acme-renew) */
			m.select('renew', _('Renew'), it?.renew ?? '5', [ 3, 5, 7, 10, 14, 30 ].map((d) => [ String(d), _('%d days before it expires').format(d) ])
				.concat([ [ '', _('acme.sh default (30 days after it was issued)') ] ]), { show: ssl,
				help: _('Checked every night; a failed renewal is tried again each night until it expires. Uploaded certificates are not renewed by the router.') });
			/* Google Trust Services: the External Account Binding, step by step */
			const ext = (href, text) => E('a', { 'href': href, 'target': '_blank', 'rel': 'noopener noreferrer' }, [ text ]);
			const cmd = (t) => E('code', { 'style': 'user-select:all' }, [ t ]);
			m.text(_('Google Account'), E('div', { 'style': 'display:grid;gap:6px' }, [
				E('div', {}, [ _('Google asks for an External Account Binding (EAB) key once, to tie this router to your Google Cloud account. It is free.') ]),
				E('ol', { 'style': 'margin:0;padding-left:18px;display:grid;gap:4px' }, [
					E('li', {}, [ ext('https://console.cloud.google.com/', _('Sign in to the Google Cloud console')), ' ', _('and pick a project (or create one).') ]),
					E('li', {}, [ ext('https://console.cloud.google.com/apis/library/publicca.googleapis.com', _('Enable the Public Certificate Authority API')), ' ', _('for that project.') ]),
					E('li', {}, [ ext('https://shell.cloud.google.com/?show=terminal', _('Open Cloud Shell')), ' ', _('and run:'), E('br'), cmd('gcloud publicca external-account-keys create') ]),
					E('li', {}, [ _('Copy b64MacKey into EAB HMAC Key and keyId into EAB Key ID below.') ])
				]),
				E('div', { 'class': 'u-muted' }, [ _('Use the key within 7 days; each key works once, and this router keeps the account after that. More in '),
					ext('https://cloud.google.com/certificate-manager/docs/public-ca-tutorial', _('Google\'s guide')), '.' ])
			]), { show: (v) => ssl(v) && v.ca == 'google' && !known() });
			m.text(_('Google Account'), _('This router is registered with Google: no key is needed.'), { show: (v) => ssl(v) && v.ca == 'google' && known() });
			m.input('hmac', _('EAB HMAC Key'), '', { show: (v) => ssl(v) && v.ca == 'google' && !known(), password: true, placeholder: 'b64MacKey',
				help: _('The b64MacKey the command printed.'),
				validate: (v, all) => !google(all) || (!v && !all.kid && it?.ssl && it.ca == 'google') || /^[A-Za-z0-9_=-]{16,}$/.test(eab(v)) ? null : _('Enter the b64MacKey: letters, numbers, - and _ only.') });
			m.input('kid', _('EAB Key ID'), '', { show: (v) => ssl(v) && v.ca == 'google' && !known(), placeholder: 'keyId',
				help: _('The keyId the command printed. Needed only the first time.'),
				validate: (v, all) => !google(all) || (!v && !all.hmac && it?.ssl && it.ca == 'google') || /^[A-Za-z0-9_-]{8,}$/.test(eab(v)) ? null : _('Enter the keyId: letters and numbers only.') });
			m.check('web', '', it ? it.web : true, _('Use it for this router\'s web page'), { show: ssl,
				help: _('Once issued, https://<hostname> and its web terminal show no certificate warning. Every Dynamic DNS name can have its own: the router answers each name with its own certificate. Until then the page keeps its own certificate.') });
			/* a certificate from elsewhere (e.g. certbot on a PC): for a saved
			   name, when no automatic certificate is requested */
			if (it?.host && !ex) {
				const pick = (accept) => E('input', { 'type': 'file', 'accept': accept, 'style': 'max-width:100%' });
				const fc = pick('.crt,.pem,.cer,.txt'), fk = pick('.key,.pem,.txt');
				const webU = E('input', { 'type': 'checkbox', 'checked': it.manual ? (it.web ? '' : null) : '' });
				const um = E('div', { 'class': 'u-fhelp', 'role': 'status' });
				const read = (i) => i.files?.[0] ? i.files[0].text() : Promise.resolve('');
				const up = E('button', { 'type': 'button', 'class': 'btn', 'click': async () => {
					let [ cert, key ] = await Promise.all([ read(fc), read(fk) ]);
					/* one file with both: the certificates, then the key */
					const kre = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/;
					if (kre.test(cert)) { key ||= cert.match(kre)[0]; cert = cert.replace(kre, '').trim() + '\n'; }
					if (!cert || !key) { um.style.color = 'var(--u-red)'; return dom.content(um, [ _('Choose both files.') ]); }
					up.disabled = true;
					um.style.color = '';
					dom.content(um, [ _('Checking…') ]);
					const r = await L.resolveDefault(callCertImport(it.host, cert, key, webU.checked), { ok: false, error: _('The router did not answer.') });
					up.disabled = false;
					um.style.color = r?.ok ? '' : 'var(--u-red)';
					if (r?.ok && r.web) {
						/* the web server restarts with the new certificate in 3 s: this
						   session ends, sign in again (by the name, for a valid padlock) */
						const name = /^\*\./.test(it.host) ? null : it.host;
						dom.content(um, [ E('strong', {}, [ _('Certificate installed.') ]), ' ',
							_('The router\'s web page now restarts with it, so you will be signed out. Sign in again in a few seconds%s.').format(name ? _(' at https://%s').format(name) : '') ]);
						up.disabled = true;
						window.setTimeout(() => location.reload(), 8000);
						return;
					}
					dom.content(um, [ r?.ok ? _('Certificate installed. The padlock shows on the Dashboard; automatic renewal is off for this name, so upload the next one before it expires.') : (r?.error || _('Upload failed.')) ]);
				} }, [ _('Upload') ]);

				m.text(_('Own Certificate'), E('div', { 'style': 'display:grid;gap:6px' }, [
					E('label', {}, [ _('Certificate (fullchain.pem)'), E('br'), fc ]),
					E('label', {}, [ _('Private key (privkey.pem)'), E('br'), fk ]),
					E('label', {}, [ webU, ' ', _('Use it for this router\'s web page') ]),
					E('div', {}, [ up ]), um ]), { show: (v) => !ssl(v),
					help: _('Upload a certificate for %s that you got elsewhere, for example Let\'s Encrypt with certbot. It replaces an automatic one for this name and is not renewed by the router.').format(it.host) });
			}
			if ((it?.ssl || it?.manual) && it.host) {
				const n = it.host.replace(/^\*\./, 'wildcard.');
				const dl = E('button', { 'type': 'button', 'class': 'u-link', 'click': () => {
					dl.disabled = true;
					L.resolveDefault(callCertExport(it.host), { ok: false, error: _('The router did not answer.') }).then((r) => {
						if (!r?.ok) return ui.addNotification(null, E('p', {}, [ r?.error || _('Download failed.') ]), 'danger');
						saveFile(`${n}.crt`, r.cert);
						/* a moment apart: some browsers drop a second download started at once */
						window.setTimeout(() => saveFile(`${n}.key`, r.key), 600);
					}).finally(() => { dl.disabled = false; });
				} }, [ _('Download Certificate and Key') ]);

				m.text('', dl, { show: (v) => ssl(v) || !!it.manual,
					help: _('Saves %s.crt (the full chain) and %s.key to your browser\'s download folder, to use on another server. Keep the key private.').format(n, n) });
			}
			m.refresh();

			const okBtn = E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => ok() }, [ neu ? _('Create') : _('Done') ]);
			/* what went wrong, in the form itself: a notice would be behind it */
			const msg = E('div', { 'class': 'u-wddns-msg', 'role': 'alert' });
			const busy = (t) => { okBtn.disabled = !!t; msg.className = `u-wddns-msg${t ? ' spinning' : ''}`; dom.content(msg, [ t || '' ]); };
			const fail = (t) => { busy(null); msg.className = 'u-wddns-msg u-bad'; dom.content(msg, [ t ]); };
			const ok = async () => {
				busy(null);
				if (!m.validate()) return fail(_('Check the highlighted fields.'));
				const v = m.values();
				if (v.service == DUCK) v.host = duckHost(v.host);
				v.kid = eab(v.kid);
				v.hmac = eab(v.hmac);

				/* the token and the zone first: a Google key works only once */
				if (v.service == CF && (neu || it.token !== v.token || it.zone !== v.zone || it.service != CF)) {
					busy(_('Checking the token with Cloudflare…'));
					const r = await L.resolveDefault(callDdnsCheck(v.service, v.zone, v.token), null);
					if (r?.ok === false) return fail(r.error);
					busy(null);
				}
				if (ssl(v) && v.ca == 'google' && !known() && (v.kid || v.hmac || !(it?.ssl && it.ca == 'google'))) {
					busy(_('Registering with Google…'));
					const r = await L.resolveDefault(callEab(v.email, v.kid, v.hmac), { ok: false, error: _('The router did not answer.') });
					if (!r?.ok) return fail(r?.error || _('Registration with Google failed.'));
					busy(null);
				}
				if (!neu) Object.assign(it, v);
				else if (v.ipv == 'both') {
					items.push(Object.assign({ sid: null, iface: n }, v, { ipv: '4' }));
					items.push(Object.assign({ sid: null, iface: n }, v, { ipv: '6' }));
				}
				else items.push(Object.assign({ sid: null, iface: n }, v));
				return done();
			};

			ui.showModal(!neu ? _('Dynamic DNS') : _('Create Dynamic DNS'), [ E('div', { 'class': 'u-wmodal' }, [ m.node ]), msg, E('div', { 'class': 'right' }, [
				it ? E('button', { 'type': 'button', 'class': 'btn cbi-button-negative', 'click': () => {
					if (ex) noEx = hide = true; else if (it.sid) it.del = true; else items.splice(items.indexOf(it), 1);
					return done();
				} }, [ _('Remove') ]) : '', ' ',
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				okBtn
			]) ]);
		};

		/* an entry of another connection moves here, as IPv4 or IPv6, with its
		   certificate; saved with the connection */
		const use = () => {
			const list = others();
			const m = new set.Form();
			m.select('sid', _('Dynamic DNS'), list[0].sid, list.map((i) => [ i.sid, `${i.host || '-'} · ${i.ipv == '6' ? 'IPv6' : 'IPv4'} · ${i.iface}${i.ssl || i.manual ? ` · ${_('SSL')}` : ''}` ]));
			m.radios('ipv', _('Address'), pub.v6 || !pub.v4 ? '6' : '4', [ [ '4', 'IPv4' ], [ '6', 'IPv6' ] ],
				{ help: _('Which record it keeps up to date here: A (IPv4) or AAAA (IPv6).') });
			if (why4) m.text('', set.info(why4), { show: (v) => v.ipv != '6' });
			if (why6) m.text('', set.info(why6), { show: (v) => v.ipv != '4' });
			m.check('follow', '', true, _('Follow the active Internet connection'));
			m.refresh();
			ui.showModal(_('Use Existing Dynamic DNS'), [ E('div', { 'class': 'u-wmodal' }, [ m.node,
				E('div', { 'class': 'u-muted' }, [ _('The hostname, its provider settings and its SSL certificate stay as they are. Only the connection and the address change.') ]) ]),
				E('div', { 'class': 'right' }, [
					E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
					E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => {
						const v = m.values(), it = list.filter((i) => i.sid == v.sid)[0];
						if (!it) return;
						Object.assign(it, { ipv: v.ipv, follow: v.follow, iface: n });
						items.push(it);
						return done();
					} }, [ _('Use Here') ])
				]) ]);
		};

		draw();

		return f.add({ key: 'ddns', ctl: wrap, show,
			get: () => saving ? [] : todo() }, _('Dynamic DNS'));
	},

	/* the public addresses connection n has now: { v4, v6, addr } (addr: its
	   private IPv4, for the warning) */
	publicOf(n) {
		const ifs = (this.ifs || []).filter((i) => n && [ n, `${n}6`, `${n}_6` ].indexOf(i.interface) >= 0 && i.up);
		const a4 = ifs.flatMap((i) => i['ipv4-address'] || []).map((a) => a.address);
		const a6 = ifs.flatMap((i) => (i['ipv6-address'] || []).concat(i['ipv6-prefix-assignment'] || [])).map((a) => a.address);
		const priv4 = (a) => /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/.test(a);
		const glob6 = (a) => /^[23][0-9a-f]{3}:/i.test(a || '');
		return { v4: a4.find((a) => !priv4(a)) || null, v6: a6.find(glob6) || null, addr: a4[0] || null };
	},

	/* the certificate of hostname h goes (acme), and the web page returns to
	   its own certificate if it used that one */
	dropCert(h) {
		uci.sections('acme', 'cert').filter((c) => L.toArray(c.domains)[0] == h && /^np_/.test(c['.name']))
			.forEach((c) => uci.remove('acme', c['.name']));
		this.webCertOff(h);
	},

	webCertOff(h) {
		const crt = `/etc/ssl/acme/${h}.fullchain.crt`;
		if (this.have.uhttpd && uci.get('uhttpd', 'main', 'cert') == crt) {
			set.put('uhttpd', 'main', 'cert', '/etc/uhttpd.crt');
			set.put('uhttpd', 'main', 'key', '/etc/uhttpd.key');
		}
		const t = this.have.ttyd ? uci.sections('ttyd', 'ttyd')[0] : null;
		if (t && t.ssl_cert == crt) {
			set.put('ttyd', t['.name'], 'ssl_cert', '/etc/ttyd.crt');
			set.put('ttyd', t['.name'], 'ssl_key', '/etc/ttyd.key');
		}
	},

	/*
	 * The editor form of connection s (null: a new one).
	 * ctx: { ports: Set, br: bool (the port leaves the LAN), up(p), guarded(p),
	 *        pon: bool (offer the fibre port),
	 *        ponTx: bool (the transmit-capable ONU driver runs: fibre upstream works) }
	 */
	build(s, ctx) {
		const n = s?.['.name'] || null;
		const r = wan.read(s);
		const x = this.extras(s, n);
		const comp = n ? wan.companion(n) : null;
		const ppp = (v) => v.proto == 'pppoe';
		const dhcp = (v) => v.proto == 'dhcp';
		const stat = (v) => v.proto == 'static';
		const tun = (v) => v.proto == 'v4v6';
		const dsl = (v) => tun(v) && v.v4v6 == 'dslite';
		const mapr = (v) => tun(v) && v.v4v6 != 'dslite';
		const man = (v) => v.advmode == 'manual';
		const pman = (v) => man(v) && ppp(v);
		const dman = (v) => man(v) && dhcp(v);
		const v6 = (...m) => (v) => m.indexOf(v.v6mode) >= 0;
		const needs6 = (v) => v.v6mode != 'off' && (!ppp(v) || v.v6mode == 'static');
		const custom = [ r.macaddr, r.mtu1500 ? '' : r.mtu, r.service, r.ac, r.hostuniq, r.demand, r.padiattempts, r.paditimeout, r.pppdopts, r.hostname, r.vendorid, r.clientid ].some(Boolean) ||
			r.proto == 'pppoe' && (r.lcpfail != '5' || r.lcpint != '1' || !r.lcpadaptive) || x.sqm || x.upnp;
		let last = r.mtu1500;
		const f = new set.Form(() => {
			const box = c1500.ctl.querySelector('input');
			const v = f.values();

			if (box.checked !== last) mtu.set(box.checked ? '1500' : (v.mtu == '1500' ? '' : v.mtu));
			else if (ppp(v)) box.checked = v.mtu == '1500';
			last = box.checked;
			/* opening Manual only shows the fields; Auto resets them (save()) */
			if (v.advmode == 'manual') adv.init = JSON.stringify('manual');
		});

		if (!n) {
			const taken = new Set(uci.sections('network', 'interface').map((i) => i['.name']));

			f.input('name', _('Name'), wan.freeName(), { validate: (v, all) => set.vName(v) || (taken.has(v) ? _('This name is already used.') :
				needs6(all) && taken.has(`${v}6`) ? _('Choose a different name. Its IPv6 companion name is already used.') : null) });
		}

		const eth = Array.from(ctx.ports).filter((p) => p != PON);
		const pon = ctx.pon || r.port == PON;
		const tx = !!ctx.ponTx;
		/* a new connection can be the Wi-Fi repeater: its uplink (travelmate's
		   trm_wwan) is set up on Settings › Repeater, which picks the network */
		const rep = !n && !!ctx.repeater;

		/* the USB connection follows whatever is plugged into the USB port
		   (hotplug 30-beryl7-usbwan): its port is shown, not chosen */
		if (n == 'usb' && r.port && data.portLabel(r.port) == r.port)
			f.select('port', _('Port'), r.port, [ [ r.port, `USB · ${r.port}` ] ], { fixed: true,
				help: _('The phone or modem plugged into the USB port. Another one plugged in later is used by itself.') });
		else
		f.select('port', _('Port'), r.port, [ [ '', _('Select a port') ], ...eth.map((p) => [ p, ctx.up(p) ? _('%s (link active)').format(`${data.portLabel(p)} · ${p}`) : `${data.portLabel(p)} · ${p}` ]),
			...(rep ? [ [ REPEATER, _('WiFi Repeater (hotel, café or other Wi-Fi)') ] ] : []),
			...(pon ? [ [ PON, tx ? _('Fibre (PON)') : _('Fibre (PON), upstream not available yet') ] ] : []) ], {
			validate: (v, all) => !v ? _('Select the port connected to your modem or ONT.') :
				v == REPEATER ? _('Choose the Wi-Fi network on the Repeater page (button below).') :
				v == PON ? (tx || all.ponok ? null : _('Confirm below that this connection stays down for now.')) : all.override ? null : ctx.guarded(v),
			help: ctx.br ? _('Connect your modem or ONT here, or pick WiFi Repeater to use a Wi-Fi network as the Internet connection.') : null });
		if (rep)
			f.text('', E('div', { 'class': 'u-sinfo' }, [ data.icon('wifi'), E('div', {}, [
				E('span', {}, [ ctx.repeater == 'set' ?
					_('The WiFi repeater connection already exists. It is listed under Internet and Multi-WAN; its Wi-Fi networks are managed on the Repeater page.') :
					_('The Wi-Fi network to use (hotel, café, phone hotspot) is chosen on the Repeater page. Once connected, it appears here under Internet and can be used in Multi-WAN together with the WAN port.') ]),
				E('div', { 'style': 'margin-top:8px' }, [ E('a', { 'class': 'btn cbi-button-positive important', 'href': L.url('admin/settings/repeater') }, [ _('Open Repeater') ]) ])
			]) ]), { show: (v) => v.port == REPEATER });
		f.check('override', _('Access warning'), false, _('I have another way to reach the router. Use this port anyway.'), { show: (v) => v.port != PON && v.port != REPEATER && !!ctx.guarded(v.port) });
		f.text('', E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
			_('Fibre upstream is not available yet. This firmware only receives on the fibre port and keeps the laser off, so nothing is sent to your provider and this connection stays down. It is saved as set here and can come up once a firmware can send on the fibre port. Until then, reach the Internet through an Ethernet port.') ]) ]),
			{ show: (v) => v.port == PON && !tx });
		f.check('ponok', _('Fibre WAN'), r.port == PON, _('I understand: this connection stays down until fibre upstream works.'), { show: (v) => v.port == PON && !tx });
		f.check('tagged', _('VLAN ID'), r.tagged, _('My provider supplied a VLAN ID'));
		f.input('vlan', '', r.vlan, { show: (v) => v.tagged, placeholder: '1-4094',
			validate: (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 4094 ? null : _('Enter a VLAN ID from 1 to 4094.') }).ctl.setAttribute('aria-label', _('VLAN ID'));

		/* always in view: under Advanced nobody found it */
		if (this.have.ddns)
			this.ddns(f, n, (v) => v.port != REPEATER);

		const adv = f.radios('advmode', _('Advanced'), custom || ctx?.manual ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ],
			{ help: _('Auto uses the defaults: switching back to Auto clears the settings below.') });

		f.check('macclone', _('MAC Address Clone'), !!r.macaddr, _('Use a different MAC address on this port'), { show: (v) => man(v) && !tun(v) });
		f.input('macaddr', '', r.macaddr, { show: (v) => man(v) && !tun(v) && v.macclone, placeholder: 'aa:bb:cc:dd:ee:ff',
			help: _('Often the address of the router your provider registered.'),
			validate: (v) => MAC.test(v) && !(parseInt(v, 16) & 1) && !/^(00:){5}00$/.test(v) ? null : _('Enter a unicast MAC address, such as 02:11:22:33:44:55.') })
			.ctl.setAttribute('aria-label', _('MAC Address'));

		if (this.have.sqm) {
			f.check('sqm', _('Smart Queues'), x.sqm, _('Keep latency low when the line is busy'), { show: man,
				help: _('Set the rates to about 90% of your measured speeds. Flows the hardware packet engine offloads skip the queue, so with hardware offloading on, only the remaining traffic is shaped.') });
			f.input('sqmdown', _('Download (Mbit/s)'), x.sqmdown, { show: (v) => man(v) && v.sqm, placeholder: '100', validate: vRate });
			f.input('sqmup', _('Upload (Mbit/s)'), x.sqmup, { show: (v) => man(v) && v.sqm, placeholder: '20', validate: vRate });
		}

		if (this.have.upnpd)
			f.check('upnp', _('UPnP'), x.upnp, _('Let local devices open ports on this connection (UPnP and NAT-PMP)'), { show: man });

		const mtu = f.input('mtu', _('MTU'), r.mtu, { show: (v) => { mtu.ctl.placeholder = ppp(v) ? '1492' : tun(v) ? '1280' : '1500'; return man(v); },
			validate: (v) => !v || (/^\d+$/.test(v) && +v >= 576 && +v <= 9200) ? null : _('Enter 576-9200.') });

		/* Auto MTU: the largest packet that crosses the path unfragmented
		   (cortex.extra mtu_probe), measured on the running connection */
		const mres = E('span', { 'class': 'u-muted' });
		const mbtn = E('button', { 'type': 'button', 'class': 'btn', 'click': () => {
			mbtn.disabled = true;
			dom.content(mres, E('span', { 'class': 'spinning' }, [ _('Measuring… up to 20 seconds') ]));
			L.resolveDefault(callMtu(n), null).then((r) => {
				if (!r?.ok) return dom.content(mres, E('span', { 'class': 'u-bad' }, [ r?.error || _('The router did not answer.') ]));
				mtu.set(String(r.mtu));
				f.changed();
				dom.content(mres, _('%d bytes reach %s unfragmented through %s (its MTU is %d). Set; Apply Changes to keep it.').format(r.mtu, r.target, r.device, r.device_mtu));
			}).finally(() => { mbtn.disabled = false; });
		} }, [ _('Detect MTU') ]);
		f.add({ key: 'mtudet', ctl: E('div', { 'class': 'u-mtudet' }, [ mbtn, ' ', mres ]), show: (v) => man(v) && !!n, get: () => undefined,
			help: _('Measures the path from this connection to the Internet. The connection must be up.') }, '');

		f.head(_('PPPoE'), { show: pman });
		f.input('service', _('Service Name'), r.service, { show: pman, help: _('Only if your provider gave you one.') });
		f.input('ac', _('Access Concentrator'), r.ac, { show: pman, help: _('Connect only to this concentrator. Empty: any.') });
		f.input('hostuniq', _('Host-Uniq'), r.hostuniq, { show: pman, help: _('A hex tag some providers require during discovery.'),
			validate: (v) => !v || /^([0-9a-f]{2})+$/i.test(v) ? null : _('Enter an even number of hex digits.') });
		f.input('lcpfail', _('LCP Echo Failures'), r.lcpfail, { show: pman, placeholder: '5', validate: rng(0, 100),
			help: _('The link restarts after this many unanswered echo requests. 0 turns the check off.') });
		f.input('lcpint', _('LCP Echo Interval'), r.lcpint, { show: pman, placeholder: '1', validate: rng(1, 3600), help: _('Seconds between echo requests.') });
		f.check('lcpadaptive', _('Adaptive LCP Echo'), r.lcpadaptive, _('Skip echo requests while traffic flows'), { show: pman });
		f.input('demand', _('Connect on Demand'), r.demand, { show: pman, placeholder: _('Always on'), validate: rng(0, 86400),
			help: _('Idle seconds before hanging up; traffic redials. Empty: stay connected.') });
		f.input('padiattempts', _('Discovery Attempts'), r.padiattempts, { show: pman, placeholder: '3', validate: rng(1, 100) });
		f.input('paditimeout', _('Discovery Timeout'), r.paditimeout, { show: pman, placeholder: '5', validate: rng(1, 600), help: _('Seconds to wait for each answer.') });
		f.input('pppdopts', _('Extra pppd Options'), r.pppdopts, { show: pman, help: _('Passed to pppd as written.') });

		f.head(_('DHCP Client'), { show: dman });
		f.input('hostname', _('Hostname'), r.hostname, { show: dman, placeholder: uci.sections('system', 'system')[0]?.hostname || '',
			help: _('The name sent to your provider. Empty: this router\'s name; * sends none.'),
			validate: (v) => !v || /^(\*|[A-Za-z0-9][A-Za-z0-9.-]{0,62})$/.test(v) ? null : _('Use letters, digits, dots and hyphens.') });
		f.input('vendorid', _('Vendor Class (Option 60)'), r.vendorid, { show: dman });
		f.input('clientid', _('Client ID (Option 61)'), r.clientid, { show: dman, placeholder: '01aabbccddeeff',
			validate: (v) => !v || HEX.test(v) ? null : _('Enter hex digits.') });

		f.head(_('IPv4 Configuration'));
		f.radios('proto', _('Connection'), r.proto, [ [ 'dhcp', 'DHCP' ], [ 'static', _('Static') ], [ 'pppoe', 'PPPoE' ], [ 'v4v6', _('IPv4 over IPv6') ] ]);

		/* IPv4 over IPv6: a DS-Lite or MAP tunnel over this connection's IPv6 */
		f.radios('v4v6', _('Method'), r.v4v6, [ [ 'dslite', 'DS-Lite' ], [ 'map-e', 'MAP-E' ], [ 'map-t', 'MAP-T' ] ], { show: tun, helpPopover: true,
			help: _('For providers that give IPv4 only through IPv6 (DS-Lite, MAP-E or MAP-T). If your provider sends the tunnel settings by DHCPv6, DHCP works too: the router then sets the tunnel up by itself.') });
		f.input('aftr', _('AFTR Address'), r.aftr, { show: dsl, placeholder: 'aftr.example.net',
			help: _('The tunnel endpoint from your provider: a name or an IPv6 address.'),
			validate: (v) => ip6(v) || /^[A-Za-z0-9]([A-Za-z0-9-]*\.)+[A-Za-z0-9-]+$/.test(v) ? null : _('Enter the AFTR name or IPv6 address.') });
		f.input('br', _('Border Relay'), r.br, { show: mapr, placeholder: '2001:db8::1', help: _('The IPv6 address of the provider\'s border relay.'),
			validate: (v) => ip6(v) ? null : _('Enter a valid IPv6 address.') });
		f.input('mapip4', _('IPv4 Prefix'), r.mapip4, { show: mapr, placeholder: '192.0.2.0', validate: (v) => set.IP4.test(v) ? null : _('Enter an IPv4 address.') });
		f.input('mapip4len', _('IPv4 Prefix Length'), r.mapip4len, { show: mapr, placeholder: '24', validate: (v) => rng(0, 32)(v) || (v ? null : _('Enter a number from %d to %d.').format(0, 32)) });
		f.input('mapip6', _('IPv6 Prefix'), r.mapip6, { show: mapr, placeholder: '2001:db8::', validate: (v) => ip6(v) ? null : _('Enter a valid IPv6 address.') });
		f.input('mapip6len', _('IPv6 Prefix Length'), r.mapip6len, { show: mapr, placeholder: '32', validate: (v) => rng(0, 128)(v) || (v ? null : _('Enter a number from %d to %d.').format(0, 128)) });
		f.input('ealen', _('EA-bits Length'), r.ealen, { show: mapr, placeholder: '16', validate: (v) => rng(0, 48)(v) || (v ? null : _('Enter a number from %d to %d.').format(0, 48)) });
		f.input('psidlen', _('PSID Length'), r.psidlen, { show: mapr, placeholder: _('From the EA bits'), validate: rng(0, 16) });
		f.input('psidoffset', _('PSID Offset'), r.psidoffset, { show: mapr, placeholder: '6', validate: rng(0, 15) });

		f.input('address', _('IP Address'), r.address, { show: stat, validate: (v) => set.vIp(v, true) });
		f.input('netmask', _('Subnet Mask'), r.netmask, { show: stat, placeholder: '255.255.255.0',
			validate: (v) => set.IP4.test(v) && set.mask2bits(v) > 0 && set.bits2mask(set.mask2bits(v)) === v ? null : _('Enter a valid subnet mask, such as 255.255.255.0.') });
		f.input('gateway', _('Gateway'), r.gateway, { show: stat, validate: (v) => set.vIp(v, true) });
		f.input('user', _('Username'), r.user, { show: ppp, validate: (v) => v ? null : _('Enter the username from your provider.') });
		f.input('pass', _('Password'), r.pass, { show: ppp, password: true, trim: false });
		const c1500 = f.check('mtu1500', '', r.mtu1500, _('Use 1500 MTU'), { show: ppp,
			help: _('Only if your provider supports RFC 4638. The port then carries 1508-byte frames.') });
		this.list(f, 'extraips', _('Additional IP Addresses'), r.extraips, { show: (v) => ppp(v) || stat(v), addLabel: _('Add IP'), placeholder: '203.0.113.7/32',
			norm: (v) => v && v.indexOf('/') < 0 ? `${v}/32` : v, item: (v) => ip4net(v) ? null : _('Enter an IPv4 address with prefix length, such as 203.0.113.7/32.') });
		this.list(f, 'sendopts', _('DHCP Client Options'), r.sendopts, { show: dhcp, code: CODES4, placeholder: _('Value'),
			item: (v) => OPT4.test(v) ? null : _('Enter an option code and a value without spaces.') });
		f.check('dns4auto', '', r.dns4auto, _('Auto DNS Server'), { show: (v) => !stat(v) });
		f.input('dns1', _('Primary Server'), r.dns1, { show: (v) => stat(v) || !v.dns4auto, placeholder: '1.1.1.1', validate: vIp4s(true) });
		f.input('dns2', _('Secondary Server'), r.dns2, { show: (v) => stat(v) || !v.dns4auto, placeholder: '8.8.8.8', validate: vIp4s(false) });

		f.head(_('IPv6 Configuration'));
		f.radios('v6mode', _('Connection'), r.v6mode, [ [ 'off', _('Disabled') ], [ 'slaac', 'SLAAC' ], [ 'dhcpv6', 'DHCPv6' ], [ 'static', _('Static') ], [ 'passthrough', _('Passthrough') ] ], {
			help: _('DHCPv6 works with most connections. Passthrough: devices get their addresses straight from the provider’s network. Try it if DHCPv6 gives your devices no IPv6; not every router or device works with it.'),
			validate: (v, all) => tun(all) && v == 'off' ? _('IPv4 over IPv6 needs IPv6 on this connection.') :
				n && needs6(all) && comp && !comp.ours ? _('Another interface already uses this connection’s IPv6 companion name.') : null });
		set.ip6Check(f, (v) => v.v6mode != 'off');
		this.list(f, 'v6opts', _('DHCPv6 Client Options'), r.v6opts, { show: (v) => v6('dhcpv6')(v) && !ppp(v), code: CODES6, placeholder: _('Value'),
			item: (v) => OPT6.test(v) ? null : _('Enter an option code and a value without spaces.') });
		f.text(_('DHCPv6 Client Options'), E('span', { 'class': 'u-muted' }, [ _('Not available over PPPoE: the PPP session starts its DHCPv6 client itself.') ]),
			{ show: (v) => v6('dhcpv6')(v) && ppp(v) });
		f.check('pdauto', _('Prefix Delegation Size'), r.pdauto, _('Auto'), { show: v6('dhcpv6') });
		f.input('pdsize', '', r.pdsize, { show: (v) => v6('dhcpv6')(v) && !v.pdauto, placeholder: '56', validate: (v) => rng(48, 64)(v) || (v ? null : _('Enter a number from %d to %d.').format(48, 64)) })
			.ctl.setAttribute('aria-label', _('Prefix Delegation Size'));
		f.check('dns6auto', '', r.dns6auto, _('Auto DNS Server'), { show: v6('slaac', 'dhcpv6', 'passthrough') });
		f.input('ip6addr', _('IPv6 Address'), r.ip6addr, { show: v6('static'), placeholder: '2001:db8::2/64',
			validate: (v) => words(v).length && words(v).every(ip6net) ? null : _('Enter an IPv6 address with prefix length, such as 2001:db8::2/64.') });
		f.input('ip6gw', _('Gateway'), r.ip6gw, { show: v6('static'), placeholder: '2001:db8::1', validate: (v) => !v || ip6(v) ? null : _('Enter a valid IPv6 address.') });
		f.input('ip6prefix', _('Routed Prefix'), r.ip6prefix, { show: v6('static'), placeholder: '2001:db8:1::/48',
			validate: (v) => words(v).every(ip6net) ? null : _('Enter an IPv6 prefix, such as 2001:db8:1::/48.') });
		const dns6 = (v) => v6('static')(v) || v6('slaac', 'dhcpv6', 'passthrough')(v) && !v.dns6auto;
		const d6 = f.input('dns6a', _('Primary Server'), r.dns6a, { validate: (v, all) => vIp6s(!v6('static')(all))(v),
			show: (v) => { d6.row.querySelector('.u-fhelp').hidden = !ppp(v); return dns6(v); }, placeholder: '2606:4700:4700::1111',
			help: _('Over PPPoE these servers join the connection\'s DNS list, and the provider\'s DNS servers are then not used.') });
		f.input('dns6b', _('Secondary Server'), r.dns6b, { show: dns6, placeholder: '2001:4860:4860::8888', validate: vIp6s(false) });

		return { form: f, before: x };
	},

	/* stage connection n (null: new, v.name); before: extras() at build time */
	save(n, v, ports, before) {
		const name = n || v.name;

		/* Auto: the Advanced settings at their defaults (Dynamic DNS is no part of them) */
		if (v.advmode == 'auto')
			v = Object.assign({}, v, { macclone: false, mtu: v.mtu1500 && v.proto == 'pppoe' ? '1500' : '', service: '', ac: '', hostuniq: '',
				lcpfail: '5', lcpint: '1', lcpadaptive: true, demand: '', padiattempts: '', paditimeout: '', pppdopts: '',
				hostname: '', vendorid: '', clientid: '', sqm: false, upnp: false });

		const w = Object.assign({}, v, { macaddr: v.macclone ? v.macaddr : '' });

		[ 'advmode', 'macclone', 'override', 'ponok', 'sqm', 'sqmdown', 'sqmup', 'upnp', 'ddns', 'mtudet' ].forEach((k) => delete w[k]);
		wan.save(n, w, ports);
		this.saveExtras(name, v, before || this.extras(null, null));
	},

	/* dev: the device when the interface names none (the repeater's station) */
	saveExtras(name, v, b, dev) {
		const iface = this.sqmIface(v.proto, name, dev || uci.get('network', name, 'device') || '');
		const kb = (x) => String(Math.round(+x * 1000));

		if (this.have.sqm && v.sqm !== undefined) {
			const q = b.q ? uci.get('sqm', b.q) : null;
			const ch = v.sqm !== b.sqm || v.sqm && (v.sqmdown !== b.sqmdown || v.sqmup !== b.sqmup);
			const moved = q && q.interface != iface;

			if (v.sqm && (ch || moved)) {
				let sid = b.q || uci.sections('sqm', 'queue').filter((x) => x.interface == iface)[0]?.['.name'];
				const fresh = !b.q;

				if (!sid) {
					sid = iface.replace(/[^A-Za-z0-9_]/g, '_');
					sid = uci.get('sqm', sid) ? uci.add('sqm', 'queue') : uci.add('sqm', 'queue', sid);
					set.put('sqm', sid, 'qdisc', 'cake');
					set.put('sqm', sid, 'script', 'piece_of_cake.qos');
				}

				set.put('sqm', sid, 'interface', iface);
				if (fresh || v.sqmdown !== b.sqmdown) set.put('sqm', sid, 'download', kb(v.sqmdown));
				if (fresh || v.sqmup !== b.sqmup) set.put('sqm', sid, 'upload', kb(v.sqmup));
				set.put('sqm', sid, 'enabled', '1');
			}
			else if (!v.sqm && q) {
				if (ch) set.put('sqm', b.q, 'enabled', '0');
				if (moved) set.put('sqm', b.q, 'interface', iface);
			}
		}

		if (this.have.upnpd && v.upnp !== undefined && v.upnp !== b.upnp) {
			const u = uci.sections('upnpd', 'upnpd')[0];
			const sid = u?.['.name'] || uci.add('upnpd', 'upnpd', 'config');

			set.put('upnpd', sid, 'enabled', v.upnp ? '1' : '0');
			if (v.upnp) {
				if (u?.enable_upnp == '0') set.put('upnpd', sid, 'enable_upnp', '1');
				if (u?.enable_natpmp == '0') set.put('upnpd', sid, 'enable_natpmp', '1');
				set.put('upnpd', sid, 'external_iface', name);
			}
		}

		(this.have.ddns && v.ddns || []).forEach((d) => {
			/* the example was removed: not shown again for this connection */
			if (d.noexample) {
				if (!uci.get('neophoenix-labels', 'ddns_noexample')) uci.add('neophoenix-labels', 'labels', 'ddns_noexample');
				set.put('neophoenix-labels', 'ddns_noexample', name, '1');
				return;
			}
			let sid = d.sid;
			const was = d.was || {};
			const cf = d.service == CF;
			const six = uci.get('network', `${name}6`) ? `${name}6` : `${name}_6`;
			const net = d.ipv == '6' ? six : name;

			if (d.del) {
				uci.remove('ddns', sid);
				if (was.ssl) this.dropCert(was.host);
				return;
			}

			if (!sid) {
				const base = `${name}_ddns${d.ipv == '6' ? '6' : ''}`;

				sid = base;
				for (let i = 2; uci.get('ddns', sid); i++) sid = `${base}${i}`;
				uci.add('ddns', 'service', sid);
				[ [ 'ip_source', 'network' ] ].forEach(([ k, x ]) => set.put('ddns', sid, k, x));
			}

			set.put('ddns', sid, 'interface', net);
			set.put('ddns', sid, 'ip_network', net);
			set.put('ddns', sid, 'use_ipv6', d.ipv == '6' ? '1' : null);
			/* IPv6: the uplink's own global address, else the router's LAN address
			   from that uplink's delegated prefix (many ISPs give the WAN none) */
			set.put('ddns', sid, 'ip_source', d.ipv == '6' ? 'script' : 'network');
			set.put('ddns', sid, 'ip_script', d.ipv == '6' ? `/usr/libexec/neophoenix-ddns-ip6 ${net}` : null);
			if (d.service !== was.service) set.put('ddns', sid, 'service_name', d.service == CUSTOM ? null : d.service);
			if (d.service == CUSTOM) set.put('ddns', sid, 'update_url', d.url);
			if (cf) {
				const pre = d.host == d.zone ? '' : d.host.slice(0, -(d.zone.length + 1));
				set.put('ddns', sid, 'domain', `${pre}@${d.zone}`);
				set.put('ddns', sid, 'lookup_host', d.host);
				set.put('ddns', sid, 'username', 'Bearer');
				set.put('ddns', sid, 'password', d.token);
			}
			else if (zoned(d.service)) {
				set.put('ddns', sid, 'domain', d.zone);
				set.put('ddns', sid, 'lookup_host', d.host);
				set.put('ddns', sid, 'username', d.host == d.zone ? '@' : d.host.slice(0, -(d.zone.length + 1)));
				set.put('ddns', sid, 'password', d.token);
			}
			else {
				const duck = d.service == DUCK;
				if (d.host !== was.host || zoned(was.service) || d.service !== was.service || duck) {
					set.put('ddns', sid, 'domain', duck ? duckName(d.host) : d.host);
					set.put('ddns', sid, 'lookup_host', d.host.replace(/^@/, '').replace('@', '.'));
				}
				/* (a deSEC user name typed by hand, not the hostname, stays) */
				const user = d.service == DESEC ? (was.service == DESEC && was.user && was.user != was.host ? was.user : d.host) :
					TOKENS.indexOf(d.service) >= 0 || NOUSER.indexOf(d.service) >= 0 ? (d.service === was.service ? was.user : '') : d.user;
				set.put('ddns', sid, 'username', user);
				set.put('ddns', sid, 'password', tokened(d.service) ? d.token : d.pass);
			}
			if (d.enabled !== was.enabled) set.put('ddns', sid, 'enabled', d.enabled ? '1' : '0');
			/* off: neophoenix-wanfollow leaves it on this connection */
			set.put('ddns', sid, 'cortex_fixed', d.follow === false ? '1' : null);

			/* the SSL certificate of the hostname (acme), DNS-validated */
			const dns = SSL_DNS[d.service];
			if (was.ssl && (!d.ssl || !dns || was.host != d.host)) this.dropCert(was.host);
			if (d.ssl && dns && this.have.acme) {
				let g = uci.sections('acme', 'acme')[0]?.['.name'];
				if (!g) g = uci.add('acme', 'acme');
				set.put('acme', g, 'account_email', d.email);

				const cid = `np_${d.host.replace(/[^A-Za-z0-9]/g, '_')}`;
				if (!uci.get('acme', cid)) uci.add('acme', 'cert', cid);
				set.put('acme', cid, 'enabled', '1');
				set.put('acme', cid, 'staging', '0');
				set.put('acme', cid, 'domains', [ d.host ]);
				set.put('acme', cid, 'validation_method', 'dns');
				set.put('acme', cid, 'dns', dns[0]);
				set.put('acme', cid, 'credentials', [ `${dns[1]}="${d.token}"` ]);
				set.put('acme', cid, 'acme_server', d.ca);
				set.put('acme', cid, 'key_type', 'ec256');
				set.put('acme', cid, 'cortex_web', d.web ? '1' : null);
				set.put('acme', cid, 'cortex_renew_before', d.renew || null);
				if (!d.web) this.webCertOff(d.host);
			}
		});
	},

	/* before wan.remove(n): its queue stops, UPnP falls back to the default WAN */
	removeExtras(n) {
		const s = uci.get('network', n);
		const iface = s ? this.sqmIface(s.proto, n, s.device || '') : null;
		const u = uci.sections('upnpd', 'upnpd')[0];

		uci.sections('sqm', 'queue').forEach((q) => { if (iface && q.interface == iface && q.enabled == '1') set.put('sqm', q['.name'], 'enabled', '0'); });
		if (u?.external_iface == n) set.put('upnpd', u['.name'], 'external_iface', null);
	}
});
