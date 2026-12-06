// Offline OUI vendor lookup.
//
// Flash holds a gzip'd pack built from the IEEE registries (see
// tools/update-oui.py): sections "#6", "#7", "#9" for MA-L, MA-M and
// MA-S/IAB prefixes, each line "<hex delta to previous prefix>\t<vendor>".
// unpack() expands it once per boot into three sorted fixed-key files in
// /tmp; lookup() binary-searches them on disk, so no table is ever held
// in memory.
'use strict';

import * as fs from 'fs';
import { is_private_mac } from 'cortex.clientid.wire';

export const PACK = '/usr/share/cortex-clientid/oui.gz';
const LENS = [ 9, 7, 6 ];

function section_path(dir, l) {
	return sprintf('%s/oui%d.tsv', dir, l);
}

export function ready(dir) {
	for (let l in LENS)
		if (!fs.access(section_path(dir, l)))
			return false;

	return true;
};

// Expand a pack stream into dir. `src` is a file path; gzip'd unless it
// ends in ".txt" (the tests feed plain packs).
export function unpack(src, dir) {
	const gz = !match(src, /\.txt$/);
	const inp = gz ? fs.popen(sprintf("gzip -dc '%s'", replace(src, "'", '')), 'r') : fs.open(src, 'r');

	if (!inp)
		return false;

	let out = null, len = 0, cur = 0, lines = 0, fmt = null;
	const done = [];

	for (let line = inp.read('line'); length(line); line = inp.read('line')) {
		line = rtrim(line, '\n');

		if (substr(line, 0, 1) == '#') {
			const m = match(line, /^#(\d+)$/);

			if (!m)
				continue;

			if (out) {
				out.close();
				push(done, len);
			}

			len = +m[1];
			cur = 0;
			fmt = '%0' + len + 'X\t%s\n';
			out = fs.open(section_path(dir, len) + '.new', 'w');

			if (!out)
				break;

			continue;
		}

		const t = index(line, '\t');

		if (!out || t < 1)
			continue;

		cur += int(substr(line, 0, t), 16);
		out.write(sprintf(fmt, cur, substr(line, t + 1)));
		lines++;
	}

	if (out) {
		out.close();
		push(done, len);
	}

	inp.close();

	if (lines < 100)
		return false;

	for (let l in done)
		fs.rename(section_path(dir, l) + '.new', section_path(dir, l));

	return lines;
};

// Exact match of a fixed-length key in a sorted "KEY\tvalue" file.
function search(path, keylen, k) {
	const f = fs.open(path, 'r');

	if (!f)
		return null;

	let lo = 0, hi = f.seek(0, 2) ? f.tell() : 0;

	while (hi - lo > 256) {
		const mid = lo + ((hi - lo) >> 1);

		f.seek(mid, 0);

		const buf = f.read(96) ?? '';
		const nl = index(buf, '\n');
		const cand = (nl >= 0) ? substr(buf, nl + 1, keylen) : '';

		if (length(cand) < keylen) {
			hi = mid;
			continue;
		}

		if (cand <= k)
			lo = mid + nl + 1;
		else
			hi = mid;
	}

	f.seek(lo, 0);

	const chunk = f.read(hi - lo + 128) ?? '';

	f.close();

	for (let line in split(chunk, '\n'))
		if (substr(line, 0, keylen) == k && substr(line, keylen, 1) == '\t')
			return substr(line, keylen + 1);

	return null;
};

// { vendor, source } for a MAC: source "oui", "private" (locally
// administered, i.e. randomised) or null when the prefix is unknown.
export function lookup(dir, mac) {
	const hex = uc(replace(mac ?? '', /[^0-9A-Fa-f]/g, ''));

	if (length(hex) != 12)
		return { vendor: null, source: null };

	if (is_private_mac(mac))
		return { vendor: null, source: 'private' };

	for (let l in LENS) {
		const v = search(section_path(dir, l), l, substr(hex, 0, l));

		if (v)
			return { vendor: v, source: 'oui' };
	}

	return { vendor: null, source: null };
};
