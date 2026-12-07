'use strict';
'require view';
'require uci';
'require cortex.set as set';

/*
 * Settings > Terminal: a root shell in the browser (ttyd running /bin/login,
 * on every address, port 7681, HTTPS with the web interface's certificate),
 * so it opens from the LAN, over Tailscale, and by the Dynamic DNS name
 * when WAN Access is on (its rule opens 443 and 7681). Log in
 * as root with the router password. "tailscale update" and the rest of
 * the shell work as over SSH.
 * Licensed to the public under the Apache License 2.0.
 */

return view.extend({
	load() {
		return Promise.all([ set.useStyles(), L.resolveDefault(uci.load('ttyd'), null) ]);
	},

	render() {
		const s = uci.sections('ttyd', 'ttyd')[0] || {};
		const port = s.port || '7681';
		const proto = s.ssl == '1' ? 'https' : 'http';
		const url = `${proto}://${location.hostname}:${port}/`;

		return E('div', { 'class': 'u-set' }, [
			set.box(_('Terminal'), 'square-terminal', [
				E('p', { 'class': 'u-muted' }, [ _('Log in as root with the router password. Opens from the LAN, over Tailscale, and by your Dynamic DNS name when WAN Access is on (Internet settings).') ]),
				E('iframe', { 'src': url, 'style': 'width:100%;height:70vh;border:0;border-radius:6px;background:#000' }),
				set.info(_('A blank box means the browser has not accepted the router\'s certificate for the terminal yet: open it in a new tab once and accept it.'))
			], [ [ _('Open in New Tab'), url ] ])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
