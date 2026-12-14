// ucorder.js FILE...: a ucode name used before its top-level declaration.
//
// ucode decides at compile time what a name means: a name not declared yet
// is compiled as a global, so a function that calls one declared further
// down fails when it runs ("access to undeclared variable", -S), even if it
// is only called after both exist. The compiler itself does not report it
// (cortex-isp 1.9: lookup() called ask_isp() declared below it).
//
// Checks top-level "function NAME", "const NAME =" and "let NAME" (first
// column only). Comments and plain strings are ignored; property names
// (.name, name:) are not uses.
'use strict';
const fs = require('fs');

function blank(s) {
	// keep the length and line breaks, so positions still give line numbers
	let out = '', i = 0;
	const n = s.length;
	const keep = (t) => t.replace(/[^\n]/g, ' ');

	while (i < n) {
		const c = s[i], d = s[i + 1];
		if (c == '/' && d == '/') { const j = s.indexOf('\n', i); const e = j < 0 ? n : j; out += keep(s.slice(i, e)); i = e; }
		else if (c == '/' && d == '*') { const j = s.indexOf('*/', i + 2); const e = j < 0 ? n : j + 2; out += keep(s.slice(i, e)); i = e; }
		else if (c == '"' || c == "'") {
			let j = i + 1;
			while (j < n && s[j] != c && s[j] != '\n') j += s[j] == '\\' ? 2 : 1;
			out += c + keep(s.slice(i + 1, j)) + (j < n ? s[j] : ''); i = j + 1;
		}
		else if (c == '`') {
			// template text is blanked, ${...} code is kept
			let j = i + 1; out += '`';
			while (j < n && s[j] != '`') {
				if (s[j] == '\\') { out += '  '; j += 2; continue; }
				if (s[j] == '$' && s[j + 1] == '{') {
					let depth = 1, k = j + 2;
					while (k < n && depth) { if (s[k] == '{') depth++; else if (s[k] == '}') depth--; k++; }
					out += s.slice(j, k); j = k; continue;
				}
				out += s[j] == '\n' ? '\n' : ' '; j++;
			}
			out += '`'; i = j + 1;
		}
		else { out += c; i++; }
	}
	return out;
}

const BUILTIN = new Set(('print printf sprintf length index rindex push pop shift unshift splice slice sort reverse join split ' +
	'substr trim ltrim rtrim lc uc chr ord hex int type keys values exists delete filter map match replace exit die ' +
	'require include render call signal sleep time localtime gmtime timelocal timegm clock min max abs uniq iptoarr ' +
	'arrtoip wildcard regexp b64enc b64dec hexenc hexdec hexdec json loadstring loadfile sourcepath assert warn ' +
	'getenv system trace proto gc printf').split(/\s+/));

let bad = 0;
for (const f of process.argv.slice(2)) {
	const src = blank(fs.readFileSync(f, 'utf8').replace(/\r/g, '').replace(/^#![^\n]*/, ''));
	const lineOf = (pos) => src.slice(0, pos).split('\n').length;
	const decl = new Map();
	const re = /^(?:export\s+)?(?:function\s+([A-Za-z_]\w*)|(?:const|let)\s+([A-Za-z_]\w*))/gm;
	let m;

	while ((m = re.exec(src))) {
		const name = m[1] ?? m[2];
		if (!decl.has(name)) decl.set(name, m.index + m[0].length - name.length);
	}
	// also "const A = 1, B = 2" on one top-level line
	for (const line of src.matchAll(/^(?:export\s+)?(?:const|let)\s+[^\n]*/gm))
		for (const x of line[0].matchAll(/,\s*([A-Za-z_]\w*)\s*=/g))
			if (!decl.has(x[1])) decl.set(x[1], line.index + x.index + x[0].indexOf(x[1]));

	// blocks: [open, close] of every { }, to find what encloses a use
	const blocks = [], stack = [];
	for (let i = 0; i < src.length; i++) {
		if (src[i] == '{') stack.push(i);
		else if (src[i] == '}' && stack.length) blocks.push([stack.pop(), i]);
	}
	const esc = (s) => s.replace(/[$]/g, '\\$');

	// the name is local where it is used: a parameter of an enclosing
	// function (or arrow on the same line), or let/const/for earlier in an
	// enclosing block
	function local(name, pos) {
		const N = esc(name);
		const param = new RegExp(`\\(([^()]*[,\\s(])?${N}\\s*(,[^()]*)?\\)\\s*(=>\\s*)?$`);
		const decl = new RegExp(`(\\b(let|const)\\s+([\\w\\s,]*?,\\s*)?${N}\\b)|(\\b(let|const)\\s+[^;\\n]*,\\s*${N}\\s*=)|(\\bfor\\s*\\(\\s*(let|const)\\s+(\\w+\\s*,\\s*)?${N}\\b)`);
		const lineStart = src.lastIndexOf('\n', pos) + 1;
		const line = src.slice(lineStart, pos);

		if (new RegExp(`(\\(\\s*|,\\s*)${N}\\s*[,)][^\\n]*=>|(^|[^\\w$.])${N}\\s*=>`).test(line)) return true;
		// the use is the parameter itself: function f(a, NAME, b) / (NAME) =>
		if (/\bfunction\b[^{]*\([^)]*$/.test(line)) return true;
		if (new RegExp(`^\\s*[,\\w\\s]*\\)\\s*=>`).test(src.slice(pos + name.length, pos + name.length + 200)) && /\([\w\s,]*$/.test(line)) return true;
		for (const [o, c] of blocks) {
			if (!(o < pos && pos < c)) continue;
			const head = src.slice(Math.max(0, o - 400), o).replace(/\s+$/, '');
			if (param.test(head)) return true;
			if (decl.test(src.slice(o, pos + name.length))) return true;
		}
		return false;
	}

	for (const [name, at] of decl) {
		// a ucode built-in of the same name: earlier uses mean the built-in
		if (BUILTIN.has(name)) continue;
		const use = new RegExp(`(?<![\\w.$])${esc(name)}(?![\\w$])(?!\\s*:(?!:))`, 'g');
		let u;
		while ((u = use.exec(src)) && u.index < at) {
			if (local(name, u.index)) continue;
			console.log(`== ${f}:${lineOf(u.index)}: "${name}" is used before its declaration on line ${lineOf(at)}`);
			bad = 1;
			break;
		}
	}
}
process.exit(bad);
