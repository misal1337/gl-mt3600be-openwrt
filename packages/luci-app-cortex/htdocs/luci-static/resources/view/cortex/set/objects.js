'use strict';
'require view';
'require dom';
'require uci';
'require cortex.set as set';
'require cortex.ui as cui';

/*
 * Settings > Policy Engine > Objects: named groups of devices (MAC
 * addresses), IP addresses or networks, kept as fw4 ipset sections. A
 * firewall policy (Zones, Policy Table) can match one object as its source
 * or destination. UniFi 11.1's Object Manager goes further: per-object
 * Secure / Route / QoS intents that create policies and routes by
 * themselves, client groups, apps, domains, regions and schedules. fw4
 * and OpenWrt have no such layer, so this page keeps the groups only.
 * Licensed to the public under the Apache License 2.0.
 */

const KINDS = [ [ 'mac', _('Devices') ], [ 'ip', _('IP Addresses') ], [ 'net', _('Networks') ] ];
const KNAME = Object.fromEntries(KINDS);
const list = (v) => L.toArray(v).join(' ').split(/[\s,]+/).filter(Boolean);
const MAC = /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/;
const IP = /^(\d{1,3}\.){3}\d{1,3}$/;
const NET = /^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

/* the set's kind from its first match: "src_mac" -> mac */
const kindOf = (s) => (/(mac|net|ip)$/.exec(L.toArray(s.match)[0] || '') || [ , 'ip' ])[1];

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), uci.load([ 'firewall', 'network' ]), set.leases() ]);
	},

	render([ , , leases ]) {
		this.leases = (leases?.dhcp_leases || []).filter((l) => l.macaddr);
		this.root = E('div', { 'class': 'u-set' });
		this.list();

		return this.root;
	},

	/* firewall rules that match the set */
	users(name) {
		return uci.sections('firewall', 'rule').filter((r) => String(L.toArray(r.ipset)[0] || '').replace(/^!/, '').split(/\s+/)[0] == name);
	},

	list() {
		const sets = uci.sections('firewall', 'ipset');
		const host = (mac) => this.leases.filter((l) => l.macaddr.toLowerCase() == mac.toLowerCase())[0]?.hostname;

		dom.content(this.root, [
			set.box(null, null, [
				set.info(_('An object names a group of devices, addresses or networks once, so a firewall policy can match the group as its source or destination. Pick it under Zones or Policy Table › Create New Policy.')),
				set.table([
					[ _('Name'), (s) => E('strong', {}, [ s.name || s['.name'] ]) ],
					[ _('Type'), (s) => KNAME[kindOf(s)] ],
					[ _('Members'), (s) => {
						const e = list(s.entry);
						const t = e.slice(0, 3).map((x) => kindOf(s) == 'mac' && host(x) ? `${host(x)} (${x})` : x);

						return s.loadfile ? _('From file %s').format(s.loadfile) : e.length > 3 ? `${t.join(', ')} +${e.length - 3}` : t.join(', ') || '-';
					} ],
					[ _('Used By'), (s) => { const u = this.users(s.name); return u.length ? u.map((r) => r.name || r['.name']).join(', ') : '-'; } ],
					[ _('Status'), (s) => set.status(s.enabled != '0') ]
				], sets, (s) => this.edit(s), _('No objects yet.')),
				set.links([ [ _('Create New Object'), () => this.edit(null) ], [ _('Policy Table'), L.url('admin/settings/policy/table') ] ])
			]),
			set.box(_('Compared with UniFi'), 'info', set.info(_('UniFi\'s Object Manager also attaches intents to an object (block or allow the Internet, route through a WAN or VPN, limit or prioritise traffic, schedules) and creates the policies and routes by itself; it can also group clients, apps, domains and regions. OpenWrt has no such layer: create the policies and routes yourself and match the object in them.')))
		]);
	},

	edit(s) {
		const f = new set.Form();
		const kind = s ? kindOf(s) : 'mac';
		const ent = list(s?.entry);
		const nets = set.lans().map((i) => set.subnet(i)).filter(Boolean);
		const known = { mac: this.leases.map((l) => [ l.macaddr.toLowerCase(), `${l.hostname || l.ipaddr} (${l.macaddr.toLowerCase()})` ]),
			ip: this.leases.map((l) => [ l.ipaddr, `${l.hostname || l.macaddr} (${l.ipaddr})` ]), net: nets.map((n) => [ n, n ]) };
		const re = { mac: MAC, ip: IP, net: NET };
		const pick = (k) => ent.filter((x) => known[k].some(([ v ]) => v == x.toLowerCase() || v == x));
		const others = (k) => ent.filter((x) => pick(k).indexOf(x) < 0);
		const used = s ? this.users(s.name).length : 0;

		f.input('name', _('Name'), s?.name || '', { validate: (v) => !/^[a-zA-Z0-9_]{1,31}$/.test(v) ? _('Use 1-31 letters, digits or underscores.')
			: uci.sections('firewall', 'ipset').some((x) => x.name == v && x['.name'] != s?.['.name']) ? _('This name is taken.')
			: s && used && v != s.name ? _('Policies match this object by name; rename it there first.') : null });
		f.radios('kind', _('Type'), kind, KINDS.map(([ k, t ]) => [ k, t, s && k != kind ]),
			{ help: s ? _('The type of an existing object stays as created.') : null });

		KINDS.forEach(([ k ]) => {
			if (known[k].length)
				f.multi(`pick_${k}`, k == 'mac' ? _('Clients') : k == 'net' ? _('Networks') : _('Known Addresses'), k == kind ? pick(k).map((x) => x.toLowerCase()) : [],
					known[k], { show: (v) => v.kind == k });
			f.input(`more_${k}`, known[k].length ? _('Others') : _('Members'), k == kind ? others(k).join(' ') : '', { show: (v) => v.kind == k,
				placeholder: { mac: '02:00:00:00:00:01', ip: '192.168.1.20', net: '10.0.0.0/8' }[k],
				validate: (v, a) => a.kind != k || list(v).every((x) => re[k].test(x)) ? null : _('Separate entries with spaces.') });
		});
		f.check('enabled', _('Enabled'), s ? s.enabled != '0' : true);

		cui.drawer(s ? s.name : _('Create New Object'), (close) => set.editor({
			title: s ? s.name : _('Create New Object'), creating: !s, applyLabel: !s ? _('Add') : null, form: f,
			back: () => { close(); this.list(); },
			saved: () => { close(); this.list(); },
			save: (v) => {
				const sid = s ? s['.name'] : uci.add('firewall', 'ipset');
				const entries = (v[`pick_${v.kind}`] || []).concat(list(v[`more_${v.kind}`]));
				const put = (k, x) => set.put('firewall', sid, k, x);

				if (!entries.length && !s?.loadfile)
					throw new Error(_('Add at least one member.'));

				put('name', v.name);
				/* keep the stored spelling of unchanged members (MAC case) */
				const kept = entries.map((x) => ent.filter((e) => e.toLowerCase() == x.toLowerCase())[0] || x);

				put('entry', kept.length == ent.length && kept.every((x) => ent.indexOf(x) >= 0) ? ent : kept);
				put('enabled', v.enabled ? (s?.enabled == '1' ? '1' : null) : '0');

				if (!s) {
					put('match', [ `src_${v.kind}` ]);
					if (v.kind != 'mac') put('family', 'ipv4');
				}
			},
			remove: s && !used ? () => uci.remove('firewall', s['.name']) : null,
			removeLabel: _('Remove Object')
		}));
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
