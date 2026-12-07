// Client classification: turn the raw facts collected per MAC (OUI vendor,
// DHCP options, mDNS services/TXT, reverse DNS, NetBIOS) into a display
// name, device class, OS guess, model, icon key and a confidence.
//
// Every rule votes for a value with a weight (0-100); the best supported
// value wins, agreeing sources add a little. Aliases are applied on top of
// this by the rpcd plugin and always win.
'use strict';

import { is_private_mac } from 'cortex.clientid.wire';

const BRANDS = {
	apple: 'Apple', google: 'Google', samsung: 'Samsung', amazon: 'Amazon', sony: 'Sony', microsoft: 'Microsoft',
	nintendo: 'Nintendo', valve: 'Valve', raspberrypi: 'Raspberry Pi', ubiquiti: 'Ubiquiti', sonos: 'Sonos',
	roku: 'Roku', tesla: 'Tesla', oneplus: 'OnePlus', xiaomi: 'Xiaomi', oppo: 'OPPO', vivo: 'vivo',
	realme: 'realme', motorola: 'Motorola', huawei: 'Huawei', honor: 'Honor', nothing: 'Nothing',
	tecno: 'Tecno', itel: 'itel', infinix: 'Infinix'
};

export function brand_name(brand) {
	return BRANDS[brand] ?? null;
};

export const CLASSES = [
	'phone', 'tablet', 'laptop', 'desktop', 'tv', 'streaming', 'speaker', 'console', 'printer',
	'camera', 'iot', 'network', 'server', 'watch', 'unknown'
];

// Icon keys. The generic ones equal the class names (plus router/switch/ap
// and generic); the rest are more specific variants a UI may map to its
// own glyphs and otherwise fall back to the class.
export const ICONS = [
	'phone', 'tablet', 'laptop', 'desktop', 'tv', 'streaming', 'speaker', 'console', 'printer',
	'camera', 'iot', 'network', 'server', 'watch', 'router', 'switch', 'ap', 'generic',
	'iphone', 'android-phone', 'ipad', 'android-tablet', 'macbook', 'chromebook', 'imac', 'mac-mini',
	'windows-pc', 'linux-pc', 'apple-tv', 'chromecast', 'fire-tv', 'roku', 'homepod', 'echo',
	'google-nest', 'sonos', 'playstation', 'xbox', 'nintendo-switch', 'steam-deck', 'nas',
	'raspberry-pi', 'unifi', 'plug', 'bulb', 'thermostat', 'hub', 'apple-watch'
];

const ICON_SET = {};

for (let i in ICONS)
	ICON_SET[i] = true;

export function valid_icon(i) {
	return !!ICON_SET[i];
};

export function valid_class(c) {
	return index(CLASSES, c) >= 0;
};

/* ---------------------------------------------------------------- Apple */

const APPLE_MODELS = {
	'iPhone10,1': 'iPhone 8', 'iPhone10,4': 'iPhone 8', 'iPhone10,2': 'iPhone 8 Plus', 'iPhone10,5': 'iPhone 8 Plus',
	'iPhone10,3': 'iPhone X', 'iPhone10,6': 'iPhone X', 'iPhone11,2': 'iPhone XS', 'iPhone11,4': 'iPhone XS Max',
	'iPhone11,6': 'iPhone XS Max', 'iPhone11,8': 'iPhone XR', 'iPhone12,1': 'iPhone 11', 'iPhone12,3': 'iPhone 11 Pro',
	'iPhone12,5': 'iPhone 11 Pro Max', 'iPhone12,8': 'iPhone SE (2nd gen)', 'iPhone13,1': 'iPhone 12 mini',
	'iPhone13,2': 'iPhone 12', 'iPhone13,3': 'iPhone 12 Pro', 'iPhone13,4': 'iPhone 12 Pro Max',
	'iPhone14,4': 'iPhone 13 mini', 'iPhone14,5': 'iPhone 13', 'iPhone14,2': 'iPhone 13 Pro',
	'iPhone14,3': 'iPhone 13 Pro Max', 'iPhone14,6': 'iPhone SE (3rd gen)', 'iPhone14,7': 'iPhone 14',
	'iPhone14,8': 'iPhone 14 Plus', 'iPhone15,2': 'iPhone 14 Pro', 'iPhone15,3': 'iPhone 14 Pro Max',
	'iPhone15,4': 'iPhone 15', 'iPhone15,5': 'iPhone 15 Plus', 'iPhone16,1': 'iPhone 15 Pro',
	'iPhone16,2': 'iPhone 15 Pro Max', 'iPhone17,3': 'iPhone 16', 'iPhone17,4': 'iPhone 16 Plus',
	'iPhone17,1': 'iPhone 16 Pro', 'iPhone17,2': 'iPhone 16 Pro Max', 'iPhone17,5': 'iPhone 16e',
	'iPhone18,3': 'iPhone 17', 'iPhone18,1': 'iPhone 17 Pro', 'iPhone18,2': 'iPhone 17 Pro Max',
	'iPhone18,4': 'iPhone Air',
	'MacBookAir10,1': 'MacBook Air (M1)', 'MacBookPro17,1': 'MacBook Pro 13" (M1)',
	'MacBookPro18,1': 'MacBook Pro 16" (M1 Pro)', 'MacBookPro18,2': 'MacBook Pro 16" (M1 Max)',
	'MacBookPro18,3': 'MacBook Pro 14" (M1 Pro)', 'MacBookPro18,4': 'MacBook Pro 14" (M1 Max)',
	'Macmini9,1': 'Mac mini (M1)', 'iMac21,1': 'iMac 24" (M1)', 'iMac21,2': 'iMac 24" (M1)',
	'Mac13,1': 'Mac Studio (M1 Max)', 'Mac13,2': 'Mac Studio (M1 Ultra)',
	'Mac14,2': 'MacBook Air (M2)', 'Mac14,15': 'MacBook Air 15" (M2)', 'Mac14,7': 'MacBook Pro 13" (M2)',
	'Mac14,5': 'MacBook Pro 14" (M2 Max)', 'Mac14,9': 'MacBook Pro 14" (M2 Pro)',
	'Mac14,6': 'MacBook Pro 16" (M2 Max)', 'Mac14,10': 'MacBook Pro 16" (M2 Pro)',
	'Mac14,3': 'Mac mini (M2)', 'Mac14,12': 'Mac mini (M2 Pro)', 'Mac14,13': 'Mac Studio (M2 Max)',
	'Mac14,14': 'Mac Studio (M2 Ultra)', 'Mac14,8': 'Mac Pro (M2 Ultra)',
	'Mac15,3': 'MacBook Pro 14" (M3)', 'Mac15,4': 'iMac 24" (M3)', 'Mac15,5': 'iMac 24" (M3)',
	'Mac15,6': 'MacBook Pro 14" (M3 Pro)', 'Mac15,8': 'MacBook Pro 14" (M3 Max)',
	'Mac15,10': 'MacBook Pro 14" (M3 Max)', 'Mac15,7': 'MacBook Pro 16" (M3 Pro)',
	'Mac15,9': 'MacBook Pro 16" (M3 Max)', 'Mac15,11': 'MacBook Pro 16" (M3 Max)',
	'Mac15,12': 'MacBook Air 13" (M3)', 'Mac15,13': 'MacBook Air 15" (M3)', 'Mac15,14': 'Mac Studio (M3 Ultra)',
	'Mac16,1': 'MacBook Pro 14" (M4)', 'Mac16,6': 'MacBook Pro 14" (M4 Max)', 'Mac16,8': 'MacBook Pro 14" (M4 Pro)',
	'Mac16,5': 'MacBook Pro 16" (M4 Max)', 'Mac16,7': 'MacBook Pro 16" (M4 Pro)', 'Mac16,2': 'iMac 24" (M4)',
	'Mac16,3': 'iMac 24" (M4)', 'Mac16,10': 'Mac mini (M4)', 'Mac16,11': 'Mac mini (M4 Pro)',
	'Mac16,12': 'MacBook Air 13" (M4)', 'Mac16,13': 'MacBook Air 15" (M4)', 'Mac16,9': 'Mac Studio (M4 Max)',
	'AppleTV5,3': 'Apple TV HD', 'AppleTV6,2': 'Apple TV 4K', 'AppleTV11,1': 'Apple TV 4K (2nd gen)',
	'AppleTV14,1': 'Apple TV 4K (3rd gen)', 'AudioAccessory1,1': 'HomePod', 'AudioAccessory1,2': 'HomePod',
	'AudioAccessory5,1': 'HomePod mini', 'AudioAccessory6,1': 'HomePod (2nd gen)'
};


/* ------------------------------------------------------------ helpers */

// Rules match on keyword lists rather than regular expressions: every
// compiled POSIX regex costs tens of KB with musl, and this module lives in
// a daemon with a 3 MB budget. Keywords are lower case:
//   "foo"   substring        "^foo"  prefix
//   "=foo"  whole token      "foo$"  suffix
// Tokens are the name split at anything that is not a letter or digit.

function lcs(s) {
	return lc(s ?? '');
};

function starts(s, p) {
	return substr(s, 0, length(p)) == p;
}

function ends(s, p) {
	return length(s) >= length(p) && substr(s, length(s) - length(p)) == p;
}

export function tokens(l) {
	return filter(split(l, /[^a-z0-9]+/), length);
};

function kw(l, toks, list) {
	for (let k in list) {
		const c = substr(k, 0, 1);

		if (c == '^') {
			if (starts(l, substr(k, 1)))
				return true;
		}
		else if (c == '=') {
			if (index(toks, substr(k, 1)) >= 0)
				return true;
		}
		else if (substr(k, -1) == '$') {
			if (ends(l, substr(k, 0, -1)))
				return true;
		}
		else if (index(l, k) >= 0) {
			return true;
		}
	}

	return false;
};

function hexstr(s) {
	return !length(replace(s, /[0-9a-f]/g, ''));
}

// Looks like a generated identifier rather than a name.
export function junk_name(n) {
	if (n == null || length(n) < 2)
		return true;

	const l = lc(n);
	const bare = replace(l, /[-:.]/g, '');

	if (index([ 'localhost', 'unknown', 'none', '(none)', 'null', 'default', 'espressif', 'android',
	            'host', 'client', 'device', '*' ], l) >= 0)
		return true;

	// long hex strings, UUIDs, MAC and IPv4 addresses
	if (length(bare) >= 12 && hexstr(bare))
		return true;

	// generated suffixes: "android_<32 hex>", "Chromecast-<uuid>"
	for (let t in split(l, /[-_ .]/))
		if (length(t) >= 16 && hexstr(t))
			return true;

	if (!length(replace(l, /[0-9.]/g, '')) && length(split(l, '.')) == 4)
		return true;

	return false;
};

// "Foo-iPhone.home.example" -> "Foo-iPhone"
export function first_label(fqdn) {
	if (fqdn == null)
		return null;

	const n = split(rtrim(fqdn, '.'), '.')[0];

	return length(n) ? n : null;
};

/* ---------------------------------------------------------------- Apple */

// Apple product identifier ("iPhone15,2", "MacBookPro18,3", "AppleTV6,2"...).
export function apple_model(id) {
	if (type(id) != 'string' || !match(id, /^[A-Za-z]+[0-9]+,[0-9]+$/))
		return null;

	const name = APPLE_MODELS[id];
	/* an identifier newer than this table ("iPhone19,2") still names the
	   product line, so the client gets that line's picture ("Apple iPhone")
	   instead of none */
	const line = { iPhone: 'iPhone', iPad: 'iPad', iPod: 'iPod touch', MacBook: 'MacBook', iMac: 'iMac', Macmini: 'Mac mini',
		MacPro: 'Mac Pro', AppleTV: 'Apple TV', AudioAccessory: 'HomePod', Watch: 'Apple Watch' };
	const r = (cls, os, icon, p) => ({ class: cls, os: os, icon: icon, model: name ?? line[p] ?? (p == 'Mac' ? 'Mac' : id) });
	const P = [
		[ 'iPhone', 'phone', 'iOS', 'iphone' ], [ 'iPad', 'tablet', 'iPadOS', 'ipad' ],
		[ 'iPod', 'phone', 'iOS', 'iphone' ], [ 'MacBook', 'laptop', 'macOS', 'macbook' ],
		[ 'iMac', 'desktop', 'macOS', 'imac' ], [ 'Macmini', 'desktop', 'macOS', 'mac-mini' ],
		[ 'MacPro', 'desktop', 'macOS', 'desktop' ], [ 'AppleTV', 'streaming', 'tvOS', 'apple-tv' ],
		[ 'AudioAccessory', 'speaker', 'audioOS', 'homepod' ], [ 'Watch', 'watch', 'watchOS', 'apple-watch' ],
		[ 'AirPort', 'network', null, 'ap' ], [ 'RealityDevice', 'unknown', 'visionOS', 'generic' ]
	];

	for (let p in P)
		if (starts(id, p[0]))
			return r(p[1], p[2], p[3], p[0]);

	if (starts(id, 'Mac') && ord(id, 3) >= 48 && ord(id, 3) <= 57) {
		if (!name || index(name, 'MacBook') >= 0) return r('laptop', 'macOS', 'macbook', 'Mac');
		if (index(name, 'mini') >= 0) return r('desktop', 'macOS', 'mac-mini', 'Mac');

		return r('desktop', 'macOS', 'imac', 'Mac');
	}

	return null;
};

/* ------------------------------------------------------------ rules */

// Hostname keywords: [ keywords, class, os, icon, weight, brand ]; first hit wins.
const HOST_RULES = [
	[ [ 'iphone' ], 'phone', 'iOS', 'iphone', 75, 'apple' ],
	[ [ 'ipad' ], 'tablet', 'iPadOS', 'ipad', 75, 'apple' ],
	[ [ 'ipod' ], 'phone', 'iOS', 'iphone', 70, 'apple' ],
	[ [ 'macbook' ], 'laptop', 'macOS', 'macbook', 75, 'apple' ],
	[ [ '=imac', '^imac' ], 'desktop', 'macOS', 'imac', 75, 'apple' ],
	[ [ 'macmini', 'mac-mini', 'mac mini' ], 'desktop', 'macOS', 'mac-mini', 75, 'apple' ],
	[ [ 'macstudio', 'mac-studio', 'mac studio', '=macpro', 'mac-pro$' ], 'desktop', 'macOS', 'imac', 70, 'apple' ],
	[ [ 'appletv', 'apple-tv', 'apple tv' ], 'streaming', 'tvOS', 'apple-tv', 75, 'apple' ],
	[ [ 'homepod' ], 'speaker', 'audioOS', 'homepod', 75, 'apple' ],
	[ [ 'applewatch', 'apple-watch', 'apple watch' ], 'watch', 'watchOS', 'apple-watch', 75, 'apple' ],
	[ [ 'galaxy-watch', 'galaxywatch', 'gear-s' ], 'watch', 'Wear OS', 'watch', 70, 'samsung' ],
	[ [ 'galaxy-tab', 'galaxytab', 'galaxy tab', '^sm-t', '^sm-p', '^sm-x' ], 'tablet', 'Android', 'android-tablet', 70, 'samsung' ],
	[ [ 'galaxy', '^sm-' ], 'phone', 'Android', 'android-phone', 70, 'samsung' ],
	[ [ 'pixel-tablet', 'pixeltablet' ], 'tablet', 'Android', 'android-tablet', 70, 'google' ],
	[ [ 'pixel-watch', 'pixelwatch' ], 'watch', 'Wear OS', 'watch', 70, 'google' ],
	[ [ 'pixel' ], 'phone', 'Android', 'android-phone', 70, 'google' ],
	[ [ 'oneplus', 'redmi', 'xiaomi', '^poco', 'oppo', '^vivo', 'realme', '^moto', 'motorola', '^nokia',
	    'huawei', '^honor', 'nothing-phone', '^android-', '^android_' ], 'phone', 'Android', 'android-phone', 55, null ],
	[ [ 'chromecast' ], 'streaming', 'Android TV', 'chromecast', 70, 'google' ],
	[ [ 'google-home', 'googlehome', 'nest-mini', 'nest-audio', 'nest-hub', 'nestmini', 'nestaudio', 'nesthub' ], 'speaker', null, 'google-nest', 70, 'google' ],
	[ [ 'nest-cam', 'nestcam', 'nest-doorbell' ], 'camera', null, 'camera', 70, 'google' ],
	[ [ 'kindle', 'fire-hd' ], 'tablet', 'Fire OS', 'tablet', 65, 'amazon' ],
	[ [ 'fire-tv', 'firetv', 'firestick' ], 'streaming', 'Fire OS', 'fire-tv', 70, 'amazon' ],
	[ [ '=echo' ], 'speaker', null, 'echo', 55, 'amazon' ],
	[ [ '^amazon-' ], 'speaker', null, 'echo', 30, 'amazon' ],
	[ [ 'roku' ], 'streaming', 'Roku OS', 'roku', 70, 'roku' ],
	[ [ 'shield' ], 'streaming', 'Android TV', 'streaming', 55, null ],
	[ [ 'playstation', '^ps3', '^ps4', '^ps5' ], 'console', null, 'playstation', 70, 'sony' ],
	[ [ 'xbox' ], 'console', null, 'xbox', 70, 'microsoft' ],
	[ [ 'nintendo' ], 'console', null, 'nintendo-switch', 70, 'nintendo' ],
	[ [ 'steamdeck', 'steam-deck' ], 'console', 'Linux', 'steam-deck', 70, 'valve' ],
	[ [ 'printer', 'laserjet', 'officejet', 'deskjet', '=envy', '^brn', '^brw', '^epson', '^canon', '^npi' ], 'printer', null, 'printer', 65, null ],
	[ [ '=cam', '=camera', '=ipcam', 'doorbell', 'reolink', 'hikvision', 'wyze', 'arlo', '^ring-' ], 'camera', null, 'camera', 55, null ],
	[ [ 'plug', 'socket', 'outlet', '^hs1', '^kp1', '^kp4', 'tapo', '=kasa', '=p100', '=p105', '=p110', '=p115', '=p125' ], 'iot', null, 'plug', 55, null ],
	[ [ 'bulb', 'lamp', '=light', 'lifx', 'nanoleaf', 'wled', 'hue-bridge', 'philips-hue' ], 'iot', null, 'bulb', 55, null ],
	[ [ 'thermostat', 'ecobee' ], 'iot', null, 'thermostat', 60, null ],
	[ [ '^esp-', '^esp_', '^esp32', '^esp8266', 'esphome', 'tasmota', 'shelly', 'sonoff', 'tuya', 'meross',
	    '=wlan0', 'smartthings', 'homey', 'zigbee' ], 'iot', null, 'iot', 55, null ],
	[ [ 'raspberrypi', '^rpi', '=pi' ], 'server', 'Linux', 'raspberry-pi', 60, 'raspberrypi' ],
	[ [ 'synology', 'diskstation', 'qnap', 'truenas', 'unraid', '=nas' ], 'server', 'Linux', 'nas', 65, null ],
	[ [ 'proxmox', '^pve', 'server', '^srv', 'homeassistant', 'home-assistant', '^hass' ], 'server', 'Linux', 'server', 55, null ],
	[ [ 'ubuntu', 'debian', 'fedora', 'archlinux', 'manjaro', '=mint' ], 'desktop', 'Linux', 'linux-pc', 45, null ],
	[ [ 'chromebook', '=penguin' ], 'laptop', 'ChromeOS', 'chromebook', 60, null ],
	[ [ 'laptop', 'notebook', 'thinkpad', '=xps', 'zenbook', 'vivobook', 'ideapad', 'surface', 'latitude',
	    'elitebook', 'probook', 'spectre', '=yoga' ], 'laptop', null, 'laptop', 55, null ],
	[ [ 'desktop', 'workstation', '^pc-', '^pc_', '-pc$', 'optiplex', 'gaming' ], 'desktop', null, 'desktop', 50, null ],
	[ [ '=tv', 'bravia', 'webos', 'tizen', 'samsung-tv', 'vizio', 'hisense', 'mitv', 'androidtv', 'google-tv' ], 'tv', null, 'tv', 60, null ],
	[ [ 'sonos' ], 'speaker', null, 'sonos', 70, 'sonos' ],
	[ [ 'bose', 'denon', 'marantz', 'yamaha', '=jbl', 'soundbar', 'speaker', '=audio' ], 'speaker', null, 'speaker', 55, null ],
	[ [ 'watch' ], 'watch', null, 'watch', 50, null ],
	[ [ 'tablet', '=tab' ], 'tablet', null, 'tablet', 50, null ],
	[ [ 'phone' ], 'phone', null, 'phone', 45, null ],
	[ [ 'unifi', '^u6-', '^u7-', '^uap', '^usw', '^udm', '^udr', '^ucg', '^ux-', '^uck' ], 'network', null, 'unifi', 70, 'ubiquiti' ],
	[ [ 'router', 'gateway', 'openwrt', 'mikrotik', 'fritz', '=eero', 'orbi', '=deco', 'mesh' ], 'network', null, 'router', 55, null ],
	[ [ '=ap', 'access-point', 'accesspoint', 'extender', 'repeater' ], 'network', null, 'ap', 55, null ],
	[ [ 'switch' ], 'network', null, 'switch', 45, null ]
];

// Product names and OEM strings that can identify the maker on a private MAC.
const ANDROID_BRANDS = {
	samsung: [ '=samsung', '=galaxy', '^sm-' ], google: [ '=pixel' ],
	oneplus: [ '=oneplus' ], xiaomi: [ '=xiaomi', '=redmi', '=poco' ],
	oppo: [ '=oppo' ], vivo: [ '=vivo' ], realme: [ '=realme' ],
	motorola: [ '=motorola', '=moto' ], huawei: [ '=huawei' ], honor: [ '=honor' ],
	nothing: [ 'nothing-phone' ], tecno: [ '=tecno' ], itel: [ '=itel' ], infinix: [ '=infinix' ]
};

// Windows default names and HP's printer names, which need a shape check.
function host_special(l) {
	const p = split(l, '-');

	if (length(p) == 2 && length(p[1]) && !length(replace(p[1], /[a-z0-9]/g, ""))) {
		if (p[0] == 'desktop' && length(p[1]) == 7) return [ 'desktop', 'Windows', 'windows-pc', 75 ];
		if (p[0] == 'laptop' && length(p[1]) == 8) return [ 'laptop', 'Windows', 'laptop', 75 ];
		if (p[0] == 'win' && length(p[1]) >= 8 && length(p[1]) <= 11) return [ 'server', 'Windows', 'server', 60 ];
	}

	if (length(l) == 8 && starts(l, 'hp') && hexstr(substr(l, 2)))
		return [ 'printer', null, 'printer', 65 ];

	return null;
};

// OUI vendor (short name, exact): [ class, os, icon, weight, brand ]
const VENDORS = {
	'Apple': [ null, null, null, 0, 'apple' ],
	'Amazon': [ null, null, null, 0, 'amazon' ],
	'Google': [ null, null, null, 0, 'google' ],
	'Samsung': [ null, null, null, 0, 'samsung' ],
	'Sonos': [ 'speaker', null, 'sonos', 70, 'sonos' ],
	'Roku': [ 'streaming', 'Roku OS', 'roku', 65, 'roku' ],
	'Raspberry Pi': [ 'server', 'Linux', 'raspberry-pi', 60, 'raspberrypi' ],
	'Nintendo': [ 'console', null, 'nintendo-switch', 65, 'nintendo' ],
	'Sony Interactive': [ 'console', null, 'playstation', 65, 'sony' ],
	'Valve': [ 'console', 'Linux', 'steam-deck', 50, 'valve' ],
	'Ubiquiti': [ 'network', null, 'unifi', 55, 'ubiquiti' ],
	'TP-Link': [ 'network', null, 'router', 20, null ],
	'Philips Hue': [ 'iot', null, 'bulb', 60, null ],
	'Tesla': [ 'iot', null, 'iot', 40, 'tesla' ],
	'Proxmox Server': [ 'server', 'Linux', 'server', 60, null ]
};

for (let v in [ 'VMware', 'Xensource', 'Parallels', 'Nutanix' ])
	VENDORS[v] = [ 'server', null, 'server', 50, null ];

// motherboard makers: a wired NIC from them is mostly a desktop
for (let v in [ 'ASUS', 'Gigabyte', 'MSI', 'ASRock', 'Elitegroup' ])
	VENDORS[v] = [ 'desktop', null, 'desktop', 20, null ];

for (let v in [ 'Synology', 'QNAP', 'Western Digital', 'Seagate', 'Buffalo' ])
	VENDORS[v] = [ 'server', 'Linux', 'nas', 55, null ];

for (let v in [ 'Cisco', 'Meraki', 'Juniper', 'Aruba', 'Ruckus', 'Zyxel', 'Netgear', 'D-Link', 'Linksys', 'MikroTik',
                'eero', 'AVM', 'Extreme', 'Arista', 'Fortinet', 'Sagemcom', 'CommScope', 'Arcadyan', 'Sercomm',
                'Technicolor', 'Vantiva', 'Edgecore', 'Tenda', 'Ruijie', 'H3C', 'New H3C' ])
	VENDORS[v] = [ 'network', null, 'router', 35, null ];

for (let v in [ 'Hikvision', 'Dahua', 'Reolink', 'Wyze', 'Arlo', 'Ring', 'Ezviz', 'Axis', 'Hanwha', 'Uniview', 'Amcrest', 'Imou' ])
	VENDORS[v] = [ 'camera', null, 'camera', 60, null ];

for (let v in [ 'Brother', 'Canon', 'Epson', 'Lexmark', 'Xerox', 'Kyocera', 'Ricoh', 'Konica Minolta', 'Zebra' ])
	VENDORS[v] = [ 'printer', null, 'printer', 55, null ];

for (let v in [ 'Espressif', 'Tuya', 'Shelly', 'Silicon Labs', 'Nordic Semiconductor', 'Bouffalo Lab', 'Beken', 'Particle',
                'iRobot', 'Chamberlain', 'Lutron', 'Meross', 'Govee', 'Wiz', 'SmartThings', 'Ecovacs', 'Roborock',
                'Dreame', 'Belkin' ])
	VENDORS[v] = [ 'iot', null, 'iot', 40, null ];

for (let v in [ 'ecobee', 'Honeywell', 'Netatmo', 'tado' ])
	VENDORS[v] = [ 'iot', null, 'thermostat', 45, null ];

for (let v in [ 'Vizio', 'TCL', 'Hisense', 'Skyworth', 'Changhong', 'Funai', 'Vestel', 'Konka' ])
	VENDORS[v] = [ 'tv', null, 'tv', 50, null ];

for (let v in [ 'Bose', 'Bang & Olufsen', 'Denon Marantz', 'Yamaha', 'Harman', 'Edifier', 'Bluesound', 'Devialet' ])
	VENDORS[v] = [ 'speaker', null, 'speaker', 55, null ];

for (let v in [ 'Garmin', 'Fitbit', 'Withings' ])
	VENDORS[v] = [ 'watch', null, 'watch', 30, null ];

// Wi-Fi module and PC makers: most likely a laptop, but only just.
for (let v in [ 'Intel', 'AzureWave', 'Lite-On', 'Hon Hai', 'Murata', 'Wistron', 'Compal', 'Quanta', 'Pegatron',
                'Dell', 'Lenovo', 'HP', 'Microsoft', 'Fugui (Foxconn)', 'USI', 'Realtek', 'MediaTek', 'Qualcomm',
                'Rivet Networks' ])
	VENDORS[v] = [ 'laptop', null, 'laptop', 20, null ];

for (let v in [ 'Xiaomi', 'OPPO', 'vivo', 'realme', 'OnePlus', 'Honor', 'Huawei', 'Motorola', 'HMD', 'Tecno', 'ITEL',
                'Infinix', 'Nothing', 'Fairphone' ])
	VENDORS[v] = [ 'phone', 'Android', 'android-phone', 30, null ];

// DHCP option 60 (lower-cased): [ keywords, class, os, class weight, os weight ]
const VENDOR_CLASS_RULES = [
	[ [ '^android-dhcp', '^androiddhcp' ], 'phone', 'Android', 35, 80 ],
	[ [ '^huawei:android', '^honor:android' ], 'phone', 'Android', 40, 80 ],
	[ [ '^msft 5.0 xbox' ], 'console', 'Xbox', 75, 75 ],
	[ [ '^msft 5.0', '^msft 98' ], 'desktop', 'Windows', 30, 80 ],
	[ [ '^dhcpcd-5.' ], 'phone', 'Android', 20, 50 ],
	[ [ '^dhcpcd' ], null, 'Linux', 0, 70 ],
	[ [ '^udhcp' ], 'iot', 'Linux', 25, 50 ],
	[ [ '^ubnt' ], 'network', null, 70, 0 ],
	[ [ '^cisco', '^ciscopnp', '^aruba', '^meraki' ], 'network', null, 60, 0 ],
	[ [ '^linux' ], null, 'Linux', 0, 60 ],
	[ [ 'tizen' ], 'tv', 'Tizen', 60, 70 ],
	[ [ 'webos' ], 'tv', 'webOS', 60, 70 ],
	[ [ 'hewlett-packard', 'jetdirect', 'hp jet', 'hpjet' ], 'printer', null, 70, 0 ],
	[ [ '=ps3', '=ps4', '=ps5', 'playstation' ], 'console', null, 70, 0 ],
	[ [ '^nintendo' ], 'console', null, 70, 0 ],
	[ [ '^esp', '^espressif' ], 'iot', null, 50, 0 ]
];

// DHCP option 55 fingerprints, exact "1,3,6,..." strings: [ class, os, class weight, os weight ]
const PRL = {};
const prl = (fps, r) => { for (let f in fps) PRL[f] = r; };

prl([ '1,121,3,6,15,108,114,119,252,95,44,46', '1,121,3,6,15,119,252,95,44,46', '1,121,3,6,15,114,119,252,95,44,46' ],
	[ 'laptop', 'macOS', 30, 65 ]);
prl([ '1,121,3,6,15,108,114,119,252', '1,121,3,6,15,108,114,119,252,77', '1,121,3,6,15,119,252', '1,121,3,6,15,114,119,252' ],
	[ 'phone', 'iOS', 30, 55 ]);
prl([ '1,3,6,15,31,33,43,44,46,47,119,121,249,252', '1,15,3,6,44,46,47,31,33,121,249,43',
      '1,15,3,6,44,46,47,31,33,121,249,43,252', '1,3,6,15,31,33,43,44,46,47,119,121,249,252,108' ],
	[ 'desktop', 'Windows', 25, 65 ]);
prl([ '1,3,6,15,26,28,51,58,59', '1,3,6,15,26,28,51,58,59,43', '1,3,6,15,26,28,51,58,59,43,114',
      '1,3,6,15,26,28,51,58,59,43,114,108', '1,3,6,15,26,28,51,58,59,43,108' ],
	[ 'phone', 'Android', 30, 65 ]);
prl([ '1,28,2,3,15,6,119,12,44,47,26,121,42', '1,28,2,121,15,6,12,40,41,42,26,119,3,121,249,33,252,42' ],
	[ 'desktop', 'Linux', 15, 45 ]);
prl([ '1,3,6,12,15,28,42', '1,3,6,12,15,28,40,41,42' ], [ 'iot', 'Linux', 20, 40 ]);
prl([ '1,3,28,6', '1,3,28,6,15,44,46,47,31,33,121,43' ], [ 'iot', null, 35, 0 ]);

// mDNS service types: [ class, os, icon, class weight, os weight, brand ]
const SERVICES = {
	'_ipp._tcp': [ 'printer', null, 'printer', 85, 0, null ],
	'_ipps._tcp': [ 'printer', null, 'printer', 85, 0, null ],
	'_printer._tcp': [ 'printer', null, 'printer', 85, 0, null ],
	'_pdl-datastream._tcp': [ 'printer', null, 'printer', 85, 0, null ],
	'_scanner._tcp': [ 'printer', null, 'printer', 70, 0, null ],
	'_uscan._tcp': [ 'printer', null, 'printer', 70, 0, null ],
	'_octoprint._tcp': [ 'printer', 'Linux', 'printer', 60, 40, null ],
	'_googlecast._tcp': [ 'streaming', null, 'chromecast', 55, 0, 'google' ],
	'_androidtvremote2._tcp': [ 'tv', 'Android TV', 'tv', 65, 70, null ],
	'_amzn-wplay._tcp': [ 'streaming', 'Fire OS', 'fire-tv', 45, 40, 'amazon' ],
	'_amzn-alexa._tcp': [ 'speaker', null, 'echo', 55, 0, 'amazon' ],
	'_sonos._tcp': [ 'speaker', null, 'sonos', 85, 0, 'sonos' ],
	'_spotify-connect._tcp': [ 'speaker', null, 'speaker', 30, 0, null ],
	'_raop._tcp': [ 'speaker', null, 'speaker', 30, 0, null ],
	'_airplay._tcp': [ 'tv', null, 'tv', 25, 0, null ],
	'_viziocast._tcp': [ 'tv', null, 'tv', 80, 0, null ],
	'_sleep-proxy._udp': [ 'streaming', null, 'apple-tv', 40, 0, 'apple' ],
	'_companion-link._tcp': [ null, null, null, 0, 0, 'apple' ],
	'_apple-mobdev2._tcp': [ 'phone', 'iOS', 'iphone', 45, 50, 'apple' ],
	'_rdlink._tcp': [ 'phone', 'iOS', 'iphone', 45, 50, 'apple' ],
	'_touch-able._tcp': [ 'phone', 'iOS', 'iphone', 35, 40, 'apple' ],
	'_airport._tcp': [ 'network', null, 'ap', 85, 0, 'apple' ],
	'_hue._tcp': [ 'iot', null, 'hub', 80, 0, null ],
	'_homekit._tcp': [ 'iot', null, 'hub', 45, 0, null ],
	'_meshcop._udp': [ 'iot', null, 'hub', 35, 0, null ],
	'_matter._tcp': [ 'iot', null, 'iot', 40, 0, null ],
	'_matterc._udp': [ 'iot', null, 'iot', 45, 0, null ],
	'_esphomelib._tcp': [ 'iot', null, 'iot', 75, 0, null ],
	'_shelly._tcp': [ 'iot', null, 'plug', 75, 0, null ],
	'_wled._tcp': [ 'iot', null, 'bulb', 75, 0, null ],
	'_nanoleafapi._tcp': [ 'iot', null, 'bulb', 75, 0, null ],
	'_elg._tcp': [ 'iot', null, 'bulb', 70, 0, null ],
	'_miio._udp': [ 'iot', null, 'iot', 70, 0, null ],
	'_home-assistant._tcp': [ 'server', 'Linux', 'server', 65, 40, null ],
	'_plexmediasvr._tcp': [ 'server', null, 'server', 50, 0, null ],
	'_adisk._tcp': [ 'server', null, 'nas', 35, 0, null ],
	'_rtsp._tcp': [ 'camera', null, 'camera', 40, 0, null ],
	'_axis-video._tcp': [ 'camera', null, 'camera', 80, 0, null ],
	'_psia._tcp': [ 'camera', null, 'camera', 60, 0, null ],
	'_xbox._tcp': [ 'console', 'Xbox', 'xbox', 75, 60, 'microsoft' ],
	'_workstation._tcp': [ 'desktop', 'Linux', 'linux-pc', 25, 55, null ],
	'_smb._tcp': [ 'desktop', null, 'desktop', 25, 0, null ],
	'_afpovertcp._tcp': [ 'desktop', 'macOS', 'desktop', 20, 35, null ],
	'_rfb._tcp': [ 'desktop', null, 'desktop', 20, 0, null ],
	'_ssh._tcp': [ 'server', null, 'server', 15, 0, null ],
	'_sftp-ssh._tcp': [ 'server', null, 'server', 15, 0, null ],
	'_daap._tcp': [ 'desktop', null, 'desktop', 15, 0, null ],
	'_nvstream._tcp': [ 'desktop', null, 'desktop', 30, 0, null ]
};

// HomeKit accessory category (TXT ci=) -> [ class, icon ]
const HAP_CATEGORY = {
	'2': [ 'iot', 'hub' ], '5': [ 'iot', 'bulb' ], '7': [ 'iot', 'plug' ], '8': [ 'iot', 'plug' ],
	'9': [ 'iot', 'thermostat' ], '17': [ 'camera', 'camera' ], '18': [ 'camera', 'camera' ],
	'31': [ 'tv', 'tv' ], '33': [ 'network', 'router' ], '34': [ 'speaker', 'speaker' ],
	'35': [ 'streaming', 'streaming' ], '36': [ 'streaming', 'streaming' ]
};

// Google Cast "md=" (model description): [ keywords, class, os, icon, brand ]
const CAST_MODELS = [
	[ [ 'chromecast', 'google tv streamer' ], 'streaming', 'Android TV', 'chromecast', 'google' ],
	[ [ 'nest hub', 'home hub', 'google home', 'nest mini', 'nest audio', 'home mini', 'home max', 'nest wifi point' ], 'speaker', null, 'google-nest', 'google' ],
	[ [ 'shield' ], 'streaming', 'Android TV', 'streaming', null ],
	[ [ 'tv', 'bravia', 'vizio', 'hisense', 'tcl', 'philips', 'sharp', 'toshiba', 'mi box', 'android' ], 'tv', 'Android TV', 'tv', null ],
	[ [ 'speaker', 'sound', 'audio', 'jbl', 'bose', 'sonos', 'bang', 'marshall', 'smart clock' ], 'speaker', null, 'speaker', null ]
];

function cast_model(md) {
	const l = lcs(md), t = tokens(l);

	for (let r in CAST_MODELS)
		if (kw(l, t, r[0]))
			return slice(r, 1);

	return null;
}

// Class an icon key belongs to (for consistency checks).
export function icon_class(icon) {
	return {
		iphone: 'phone', 'android-phone': 'phone', ipad: 'tablet', 'android-tablet': 'tablet',
		macbook: 'laptop', chromebook: 'laptop', imac: 'desktop', 'mac-mini': 'desktop',
		'windows-pc': 'desktop', 'linux-pc': 'desktop', 'apple-tv': 'streaming', chromecast: 'streaming',
		'fire-tv': 'streaming', roku: 'streaming', homepod: 'speaker', echo: 'speaker',
		'google-nest': 'speaker', sonos: 'speaker', playstation: 'console', xbox: 'console',
		'nintendo-switch': 'console', 'steam-deck': 'console', nas: 'server', 'raspberry-pi': 'server',
		unifi: 'network', router: 'network', switch: 'network', ap: 'network', plug: 'iot', bulb: 'iot',
		thermostat: 'iot', hub: 'iot', 'apple-watch': 'watch', generic: 'unknown'
	}[icon] ?? icon;
};

// Icon for a class, refined by OS/brand/model.
export function icon_for(cls, os, brand, model) {
	switch (cls) {
	case 'phone': return (os == 'iOS') ? 'iphone' : (os == 'Android') ? 'android-phone' : 'phone';
	case 'tablet': return (os == 'iPadOS') ? 'ipad' : (os == 'Android') ? 'android-tablet' : 'tablet';
	case 'laptop': return (os == 'macOS') ? 'macbook' : (os == 'ChromeOS') ? 'chromebook' : 'laptop';
	case 'desktop':
		if (os == 'macOS') return (index(lcs(model), 'mini') >= 0) ? 'mac-mini' : 'imac';
		if (os == 'Windows') return 'windows-pc';
		if (os == 'Linux') return 'linux-pc';
		return 'desktop';
	case 'streaming':
		if (brand == 'apple' || os == 'tvOS') return 'apple-tv';
		if (brand == 'roku') return 'roku';
		if (brand == 'amazon') return 'fire-tv';
		if (brand == 'google') return 'chromecast';
		return 'streaming';
	case 'speaker':
		if (brand == 'apple') return 'homepod';
		if (brand == 'amazon') return 'echo';
		if (brand == 'google') return 'google-nest';
		if (brand == 'sonos') return 'sonos';
		return 'speaker';
	case 'console':
		if (brand == 'sony') return 'playstation';
		if (brand == 'microsoft') return 'xbox';
		if (brand == 'nintendo') return 'nintendo-switch';
		if (brand == 'valve') return 'steam-deck';
		return 'console';
	case 'server':
		return (brand == 'raspberrypi') ? 'raspberry-pi' : 'server';
	case 'network':
		return (brand == 'ubiquiti') ? 'unifi' : 'network';
	case 'watch':
		return (brand == 'apple') ? 'apple-watch' : 'watch';
	case 'unknown':
		return 'generic';
	}

	return valid_icon(cls) ? cls : 'generic';
};

/* ------------------------------------------------------------ engine */

function vote(v, attr, value, weight, src) {
	if (value == null || weight <= 0)
		return;

	const e = v[attr][value] ??= { w: 0, src: [] };

	if (index(e.src, src) < 0) {
		// agreeing independent sources reinforce each other a little
		e.w = (e.w > 0) ? min(100, max(e.w, weight) + 5) : weight;
		push(e.src, src);
	}
	else if (weight > e.w) {
		e.w = weight;
	}
};

function vote4(v, cls, os, icon, brand, w, wos, src) {
	vote(v, 'class', cls, w, src);
	vote(v, 'os', os, wos ?? w, src);

	// remember which class each source implied an OS with
	if (os && cls)
		(v.oscls[os] ??= {})[src] = cls;

	vote(v, 'icon', icon, w, src);
	vote(v, 'brand', brand, max(w, 50), src);
}

function best(v, attr) {
	let k = null, e = null;

	for (let key, val in v[attr]) {
		if (!e || val.w > e.w) {
			k = key;
			e = val;
		}
	}

	return k ? [ k, e ] : null;
}

function apply_host(v, name, src) {
	if (!name)
		return;

	const l = lc(name);
	const sp = host_special(l);

	if (sp) {
		vote4(v, sp[0], sp[1], sp[2], null, sp[3], null, src);
		return;
	}

	const t = tokens(l);

	for (let r in HOST_RULES) {
		if (kw(l, t, r[0])) {
			vote4(v, r[1], r[2], r[3], r[5], r[4], null, src);
			break;
		}
	}
}

function android_brand(v, name, weight, src) {
	const l = lcs(name), t = tokens(l);

	for (let b, words in ANDROID_BRANDS) {
		if (kw(l, t, words)) {
			vote(v, 'brand', b, weight, src);
			break;
		}
	}
}

// Model names hidden in hostnames: "Galaxy-S23-Ultra" -> "Galaxy S23 Ultra".
function host_model(name) {
	const t = split(name ?? '', /[-_ ]+/);

	for (let i = 0; i < length(t); i++) {
		const w = lc(t[i]);

		if ((w == 'galaxy' || w == 'pixel') && i + 1 < length(t) && match(t[i + 1], /^[A-Za-z]?[0-9]/)) {
			let m = ((w == 'galaxy') ? 'Galaxy ' : 'Pixel ') + uc(substr(t[i + 1], 0, 1)) + substr(t[i + 1], 1);
			const x = lc(t[i + 2] ?? '');

			if (index([ 'pro', 'ultra', 'plus', 'fe', 'xl', 'a' ], x) >= 0)
				m += ' ' + ((x == 'fe' || x == 'xl') ? uc(x) : uc(substr(x, 0, 1)) + substr(x, 1));

			return m;
		}

		if (w == 'macbook' && (lc(t[i + 1] ?? '') == 'air' || lc(t[i + 1] ?? '') == 'pro'))
			return 'MacBook ' + ((lc(t[i + 1]) == 'air') ? 'Air' : 'Pro');
	}

	return null;
}

// rec: the collector's record for one MAC:
//   { mac, ip, first, last, gateway,
//     oui: { vendor, source }, dhcp: {...}, mdns: { host, services, hinfo },
//     rdns: { fqdn }, nb: { host, group } }
export function identify(rec) {
	const v = { class: {}, os: {}, icon: {}, model: {}, brand: {}, oscls: {} };
	const ev = {};
	const vendor = rec.oui?.vendor;
	const private_mac = rec.oui?.source == 'private' || is_private_mac(rec.mac);
	const dhcp = rec.dhcp ?? {};
	const md = rec.mdns ?? {};
	const svc = md.services ?? {};

	/* ---- names */
	const mdns_friendly = () => {
		for (let t in [ '_googlecast._tcp', '_device-info._tcp', '_airplay._tcp', '_raop._tcp', '_companion-link._tcp', '_sonos._tcp' ]) {
			const s = svc[t];

			if (!s)
				continue;

			if (s.txt?.fn && !junk_name(s.txt.fn))
				return s.txt.fn;

			let inst = s.instance;

			// RAOP instances are "<MAC>@<name>"
			if (t == '_raop._tcp' && inst && index(inst, '@') == 12)
				inst = substr(inst, 13);

			if (inst && !junk_name(inst))
				return inst;
		}

		return null;
	};

	const ok = (n) => junk_name(n) ? null : n;
	const dhcp_name = ok(dhcp.hostname) ?? ok(first_label(dhcp.fqdn));
	const mdns_name = ok(md.host) ?? mdns_friendly();
	const rdns_name = ok(first_label(rec.rdns?.fqdn));
	const nb_name = ok(rec.nb?.host);
	let name = null, name_source = null;

	for (let c in [ [ dhcp_name, 'dhcp' ], [ mdns_name, 'mdns' ], [ rdns_name, 'rdns' ], [ nb_name, 'netbios' ] ]) {
		if (c[0]) {
			name = c[0];
			name_source = c[1];
			break;
		}
	}

	if (name_source)
		ev[name_source] = true;

	/* ---- gateway */
	if (rec.gateway)
		vote4(v, 'network', null, 'router', null, 95, 0, 'gateway');

	/* ---- OUI vendor */
	if (vendor) {
		const r = VENDORS[vendor];

		if (r)
			vote4(v, r[0], r[1], r[2], r[4], r[3], null, 'oui');

		ev.oui = true;
	}

	/* ---- hostnames from every source */
	const names = [ [ ok(dhcp.hostname), 'dhcp' ], [ ok(first_label(dhcp.fqdn)), 'dhcp' ],
		[ mdns_name, 'mdns' ], [ rdns_name, 'rdns' ], [ nb_name, 'netbios' ] ];

	for (let n in names) {
		apply_host(v, n[0], n[1]);

		const hm = host_model(n[0]);

		if (hm)
			vote(v, 'model', hm, 50, n[1]);
	}

	/* ---- DHCP vendor class and fingerprint */
	if (dhcp.vendor_class) {
		const l = lc(dhcp.vendor_class), t = tokens(l);

		for (let r in VENDOR_CLASS_RULES) {
			if (kw(l, t, r[0])) {
				vote(v, 'class', r[1], r[3], 'dhcp');
				vote(v, 'os', r[2], r[4], 'dhcp');
				ev.dhcp = true;
				break;
			}
		}

		// dhcpcd: "dhcpcd-9.4.1:Linux-6.1.21-v8+:aarch64:Raspberry Pi 4 Model B Rev 1.4"
		const p = split(dhcp.vendor_class, ':');

		if (starts(l, 'dhcpcd') && length(p) >= 4 && starts(lc(p[1]), 'linux')) {
			const hw = trim(join(':', slice(p, 3)));
			const i = index(hw, ' Rev ');

			vote(v, 'model', (i > 0) ? substr(hw, 0, i) : hw, 60, 'dhcp');

			if (index(hw, 'Raspberry Pi') >= 0)
				vote4(v, 'server', 'Linux', 'raspberry-pi', 'raspberrypi', 70, null, 'dhcp');
		}
	}

	if (length(dhcp.prl)) {
		const r = PRL[join(',', dhcp.prl)];

		if (r) {
			vote(v, 'class', r[0], r[2], 'dhcp');
			vote(v, 'os', r[1], r[3], 'dhcp');
			ev.dhcp = true;
		}
	}

	for (let u in dhcp.user_class ?? []) {
		// Windows' default DHCP user class for network boot.
		if (lc(u ?? '') == 'default routing and remote access class')
			vote(v, 'os', 'Windows', 30, 'dhcp');
	}

	/* ---- mDNS services and TXT records */
	for (let t, s in svc) {
		const r = SERVICES[t];

		ev.mdns = true;

		if (r) {
			vote(v, 'class', r[0], r[3], 'mdns');
			vote(v, 'os', r[1], r[4], 'mdns');
			vote(v, 'icon', r[2], r[3], 'mdns');
			vote(v, 'brand', r[5], 50, 'mdns');
		}

		const txt = s.txt ?? {};
		const am = apple_model(txt.model) ?? apple_model(txt.am) ?? apple_model(txt.rpmd);

		if (am) {
			vote4(v, am.class, am.os, am.icon, 'apple', 92, null, 'mdns');
			vote(v, 'model', am.model, 95, 'mdns');
			continue;
		}

		if (t == '_device-info._tcp' && index([ 'MacSamba', 'Xserve', 'RackMac' ], replace(txt.model ?? '', /[0-9,]+$/, '')) >= 0)
			vote4(v, 'server', 'Linux', null, null, 50, null, 'mdns');

		if (t == '_googlecast._tcp' && txt.md) {
			const cm = cast_model(txt.md);

			vote(v, 'model', txt.md, 85, 'mdns');

			if (cm)
				vote4(v, cm[0], cm[1], cm[2], cm[3], 85, 70, 'mdns');
		}

		if (t == '_ipp._tcp' || t == '_ipps._tcp' || t == '_printer._tcp' || t == '_pdl-datastream._tcp') {
			let pm = txt.ty ?? ((txt.usb_mfg && txt.usb_mdl) ? txt.usb_mfg + ' ' + txt.usb_mdl : txt.product);

			if (pm && starts(pm, '(') && ends(pm, ')'))
				pm = substr(pm, 1, -1);

			if (pm)
				vote(v, 'model', pm, 85, 'mdns');
		}

		if ((t == '_hap._tcp' || t == '_hap._udp') && !svc['_home-assistant._tcp']) {
			const cat = HAP_CATEGORY[txt.ci ?? ''];

			vote(v, 'class', cat ? cat[0] : 'iot', 70, 'mdns');
			vote(v, 'icon', cat ? cat[1] : 'iot', 70, 'mdns');

			if (txt.md)
				vote(v, 'model', txt.md, 70, 'mdns');
		}

		if (t == '_airplay._tcp' && txt.model)
			vote(v, 'model', txt.model, 60, 'mdns');

		if ((t == '_sonos._tcp' || t == '_spotify-connect._tcp') && txt.mn)
			vote(v, 'model', txt.mn, 60, 'mdns');
	}

	if (md.host)
		ev.mdns = true;

	if (md.hinfo?.[1]) {
		const os = lc(md.hinfo[1]);

		if (index(os, 'linux') >= 0) vote(v, 'os', 'Linux', 50, 'mdns');
		else if (index(os, 'windows') >= 0) vote(v, 'os', 'Windows', 50, 'mdns');
	}

	/* ---- NetBIOS: Windows (or Samba) */
	if (rec.nb?.host) {
		vote(v, 'os', 'Windows', 35, 'netbios');
		vote(v, 'class', 'desktop', 20, 'netbios');
		ev.netbios = true;
	}

	if (rec.rdns?.fqdn)
		ev.rdns = true;

	/* ---- decide */
	const c = best(v, 'class');
	let cls = c ? c[0] : 'unknown';

	// an OS that only came along with a class that lost does not count
	for (let k, by in v.oscls) {
		const srcs = v.os[k]?.src ?? [];

		if (c && length(srcs) && length(filter(srcs, (s) => by[s] == null || by[s] == cls)) == 0)
			delete v.os[k];
	}

	const o = best(v, 'os');
	let os = o ? o[0] : null;
	if (os == 'Android' || os == 'Wear OS' || os == 'Android TV') {
		android_brand(v, dhcp.vendor_class, 75, 'dhcp');

		for (let n in names)
			android_brand(v, n[0], 55, n[1]);
	}

	const b = best(v, 'brand');
	let brand = b ? b[0] : null;

	// An Apple-specific OS can be identified by DHCP even with no OUI or name.
	if (!brand && index([ 'macOS', 'iOS', 'iPadOS', 'watchOS', 'tvOS', 'audioOS', 'visionOS' ], os) >= 0)
		brand = 'apple';
	const mo = best(v, 'model');
	const model = mo ? mo[0] : null;

	// OS from class and brand when nothing said it outright
	if (!os && brand == 'apple') {
		os = { phone: 'iOS', tablet: 'iPadOS', laptop: 'macOS', desktop: 'macOS', streaming: 'tvOS',
		       speaker: 'audioOS', watch: 'watchOS' }[cls];
	}
	else if (!os && (brand == 'google' || brand == 'samsung') && (cls == 'phone' || cls == 'tablet')) {
		os = 'Android';
	}

	if (os == 'iPadOS' && cls == 'phone')
		cls = 'tablet';

	// the icon has to agree with the class; otherwise derive it
	const ib = best(v, 'icon');
	const icon = (ib && icon_class(ib[0]) == cls) ? ib[0] : icon_for(cls, os, brand, model);

	let conf = c ? c[1].w : 0;

	if (c && length(c[1].src) > 1)
		conf = min(100, conf + 5);

	if (!c)
		conf = o ? int(o[1].w / 3) : (name ? 10 : 0);

	return {
		name: name,
		name_source: name_source,
		fqdn: rec.rdns?.fqdn ?? dhcp.fqdn ?? (md.host ? md.host + '.local' : null),
		vendor: (private_mac ? brand_name(brand) : vendor) ?? null,
		vendor_source: private_mac ? (brand ? 'fingerprint' : 'private') : (rec.oui?.source ?? null),
		private_mac: private_mac,
		brand: brand,
		class: cls,
		os: os ?? null,
		model: model,
		icon: icon,
		confidence: conf,
		services: sort(keys(svc)),
		evidence: sort(keys(ev))
	};
};
