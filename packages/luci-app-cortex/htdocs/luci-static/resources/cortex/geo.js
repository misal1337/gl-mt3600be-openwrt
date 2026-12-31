'use strict';
'require baseclass';

/*
 * The country an address is registered in, looked up in this browser:
 * geo.bin comes from the router (made by ci/mkgeo.js, which describes it),
 * no address goes anywhere. Licensed to the public under the Apache
 * License 2.0.
 */

/* (window.: luci.js has a Response class of its own) */
let loading = null, geo = null;

function read(buf) {
	const b = new Uint8Array(buf), v = new DataView(buf);
	let p = 4;

	if (String.fromCharCode(...b.subarray(0, 4)) != 'NPG1')
		throw new Error('geo.bin');

	const family = () => {
		const n = v.getUint32(p, true), at = new Float64Array(n);
		let sum = 0;

		p += 4;

		for (let i = 0; i < n; i++) {
			let x = 0, f = 1, c;

			do { c = b[p++]; x += (c & 127) * f; f *= 128; } while (c > 127);

			at[i] = sum += x;
		}

		const cc = b.subarray(p, p += n);

		return { at, cc };
	};
	const v4 = family(), v6 = family();

	return { v4, v6, codes: new TextDecoder().decode(b.subarray(p)).match(/../g) };
}

function num(ip) {
	if (ip.indexOf(':') < 0)
		return ip.split('.').reduce((n, x) => n * 256 + +x, 0);

	const [ h, t ] = ip.split('::'), H = h ? h.split(':') : [], T = t ? t.split(':') : [];
	const g = t == null ? H : [ ...H, ...Array(Math.max(0, 8 - H.length - T.length)).fill('0'), ...T ];

	return g.slice(0, 3).reduce((n, x) => n * 65536 + parseInt(x, 16), 0);
}

return baseclass.extend({
	/* once per page; without it (an old browser) there are no flags */
	load() {
		return loading ??= window.fetch(L.resource('cortex/geo.bin'))
			.then((r) => r.ok ? new window.Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer() : Promise.reject(new Error(r.status)))
			.then((b) => { geo = read(b); })
			.catch((e) => console.warn('geo.bin:', e));
	},

	/* 'IN', or '' (a private address, not known, not loaded yet) */
	country(ip) {
		const f = geo && (ip.indexOf(':') < 0 ? geo.v4 : geo.v6);

		if (!f)
			return '';

		const x = num(ip);
		let lo = 0, hi = f.at.length - 1;

		if (!(x >= f.at[0]))
			return '';

		while (lo < hi) {
			const m = (lo + hi + 1) >> 1;

			if (f.at[m] <= x) lo = m; else hi = m - 1;
		}

		const c = geo.codes[f.cc[lo]];

		return c == '--' ? '' : c;
	}
});
