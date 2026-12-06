'use strict';
'require baseclass';
'require dom';
'require fs';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.wan as wan';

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
	have: {},
	providers: [],

	/* the optional configs (sqm-scripts, miniupnpd, ddns-scripts) and the
	   installed DDNS providers; a missing one only hides its fields */
	load() {
		const opt = (c) => L.resolveDefault(uci.load(c), null).then((r) => { this.have[c] = !!r; });
		const names = (l) => (l || []).map((e) => e.name).filter((x) => /\.json$/.test(x)).map((x) => x.slice(0, -5));

		return Promise.all([ opt('sqm'), opt('upnpd'), opt('ddns'),
			L.resolveDefault(fs.list('/usr/share/ddns/default'), []), L.resolveDefault(fs.list('/usr/share/ddns/custom'), []) ])
			.then((r) => { this.providers = Array.from(new Set(names(r[3]).concat(names(r[4])))).sort(); });
	},

	PON: PON,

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

			dom.content(fld.err, msg || '');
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

	/* Dynamic DNS services bound to connection n (or its IPv6 companion) */
	ddns(f, n, show) {
		const keys = [ 'service', 'host', 'user', 'pass', 'enabled' ];
		const items = (n ? uci.sections('ddns', 'service').filter((d) => [ n, `${n}6` ].some((i) => d.interface == i || d.ip_network == i)) : []).map((d) => {
			const it = { sid: d['.name'], iface: d.interface || n, service: d.service_name || '', host: d.domain || d.lookup_host || '',
				user: d.username || '', pass: d.password || '', enabled: d.enabled == '1', url: d.update_url };

			it.was = Object.assign({}, it);
			return it;
		});
		const wrap = E('div', { 'class': 'u-wddns' });
		const done = () => { ui.hideModal(); draw(); f.changed(); };
		const draw = () => {
			const shown = items.filter((i) => !i.del);

			dom.content(wrap, [
				shown.length ? set.table([
					[ _('Service'), (i) => i.service || (i.url ? _('Custom') : '-') ],
					[ _('Hostname'), (i) => E('span', { 'class': 'u-wddns-host' }, [ i.host || '-' ]) ],
					[ _('Interface'), (i) => `${String(i.iface).toUpperCase()}${i.enabled ? '' : ` · ${_('Off')}`}` ]
				], shown, (i) => edit(i)) : E('div', { 'class': 'u-muted' }, [ _('No Dynamic DNS service uses this connection.') ]),
				set.links([ [ _('Create New'), () => edit(null) ] ])
			]);
		};
		const edit = (it) => {
			const m = new set.Form();
			const provs = this.providers.concat(it?.service && this.providers.indexOf(it.service) < 0 ? [ it.service ] : []);

			if (this.providers.length)
				m.select('service', _('Provider'), it?.service || '', [ [ '', _('Select a provider') ], ...provs.map((p) => [ p, p ]) ],
					{ validate: (v) => v || it?.url ? null : _('Select a provider.') });
			else
				m.input('service', _('Provider'), it?.service || '', { placeholder: 'dyndns.org', validate: (v) => v || it?.url ? null : _('Enter the provider.'),
					help: _('The service name used by ddns-scripts, such as cloudflare.com-v4.') });
			m.input('host', _('Hostname'), it?.host || '', { placeholder: 'myhome.example.com',
				validate: (v) => /^@?[A-Za-z0-9*_-]+([.@][A-Za-z0-9_-]+)*$/.test(v) ? null : _('Enter a host name, such as myhome.example.com.') });
			m.input('user', _('Username'), it?.user || '');
			m.input('pass', _('Password'), it?.pass || '', { password: true, trim: false });
			m.check('enabled', _('Status'), it ? it.enabled : true, _('Enabled'));
			m.refresh();

			ui.showModal(it ? _('Dynamic DNS') : _('Create Dynamic DNS'), [ E('div', { 'class': 'u-wmodal' }, [ m.node ]), E('div', { 'class': 'right' }, [
				it ? E('button', { 'type': 'button', 'class': 'btn cbi-button-negative', 'click': () => {
					if (it.sid) it.del = true; else items.splice(items.indexOf(it), 1);
					done();
				} }, [ _('Remove') ]) : '', ' ',
				E('button', { 'type': 'button', 'class': 'btn', 'click': ui.hideModal }, [ _('Cancel') ]), ' ',
				E('button', { 'type': 'button', 'class': 'btn cbi-button-positive important', 'click': () => {
					if (!m.validate()) return;
					if (it) Object.assign(it, m.values()); else items.push(Object.assign({ sid: null, iface: n }, m.values()));
					done();
				} }, [ it ? _('Done') : _('Create') ])
			]) ]);
		};

		draw();

		return f.add({ key: 'ddns', ctl: wrap, show,
			get: () => items.filter((i) => !i.sid || i.del || keys.some((k) => i[k] !== i.was[k])).map((i) => Object.assign({ sid: i.sid, del: !!i.del, was: i.was || null },
				Object.fromEntries(keys.map((k) => [ k, i[k] ])))) }, _('Dynamic DNS'));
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
		const man = (v) => v.advmode == 'manual';
		const pman = (v) => man(v) && ppp(v);
		const dman = (v) => man(v) && dhcp(v);
		const v6 = (...m) => (v) => m.indexOf(v.v6mode) >= 0;
		const needs6 = (v) => v.v6mode != 'off' && (!ppp(v) || v.v6mode == 'static');
		const custom = [ r.macaddr, r.mtu1500 ? '' : r.mtu, r.service, r.ac, r.hostuniq, r.demand, r.padiattempts, r.paditimeout, r.pppdopts, r.hostname, r.vendorid, r.clientid ].some(Boolean) ||
			r.proto == 'pppoe' && (r.lcpfail != '5' || r.lcpint != '1' || !r.lcpadaptive) || x.sqm || x.upnp ||
			this.have.ddns && !!n && uci.sections('ddns', 'service').some((d) => [ n, `${n}6` ].some((i) => d.interface == i || d.ip_network == i));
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

		f.select('port', _('Port'), r.port, [ [ '', _('Select a port') ], ...eth.map((p) => [ p, ctx.up(p) ? _('%s (link active)').format(data.portLabel(p)) : data.portLabel(p) ]),
			...(pon ? [ [ PON, tx ? _('Fibre (PON)') : _('Fibre (PON), upstream not available yet') ] ] : []) ], {
			validate: (v, all) => !v ? _('Select the port connected to your modem or ONT.') :
				v == PON ? (tx || all.ponok ? null : _('Confirm below that this connection stays down for now.')) : all.override ? null : ctx.guarded(v),
			help: ctx.br ? _('Connect your modem or ONT here. This port will stop serving local devices.') : null });
		f.check('override', _('Access warning'), false, _('I have another way to reach the router. Use this port anyway.'), { show: (v) => v.port != PON && !!ctx.guarded(v.port) });
		f.text('', E('div', { 'class': 'u-sinfo warn' }, [ data.icon('triangle-alert'), E('span', {}, [
			_('Fibre upstream is not available yet. This firmware only receives on the fibre port and keeps the laser off, so nothing is sent to your provider and this connection stays down. It is saved as set here and can come up once a firmware can send on the fibre port. Until then, reach the Internet through an Ethernet port.') ]) ]),
			{ show: (v) => v.port == PON && !tx });
		f.check('ponok', _('Fibre WAN'), r.port == PON, _('I understand: this connection stays down until fibre upstream works.'), { show: (v) => v.port == PON && !tx });
		f.check('tagged', _('VLAN ID'), r.tagged, _('My provider supplied a VLAN ID'));
		f.input('vlan', '', r.vlan, { show: (v) => v.tagged, placeholder: '1-4094',
			validate: (v) => /^\d+$/.test(v) && +v >= 1 && +v <= 4094 ? null : _('Enter a VLAN ID from 1 to 4094.') }).ctl.setAttribute('aria-label', _('VLAN ID'));

		const adv = f.radios('advmode', _('Advanced'), custom ? 'manual' : 'auto', [ [ 'auto', _('Auto') ], [ 'manual', _('Manual') ] ],
			{ help: _('Auto uses the defaults: switching back to Auto clears the settings below, except Dynamic DNS.') });

		f.check('macclone', _('MAC Address Clone'), !!r.macaddr, _('Use a different MAC address on this port'), { show: man });
		f.input('macaddr', '', r.macaddr, { show: (v) => man(v) && v.macclone, placeholder: 'aa:bb:cc:dd:ee:ff',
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

		if (this.have.ddns)
			this.ddns(f, n, man);

		const mtu = f.input('mtu', _('MTU'), r.mtu, { show: (v) => { mtu.ctl.placeholder = ppp(v) ? '1492' : '1500'; return man(v); },
			validate: (v) => !v || (/^\d+$/.test(v) && +v >= 576 && +v <= 9200) ? null : _('Enter 576-9200.') });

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
		f.radios('proto', _('Connection'), r.proto, [ [ 'dhcp', 'DHCP' ], [ 'static', _('Static') ], [ 'pppoe', 'PPPoE' ] ]);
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
			help: _('Passthrough: LAN devices get IPv6 addresses straight from the ISP’s network (the router relays RA, DHCPv6 and neighbour discovery). Use it when the ISP gives no prefix delegation, or when devices need to be reachable as if connected to the modem.'),
			validate: (v, all) => n && needs6(all) && comp && !comp.ours ? _('Another interface already uses this connection’s IPv6 companion name.') : null });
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

		/* Auto: the Advanced settings at their defaults (Dynamic DNS stays) */
		if (v.advmode == 'auto')
			v = Object.assign({}, v, { macclone: false, mtu: v.mtu1500 && v.proto == 'pppoe' ? '1500' : '', service: '', ac: '', hostuniq: '',
				lcpfail: '5', lcpint: '1', lcpadaptive: true, demand: '', padiattempts: '', paditimeout: '', pppdopts: '',
				hostname: '', vendorid: '', clientid: '', sqm: false, upnp: false });

		const w = Object.assign({}, v, { macaddr: v.macclone ? v.macaddr : '' });

		[ 'advmode', 'macclone', 'override', 'ponok', 'sqm', 'sqmdown', 'sqmup', 'upnp', 'ddns' ].forEach((k) => delete w[k]);
		wan.save(n, w, ports);
		this.saveExtras(name, v, before || this.extras(null, null));
	},

	saveExtras(name, v, b) {
		const iface = this.sqmIface(v.proto, name, uci.get('network', name, 'device') || '');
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
			let sid = d.sid;
			const was = d.was || {};

			if (d.del)
				return uci.remove('ddns', sid);

			if (!sid) {
				const base = `${name}_ddns`;

				sid = base;
				for (let i = 2; uci.get('ddns', sid); i++) sid = `${base}${i}`;
				uci.add('ddns', 'service', sid);
				[ [ 'interface', name ], [ 'ip_source', 'network' ], [ 'ip_network', name ] ].forEach(([ k, x ]) => set.put('ddns', sid, k, x));
			}

			if (d.service !== was.service) set.put('ddns', sid, 'service_name', d.service);
			if (d.host !== was.host) {
				set.put('ddns', sid, 'domain', d.host);
				set.put('ddns', sid, 'lookup_host', d.host.replace(/^@/, '').replace('@', '.'));
			}
			if (d.user !== was.user) set.put('ddns', sid, 'username', d.user);
			if (d.pass !== was.pass) set.put('ddns', sid, 'password', d.pass);
			if (d.enabled !== was.enabled) set.put('ddns', sid, 'enabled', d.enabled ? '1' : '0');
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
