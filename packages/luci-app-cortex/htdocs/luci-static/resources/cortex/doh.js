'use strict';
'require baseclass';

/*
 * The encrypted DNS servers NeoPhoenix knows by name: Settings > CyberSecure
 * (DNS) offers them, the Dashboard names the ones in use.
 * Licensed to the public under the Apache License 2.0.
 */

/* resolver URL and the IPv4 + IPv6 addresses the proxy uses to look up the
   resolver's own name (bootstrap), so DNS over HTTPS works on either IP version.
   For DNS over TLS: /usr/share/neophoenix/dot-servers has a line for each, for the
   addresses over HTTPS doh-servers beside it. Then, where they differ: dot, doh:
   the addresses it is reached at; h3: 'v4' HTTP/3 over IPv4 only, 'no' not at all */
const CD_DOT = '76.76.2.11,76.76.10.11,2606:1a40::11,2606:1a40:1::11';
const PROVIDERS = [
	[ 'cloudflare', 'Cloudflare', 'https://cloudflare-dns.com/dns-query', '1.1.1.1,1.0.0.1,2606:4700:4700::1111,2606:4700:4700::1001' ],
	[ 'cloudflare-security', _('Cloudflare (malware blocking)'), 'https://security.cloudflare-dns.com/dns-query', '1.1.1.2,1.0.0.2,2606:4700:4700::1112,2606:4700:4700::1002' ],
	[ 'cloudflare-family', _('Cloudflare (malware and adult content blocking)'), 'https://family.cloudflare-dns.com/dns-query', '1.1.1.3,1.0.0.3,2606:4700:4700::1113,2606:4700:4700::1003' ],
	[ 'google', 'Google', 'https://dns.google/dns-query', '8.8.8.8,8.8.4.4,2001:4860:4860::8888,2001:4860:4860::8844' ],
	[ 'quad9', _('Quad9 (malware blocking)'), 'https://dns.quad9.net/dns-query', '9.9.9.9,149.112.112.112,2620:fe::fe,2620:fe::9', { h3: 'v4' } ],
	[ 'adguard', _('AdGuard (ad blocking)'), 'https://dns.adguard-dns.com/dns-query', '94.140.14.14,94.140.15.15,2a10:50c0::ad1:ff,2a10:50c0::ad2:ff' ],
	[ 'quad9-plain', _('Quad9 (no blocking)'), 'https://dns10.quad9.net/dns-query', '9.9.9.10,149.112.112.10,2620:fe::10,2620:fe::fe:10', { h3: 'v4' } ],
	[ 'adguard-family', _('AdGuard (ads and adult content blocking)'), 'https://family.adguard-dns.com/dns-query', '94.140.14.15,94.140.15.16,2a10:50c0::bad1:ff,2a10:50c0::bad2:ff' ],
	[ 'controld', _('Control D (no blocking)'), 'https://freedns.controld.com/p0', '76.76.2.0,76.76.10.0,2606:1a40::,2606:1a40:1::', { dot: CD_DOT, h3: 'no' } ],
	[ 'controld-malware', _('Control D (malware blocking)'), 'https://freedns.controld.com/p1', '76.76.2.1,76.76.10.1,2606:1a40::1,2606:1a40:1::1', { dot: CD_DOT, h3: 'no' } ],
	[ 'controld-ads', _('Control D (ads and malware blocking)'), 'https://freedns.controld.com/p2', '76.76.2.2,76.76.10.2,2606:1a40::2,2606:1a40:1::2', { dot: CD_DOT, h3: 'no' } ],
	[ 'controld-social', _('Control D (ads, malware and social media blocking)'), 'https://freedns.controld.com/p3', '76.76.2.3,76.76.10.3,2606:1a40::3,2606:1a40:1::3', { dot: CD_DOT, h3: 'no' } ],
	[ 'controld-family', _('Control D (family filter)'), 'https://freedns.controld.com/family', '76.76.2.4,76.76.10.4,2606:1a40::4,2606:1a40:1::4', { dot: CD_DOT, h3: 'no' } ],
	[ 'controld-uncensored', _('Control D (uncensored)'), 'https://freedns.controld.com/uncensored', '76.76.2.5,76.76.10.5,2606:1a40::5,2606:1a40:1::5', { dot: CD_DOT, h3: 'no' } ],
	[ 'dns4eu', _('DNS4EU (malware blocking)'), 'https://protective.joindns4.eu/dns-query', '86.54.11.1,86.54.11.201,2a13:1001::86:54:11:1,2a13:1001::86:54:11:201', { h3: 'no' } ],
	[ 'dns4eu-ads', _('DNS4EU (ads and malware blocking)'), 'https://noads.joindns4.eu/dns-query', '86.54.11.13,86.54.11.213,2a13:1001::86:54:11:13,2a13:1001::86:54:11:213', { h3: 'no' } ],
	[ 'cleanbrowsing', _('CleanBrowsing (malware blocking)'), 'https://doh.cleanbrowsing.org/doh/security-filter/', '185.228.168.9,185.228.169.9,2a0d:2a00:1::2,2a0d:2a00:2::2', { doh: '185.228.168.9,185.228.169.9' } ],
	[ 'cleanbrowsing-family', _('CleanBrowsing (family filter)'), 'https://doh.cleanbrowsing.org/doh/family-filter/', '185.228.168.168,185.228.169.168,2a0d:2a00:1::,2a0d:2a00:2::' ],
	[ 'opendns', 'OpenDNS', 'https://doh.opendns.com/dns-query', '208.67.222.222,208.67.220.220,2620:119:35::35,2620:119:53::53', { h3: 'no' } ]
];
/* servers their owner has switched off for good: not offered, and said so where one is still in the list */
const CLOSED = [ [ /^https:\/\/([a-z]+\.)?dns\.mullvad\.net\//, 'Mullvad' ] ];
const closed = (url) => CLOSED.filter((c) => c[0].test(url || ''))[0];
const providerOf = (url) => PROVIDERS.filter((p) => p[2] == url)[0];
const hostOf = (url) => (/^https:\/\/([^/:]+)/.exec(url || '') || [])[1] || url || '';
/* a Control D profile of one's own: its resolver ID is in the URL and the DoT name */
const OWN = { addrs: '76.76.2.22,76.76.10.22,2606:1a40::22,2606:1a40:1::22', url: (id) => `https://dns.controld.com/${id}`, dot: (id) => `${id}.dns.controld.com` };
const ownId = (url) => (/^https:\/\/dns\.controld\.com\/([a-z0-9]+)$/i.exec(url || '') || [])[1] || null;
/* the addresses server s (its settings) is reached at with a protocol; [] when
   not known (one's own over HTTPS). fam: ipv4 or ipv6 only */
const addrs = (s, proto, fam) => {
	const p = providerOf(s.resolver_url), x = p?.[4] || {};
	const l = String(p ? (proto == 'dot' ? x.dot : x.doh) || p[3] : ownId(s.resolver_url) ? OWN.addrs : proto == 'dot' ? s.dot_addr || '' : '').split(/[\s,]+/).filter(Boolean);
	const only = fam == 'ipv4' || fam == 'ipv6' ? fam : proto == 'doh3' && x.h3 == 'v4' ? 'ipv4' : null;
	return l.filter((a) => !only || (a.indexOf(':') >= 0) == (only == 'ipv6'));
};
const nameOf = (url) => providerOf(url)?.[1] || (ownId(url) ? _('Control D (my profile)') : null) || closed(url)?.[1] || hostOf(url);

return baseclass.extend({ PROVIDERS, OWN, ownId, addrs, closed, providerOf, hostOf, nameOf });
