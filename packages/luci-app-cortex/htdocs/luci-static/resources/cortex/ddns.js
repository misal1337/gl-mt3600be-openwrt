'use strict';
'require baseclass';

/*
 * The names of Dynamic DNS services and certificate authorities, for the
 * Internet page (cortex/wanform.js) and the Dashboard's padlock tip.
 * Licensed to the public under the Apache License 2.0.
 */

const DD_NAME = { 'cloudflare.com-v4': 'Cloudflare', 'hetzner.cloud': 'Hetzner', 'gandi.net-v2': 'Gandi', 'porkbun.com-v3': 'Porkbun', 'no-ip.com': 'No-IP',
	'duckdns.org': 'Duck DNS', 'afraid.org-v2-basic': _('FreeDNS (afraid.org), user name'), 'afraid.org-v2-token': _('FreeDNS (afraid.org), token'), 'dyn.com': 'Dyn (DynDNS)',
	'apertodns.com-token': _('apertodns.com, token'), 'mythic-beasts.com-v2': 'mythic-beasts.com (v2)', 'netcup.com-v2': 'netcup.com', 'desec.io': 'deSEC', 'dynv6.com': 'dynv6', 'custom': _('Custom update URL') };
const CA_NAME = { letsencrypt: "Let's Encrypt", zerossl: 'ZeroSSL', google: 'Google Trust Services' };
const caKey = (c) => {
	const o = String(c.issuer || '');
	if (!o) return c.manual ? '' : c.server;
	return /let'?s encrypt/i.test(o) ? 'letsencrypt' : /zerossl/i.test(o) ? 'zerossl' : /google trust/i.test(o) ? 'google' : '';
};

return baseclass.extend({
	NAMES: DD_NAME,
	label: (s) => DD_NAME[s] || s,
	/* without the way to sign in ("FreeDNS (afraid.org), token"); an update
	   address of one's own has no service name in UCI */
	service: (s) => s ? (DD_NAME[s] || s).split(', ')[0] : DD_NAME.custom,
	/* who issued a certificate (cortex.extra certs): what the file says, as an
	   uploaded or not yet renewed one can be from another than the one set */
	ca: (c) => CA_NAME[caKey(c)] || c.issuer || (c.manual ? _('Uploaded') : c.server || ''),
	/* its logo in cortex/vpnlogos.js, null: none (the padlock) */
	caLogo: (c) => CA_NAME[caKey(c)] ? caKey(c) : null
});
