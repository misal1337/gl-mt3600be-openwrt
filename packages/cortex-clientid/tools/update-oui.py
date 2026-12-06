#!/usr/bin/env python3
"""
Build the compact OUI vendor table shipped by cortex-clientid.

Reads the public IEEE registries (MA-L, MA-M, MA-S and the legacy IAB) and
writes a sorted "PREFIX<TAB>Vendor" text file, PREFIX being 6 (MA-L),
7 (MA-M) or 9 (MA-S/IAB) upper-case hex digits. Vendor names are shortened
the way network UIs show them ("Samsung Electronics Co.,Ltd" -> "Samsung").

  update-oui.py --fetch -o ../data/oui.tsv        # download from IEEE
  update-oui.py -o ../data/oui.tsv oui.csv mam.csv oui36.csv iab.csv
  update-oui.py --pack ../data/oui.tsv -o oui.gz  # device format (build)

The device format ("pack") groups prefixes by length ("#6", "#7", "#9"
section lines) and stores each prefix as the hex difference to the
previous one, which roughly halves the gzip'd size. The device expands it
into sorted lookup files in /tmp once per boot.

The device looks prefixes up by exact match, longest first, so blocks that
only say "IEEE Registration Authority" or "Private" are left out and the
lookup falls through to the next shorter prefix (or no vendor).

Only public registry data is involved: nothing about the local network is
read or sent anywhere.
"""

import argparse
import csv
import gzip
import io
import re
import sys
import urllib.request

SOURCES = [
    'https://standards-oui.ieee.org/oui/oui.csv',
    'https://standards-oui.ieee.org/oui28/mam.csv',
    'https://standards-oui.ieee.org/oui36/oui36.csv',
    'https://standards-oui.ieee.org/iab/iab.csv',
]

MAXLEN = 32

# Well-known brands, matched against the full registry name (first hit wins).
BRANDS = [
    (r'^apple\b', 'Apple'),
    (r'^samsung', 'Samsung'),
    (r'^google|^nest labs', 'Google'),
    (r'^eero\b', 'eero'),
    (r'^huawei device', 'Huawei'),
    (r'^huawei', 'Huawei'),
    (r'^honor device', 'Honor'),
    (r'xiaomi', 'Xiaomi'),
    (r'oppo mobile', 'OPPO'),
    (r'^vivo mobile', 'vivo'),
    (r'^realme', 'realme'),
    (r'^oneplus', 'OnePlus'),
    (r'^motorola mobility', 'Motorola'),
    (r'^lenovo', 'Lenovo'),
    (r'^hewlett packard enterprise', 'HPE'),
    (r'^hewlett[- ]packard|^hp inc', 'HP'),
    (r'^dell\b', 'Dell'),
    (r'^microsoft', 'Microsoft'),
    (r'^intel corporat', 'Intel'),
    (r'^sony interactive', 'Sony Interactive'),
    (r'^sony', 'Sony'),
    (r'^nintendo', 'Nintendo'),
    (r'^lg electronics', 'LG'),
    (r'^lg innotek', 'LG Innotek'),
    (r'^tp-?link', 'TP-Link'),
    (r'^netgear', 'Netgear'),
    (r'^ubiquiti', 'Ubiquiti'),
    (r'^synology', 'Synology'),
    (r'^qnap', 'QNAP'),
    (r'^espressif', 'Espressif'),
    (r'^raspberry pi', 'Raspberry Pi'),
    (r'^sonos', 'Sonos'),
    (r'^roku', 'Roku'),
    (r'^asustek', 'ASUS'),
    (r'^micro-star', 'MSI'),
    (r'^giga-byte', 'Gigabyte'),
    (r'^nvidia', 'NVIDIA'),
    (r'^hon hai precision', 'Hon Hai'),
    (r'^cloud network technology singapore', 'Hon Hai'),
    (r'^liteon|^lite-on', 'Lite-On'),
    (r'^azurewave', 'AzureWave'),
    (r'^murata', 'Murata'),
    (r'^realtek', 'Realtek'),
    (r'^mediatek', 'MediaTek'),
    (r'^qualcomm', 'Qualcomm'),
    (r'^broadcom', 'Broadcom'),
    (r'^texas instruments', 'Texas Instruments'),
    (r'^silicon lab', 'Silicon Labs'),
    (r'^nordic semi', 'Nordic Semiconductor'),
    (r'^cisco meraki', 'Meraki'),
    (r'^cisco', 'Cisco'),
    (r'^juniper', 'Juniper'),
    (r'^aruba', 'Aruba'),
    (r'^ruckus', 'Ruckus'),
    (r'^zyxel', 'Zyxel'),
    (r'^d-link', 'D-Link'),
    (r'^belkin', 'Belkin'),
    (r'^linksys', 'Linksys'),
    (r'^arris|^commscope', 'CommScope'),
    (r'^nokia', 'Nokia'),
    (r'^zte\b', 'ZTE'),
    (r'hikvision', 'Hikvision'),
    (r'dahua', 'Dahua'),
    (r'^panasonic', 'Panasonic'),
    (r'^sharp', 'Sharp'),
    (r'^seiko epson', 'Epson'),
    (r'^canon', 'Canon'),
    (r'^brother ind', 'Brother'),
    (r'^xerox', 'Xerox'),
    (r'^lexmark', 'Lexmark'),
    (r'^kyocera', 'Kyocera'),
    (r'^ring\b', 'Ring'),
    (r'^arlo', 'Arlo'),
    (r'^wyze', 'Wyze'),
    (r'^ecobee', 'ecobee'),
    (r'^honeywell', 'Honeywell'),
    (r'^bose', 'Bose'),
    (r'^garmin', 'Garmin'),
    (r'^fitbit', 'Fitbit'),
    (r'^irobot', 'iRobot'),
    (r'^allterco|^shelly', 'Shelly'),
    (r'^tesla', 'Tesla'),
    (r'^valve', 'Valve'),
    (r'^signify|^philips lighting', 'Philips Hue'),
    (r'^philips', 'Philips'),
    (r'^logitech', 'Logitech'),
    (r'^vizio', 'Vizio'),
    (r'^tcl\b|^tct mobile', 'TCL'),
    (r'^hisense', 'Hisense'),
    (r'^skyworth', 'Skyworth'),
    (r'^tuya', 'Tuya'),
    (r'^peloton', 'Peloton'),
    (r'^bang & olufsen', 'Bang & Olufsen'),
    (r'^d&m holdings', 'Denon Marantz'),
    (r'^yamaha', 'Yamaha'),
    (r'^harman', 'Harman'),
    (r'^withings', 'Withings'),
    (r'^oculus|^meta platforms', 'Meta'),
    (r'^facebook', 'Meta'),
    (r'^chongqing fugui', 'Fugui (Foxconn)'),
    (r'^wistron', 'Wistron'),
    (r'^pegatron', 'Pegatron'),
    (r'^compal', 'Compal'),
    (r'^quanta', 'Quanta'),
    (r'^universal global scientific', 'USI'),
    (r'^china mobile', 'China Mobile'),
    (r'^buffalo', 'Buffalo'),
    (r'^avm audiovisuelles|^avm gmbh', 'AVM'),
    (r'^routerboard|^mikrotik', 'MikroTik'),
    (r'^amazon', 'Amazon'),
]
BRANDS = [(re.compile(p, re.I), n) for p, n in BRANDS]

REGIONS = ('shenzhen guangzhou hangzhou beijing shanghai zhejiang dongguan xiamen '
           'fujian jiangsu suzhou ningbo chengdu wuhan qingdao nanjing tianjin '
           'guangdong huizhou zhuhai foshan chongqing hefei hunan sichuan shandong '
           'jiangxi anhui hubei henan hebei liaoning shaanxi kunshan wuxi changzhou '
           'zhongshan jieyang shantou yiwu jinan dalian xian taizhou wenzhou').split()

LEGAL = {
    'inc', 'incorporated', 'corp', 'corporation', 'corporate', 'co', 'company', 'ltd',
    'limited', 'llc', 'lc', 'gmbh', 'ag', 'sa', 'spa', 'bv', 'nv', 'pty', 'oy', 'ab',
    'as', 'asa', 'kg', 'sl', 'sas', 'srl', 'sdn', 'bhd', 'plc', 'kk', 'pte', 'pvt',
    'private', 'sarl', 'ltda', 'mbh', 'se', 'aps', 'sro', 'zoo', 'doo', 'jsc', 'ojsc',
    'cjsc', 'llp', 'lp', 'ulc', 'kft', 'bvba', 'ou', 'oyj', 'sp', 'cv', 'de', 'and',
    'the', 'of', 'kabushiki', 'kaisha', 'ind', 'mfg', 'intl',
}
GENERIC = {
    'technologies', 'technology', 'tech', 'electronics', 'electronic', 'international',
    'industries', 'industry', 'industrial', 'holdings', 'holding', 'group', 'enterprises',
    'enterprise', 'digital', 'trading', 'manufacturing', 'manufacture', 'products',
    'solutions', 'systems', 'system', 'communications', 'communication', 'telecommunications',
    'telecommunication', 'networks', 'network', 'devices', 'device', 'software', 'science',
    'sciences', 'intelligent', 'intelligence', 'smart', 'information', 'precision',
    'development', 'dev', 'import', 'export', 'imp', 'exp', 'microelectronics', 'mobile',
    'wireless', 'semiconductor', 'semiconductors', 'labs', 'laboratories', 'integration',
    'electrical', 'electric', 'equipment', 'innovation', 'innovations', 'creative', 'global',
    'america', 'americas', 'usa', 'us', 'europe', 'china', 'japan', 'korea', 'taiwan',
    'india', 'hk', 'hongkong', 'kong', 'hong', 'shares', 'joint', 'stock', 'cooperative',
    'scientific', 'instruments', 'automation', 'engineering', 'services', 'service',
}
TOKEN = re.compile(r"[^\W_][\w&'+!-]*(?:\.[^\W_]+)*\.?")
# A single word left over from stripping that says nothing on its own.
WEAK = {'china', 'integrated', 'universal', 'digital', 'advanced', 'general', 'united',
        'global', 'new', 'first', 'national', 'american', 'international', 'smart', 'micro',
        'power', 'data', 'mobile', 'the', 'shenzhen', 'beijing', 'shanghai', 'guangzhou'}


def norm(word):
    return re.sub(r'[^a-z0-9]', '', word.lower())


def titlecase(word):
    if len(word) <= 3 or not word.isalpha():
        return word
    return word[0] + word[1:].lower()


def shorten(org):
    org = ' '.join(org.replace('"', '').split())

    for rx, name in BRANDS:
        if rx.search(org):
            return name

    s = re.sub(r'\([^)]*\)', ' ', org)        # (Shenzhen), (Mobile Communications)
    s = re.sub(r'\b[Cc][Oo]\s*\.?\s*,\s*', ' Co ', s)   # "Co.,Ltd"
    words = [w.strip('.,') for w in TOKEN.findall(s)]
    words = [w for w in words if w]

    while len(words) > 1 and norm(words[0]) in REGIONS:
        words.pop(0)

    # cut at the first legal-form word ("Foo Bar Co Ltd" -> "Foo Bar")
    for i in range(1, len(words)):
        if norm(words[i]) in ('co', 'ltd', 'inc', 'llc', 'gmbh', 'corp', 'corporation',
                              'limited', 'incorporated', 'sa', 'ag', 'bv', 'srl', 'sas',
                              'spa', 'pty', 'kk', 'plc', 'sdn', 'pte', 'pvt', 'oy', 'ab'):
            words = words[:i]
            break

    if len(words) > 1 and norm(words[0]) == 'the':
        words.pop(0)

    while len(words) > 1 and (norm(words[-1]) in LEGAL or norm(words[-1]) in GENERIC
                              or norm(words[-1]) == ''):
        if len(words) == 2 and norm(words[0]) in WEAK:
            break
        words.pop()

    if all(not w.isalpha() or w.isupper() for w in words) and any(len(w) > 4 for w in words):
        words = [titlecase(w) for w in words]

    name = ' '.join(words) or org
    if len(name) > MAXLEN:
        cut = name[:MAXLEN].rsplit(' ', 1)[0]
        name = cut if len(cut) >= 8 else name[:MAXLEN]
    return name


def rows(text):
    for r in csv.DictReader(io.StringIO(text)):
        reg = (r.get('Registry') or '').strip()
        key = (r.get('Assignment') or '').strip().upper()
        org = (r.get('Organization Name') or '').strip()
        if not re.fullmatch(r'[0-9A-F]{6,9}', key) or not org:
            continue
        yield reg, key, org


def pack(tsv, output):
    sections = {}
    with open(tsv, encoding='utf-8') as f:
        for line in f:
            key, _, name = line.rstrip('\n').partition('\t')
            if re.fullmatch(r'[0-9A-F]{6}|[0-9A-F]{7}|[0-9A-F]{9}', key) and name:
                sections.setdefault(len(key), []).append((int(key, 16), name))
    if sum(len(v) for v in sections.values()) < 30000:
        sys.exit('%s: too few prefixes' % tsv)
    out = ['#cortex-oui 1']
    for length in sorted(sections):
        out.append('#%d' % length)
        prev = 0
        for value, name in sorted(sections[length]):
            out.append('%x\t%s' % (value - prev, name))
            prev = value
    data = ('\n'.join(out) + '\n').encode('utf-8')
    with open(output, 'wb') as raw:
        with gzip.GzipFile(filename='', mode='wb', compresslevel=9, fileobj=raw, mtime=0) as g:
            g.write(data)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('-o', '--output', required=True)
    ap.add_argument('--fetch', action='store_true', help='download the IEEE CSVs')
    ap.add_argument('--pack', metavar='TSV', help='write the gzip\'d device pack of TSV')
    ap.add_argument('csv', nargs='*')
    a = ap.parse_args()

    if a.pack:
        pack(a.pack, a.output)
        return

    texts = []
    if a.fetch:
        for url in SOURCES:
            # IEEE rejects some browser-like agents; a plain tool agent works.
            req = urllib.request.Request(url, headers={'User-Agent': 'curl/8'})
            with urllib.request.urlopen(req, timeout=120) as f:
                texts.append(f.read().decode('utf-8', 'replace'))
    for p in a.csv:
        with open(p, encoding='utf-8', errors='replace') as f:
            texts.append(f.read())
    if not texts:
        ap.error('no input (give CSV files or --fetch)')

    table = {}
    for t in texts:
        for reg, key, org in rows(t):
            if re.match(r'^ieee registration authority', org, re.I) or org.lower() == 'private':
                continue
            table[key] = shorten(org)

    if len(table) < 30000:
        sys.exit('only %d prefixes parsed, refusing to write' % len(table))

    with open(a.output, 'w', encoding='utf-8', newline='\n') as f:
        for key in sorted(table):
            name = table[key].replace('\t', ' ')
            f.write('%s\t%s\n' % (key, name))
    print('%d prefixes, %d vendors' % (len(table), len(set(table.values()))), file=sys.stderr)


if __name__ == '__main__':
    main()
