// rpcd ucode plugin: object "cortex.brand", the custom logo shown by
// luci-theme-cortex (header, login page).
//
//   logo        -> { file, type, size, mtime } | { file: null }
//   logo_set    { type: "svg" | "png", data: base64 } -> { file } | { error }
//   logo_remove -> { removed }
//
// The logo lives in /www/luci-static/cortex-custom/ (kept over sysupgrade by
// /lib/upgrade/keep.d/luci-app-cortex). It is served from the web root, so
// an SVG must not be able to run anything when opened directly: files with
// scripts, event handlers, foreignObject, embedded documents, entities or
// any reference that is not a local "#fragment" are refused, not cleaned.
// Licensed to the public under the Apache License 2.0.
'use strict';

import { writefile, rename, unlink, mkdir, chmod, stat } from 'fs';

const DIR = '/www/luci-static/cortex-custom';
const MAX = 65536;

function current() {
	for (let t in [ 'svg', 'png' ]) {
		const st = stat(`${DIR}/logo.${t}`);

		if (st?.type == 'file')
			return { file: `logo.${t}`, type: t, size: st.size, mtime: st.mtime };
	}

	return { file: null };
}

/*
 * The text an XML parser sees: comments dropped, CDATA sections unwrapped.
 * A comment or CDATA marker can split "@import" or "url(" inside <style>
 * so that the substring checks miss it. Null for files with too many.
 */
function visible(l) {
	let out = '', rest = l;

	for (let n = 0; n < 512; n++) {
		const c = index(rest, '<!--'), d = index(rest, '<![cdata[');

		if (c < 0 && d < 0)
			return out + rest;

		if (d < 0 || (c >= 0 && c < d)) {
			out += substr(rest, 0, c);
			rest = substr(rest, c + 4);

			const e = index(rest, '-->');

			if (e < 0)
				return out + rest;	/* unterminated: keep it checked */

			rest = substr(rest, e + 3);
		}
		else {
			out += substr(rest, 0, d);
			rest = substr(rest, d + 9);

			const e = index(rest, ']]>');

			if (e < 0)
				return out + rest;

			out += substr(rest, 0, e);
			rest = substr(rest, e + 3);
		}
	}

	return null;
}

/* the checks on one form of the (lower-cased) file */
function markupProblem(l) {
	/* <s:script xmlns:s="http://www.w3.org/2000/svg"> is a script too; a
	   prefix can be bound to any namespace, so none are allowed on
	   elements (prefixed attributes such as xlink:href are checked below).
	   XML names may use non-ASCII letters (<\u00e9:script>), so any tag
	   name with a colon is refused, whatever its other bytes are. */
	if (match(l, /<\/?[^ \t\r\n>\/!?]*:/))
		return 'the SVG uses prefixed (namespaced) elements; save it as a plain SVG';

	/* CSS escapes (@\69mport, u\72l(...)) turn into @import and url( only
	   in the CSS tokenizer, past the substring checks; logos need none */
	if (index(l, '\\') >= 0)
		return 'the SVG contains a backslash (CSS escape)';

	/* &#x6a;avascript: and the like */
	if (index(l, '&#') >= 0)
		return 'the SVG uses character references';

	/* processing instructions other than the XML declaration */
	for (let m in (match(l, /<\?[a-z0-9_.:-]*/g) ?? []))
		if (m[0] != '<?xml')
			return 'the SVG has a processing instruction';

	for (let bad in [ '<script', 'foreignobject', '<!entity', '<!doctype', '<?xml-stylesheet', '<iframe', '<embed', '<object',
	                  '<audio', '<video', '<animate', '<set', '<handler', '<listener', 'javascript:', 'vbscript:', 'data:text', '@import' ])
		if (index(l, bad) >= 0)
			return `the SVG contains "${bad}"`;

	/* event handlers: onload=, onclick= ... */
	if (match(l, /[ \t\r\n"'\/]on[a-z]+[ \t\r\n]*=/))
		return 'the SVG has an event handler attribute';

	/* every href / xlink:href / src must be a local fragment */
	for (let m in (match(l, /(href|src)[ \t\r\n]*=[ \t\r\n]*("[^"]*"|'[^']*'|[^ \t\r\n>]+)/g) ?? [])) {
		const v = trim(replace(m[2], /^["']|["']$/g, ''));

		if (substr(v, 0, 1) != '#')
			return 'the SVG refers to an external resource';
	}

	/* CSS url(...) must be a local fragment as well */
	for (let m in (match(l, /url[ \t\r\n]*\([ \t\r\n]*["']?([^"')]*)/g) ?? []))
		if (substr(trim(m[1]), 0, 1) != '#')
			return 'the SVG refers to an external resource';

	return null;
}

/* null when the SVG is acceptable, else the reason */
function svgProblem(s) {
	const raw = lc(s);
	const shown = visible(raw);

	if (shown == null)
		return 'the SVG has too many comments or CDATA sections';

	if (!match(raw, /<svg[ \t\r\n>]/))
		return 'this is not an SVG image';

	/* the raw file and what a parser sees both have to pass */
	for (let l in [ raw, shown ]) {
		const why = markupProblem(l);

		if (why)
			return why;
	}

	return null;
}

const methods = {
	logo: {
		call: function() {
			return current();
		}
	},

	logo_set: {
		args: { type: 'svg', data: '' },
		call: function(req) {
			const t = req.args?.type;
			const raw = b64dec(req.args?.data ?? '');

			if (t != 'svg' && t != 'png')
				return { error: 'Use an SVG or PNG image.' };

			if (raw == null || !length(raw))
				return { error: 'The file is empty or could not be read.' };

			if (length(raw) > MAX)
				return { error: 'The file is larger than 64 KB.' };

			if (t == 'png' && substr(raw, 0, 8) != '\x89PNG\r\n\x1a\n')
				return { error: 'Not a PNG image.' };

			if (t == 'svg') {
				const why = svgProblem(raw);

				if (why)
					return { error: `Refused: ${why}.` };
			}

			mkdir(DIR, 0755);
			chmod(DIR, 0755);	/* served by the web server */

			const tmp = `${DIR}/.logo.${t}.new`;

			if (!writefile(tmp, raw) || !chmod(tmp, 0644) || !rename(tmp, `${DIR}/logo.${t}`)) {
				unlink(tmp);

				return { error: 'Could not store the file.' };
			}

			unlink(`${DIR}/logo.${t == 'svg' ? 'png' : 'svg'}`);

			return current();
		}
	},

	logo_remove: {
		call: function() {
			let n = 0;

			for (let t in [ 'svg', 'png' ])
				if (unlink(`${DIR}/logo.${t}`))
					n++;

			return { removed: n };
		}
	}
};

return { 'cortex.brand': methods };
