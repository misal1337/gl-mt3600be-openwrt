'use strict';
'require baseclass';
'require dom';

/*
 * QR codes, drawn with luci-lib-uqr (MIT), and the text a phone's camera
 * reads to join a WiFi network. Licensed to the public under the Apache
 * License 2.0.
 */

return baseclass.extend({
	/* a white box with the code of text; taken away when it cannot be drawn */
	node(text, label) {
		const box = E('div', { 'style': 'max-width:300px;margin:12px auto 0;background:#fff;border-radius:4px' });

		L.require('uqr').then((uqr) => {
			/* border 4: the quiet zone QR readers need around the code */
			const svg = E(uqr.renderSVG(text, { pixelSize: 4, border: 4, whiteColor: 'white', blackColor: 'black' }));
			/* uqr gives a fixed width and height but no viewBox: scaled by CSS
			   the browser cut the code off at the box edge (a WireGuard
			   configuration is ~70 modules, 280 px at 4 px), so it could not be
			   read; with the viewBox it scales to the box */
			const w = svg.getAttribute('width'), h = svg.getAttribute('height');

			svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
			svg.removeAttribute('width');
			svg.removeAttribute('height');
			svg.setAttribute('shape-rendering', 'crispEdges');
			svg.setAttribute('style', 'width:100%;height:auto;display:block');
			svg.setAttribute('aria-label', label);
			dom.content(box, svg);
		}).catch(() => box.remove());

		return box;
	},

	/* key: null for a network without a password. "WPA" stands for WPA2 and
	   WPA3 alike; \ ; , : and " are escaped, a hidden name is marked */
	wifi(ssid, key, hidden) {
		const esc = (s) => String(s).replace(/([\\;,:"])/g, '\\$1');

		return `WIFI:T:${key == null ? 'nopass' : 'WPA'};S:${esc(ssid)};${key == null ? '' : `P:${esc(key)};`}${hidden ? 'H:true;' : ''};`;
	}
});
