// rpcd ucode plugin: object "cortex.clientid".
//
//   list                               -> { clients: { "AA:BB:..": {...} }, updated, running, rates }
//             rates: { "AA:BB:..": { conns, rx, tx, down, up } } from
//             nlbwmon (bytes this period, bit/s), null while the
//             collector is not sampling it
//   refresh   { mac? }                 -> { ok }
//   set_alias { mac, name?, icon?, class?, note?, vendor?, model? } -> { ok, alias }
//   del_alias { mac }                  -> { ok, removed }
//   remove    { mac }                  -> { ok } | { ok: false, error }
//       forgets the device (alias, picture, icon, what the collector knows);
//       listed in "removed" until it is heard again
//   set_image { mac, data }            -> { ok, image } | { ok: false, error }
//       an own picture for the client: data = base64 of a WebP or PNG of at
//       most 20 KB (the page shrinks the upload to 128 x 128 first). Saved
//       as /www/cortex-icons/<mac>-<time>.<ext> (kept over firmware
//       updates), named in the alias (uci cortex client: image); it wins
//       over the ui.com picture and shows even with those turned off.
//   del_image { mac }                  -> { ok }
//   schema                             -> { classes, icons }
//   search_devices { q?, category?, limit? } -> { available, devices, more }
//   get_override { mac }               -> { override }
//   set_override { mac, dev_id?, glyph? } -> { ok, override }
//       An omitted dev_id and glyph reset the icon. rpcd requires typed
//       arguments, so callers encode a null selection by omitting dev_id.
//   get_settings                       -> { device_icons }
//   set_settings { device_icons: bool } -> { device_icons }
//             "Device icons from ui.com" (uci cortex.ui.device_icons,
//             on unless "0")
//   history   { mac, range: 1h|1d }    -> { mac, range, step, start, rx: [..], tx: [..], span }
//             bytes per slot (1 min / 5 min), oldest first, null = not recorded
//
// Invalid arguments fail with UBUS_STATUS_INVALID_ARGUMENT. set_alias
// replaces name, icon and class as a whole (left out = cleared); a note,
// vendor and model are kept unless given (vendor and model are typed in
// when detection finds none, and win over it). An alias with nothing left
// is removed.
//
// The collector daemon writes /tmp/cortex-clientid/clients.json; aliases
// from uci "cortex" (config client: mac, name, icon, class, note, vendor,
// model) are laid
// over it on every call, so they apply at once and always win.
//
// Entries may carry dev_id, dev_name, dev_vendor_id, dev_vendor and
// dev_match: the client's device in Ubiquiti's public device list, for
// images from static.ui.com (see cortex.clientid.fingerprint).
'use strict';

import { chmod, readfile, writefile, access, stat, unlink, mkdir } from 'fs';
import { cursor } from 'uci';
import { connect } from 'ubus';
import { CLASSES, ICONS, valid_icon, valid_class, icon_for, icon_class } from 'cortex.clientid.classify';
import { normmac, clean, is_private_mac } from 'cortex.clientid.wire';
import * as fp from 'cortex.clientid.fingerprint';
import { read_override, apply_override } from 'cortex.clientid.override';

const DATA = '/tmp/cortex-clientid/clients.json';
const RATES = '/tmp/cortex-clientid/rates.json';
const CONFIG = '/etc/config/cortex';
const CATALOG = '/tmp/cortex-clientid/' + fp.PICKER_INDEX;
const IMAGES = '/www/cortex-icons';
const IMAGE_MAX = 20480;
const IMAGE_NAME = /^[0-9a-f]{12}-[0-9a-z]+.(webp|png)$/;
let catalog_index = null, catalog_stamp = null;

function catalog() {
	const st = stat(CATALOG);
	const stamp = st ? join(':', [ st.inode, st.mtime, st.size ]) : null;

	if (stamp != catalog_stamp) {
		catalog_index = stamp ? fp.load_picker(CATALOG) : null;
		catalog_stamp = stamp;
	}

	return catalog_index;
}

/* the collector's live per-MAC rates; null when it has not sampled
   nlbwmon in the last 90 s (stopped, or nlbwmon missing) */
function rates() {
	let r = null;

	try { r = json(readfile(RATES) ?? 'null'); }
	catch (e) { r = null; }

	return (type(r?.rates) == 'object' && time() - (r.updated ?? 0) < 90) ? r.rates : null;
}

function override_section(mac) {
	return 'icon_' + replace(lc(mac), /:/g, '');
}

function load_aliases(c) {
	const out = {};

	c.load('cortex');
	c.foreach('cortex', 'client', (s) => {
		const mac = normmac(s.mac);

		if (mac)
			out[mac] = {
				section: s['.name'],
				name: clean(s.name, 64),
				icon: valid_icon(s.icon) ? s.icon : null,
				class: valid_class(s.class) ? s.class : null,
				note: clean(s.note, 256),
				vendor: clean(s.vendor, 64),
				model: clean(s.model, 64),
				image: match(s.image ?? '', IMAGE_NAME) ? s.image : null
			};
	});

	return out;
}

function ensure_config() {
	if (!access(CONFIG))
		writefile(CONFIG, '');
}

function blank(mac) {
	return {
		name: null, name_source: null, fqdn: null, vendor: null,
		vendor_source: is_private_mac(mac) ? 'private' : null, private_mac: is_private_mac(mac), class: 'unknown', os: null,
		model: null, icon: 'generic', confidence: 0, services: [], evidence: [],
		ipaddr: null, first_seen: null, last_seen: null
	};
}

function apply_alias(e, a) {
	const out = { ...e };

	out.alias = { name: a.name, icon: a.icon, class: a.class, note: a.note, vendor: a.vendor, model: a.model, image: a.image };
	out.note = a.note;
	out.image = a.image ? `/cortex-icons/${a.image}` : null;

	if (a.vendor) {
		out.vendor = a.vendor;
		out.vendor_source = 'alias';
	}

	if (a.model)
		out.model = a.model;

	if (a.name) {
		out.name = a.name;
		out.name_source = 'alias';
	}

	if (a.class)
		out.class = a.class;

	if (a.icon)
		out.icon = a.icon;
	else if (a.class && icon_class(out.icon) != a.class)
		out.icon = icon_for(a.class, out.os, null, out.model);

	if (a.name || a.class || a.icon) {
		out.confidence = 100;

		if (index(out.evidence ?? [], 'alias') < 0)
			out.evidence = [ 'alias', ...(out.evidence ?? []) ];
	}

	return out;
}

function device_icons(c) {
	c.load('cortex');

	const v = c.get('cortex', 'ui', 'device_icons');

	return v == null || v == '1' || v == 'true' || v == 'on';
}

function daemon_call(method, args) {
	const c = connect();

	if (!c)
		return null;

	const r = c.call('cortex-clientid', method, args ?? {});

	c.disconnect();

	return r;
}

/* the alias and the own picture of a device; icon: the chosen icon too */
function drop_alias(mac, icon) {
	if (!access(CONFIG))
		return 0;

	const c = cursor();
	let n = 0;

	c.load('cortex');

	for (let t in icon ? [ 'client', 'client_icon' ] : [ 'client' ])
		c.foreach('cortex', t, (s) => {
			if (normmac(s.mac) != mac)
				return;

			if (match(s.image ?? '', IMAGE_NAME))
				unlink(`${IMAGES}/${s.image}`);

			c.delete('cortex', s['.name']);
			n++;
		});

	if (n)
		c.commit('cortex');

	return n;
}

const methods = {
	list: {
		call: function() {
			let d = null;

			try { d = json(readfile(DATA) ?? 'null'); }
			catch (e) { d = null; }

			const clients = {};
			const src = d?.clients ?? {};

			for (let mac, e in src) {
				e.alias = null;
				e.note = null;
				clients[uc(mac)] = e;
			}

			const c = cursor();
			const aliases = load_aliases(c);

			for (let mac, a in aliases)
				clients[mac] = apply_alias(clients[mac] ?? blank(mac), a);

			c.foreach('cortex', 'client_icon', (s) => {
				const mac = normmac(s.mac), override = read_override(s);

				if (mac && override)
					clients[mac] = apply_override(clients[mac] ?? blank(mac), override);
			});

			return { clients: clients, updated: d?.updated, running: !!d, rates: rates(),
				now: time(), started: d?.started, removed: d?.removed ?? [] };
		}
	},

	refresh: {
		args: { mac: '' },
		call: function(req) {
			const mac = req.args?.mac ? normmac(req.args.mac) : null;

			if (req.args?.mac && !mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const r = daemon_call('refresh', mac ? { mac: mac } : {});

			return { ok: !!r?.ok };
		}
	},

	set_alias: {
		args: { mac: '', name: '', icon: '', class: '', note: '', vendor: '', model: '' },
		call: function(req) {
			const a = req.args ?? {};
			const mac = normmac(a.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const name = clean(a.name, 64);
			const note = clean(a.note, 256);
			const cls = length(a.class) ? a.class : null;
			const icon = length(a.icon) ? a.icon : null;

			if (cls && !valid_class(cls))
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			if (icon && !valid_icon(icon))
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			ensure_config();

			const c = cursor();
			const cur = load_aliases(c)[mac];
			const keep_note = (a.note == null) ? cur?.note : note;
			const keep_vendor = (a.vendor == null) ? cur?.vendor : clean(a.vendor, 64);
			const keep_model = (a.model == null) ? cur?.model : clean(a.model, 64);

			// name, icon and class describe the alias as a whole; a note
			// survives updates that do not mention it.
			if (!name && !icon && !cls && !keep_note && !keep_vendor && !keep_model && !cur?.image) {
				if (cur)
					c.delete('cortex', cur.section);

				c.commit('cortex');

				return { ok: true, alias: null };
			}

			const sid = cur?.section ?? c.add('cortex', 'client');

			c.set('cortex', sid, 'mac', mac);

			for (let kv in [ [ 'name', name ], [ 'icon', icon ], [ 'class', cls ], [ 'note', keep_note ], [ 'vendor', keep_vendor ], [ 'model', keep_model ] ]) {
				if (kv[1])
					c.set('cortex', sid, kv[0], kv[1]);
				else
					c.delete('cortex', sid, kv[0]);
			}

			c.commit('cortex');

			return { ok: true, alias: { mac: mac, name: name, icon: icon, class: cls, note: keep_note, vendor: keep_vendor, model: keep_model } };
		}
	},

	del_alias: {
		args: { mac: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			return { ok: true, removed: drop_alias(mac) };
		}
	},

	remove: {
		args: { mac: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			drop_alias(mac, true);

			return daemon_call('forget', { mac: mac })?.ok ? { ok: true } : { ok: false, error: 'the device collector is not running' };
		}
	},

	set_image: {
		args: { mac: '', data: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const bin = b64dec(req.args?.data ?? '');

			if (!bin || !length(bin))
				return { ok: false, error: 'The picture could not be read.' };
			if (length(bin) > IMAGE_MAX)
				return { ok: false, error: 'The picture is larger than 20 KB.' };

			const ext = (substr(bin, 0, 4) == 'RIFF' && substr(bin, 8, 4) == 'WEBP') ? 'webp' :
				(ord(bin, 0) == 0x89 && substr(bin, 1, 7) == 'PNG\r\n\x1a\n') ? 'png' : null;

			if (!ext)
				return { ok: false, error: 'Only WebP and PNG pictures are stored.' };

			mkdir(IMAGES, 0o755);
			/* rpcd's umask is 077: the web server only serves what all may read */
			chmod(IMAGES, 0o755);
			const file = `${replace(lc(mac), /:/g, '')}-${sprintf('%x', time())}.${ext}`;

			if (!writefile(`${IMAGES}/${file}`, bin))
				return { ok: false, error: 'The picture could not be saved.' };
			chmod(`${IMAGES}/${file}`, 0o644);

			ensure_config();

			const c = cursor();
			const cur = load_aliases(c)[mac];
			const sid = cur?.section ?? c.add('cortex', 'client');

			c.set('cortex', sid, 'mac', mac);
			c.set('cortex', sid, 'image', file);
			c.commit('cortex');

			if (cur?.image && cur.image != file)
				unlink(`${IMAGES}/${cur.image}`);

			return { ok: true, image: `/cortex-icons/${file}` };
		}
	},

	del_image: {
		args: { mac: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			if (!access(CONFIG))
				return { ok: true };

			const c = cursor();
			const cur = load_aliases(c)[mac];

			if (cur?.image) {
				unlink(`${IMAGES}/${cur.image}`);
				c.delete('cortex', cur.section, 'image');
				/* nothing else left in the alias: it goes */
				if (!cur.name && !cur.icon && !cur.class && !cur.note && !cur.vendor && !cur.model)
					c.delete('cortex', cur.section);
				c.commit('cortex');
			}

			return { ok: true };
		}
	},

	history: {
		args: { mac: '', range: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);
			const range = req.args?.range ?? '1h';

			if (!mac || (range != '1h' && range != '1d'))
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const r = daemon_call('history', { mac: mac, range: range });

			return r ?? { mac: mac, range: range, running: false };
		}
	},

	schema: {
		call: function() {
			return { classes: CLASSES, icons: ICONS };
		}
	},

	search_devices: {
		args: { q: '', category: '', limit: 0 },
		call: function(req) {
			const a = req.args ?? {};

			if (a.category && !fp.valid_category(a.category))
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const db = device_icons(cursor()) ? catalog() : null;

			return { available: !!db, ...fp.search(db, a.q, a.category, a.limit) };
		}
	},

	get_override: {
		args: { mac: '' },
		call: function(req) {
			const mac = normmac(req.args?.mac);

			if (!mac)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const s = cursor().get_all('cortex', override_section(mac));

			return { override: read_override(s) };
		}
	},

	set_override: {
		args: { mac: '', dev_id: 0, glyph: '' },
		call: function(req) {
			const a = req.args ?? {}, addr = a.mac, dev_id = a.dev_id, glyph = a.glyph;
			const mac = normmac(addr);

			if (!mac || (glyph != null && (!valid_class(glyph) || !valid_icon(glyph))) ||
			    (dev_id != null && (glyph != null || dev_id < 1 || dev_id > 9999999)))
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const c = cursor(), sid = override_section(mac);
			const item = dev_id != null && device_icons(c) ? fp.lookup_device(catalog(), dev_id) : null;

			if (dev_id != null && !item)
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			const old = c.get_all('cortex', sid);
			const override = item || glyph ? {
				dev_id: item ? '' + item.dev_id : null, name: item?.name, vendor: item?.vendor,
				glyph: item?.icon ?? glyph
			} : null;

			if (!override && !old)
				return { ok: true, override: null };

			ensure_config();
			c.load('cortex');

			if (old && !c.delete('cortex', sid))
				return req.error(UBUS_STATUS_UNKNOWN_ERROR);

			if (override) {
				if (!c.set('cortex', sid, 'client_icon') || !c.set('cortex', sid, 'mac', mac))
					return req.error(UBUS_STATUS_UNKNOWN_ERROR);

				for (let key, value in override)
					if (value && !c.set('cortex', sid, key, value))
						return req.error(UBUS_STATUS_UNKNOWN_ERROR);
			}

			if (!c.commit('cortex'))
				return req.error(UBUS_STATUS_UNKNOWN_ERROR);

			return { ok: true, override: read_override(override) };
		}
	},

	get_settings: {
		call: function() {
			return { device_icons: device_icons(cursor()) };
		}
	},

	set_settings: {
		args: { device_icons: false },
		call: function(req) {
			const v = req.args?.device_icons;

			if (type(v) != 'bool')
				return req.error(UBUS_STATUS_INVALID_ARGUMENT);

			ensure_config();

			const c = cursor();

			c.load('cortex');

			if (c.get('cortex', 'ui') == null)
				c.set('cortex', 'ui', 'ui');

			c.set('cortex', 'ui', 'device_icons', v ? '1' : '0');
			c.commit('cortex');

			return { device_icons: device_icons(c) };
		}
	}
};

return { 'cortex.clientid': methods };
