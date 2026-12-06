// Syntax check for LuCI JavaScript modules, run with gjs (no node on the
// build host): LuCI compiles each module as the body of a Function, so
// every file named on the command line is compiled the same way.
//   gjs -m parse.js FILE...
// Exits 1 if any file fails to compile.
import GLib from 'gi://GLib';
import System from 'system';

const decoder = new TextDecoder();
let failed = 0;

for (const path of ARGV) {
	const [ ok, bytes ] = GLib.file_get_contents(path);

	try {
		if (!ok) throw new Error('unreadable');
		new Function(decoder.decode(bytes));
		print(`ok   ${path}`);
	}
	catch (e) {
		failed++;
		print(`FAIL ${path}: ${e}`);
	}
}

System.exit(failed ? 1 : 0);
