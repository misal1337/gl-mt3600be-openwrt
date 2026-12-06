// copy of a ucode file with its imports replaced by plain declarations, so
// the compiler checks the rest without the router's modules
const fs = require('fs');
let s = fs.readFileSync(process.argv[2], 'utf8');
s = s.replace(/\bimport\s*\{([^}]*)\}\s*from\s*(['"])[^'"]+\2\s*;?/g, (m, names) =>
	'let ' + names.split(',').map((n) => n.trim().split(/\s+as\s+/).pop()).filter(Boolean).join(', ') + ';' + '\n'.repeat((m.match(/\n/g) || []).length));
s = s.replace(/\bimport\s*\*\s*as\s+(\w+)\s+from\s*(['"])[^'"]+\2\s*;?/g, 'let $1;');
s = s.replace(/\bimport\s+(\w+)\s+from\s*(['"])[^'"]+\2\s*;?/g, 'let $1;');
s = s.replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, '');
s = s.replace(/^\s*export\s+default\s+/m, 'return ');
s = s.replace(/^(\s*)export\s+(function|const|let)\b/gm, '$1$2');
fs.writeFileSync(process.argv[3], s);
