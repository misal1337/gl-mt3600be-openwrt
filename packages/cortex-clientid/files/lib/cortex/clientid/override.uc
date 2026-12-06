// Persist the picked image metadata with its ID so listing clients and
// rendering the fallback glyph still work on a cold or offline router.
'use strict';

import { valid_icon } from 'cortex.clientid.classify';
import { clean } from 'cortex.clientid.wire';

export function read_override(section) {
	const id = section?.dev_id;
	const glyph = valid_icon(section?.glyph) ? section.glyph : null;

	if (type(id) == 'string' && match(id, /^[1-9][0-9]{0,6}$/))
		return { dev_id: +id, name: clean(section.name, 96), vendor: clean(section.vendor, 64), glyph: glyph };

	return glyph ? { dev_id: null, name: null, vendor: null, glyph: glyph } : null;
};

export function apply_override(entry, override) {
	if (!override)
		return entry;

	return {
		...entry,
		icon: override.glyph ?? entry.icon,
		dev_id: override.dev_id,
		dev_name: override.name,
		dev_vendor_id: null,
		dev_vendor: override.vendor,
		dev_match: 'override',
		override: override
	};
};
