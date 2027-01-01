'use strict';
'require baseclass';
'require dom';
'require rpc';
'require uci';
'require cortex.data as data';
'require cortex.ui as cui';
'require cortex.set as set';
'require cortex.applogos as applogos';
'require cortex.geo as geo';

/*
 * Insights > Flows: the devices' connections as the router saw them, from
 * cortex-apps (ubus cortex.apps; off until turned on here).
 * Finished ones come in chunks that never change, each fetched once; the
 * newest and the open ones with every reading. Filters, totals and sorting
 * are done here. What the firewall blocked comes the same way, with the
 * number of tries instead of bytes. Countries are looked up in the browser
 * (cortex/geo.js); names of addresses only if the checkbox is on, for the
 * rows on screen (rpcd's reverse lookup). Which Internet connection a flow
 * used is the interface it left or came by; why one was blocked is the rule
 * that dropped it, as the kernel told it (cortex.why). Licensed to the public under the Apache License 2.0.
 */

const S = { '': {} };
const callFlows = rpc.declare({ object: 'cortex.apps', method: 'flows', expect: S });
const callChunk = rpc.declare({ object: 'cortex.apps', method: 'flow_chunk', params: [ 'seq', 'blocked' ], expect: S });
const callSet = rpc.declare({ object: 'cortex.apps', method: 'flows_set', params: [ 'on' ], expect: S });
const callNames = rpc.declare({ object: 'network.rrdns', method: 'lookup', params: [ 'addrs', 'timeout', 'limit' ], expect: S });
const callNotify = rpc.declare({ object: 'cortex.apps', method: 'flows_notify', params: [ 'on' ], expect: S });
const callIsp = rpc.declare({ object: 'cortex.isp', method: 'status', expect: S });
const callClear = rpc.declare({ object: 'cortex.apps', method: 'flows_clear', expect: S });

const PROTO = { 1: 'ICMP', 2: 'IGMP', 6: 'TCP', 17: 'UDP', 47: 'GRE', 50: 'ESP', 58: 'ICMPv6', 132: 'SCTP' };
const RANGES = { '1h': 3600, '6h': 21600, '1D': 86400, 'all': 0 };

function parse(text, open, blocked) {
	return String(text || '').split('\n').filter(Boolean).map((l) => {
		const w = l.split(' ');
		const rx = blocked ? 0 : +w[8], tx = blocked ? 0 : +w[9];

		return { id: `${blocked ? 'b' : ''}${w[1]} ${w.slice(2, 8).join(' ')}`, last: +w[0], first: +w[1], dir: w[2], local: w[3], remote: w[4], proto: +w[5], port: +w[6], from: +w[7],
			rx, tx, total: rx + tx, tries: blocked ? +w[8] : 0, blocked: !!blocked, app: w[10], host: w[11] == '-' ? '' : w[11],
			via: w[12] && w[12] != '-' ? w[12] : '', why: w[13] && w[13] != '-' ? +w[13] : -1, n: 1, open };
	});
}

function duration(s) {
	return s < 60 ? _('%d s').format(s) : s < 3600 ? _('%d min').format(Math.round(s / 60)) : _('%d h %d min').format(Math.floor(s / 3600), Math.round(s % 3600 / 60));
}

const Flows = baseclass.extend({
	/* view: Insights (its snapshot and the names of protocols and ports) */
	__init__(view) {
		this.view = view;
		this.cache = new Map();
		this.rnames = new Map();
		this.want = new Set();
		this.lookup = cui.store('cortex.flows.names') === true;
		this.grouped = cui.store('cortex.flows.group') !== false;
		this.isp = null;
		this.filters = {};
		this.query = '';
		this.range = RANGES[cui.store('cortex.flows.range')] != null ? cui.store('cortex.flows.range') : '1h';
		this.table = new cui.Table(this.columns(), { id: 'flows', noun: _('Flows'), onclick: (r) => this.show(r),
			noData: [ _('No flows yet'), _('Connections of your devices show up here within a minute.') ],
			unavailable: () => this.state == null ? [ _('Flows unavailable'), _('The app counter (cortex-apps) is not running.') ] : null });
		this.table.sort = cui.store('cortex.sort.flows') || { key: 'last', dir: -1 };
		this.table.shown = cui.store('cortex.cols.flows');
		this.panel = new cui.Panel({ onclose: () => this.table.select(null) });
		this.cards = E('div', { 'class': 'u-fl-cards' });
		this.node = E('div', { 'class': 'u-ins-flows' });
		this.search = cui.search(_('Search'), (q) => { this.query = q; this.draw(); });
		this.groups = E('div');
		this.clientsOf();
	},

	clientsOf() {
		this.clients = {};
		(this.view.snap.clients || []).forEach((c) => [ ...(c.ipaddrs || []), ...(c.ip6addrs || []) ].forEach((ip) => this.clients[ip] = c));
		/* the router's own addresses (tries from outside) */
		(this.state?.own || []).forEach((ip) => this.clients[ip] ??= { display: this.view.snap.board?.label || this.view.snap.board?.hostname || _('This router'), kind: 'gateway' });
	},

	/* the side column */
	side() {
		const on = !!this.state?.on;

		return on ? [
			this.search,
			E('div', { 'class': 'u-ins-ranges' }, [ cui.cap(Object.keys(RANGES).map((id) => ({ id, label: id == 'all' ? _('All') : id })), this.range, (id) => {
				this.range = id;
				cui.store('cortex.flows.range', id);
				this.older().then(() => this.draw());
				this.draw();
			}, 'u-cap-sm') ]),
			this.groups,
			E('div', { 'class': 'u-fl-opt', 'data-tip': _('Asks your DNS server for the name of every address on screen that the device itself did not look up.') },
				[ cui.check(_('Look up names of addresses'), null, this.lookup, (x) => { this.lookup = x; cui.store('cortex.flows.names', x); this.draw(); }) ]),
			E('div', { 'class': 'u-fl-opt', 'data-tip': _('What one address tried again and again is one row with the number of tries.') },
				[ cui.check(_('Group repeated attempts'), null, this.grouped, (x) => { this.grouped = x; cui.store('cortex.flows.group', x); this.draw(); }) ]),
			E('div', { 'class': 'u-fl-opt', 'data-tip': _('A notice in the bell when an address from the Internet connects 20 times within an hour to a service that asks for a password, like Remote Desktop or SSH, through a port you opened. Only while Flows is on.') },
				[ cui.check(_('Notify me about password guessing'), null, !!this.state.notify, (x) => L.resolveDefault(callNotify(x), null).then((r) => { if (r) this.state.notify = !!r.on; else this.view.drawSide(); })) ]),
			cui.links([
				[ _('Clear Filters'), () => { this.filters = {}; this.query = ''; this.search.querySelector('input').value = ''; this.draw(); } ],
				[ _('Customize Columns'), () => this.table.customize() ],
				[ _('Download CSV'), () => this.download() ],
				[ _('Forget All Flows'), () => callClear().then(() => { this.cache.clear(); this.panel.close(); return this.fetch(); }) ],
				[ _('Turn Off Flows'), () => this.turn(false) ]
			])
		] : [];
	},

	turn(on) {
		return callSet(on).then(() => { this.cache.clear(); this.panel.close(); return this.fetch(); });
	},

	/* a reading: the open ones, the newest, and the chunks not here yet */
	fetch() {
		return L.resolveDefault(callFlows(), null).then((s) => {
			const was = this.state === undefined ? null : !!this.state?.on;

			this.state = s && 'on' in s ? s : null;
			this.clientsOf();

			if (was !== !!this.state?.on || !this.drawn)
				this.view.drawSide();

			if (!this.state?.on)
				return this.draw();

			/* names of the connections and of the firewall rules */
			if (!this.isp || Date.now() - this.ispAt > 60000) {
				this.ispAt = Date.now();
				Promise.all([ L.resolveDefault(callIsp(), {}), L.resolveDefault(uci.load([ 'firewall', 'network' ]), null), data.labels() ]).then(([ isp ]) => { this.isp = isp || {}; this.vias = this.whys = null; this.draw(); });
			}

			geo.load().then(() => { if (!this.flags) { this.flags = true; this.draw(); } });

			const b = this.state.blocked;
			const live = new Set(this.chunks().map((c) => c.key));

			for (const k of this.cache.keys())
				if (!live.has(k)) this.cache.delete(k);

			this.fresh = parse(this.state.open, true).concat(parse(this.state.cur), parse(b?.open, true, true), parse(b?.cur, false, true));
			this.draw();

			return this.older().then((n) => { if (n) this.draw(); });
		});
	},

	/* the finished ones by chunk, newest first */
	chunks() {
		const list = (s, blocked) => (s?.chunks || []).map((c) => ({ key: `${this.state?.gen} ${blocked ? 'b' : ''}${c[0]}`, seq: c[0], from: c[1], blocked })).reverse();

		return [ ...list(this.state, false), ...list(this.state?.blocked, true) ];
	},

	/* chunks as far back as the range goes, four at a time */
	older() {
		const start = this.start(), all = this.chunks();
		/* (finished in this order, give or take the time one is idle first) */
		const want = all.filter((c, i) => !this.cache.has(c.key) && !(i && all[i - 1].blocked == c.blocked && all[i - 1].from < start - 600));
		const n = want.length;
		const next = () => {
			const c = want.shift();

			return c == null ? null : L.resolveDefault(callChunk(c.seq, c.blocked), null).then((r) => {
				if (r?.text) this.cache.set(c.key, parse(r.text, false, c.blocked));
				return next();
			});
		};

		return Promise.all([ next(), next(), next(), next() ]).then(() => n);
	},

	start() {
		return RANGES[this.range] ? Date.now() / 1000 - RANGES[this.range] : 0;
	},

	clientName(ip) {
		return this.clients[ip]?.display || ip;
	},

	service(r) {
		return this.view.names[`${r.proto} ${r.port}`] || [ PROTO[r.proto] || r.proto, r.port || null ].filter(Boolean).join('/');
	},

	appName(r) {
		return r.app[0] == '#' ? this.service(r) : this.state?.names?.[r.app] || r.app;
	},

	when(t) {
		this.day ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

		return this.day.format(t * 1000);
	},

	action(r) {
		return r.blocked ? _('Blocked') : _('Allowed');
	},

	/* the Internet connection or VPN behind an interface: by its ISP, else by its name */
	viaName(r) {
		if (!r.via)
			return '';

		this.vias ??= {};

		return this.vias[r.via] ??= (() => {
			const of = (i) => i.l3_device == r.via || i.device == r.via;
			const list = (this.view.snap.ifaces || []).filter(of);
			const i = list.filter((x) => !/6$/.test(x.interface))[0] || list[0];

			if (!i)
				return /^tailscale/.test(r.via) ? 'Tailscale' : /^zt/.test(r.via) ? 'ZeroTier' : r.via;

			const n = i.interface.replace(/_?6$/, ''), wans = this.isp?.enabled && this.isp.wans || {}, isp = wans[n]?.name;
			const twice = isp && Object.keys(wans).filter((x) => wans[x]?.name == isp).length > 1;

			return data.wanLabel(n) || (isp ? twice ? `${isp} (${data.connName(n)})` : isp : set.netLabel(n));
		})();
	},

	/* why it was blocked: { by: what did it, text: what that means, href: where it is set } */
	why(r) {
		const raw = r.blocked ? this.state?.why?.[r.why] : null;

		if (!raw)
			return null;

		this.whys ??= new Map();

		const key = `${r.dir}${r.local.includes(':') ? 6 : 4} ${raw}`;

		if (!this.whys.has(key))
			this.whys.set(key, this.reason(r, raw));

		return this.whys.get(key);
	},

	reason(r, raw) {
		const FW = L.url('admin/settings/policy/table'), VPN = L.url('admin/settings/vpn');

		if (raw == 'route')
			return { by: _('No route'), text: r.local.includes(':') ? _('No firewall rule: the router has no way to the Internet for this IPv6 address of the device. Mostly it is an old one, from before the Internet connection changed; the device drops it by itself, or at once when it connects again.') :
				_('No firewall rule: the router has no way to this address, for example because the connection it needs is down.') };

		const [ table, chain, note, rule ] = raw.split('|');
		const name = note.replace(/^!fw4: /, '');
		const zone = /^(?:reject|drop) (\S+) IPv4\/IPv6 traffic$/.exec(name);
		const zoneName = (z) => z == 'wan' ? _('Internet') : data.connName(z);

		if (table == 'np_login')
			return { by: _('Sign-in protection'), text: _('Too many wrong passwords from this address: it is locked out for a while.') };
		if (table == 'neophoenix_pc')
			return { by: _('Parental Controls'), text: _('The device is paused, or this is outside its hours.') };
		if (table == 'neophoenix_vpnacc')
			return { by: _('VPN Server'), text: _('This VPN client may only use the Internet, not your network.'), href: VPN };
		if (table == 'np_vpn6')
			return { by: _('VPN without IPv6'), text: _('The VPN carries all traffic but has no IPv6, so IPv6 is held back: it would leave beside the VPN. Devices use IPv4 instead.'), href: VPN };
		if (/^kill switch/.test(name) || table == 'neophoenix_ks')
			return { by: _('VPN Kill Switch'), text: _('The VPN this device has to use is down, so nothing leaves without it.'), href: VPN };
		if (/^NeoPhoenix: by a VPN too/.test(name))
			return { by: _('Internet access rule'), text: _('This network may not use the Internet, not by a VPN either.'), href: FW };
		if (/^!np: /.test(name) || /CVE-/.test(name))
			return { by: _('Security fix'), text: name.replace(/^!np: /, '') };
		if (name == 'Prevent NAT leakage')
			return { by: _('Invalid packet'), text: _('It belongs to no connection the router knows, mostly the rest of one that has ended.') };
		if (name == 'Drop excess packets')
			return { by: _('SYN flood protection'), text: _('Too many new connections at once.') };
		if (/^ubus:https-dns-proxy/.test(name))
			return { by: _('Encrypted DNS'), text: _('Devices use the DNS of the router; asking another DNS server directly is blocked.') };
		if (zone && /_from_/.test(chain) || table == 'fw4' && !note && !rule && chain == 'input')
			return { by: _('Firewall default'), text: r.dir == 'i' ? _('Nothing is open to the Internet on this port, so the router turned it away. That is normal: such tries come all day.') :
				_('Devices of this network may not reach the router on this port.'), href: FW };
		if (zone && /_to_/.test(chain) || table == 'fw4' && !note && (!rule || rule == 'jump handle_reject') && chain == 'forward')
			return { by: _('Firewall default'), text: r.dir == 'i' ? _('No port forward or rule lets it through to your devices. That is normal: such tries come all day.') :
				zone ? _('This network may not connect to: %s.').format(zoneName(zone[1])) : _('No rule lets this network connect there.'), href: FW };

		/* a rule of the user, or of an app */
		if (table == 'fw4' && name) {
			const own = uci.sections('firewall', 'rule').some((x) => String(x.name || '').replace(/[|\n]/g, ' ') == name);

			return { by: name, text: own ? _('A rule in your firewall.') : _('A firewall rule of the router.'), href: FW };
		}

		return { by: name || table, text: rule || `${table} ${chain}` };
	},

	/* one row for what the same address tried over and over */
	group(rows) {
		const by = new Map(), out = [];

		rows.forEach((r) => {
			if (!r.blocked && r.dir != 'i')
				return out.push(r);

			const k = `g${r.blocked ? 'b' : ''} ${r.dir} ${r.local} ${r.remote} ${r.proto} ${r.port}`, g = by.get(k);

			if (!g) {
				by.set(k, r);
				return;
			}

			const last = r.last > g.last ? r : g;

			by.set(k, { ...last, id: k, first: Math.min(g.first, r.first), rx: g.rx + r.rx, tx: g.tx + r.tx, total: g.total + r.total, tries: g.tries + r.tries,
				n: g.n + 1, open: g.open || r.open, why: last.why >= 0 ? last.why : Math.max(g.why, r.why), via: last.via || g.via || r.via, host: last.host || g.host || r.host });
		});

		return out.concat([ ...by.values() ]);
	},

	country(r) {
		const cc = geo.country(r.remote);

		return cc ? this.countryName(cc) : '';
	},

	/* the other side's name: what the device looked up, else the address's own */
	remoteName(r) {
		return r.host || (this.lookup && this.rnames.get(r.remote)) || '';
	},

	countryName(cc) {
		try { return (this.regions ??= new Intl.DisplayNames(undefined, { type: 'region' })).of(cc) || cc; } catch (e) { return cc; }
	},

	flag(ip, name) {
		const cc = geo.country(ip);

		if (!cc)
			return '';

		const img = E('img', { 'class': 'u-flag', 'width': 16, 'height': 16, 'alt': name ? '' : this.countryName(cc), 'src': L.resource(`cortex/flags/${cc.toLowerCase()}.svg`), 'error': (ev) => ev.target.remove() });

		return name ? E('span', { 'class': 'u-fl-app' }, [ img, this.countryName(cc) ]) : cui.hint(E('span', {}, [ img ]), this.countryName(cc));
	},

	/* the names of the rows just drawn, asked for once each */
	names() {
		const ips = this.lookup ? [ ...this.want ].filter((ip) => !this.rnames.has(ip)).slice(0, 100) : [];

		this.want.clear();

		if (!ips.length)
			return;

		ips.forEach((ip) => this.rnames.set(ip, ''));
		L.resolveDefault(callNames(ips, 5000, 100), {}).then((n) => {
			const got = ips.filter((ip) => n[ip]);

			got.forEach((ip) => this.rnames.set(ip, n[ip]));
			if (got.length) this.draw();
		});
	},

	columns() {
		const two = (glyph, a, b) => E('span', { 'class': 'u-name' }, [ glyph, E('span', { 'class': 'u-name-t' }, [ E('span', {}, [ a ]), b ? E('span', { 'class': 'u-sub' }, [ b ]) : '' ]) ]);

		const device = (r) => {
			const c = this.clients[r.local];

			return two(c ? cui.client(c, 20) : cui.glyph('generic'), c ? c.display : cui.addr(r.local), c ? cui.addr(r.local) : null);
		};
		const other = (r) => {
			const n = this.remoteName(r);

			if (!n) this.want.add(r.remote);

			return two(this.flag(r.remote), n || cui.addr(r.remote), n ? cui.addr(r.remote) : null);
		};
		const otherName = (r) => this.remoteName(r) || r.remote;

		return [
			{ key: 'src', title: _('Source'), fixed: true, phone: true, cls: 'u-c-name', value: (r) => r.dir == 'i' ? otherName(r) : this.clientName(r.local), render: (r) => r.dir == 'i' ? other(r) : device(r) },
			{ key: 'dst', title: _('Destination'), fixed: true, phone: true, cls: 'u-c-name', value: (r) => r.dir == 'i' ? this.clientName(r.local) : otherName(r), render: (r) => r.dir == 'i' ? device(r) : other(r) },
			{ key: 'service', title: _('Service'), action: true, value: (r) => this.service(r) },
			{ key: 'appname', title: _('Application'), value: (r) => this.appName(r), render: (r) => E('span', { 'class': 'u-fl-app' }, [ applogos.logo(r.app) || '', this.appName(r) ]) },
			{ key: 'dir', title: _('Direction'), value: (r) => r.dir == 'i' ? _('Incoming') : _('Outgoing') },
			{ key: 'action', title: _('Action'), value: (r) => this.action(r), render: (r) => {
				const w = this.why(r), n = r.blocked ? r.tries : r.n;

				return E('span', { 'class': 'u-name-t u-fl-act', 'data-tip': w?.text || null }, [
					E('span', { 'class': r.blocked ? 'u-fl-blocked' : '' }, [ n > 1 ? `${this.action(r)} (${n.toLocaleString()}×)` : this.action(r) ]),
					w ? E('span', { 'class': 'u-sub' }, [ w.by ]) : '' ]);
			} },
			{ key: 'via', title: _('Internet Connection'), value: (r) => this.viaName(r) },
			{ key: 'why', title: _('Blocked by'), hidden: true, value: (r) => this.why(r)?.by || '' },
			{ key: 'country', title: _('Country'), hidden: true, value: (r) => this.country(r) },
			{ key: 'rx', title: _('Download'), render: (r) => r.blocked ? '-' : E('span', { 'class': 'u-down' }, [ data.fmtBytes(r.rx) ]) },
			{ key: 'tx', title: _('Upload'), render: (r) => r.blocked ? '-' : E('span', { 'class': 'u-up' }, [ data.fmtBytes(r.tx) ]) },
			{ key: 'dur', title: _('Duration'), hidden: true, value: (r) => r.last - r.first, render: (r) => duration(r.last - r.first) },
			{ key: 'proto', title: _('Protocol'), hidden: true, value: (r) => PROTO[r.proto] || String(r.proto) },
			{ key: 'port', title: _('Port'), hidden: true },
			{ key: 'last', title: _('Date / Time'), render: (r) => this.when(r.last) }
		];
	},

	rows() {
		const start = this.start(), all = [];

		(this.fresh || []).forEach((r) => all.push(r));
		this.cache.forEach((c) => c.forEach((r) => all.push(r)));

		return all.filter((r) => r.last >= start);
	},

	/* what Forget, a filter or a click on a card acts on */
	facets() {
		return [ [ 'action', _('Action'), (r) => this.action(r) ],
			[ 'dir', _('Direction'), (r) => r.dir == 'i' ? _('Incoming') : _('Outgoing') ],
			[ 'via', _('Internet Connection'), (r) => this.viaName(r) || _('Unknown') ],
			[ 'why', _('Blocked by'), (r) => r.blocked ? this.why(r)?.by || _('Unknown') : null ],
			[ 'client', _('Clients'), (r) => this.clientName(r.local) ],
			[ 'app', _('Applications'), (r) => this.appName(r) ],
			[ 'service', _('Service'), (r) => this.service(r) ],
			[ 'country', _('Country'), (r) => this.country(r) || _('Unknown') ] ];
	},

	pick(id, v, on) {
		const f = (this.filters[id] || []).filter((x) => x != v);

		if (on) f.push(v);
		if (f.length) this.filters[id] = f; else delete this.filters[id];

		this.draw();
	},

	draw() {
		if (this.view.view != 'flows')
			return;

		this.drawn = true;

		if (this.state && !this.state.on) {
			this.shape = null;
			dom.content(this.node, E('div', { 'class': 'u-ins-fempty' }, [
				E('strong', {}, [ _('Flows are off') ]),
				E('span', {}, [ _('Turned on, the router lists every connection of your devices: which device, where to, which app, how much and when, and what the firewall blocked. Everybody who can sign in here can see it, so it is off until you want it.') ]),
				E('span', {}, [ _('The newest %s are kept, also over a restart or a firmware update (for up to 7 days). Turning it off forgets them.').format(this.state.max.toLocaleString()) ]),
				E('div', {}, [ E('button', { 'type': 'button', 'class': 'btn cbi-button-action', 'click': (ev) => { ev.currentTarget.disabled = true; this.turn(true); } }, [ _('Turn On Flows') ]) ])
			]));
			return;
		}

		if (this.shape != 'list') {
			this.shape = 'list';
			dom.content(this.node, [ this.cards, this.table.node, E('div', { 'class': 'u-tbl-bar' }, [ this.table.foot ]) ]);
		}

		const q = this.query, facets = this.facets(), all = this.rows();
		const found = all.filter((r) => !q || [ r.local, r.remote, this.remoteName(r), this.clientName(r.local), this.appName(r), this.service(r), String(r.port), this.viaName(r), this.why(r)?.by || '' ].some((v) => v.toLowerCase().includes(q)));
		const rows = found.filter((r) => facets.every(([ id, , fn ]) => !this.filters[id] || this.filters[id].includes(fn(r))));

		dom.content(this.groups, facets.map(([ id, title, fn ]) => {
			const n = {}, on = this.filters[id] || [];

			found.forEach((r) => { const v = fn(r); if (v != null) n[v] = (n[v] || 0) + 1; });
			on.forEach((v) => n[v] ??= 0);

			const keys = Object.keys(n).sort((a, b) => on.includes(b) - on.includes(a) || n[b] - n[a] || a.localeCompare(b)).slice(0, 12);

			return keys.length ? cui.group(`flows.${id}`, title, keys.map((v) => cui.check(v, n[v], on.includes(v), (x) => this.pick(id, v, x)))) : '';
		}));

		this.drawCards(rows);
		this.table.update(this.grouped ? this.group(rows) : rows, q || Object.keys(this.filters).length);
		this.names();
	},

	drawCards(rows) {
		const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
		const top = (fn, glyph, act) => {
			const by = new Map();

			rows.forEach((r) => {
				if (r.blocked) return;

				const k = fn(r), e = by.get(k) || { k, r, n: 0 };

				e.n += r.total;
				by.set(k, e);
			});

			const list = [ ...by.values() ].sort((a, b) => b.n - a.n).slice(0, 5);

			return list.length ? list.map((e) => E('button', { 'type': 'button', 'class': 'u-fl-row', 'click': () => act(e.k) },
				[ glyph ? glyph(e.r) : '', E('span', {}, [ e.k ]), E('b', {}, [ data.fmtBytes(e.n) ]) ])) : E('span', { 'class': 'u-muted' }, [ _('No traffic yet') ]);
		};
		const card = (title, body) => E('section', { 'class': 'u-fl-card' }, [ E('h4', {}, [ title ]) ].concat(body));
		const kv = (k, v, cls) => E('div', { 'class': 'u-fl-row' }, [ E('span', {}, [ k ]), E('b', { 'class': cls || '' }, [ v ]) ]);

		dom.content(this.cards, [
			card(_('Flow Summary'), [ kv(_('Flows'), String(rows.length)), kv(_('Open now'), String(rows.filter((r) => r.open && !r.blocked).length)), kv(_('Blocked'), String(rows.filter((r) => r.blocked).length)),
				kv(_('Download'), `↓ ${data.fmtBytes(sum('rx'))}`, 'u-down'), kv(_('Upload'), `↑ ${data.fmtBytes(sum('tx'))}`, 'u-up') ]),
			card(_('Top Destinations'), top((r) => this.remoteName(r) || r.remote, (r) => this.flag(r.remote), (k) => {
				this.query = k.toLowerCase();
				this.search.querySelector('input').value = k;
				this.draw();
			})),
			card(_('Top Clients'), top((r) => this.clientName(r.local), (r) => this.clients[r.local] ? cui.client(this.clients[r.local], 16) : '', (k) => this.pick('client', k, true))),
			card(_('Top Apps'), top((r) => this.appName(r), (r) => applogos.logo(r.app) || '', (k) => this.pick('app', k, true)))
		]);
	},

	/* the panel at the right */
	show(r) {
		const c = this.clients[r.local], logo = applogos.logo(r.app);
		const inward = r.dir == 'i', why = this.why(r);

		this.table.select(r.id);
		this.panel.open(this.remoteName(r) || r.remote, [ { id: 'flow', icon: 'info', label: _('Flow'), render: () => [
			cui.section(_('Source'), cui.kv([
				[ _('Device'), inward ? null : c?.display ],
				[ _('IP Address'), cui.addr(inward ? r.remote : r.local) ],
				[ _('Host name'), inward ? this.remoteName(r) : null ],
				[ _('Country'), inward ? this.flag(r.remote, true) : null ],
				[ _('MAC Address'), inward ? null : c?.mac ],
				[ _('Port'), r.from ? String(r.from) : null ]
			])),
			cui.section(_('Destination'), cui.kv([
				[ _('Device'), inward ? c?.display : null ],
				[ _('Host name'), inward ? null : this.remoteName(r) ],
				[ _('Country'), inward ? null : this.flag(r.remote, true) ],
				[ _('IP Address'), cui.addr(inward ? r.local : r.remote) ],
				[ _('Port'), r.port ? String(r.port) : null ],
				[ _('Service'), this.service(r) ],
				[ _('Application'), r.app[0] == '#' ? null : E('span', { 'class': 'u-fl-app' }, [ logo || '', this.appName(r) ]) ]
			])),
			cui.section(_('Traffic Info'), [ ...cui.kv([
				[ _('Action'), E('span', { 'class': r.blocked ? 'u-fl-blocked' : '' }, [ this.action(r) ]) ],
				[ _('Blocked by'), r.blocked ? why ? why.href ? E('a', { 'href': why.href }, [ why.by ]) : why.by : _('Not known (yet)') : null ],
				[ _('Tries'), r.blocked ? r.tries.toLocaleString() : null ],
				[ _('Connections'), !r.blocked && r.n > 1 ? r.n.toLocaleString() : null ],
				[ _('Internet Connection'), this.viaName(r) || null ],
				[ _('Direction'), inward ? _('Incoming') : _('Outgoing') ],
				[ _('Protocol'), PROTO[r.proto] || String(r.proto) ],
				[ _('Download'), r.blocked ? null : E('span', { 'class': 'u-down' }, [ `↓ ${data.fmtBytes(r.rx)}` ]) ],
				[ _('Upload'), r.blocked ? null : E('span', { 'class': 'u-up' }, [ `↑ ${data.fmtBytes(r.tx)}` ]) ],
				[ _('Traffic'), r.blocked ? null : data.fmtBytes(r.total) ],
				[ _('First seen'), this.when(r.first) ],
				[ _('Last seen'), this.when(r.last) ],
				[ _('State'), r.blocked ? null : r.open ? _('Open') : _('Finished') ]
			]), why ? E('p', { 'class': 'u-muted u-fl-why' }, [ why.text ]) : '' ]),
			c?.mac ? cui.section('', [ cui.cardAction('monitor-smartphone', _('Open Device'), () => { location.href = L.url('admin/clients') + `#client=${c.mac}`; }) ]) : ''
		] } ]);
	},

	download() {
		cui.downloadCSV('neophoenix-flows.csv', [ [ _('First seen'), _('Last seen'), _('Action'), _('Direction'), _('Device'), _('Device address'), _('Other side'), _('Other address'), _('Country'),
			_('Protocol'), _('Port'), _('Application'), _('Download bytes'), _('Upload bytes'), _('Tries'), _('Internet Connection'), _('Blocked by') ] ].concat((this.table.rows || []).map((r) => [
			new Date(r.first * 1000).toISOString(), new Date(r.last * 1000).toISOString(), this.action(r), r.dir == 'i' ? _('Incoming') : _('Outgoing'), this.clientName(r.local), r.local,
			this.remoteName(r), r.remote, this.country(r), PROTO[r.proto] || r.proto, r.port, this.appName(r), r.rx, r.tx, r.blocked ? r.tries : '', this.viaName(r), this.why(r)?.by || '' ])));
	}
});

return baseclass.extend({ Flows: Flows });
