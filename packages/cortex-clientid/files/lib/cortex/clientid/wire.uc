// Byte helpers shared by the packet parsers. All readers return null when
// the requested bytes lie outside the buffer, so callers can bail out early.
'use strict';

export function u8(s, o) {
	return ord(s, o);
};

export function u16(s, o) {
	const a = ord(s, o), b = ord(s, o + 1);

	return (a == null || b == null) ? null : (a << 8) | b;
};

export function u32(s, o) {
	const a = u16(s, o), b = u16(s, o + 2);

	return (a == null || b == null) ? null : a * 65536 + b;
};

export function ip4(s, o) {
	if (o < 0 || length(s) < o + 4)
		return null;

	return sprintf('%d.%d.%d.%d', ord(s, o), ord(s, o + 1), ord(s, o + 2), ord(s, o + 3));
};

export function mac(s, o) {
	if (o < 0 || length(s) < o + 6)
		return null;

	return sprintf('%02X:%02X:%02X:%02X:%02X:%02X',
		ord(s, o), ord(s, o + 1), ord(s, o + 2), ord(s, o + 3), ord(s, o + 4), ord(s, o + 5));
};

export function be16(n) {
	return chr((n >> 8) & 255, n & 255);
};

export function ip4bytes(addr) {
	const p = match(addr ?? '', /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

	return p ? chr(+p[1], +p[2], +p[3], +p[4]) : null;
};

export function ip4num(addr) {
	const p = match(addr ?? '', /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);

	return p ? ((+p[1]) * 16777216 + (+p[2]) * 65536 + (+p[3]) * 256 + (+p[4])) : null;
};

export function num2ip4(n) {
	return sprintf('%d.%d.%d.%d', (n / 16777216) & 255, (n / 65536) & 255, (n / 256) & 255, n & 255);
};

// Normalise "aa-bb-cc-dd-ee-ff", "aabb.ccdd.eeff", "AABBCCDDEEFF" etc. to
// "AA:BB:CC:DD:EE:FF"; null when it is not a MAC address.
export function normmac(m) {
	if (type(m) != 'string')
		return null;

	// fast path: already "aa:bb:cc:dd:ee:ff" (what the kernel hands out)
	if (length(m) == 17 && match(m, /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/))
		return uc(m);

	const h = uc(replace(m, /[^0-9A-Fa-f]/g, ''));

	if (length(h) != 12 || length(replace(m, /[0-9A-Fa-f:. -]/g, '')))
		return null;

	return sprintf('%s:%s:%s:%s:%s:%s', substr(h, 0, 2), substr(h, 2, 2), substr(h, 4, 2),
		substr(h, 6, 2), substr(h, 8, 2), substr(h, 10, 2));
};

// Locally administered bit set: a randomised ("private") address.
export function is_private_mac(m) {
	const b = int(substr(m ?? '', 0, 2), 16);

	return (b & 2) == 2;
};

// Keep a human readable string: drop control bytes, collapse blanks, cap
// the length (in bytes, without cutting a UTF-8 sequence in half).
export function clean(s, max) {
	if (s == null)
		return null;

	// NUL first (regexes stop at it), then the other control bytes
	let out = join(' ', split('' + s, chr(0)));

	out = trim(replace(replace(out, /[\x01-\x1f\x7f]/g, ' '), /  +/g, ' '));
	max ??= 64;

	if (length(out) > max) {
		let n = max;

		while (n > 0 && (ord(out, n) & 0xc0) == 0x80)
			n--;

		out = rtrim(substr(out, 0, n));
	}

	return length(out) ? out : null;
};
