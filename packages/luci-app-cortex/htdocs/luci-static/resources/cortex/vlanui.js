'use strict';
'require baseclass';
'require dom';
'require uci';
'require ui';
'require cortex.data as data';
'require cortex.set as set';
'require cortex.vlan as vlan';

/*
 * VLAN pieces of the Cortex views: port profile summaries ("Native: Default ·
 * Tagged: All") from a data snapshot, the Port Manager form for one port, and
 * the lock-out guard shared by the editors that can cut the browser off.
 * The layout logic itself is in cortex/vlan.js. Everything is staged with
 * uci and applied with LuCI's Save & Apply (rollback when the browser loses
 * the router). Licensed to the public under the Apache License 2.0.
 */

/* io for cortex/vlan.js on LuCI's uci */
const io = {
	sections: (c, t) => uci.sections(c, t),
	add: (c, t) => uci.add(c, t),
	put: (c, s, o, v) => set.put(c, s, o, v),
	remove: (c, s) => uci.remove(c, s)
};

/* io over a `uci get` result ({ section: { '.type', '.index', ... } }) */
function snapIO(values) {
	return {
		sections: (c, t) => c != 'network' ? [] : Object.values(values || {})
			.filter((s) => !t || s['.type'] == t).sort((a, b) => (a['.index'] ?? 0) - (b['.index'] ?? 0))
	};
}

function label(n) {
	/* the repeater's uplink (travelmate's trm_wwan) and the WANs: names for people */
	if (/^(trm_|wan\d*_?6?$|usb6?$|mobile$)/.test(n)) return data.connName(n);
	return n.length <= 4 ? n.toUpperCase() : n;
}

function netLabel(m, vid) {
	const n = m.netOf(vid);

	return n ? (n.def ? _('Default') : label(n.name)) : `VLAN ${vid}`;
}

function remote() {
	return document.querySelector('meta[name="cx-remote"]')?.content || null;
}

return baseclass.extend({
	io: io,
	label: label,
	netLabel: netLabel,
	remote: remote,

	/* Model from a data.js snapshot (no extra request). */
	fromSnap(snap) {
		try { return snap?.netcfg ? vlan.model(snapIO(snap.netcfg)) : null; }
		catch (e) { return null; }
	},

	model() {
		return vlan.model(io);
	},

	/* { native, tagged, text } for a port, or null */
	summary(m, port) {
		const s = m ? vlan.summary(m, port, (n) => netLabel(m, m.vidOfNet(n))) : null;

		if (!s)
			return null;

		const native = s.native ?? _('None');
		const tagged = s.tagged == 'all' ? _('All') : s.tagged == 'none' ? _('None') : s.tagged.length ? s.tagged.join(', ') : _('None');

		return { native, tagged, text: _('Native: %s · Tagged: %s').format(native, tagged), short: `${native} · ${tagged}` };
	},

	/*
	 * The browser's session: { ip, mac, port, vid, net } or null. The port is
	 * the bridge port its MAC was learned on, the network the one whose subnet
	 * holds its address (else the one the page was loaded from, else lan).
	 */
	session(snap, m) {
		const s = vlan.session(snap, remote(), m);

		if (!s || !m)
			return s;

		const n4 = (ip) => set.ip2n(ip);
		const inNet = (ip) => uci.sections('network', 'interface').filter((i) => {
			const sb = set.subnet(i);
			const [ a, b ] = (sb || '').split('/');

			return sb && n4(ip) != null && ((n4(ip) ^ n4(a)) >>> (32 - +b)) == 0;
		})[0]?.['.name'];
		const net = inNet(s.ip) || inNet(location.hostname) || m.defNet;

		return Object.assign(s, { net, vid: m.vidOfNet(net) });
	},

	/* Message for vlan.cuts() reasons, or null. */
	cutText(sess, why, m) {
		if (!why)
			return null;

		const where = _('This browser reaches the router through %s on %s (VLAN %d).').format(data.portLabel(sess.port), netLabel(m, sess.vid), sess.vid);

		return `${where} ${{
			native: _('After this change that port no longer carries it untagged, so this page and SSH would be cut off.'),
			tagged: _('After this change that port no longer carries it tagged, so this page and SSH would be cut off.'),
			removed: _('This change takes that port out of the LAN bridge, so this page and SSH would be cut off.'),
			vlan: _('This change removes that VLAN, so this page and SSH would be cut off.')
		}[why] || ''}`;
	},

	/*
	 * Port Manager for one port: Native VLAN / Network and Tagged VLAN
	 * Management, staged as bridge-vlan changes. o: { port, snap, saved() }
	 * Returns a node (kept per port by the caller, so the 5 s panel refresh
	 * does not reset a form being edited).
	 */
	portForm(o) {
		const root = E('div', { 'class': 'u-pm' }, [ E('div', { 'class': 'u-muted' }, [ _('Loading…') ]) ]);

		Promise.all([ set.useStyles(), uci.load([ 'network', 'firewall', 'wireless' ]) ]).then(() => this.drawPort(root, o)).catch((e) =>
			dom.content(root, set.info(_('Could not load the network configuration: %s').format(e?.message || e))));

		return root;
	},

	drawPort(root, o, note) {
		const m = this.model();

		if (!m || m.bridge.ports.indexOf(o.port) < 0) {
			dom.content(root, set.info(m ? _('This port is not in the LAN bridge (it is used for the Internet), so it has no VLAN settings.')
				: _('The LAN is not on a bridge, so ports have no VLAN settings here.')));

			return;
		}

		const cur = m.ports[o.port];
		const sess = this.session(o.snap, m);
		const nets = m.nets.filter((n, i) => m.nets.findIndex((x) => x.vid == n.vid) == i).sort((a, b) => b.def - a.def || a.vid - b.vid);
		const sub = (n) => set.subnet(uci.get('network', n.name) || {}) || '';
		const natives = nets.map((n) => [ String(n.vid), `${netLabel(m, n.vid)} (${n.vid})${sub(n) ? ` · ${sub(n)}` : ''}` ])
			.concat(cur.native != null && m.managed.indexOf(cur.native) < 0 ? [ [ String(cur.native), `VLAN ${cur.native} (${_('no network')})` ] ] : [])
			.concat([ [ '', _('None (tagged only)') ] ]);
		const want = (v) => ({ native: v.native === '' ? null : +v.native, mode: v.mode, custom: v.mode == 'custom' ? v.custom.map(Number) : [] });
		const risk = (v) => sess?.port == o.port ? vlan.cuts(m, sess, { profiles: { [o.port]: want(v) } }) : null;
		const f = new set.Form();

		if (note)
			f.text('', E('div', { 'class': 'u-sinfo' }, [ data.icon('check'), E('span', {}, [ note ]) ]));

		if (sess?.port == o.port)
			f.text('', set.info(_('You are connected through this port (%s, %s).').format(sess.ip, netLabel(m, sess.vid))));

		if (!m.filtering)
			f.text('', set.info(_('The first VLAN change turns on VLAN filtering on the LAN bridge. Default stays untagged on every port, so devices already connected are not affected.')));

		f.head(_('Core Settings'));
		f.select('native', _('Native VLAN / Network'), cur.native == null ? '' : String(cur.native), natives, {
			helpPopover: true, help: _('Untagged traffic on this port belongs to this network. "None" accepts tagged frames only.'),
			validate: (v, all) => { const r = risk(all); return r && !all.override ? this.cutText(sess, r, m) : null; } });
		f.radios('mode', _('Tagged VLAN Management'), cur.mode, [ [ 'all', _('Allow All') ], [ 'none', _('Block All') ], [ 'custom', _('Custom') ] ], {
			helpPopover: true, help: _('Allow All also carries networks created later.') });
		f.multi('custom', _('Tagged VLANs'), cur.custom.map(String), nets.map((n) => [ String(n.vid), `${netLabel(m, n.vid)} (${n.vid})` ]), {
			show: (v) => v.mode == 'custom',
			validate: (v, all) => v.some((x) => x == all.native) ? _('The native network cannot also be tagged.') : null });
		f.check('override', '', false, _('I have another way in; save anyway'), {
			show: (v) => !!risk(v),
			help: _('LuCI rolls the change back if the browser cannot reach the router within 90 s after Apply, but only for Apply Changes here, not for a later Save & Apply from another browser.') });

		const draw = () => dom.content(root, set.editor({
			flat: true,
			form: f,
			back: () => this.drawPort(root, o),
			save: (v) => {
				const pr = want(v);
				const now = m.ports[o.port];

				if (m.filtering && pr.native === now.native && pr.mode == now.mode && JSON.stringify(pr.custom) == JSON.stringify(now.custom))
					return;

				vlan.write(io, m, { profiles: { [o.port]: pr } });
			},
			/* redraw from the staged state, so a second save starts from it */
			saved: () => { this.drawPort(root, o, _('Saved. Apply it with Apply Changes, or Save & Apply under Unsaved Changes.')); o.saved?.(); }
		}));

		draw();
	},

	/* Ports picked for the Internet: the session's port is refused. */
	wanGuard(snap, port) {
		const m = this.model();
		const sess = m ? this.session(snap, m) : null;

		return sess?.port && sess.port == port ? this.cutText(sess, 'removed', m) : null;
	}
});
