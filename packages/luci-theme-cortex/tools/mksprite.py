#!/usr/bin/env python3
"""Build the SVG icon sprite: a Lucide subset (ISC licence) plus our own
device glyphs.

usage: mksprite.py <lucide-static>/icons <out.svg>

Each icon becomes <symbol id="i-NAME">, each device glyph <symbol id="d-NAME">.
Pages draw one with <svg class="cx-icon"><use href="icons.svg#i-NAME"/></svg>.
The symbols carry no stroke attributes: stroke colour, width and caps come
from CSS (`.cx-icon` in cascade.css), so the rail can draw them at 1.25 px
and buttons at 1.5 px from the same sprite.
"""
import re
import sys
from pathlib import Path

ICONS = """
gauge waypoints router monitor-smartphone ethernet-port chart-column settings
scroll-text layout-grid wifi wifi-off network globe lock shield chart-line
layers server-cog activity puzzle circle-user-round sun moon monitor x
chevron-right chevron-down chevron-left chevron-up panel-left-close
panel-left-open search info triangle-alert circle-check circle-x arrow-down
arrow-up plug ellipsis refresh-cw power log-out list-filter columns-3 zoom-in
zoom-out scan chart-no-axes-column users cable clock cpu memory-stick ban
unplug pin external-link check plus menu hard-drive phone eye eye-off
circle-dashed grid-2x2 list-checks pencil trash-2 rotate-ccw
radio-tower users-round binoculars history download upload hand
mouse-pointer-2 locate-fixed archive calendar-days
arrow-down-up file
wand-sparkles key-round map-pin split square-terminal tag sparkles zap tv
phone-call
video
gamepad-2
monitor-check list box route hard-drive-download
bell
""".split()

# Our own device glyphs, drawn on the same 24 px grid with the same stroke
# conventions as Lucide so they sit next to it. Not derived from any vendor
# artwork.
GLYPHS = {
    # this box: a low horizontal ONT/router with a status LED row
    'gateway': '<rect x="2" y="8" width="20" height="9" rx="2"/>'
               '<path d="M6 12.5h.01M9 12.5h.01M12 12.5h.01"/><path d="M15 12.5h3"/>'
               '<path d="M5 17v2M19 17v2"/>',
    # any other router (the upstream gateway)
    'router': '<rect x="3" y="12" width="18" height="8" rx="2"/>'
              '<path d="M7 12 5.5 5M17 12l1.5-7"/><path d="M7 16h.01M10 16h.01M14 16h3"/>',
    'switch': '<rect x="2" y="7" width="20" height="10" rx="1.5"/>'
              '<path d="M5.5 11h2v2h-2zM9.5 11h2v2h-2zM13.5 11h2v2h-2z"/><path d="M18 12h.01"/>',
    'ap': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5.5"/><path d="M12 12h.01"/>',
    'laptop': '<rect x="5" y="5" width="14" height="10" rx="1"/><path d="M2.5 18.5h19"/><path d="M5 15l-2.5 3.5M19 15l2.5 3.5"/>',
    'phone': '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/>',
    'tablet': '<rect x="4.5" y="3" width="15" height="18" rx="2"/><path d="M11 18h2"/>',
    'tv': '<rect x="2" y="4" width="20" height="13" rx="1.5"/><path d="M8 21h8M12 17v4"/>',
    'server': '<rect x="4" y="3" width="16" height="8" rx="1.5"/><rect x="4" y="13" width="16" height="8" rx="1.5"/>'
              '<path d="M8 7h.01M8 17h.01"/>',
    'generic': '<rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="12" cy="12" r="3"/>',
    'desktop': '<rect x="2" y="4" width="14" height="11" rx="1"/><path d="M6 20h6M9 15v5"/>'
               '<rect x="18" y="4" width="4" height="16" rx="1"/><path d="M20 8h.01"/>',
    'streaming': '<rect x="3" y="7" width="18" height="10" rx="2"/><path d="m10.5 9.8 4 2.2-4 2.2z"/><path d="M8 20h8"/>',
    'speaker': '<rect x="6" y="2.5" width="12" height="19" rx="2"/><circle cx="12" cy="14" r="3.5"/><path d="M12 6.5h.01"/>',
    'console': '<path d="M7 7h10a5 5 0 0 1 5 5v1a4 4 0 0 1-7 2.6L14 15h-4l-1 .6A4 4 0 0 1 2 13v-1a5 5 0 0 1 5-5z"/>'
               '<path d="M7 10v4M5 12h4"/><path d="M16 11h.01M18 13h.01"/>',
    'printer': '<path d="M6 9V3h12v6"/><rect x="2.5" y="9" width="19" height="8" rx="1.5"/><path d="M6 14h12v7H6z"/><path d="M17.5 11.5h.01"/>',
    'camera': '<rect x="3" y="3.5" width="18" height="4" rx="1"/><path d="M5 7.5a7 7 0 0 0 14 0"/><circle cx="12" cy="10.5" r="2.5"/><path d="M12 17.5v3M9 20.5h6"/>',
    'iot': '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.5 1.1 1.3 1.1 2.2h5c0-.9.4-1.7 1.1-2.2A6 6 0 0 0 12 3z"/>',
    'watch': '<rect x="6" y="6" width="12" height="12" rx="3"/><path d="m9 6 .7-3.5h4.6L15 6M9 18l.7 3.5h4.6L15 18"/><path d="M12 9.5V12l1.5 1.5"/>',
    'cloud': '<path d="M7 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 17.8 9.1 4.5 4.5 0 0 1 17.5 18.5z"/>',
}

src = Path(sys.argv[1])
out = ['<svg xmlns="http://www.w3.org/2000/svg">',
       '<!-- i-*: Lucide (https://lucide.dev), ISC License, '
       'Copyright (c) Lucide Icons and Contributors. d-*: Cortex, Apache-2.0 -->']
for name in ICONS:
    text = (src / f'{name}.svg').read_text()
    body = re.search(r'<svg[^>]*>(.*)</svg>', text, re.S).group(1)
    body = re.sub(r'<!--.*?-->', '', body, flags=re.S)
    body = re.sub(r'\s+', ' ', body).replace('> <', '><').replace(' />', '/>').strip()
    out.append(f'<symbol id="i-{name}" viewBox="0 0 24 24">{body}</symbol>')
for name, body in GLYPHS.items():
    out.append(f'<symbol id="d-{name}" viewBox="0 0 24 24">{body}</symbol>')
out.append('</svg>')
for dst in sys.argv[2:]:
    Path(dst).write_text('\n'.join(out) + '\n')
