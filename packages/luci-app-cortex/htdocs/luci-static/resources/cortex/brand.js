'use strict';
'require baseclass';
'require dom';
'require rpc';

/*
 * Custom header logo for luci-theme-cortex (Settings > System >
 * Appearance): preview, upload (SVG or PNG up to 64 KB) and remove. The
 * router checks the file (cortex.brand, rpcd) and refuses SVGs that could
 * run anything. Without an upload the theme shows its shipped logo.
 * Licensed to the public under the Apache License 2.0.
 */

const callLogo = rpc.declare({ object: 'cortex.brand', method: 'logo' });
const callSet = rpc.declare({ object: 'cortex.brand', method: 'logo_set', params: [ 'type', 'data' ] });
const callRemove = rpc.declare({ object: 'cortex.brand', method: 'logo_remove' });

const MAX = 65536;
const DIR = L.resource('../cortex-custom');
const SHIPPED = L.resource('../cortex/brand-logo.svg');

function b64(buf) {
	const u = new Uint8Array(buf);
	let s = '';

	for (let i = 0; i < u.length; i += 0x8000)
		s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));

	return btoa(s);
}

return baseclass.extend({
	/* the control for a set.Form text row */
	control() {
		const img = E('img', { 'class': 'u-logo-prev', 'alt': '' });
		const what = E('span', { 'class': 'u-muted' });
		const msg = E('span', { 'class': 'u-logo-msg' });
		const file = E('input', { 'type': 'file', 'accept': '.svg,.png,image/svg+xml,image/png', 'hidden': '' });
		const rm = E('button', { 'type': 'button', 'class': 'btn' }, [ _('Remove') ]);
		const say = (t, bad) => { dom.content(msg, [].concat(t || '')); msg.className = `u-logo-msg${bad ? ' u-bad' : t ? ' u-ok' : ''}`; };

		const show = (cur) => {
			const own = cur?.file;

			img.src = own ? `${DIR}/${cur.file}?v=${cur.mtime}` : SHIPPED;
			dom.content(what, own ? _('Your logo (%s, %.1f KB)').format(cur.type.toUpperCase(), cur.size / 1024) : _('Default logo'));
			rm.disabled = !own;
		};

		file.addEventListener('change', () => {
			const f = file.files[0];
			const type = /\.svg$/i.test(f?.name || '') || f?.type == 'image/svg+xml' ? 'svg' : /\.png$/i.test(f?.name || '') || f?.type == 'image/png' ? 'png' : null;

			file.value = '';

			if (!f) return;
			if (!type) return say(_('Use an SVG or PNG image.'), true);
			if (f.size > MAX) return say(_('The file is larger than 64 KB.'), true);

			say(_('Uploading…'));
			f.arrayBuffer().then((buf) => callSet(type, b64(buf))).then((r) => {
				if (!r || r.error) throw new Error(r?.error || _('The router did not accept the file.'));

				show(r);
				say(_('Saved. Reload the page to see it in the header.'));
			}).catch((e) => say(e.message, true));
		});

		rm.addEventListener('click', () => callRemove().then(() => {
			show(null);
			say(_('Removed. Reload the page to see the default logo.'));
		}).catch((e) => say(e.message, true)));

		callLogo().then(show, () => show(null));

		return E('div', { 'class': 'u-logo-ctl' }, [
			E('div', { 'class': 'u-logo-box' }, [ img ]),
			E('div', { 'class': 'u-logo-side' }, [
				what,
				E('div', { 'class': 'u-sacts' }, [ E('button', { 'type': 'button', 'class': 'btn', 'click': () => file.click() }, [ _('Upload…') ]), rm, file ]),
				msg
			])
		]);
	}
});
