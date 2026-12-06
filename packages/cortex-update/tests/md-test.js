// The web UI's changelog renderer (cortex/update.js): Markdown subset and
// escaping. Runs under gjs or node: md-test.js path/to/update.js
//
// The module is loaded the way LuCI loads it (its body as a function of
// its requires) with stubs; render() gets a fake element factory that
// records the tree, so the test sees exactly what would reach the DOM.
/* global imports, ARGV, process, require, print */
'use strict';

let src, argv, out;

if (typeof process != 'undefined' && process.versions?.node) {
	argv = process.argv.slice(2);
	src = require('fs').readFileSync(argv[0], 'utf8');
	out = (s) => console.log(s);
}
else {
	argv = ARGV;
	const [ , bytes ] = imports.gi.GLib.file_get_contents(argv[0]);
	src = new TextDecoder().decode(bytes);
	out = (s) => print(s);
}

const stub = {
	baseclass: { extend: (o) => o },
	dom: {}, ui: {},
	rpc: { declare: () => () => Promise.resolve(null) },
	L: { env: {}, resolveDefault: (p) => p }
};
const mod = new Function('window', 'document', 'L', 'baseclass', 'dom', 'ui', 'rpc', '_', 'E', src)(
	{}, {}, stub.L, stub.baseclass, stub.dom, stub.ui, stub.rpc, (s) => s, () => { throw new Error('E() used'); });

let pass = 0, fail = 0;
const ok = (c, what) => { if (c) pass++; else { fail++; out(`FAIL ${what}`); } };

/* fake E(): every child must be a string (-> text node) or an element */
function El(tag, attrs, children) {
	ok(Array.isArray(children), `${tag}: children are an array (strings become text nodes, never innerHTML)`);
	for (const k of Object.keys(attrs || {}))
		ok(/^(href|target|rel)$/.test(k), `${tag}: only href/target/rel attributes, got ${k}`);
	return { tag, attrs: attrs || {}, children };
}

function text(n) {
	return typeof n == 'string' ? n : n.children.map(text).join('');
}

function walk(n, fn) {
	if (typeof n == 'string') return;
	fn(n);
	n.children.forEach((c) => walk(c, fn));
}

function html(md) {
	return mod.render(mod.parse(md), El);
}

/* structure */
let t = html("## What's new in v2026.12.3\n\n- cortex: fix `uci` apply\n- **bold** item\n  continued\n\nA paragraph\nover two lines.\n\n```\ncode <b>\n```\n1. one\n2. two");
ok(t.map((n) => n.tag).join(',') == 'h5,ul,p,pre,ol', `blocks: ${t.map((n) => n.tag)}`);
ok(t[1].children.length == 2 && t[1].children[0].children[1].tag == 'code', 'bullet with inline code');
ok(text(t[1].children[1]) == 'bold item continued', `continuation line: ${text(t[1].children[1])}`);
ok(text(t[2]) == 'A paragraph over two lines.', 'paragraph joined');
ok(t[3].children[0] == 'code <b>', 'fenced code kept as text');
ok(t[4].children.length == 2, 'ordered list');

/* escaping: markup stays text */
t = html('- <img src=x onerror=alert(1)> & <script>alert(1)</script>\n\n<b>hi</b>');
ok(text(t[0]) == '<img src=x onerror=alert(1)> & <script>alert(1)</script>', 'HTML in a bullet is text');
ok(t[1].tag == 'p' && t[1].children[0] == '<b>hi</b>', 'HTML in a paragraph is text');
let tags = [];
t.forEach((n) => walk(n, (e) => tags.push(e.tag)));
ok(tags.every((x) => /^(h5|h6|p|ul|ol|li|pre|code|strong|a)$/.test(x)), `only safe tags: ${tags}`);

/* backslash escapes from ci/build.sh's changelog come back as the characters */
t = html('- cortex: \\<b\\> in a subject');
ok(text(t[0]) == 'cortex: <b> in a subject', `unescape: ${text(t[0])}`);

/* links: https only */
t = html('[ok](https://github.com/o/r/pull/1) [js](javascript:alert(1)) [http](http://example.com/) [data](data:text/html,x) [q](https://x.com/"onmouseover=alert(1))');
const links = [];
t.forEach((n) => walk(n, (e) => { if (e.tag == 'a') links.push(e.attrs.href); }));
ok(links.length == 1 && links[0] == 'https://github.com/o/r/pull/1', `only the https link is a link: ${links}`);
ok(text(t[0]).indexOf('http://example.com') < 0 && text(t[0]).indexOf('data:') < 0, 'a refused link keeps its label, not the URL');
t = html('[js](javascript:void0)');
ok(t[0].children.length == 1 && t[0].children[0] == 'js', `javascript: link -> its label as text: ${JSON.stringify(t[0].children)}`);
t.forEach((n) => walk(n, (e) => { if (e.tag == 'a') ok(e.attrs.rel == 'noopener noreferrer' && e.attrs.target == '_blank', 'link rel/target'); }));

/* whatsNew: only the changelog section of a release body */
const body = "## What's new in v2026.12.3\n\n- a\n- b\n\n## Install in one line\n\ncurl …";
ok(mod.whatsNew(body) == '- a\n- b', `whatsNew: ${JSON.stringify(mod.whatsNew(body))}`);
ok(mod.whatsNew('no sections') == 'no sections', 'whatsNew without the section: everything');
ok(mod.whatsNew(null) == '', 'whatsNew null');

/* the real v2026.12.2 body shape (install text, no changelog) renders */
t = html('OpenWrt for the Nokia G-2425G.\n\n## Install in one line\n\n```\ncd /tmp && curl -kfsSLo i.sh https://github.com/x/install.sh && sh i.sh\n```\n\n| File | What |\n|---|---|\n| install.sh | installer |');
ok(t.length >= 4 && t[2].tag == 'pre', 'install-style body renders');

out(`md-test: ${pass} passed, ${fail} failed`);
if (fail) {
	if (typeof process != 'undefined' && process.exit) process.exit(1);
	else imports.system.exit(1);
}
