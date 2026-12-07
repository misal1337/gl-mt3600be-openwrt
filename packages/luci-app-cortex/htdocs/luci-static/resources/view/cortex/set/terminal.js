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

	/* the name on the terminal's certificate: a Dynamic DNS name when the
	   web page uses its certificate (/etc/ssl/acme/<name>.fullchain.crt) */
	certName(s) {
		const m = /^\/etc\/ssl\/acme\/(.+)\.fullchain\.crt$/.exec(s.ssl_cert || '');
		return s.ssl == '1' && m ? m[1] : null;
	},

	/* does the terminal open by this URL with a valid certificate? (on the
	   LAN the router's DNS answers the name with its own address) */
	probe(url) {
		const c = new AbortController();
		const t = window.setTimeout(() => c.abort(), 3000);
		return fetch(url, { mode: 'no-cors', cache: 'no-store', signal: c.signal })
			.then(() => true, () => false).finally(() => window.clearTimeout(t));
	},

	render() {
		const s = uci.sections('ttyd', 'ttyd')[0] || {};
		const port = s.port || '7681';
		const proto = s.ssl == '1' ? 'https' : 'http';
		const host = location.hostname.indexOf(':') >= 0 ? `[${location.hostname}]` : location.hostname;
		const here = `${proto}://${host}:${port}/`;
		const name = this.certName(s);
		const frame = E('iframe', { 'style': 'width:100%;height:70vh;border:0;border-radius:6px;background:#000' });
		const link = E('a', { 'href': here, 'target': '_blank', 'rel': 'noopener' }, [ _('Open in New Tab') ]);
		const tip = E('span', {}, [ _('A blank box means the browser has not accepted the router\'s certificate for the terminal yet: open it in a new tab once and accept it.') ]);
		const use = (url) => { frame.src = url; link.href = url; };

		/* opened by an address while the certificate is for a name: the
		   address never matches it, and a browser offers no way to accept
		   that inside a frame, so the terminal opens by the name */
		if (name && location.hostname.toLowerCase() != name.toLowerCase()) {
			const byName = `https://${name}:${port}/`;
			this.probe(byName).then((ok) => {
				if (ok) return use(byName);
				use(here);
				tip.textContent = _('The terminal\'s certificate is for %s, so it does not open by this address. Open this page as https://%s, or open the terminal in a new tab and accept the warning there.').format(name, name);
			});
		}
		else
			use(here);

		return E('div', { 'class': 'u-set' }, [
			set.box(_('Terminal'), 'square-terminal', [
				E('p', { 'class': 'u-muted' }, [ _('Log in as root with the router password. Opens from the LAN, over Tailscale, and by your Dynamic DNS name when WAN Access is on (Internet settings).') ]),
				frame,
				set.info(tip),
				E('div', { 'class': 'u-slinks', 'style': 'margin-top:8px' }, [ link ])
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
