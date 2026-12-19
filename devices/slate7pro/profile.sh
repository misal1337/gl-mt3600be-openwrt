#!/bin/bash
# IB=<Image Builder> SDK=<SDK> WORK=<dir>: teach OpenWrt 25.12's Image Builder
# the Slate 7 Pro (ci/build.sh runs this before "make image").
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)

# The Image Builder of 25.12 has no Slate 7 Pro: add its profile (as
# OpenWrt main defines it, without the touch panel's packages, which need
# main's kernel) and its device tree, compiled from devices/slate7pro/dts
# with the SDK's kernel headers. Every step runs again on a cached tree.
KD=$(ls -d "$IB"/build_dir/target-*/linux-mediatek_filogic | head -n 1)
LX=$(ls -d "$SDK"/build_dir/target-*/linux-mediatek_filogic/linux-6.12* | head -n 1)
[ -d "$KD" ] && [ -d "$LX/include/dt-bindings" ] || { echo "no kernel dir in the Image Builder ($KD) or SDK ($LX)"; exit 1; }
DTC=$LX/scripts/dtc/dtc; [ -x "$DTC" ] || DTC=$(command -v dtc) || { echo "no dtc"; exit 1; }
DT=$HERE/dts
cpp -nostdinc -x assembler-with-cpp -undef -D__DTS__ -I"$DT" -I"$LX/include" \
	-I"$LX/scripts/dtc/include-prefixes" -o "$WORK/be10000.dts" "$DT/mt7987a-glinet-gl-be10000.dts"
"$DTC" -q -O dtb -I dts -i "$DT" --pad 4096 -o "$KD/image-mt7987a-glinet-gl-be10000.dtb" "$WORK/be10000.dts"
ls -l "$KD/image-mt7987a-glinet-gl-be10000.dtb"
# the profile list: a copy of the Beryl 7's entry
TI=$IB/.targetinfo
[ -f "$TI" ] && grep -q '^Target-Profile: DEVICE_glinet_gl-mt3600be$' "$TI" || { echo "no Beryl 7 profile in $TI"; exit 1; }
if ! grep -q '^Target-Profile: DEVICE_glinet_gl-be10000$' "$TI"; then
	awk '{ print }
		/^Target-Profile: DEVICE_glinet_gl-mt3600be$/ { b = 1 }
		b { c = c $0 "\n" }
		b && /^@@$/ { b = 0
			gsub(/glinet_gl-mt3600be/, "glinet_gl-be10000", c); gsub(/glinet,gl-mt3600be/, "glinet,gl-be10000", c)
			gsub(/GL-MT3600BE/, "GL-BE10000", c); gsub(/kmod-mt7990-firmware/, "kmod-mt7996-233-firmware", c)
			printf "%s", c }' "$TI" > "$TI.new" && mv "$TI.new" "$TI"
	rm -f "$IB/.profiles.mk"
fi
sed -n '/^Target-Profile: DEVICE_glinet_gl-be10000$/,/^@@$/p' "$TI"
MK=$IB/target/linux/mediatek/image/filogic.mk
grep -q '^define Device/glinet_gl-be10000$' "$MK" || cat >> "$MK" <<'EOF'

# NeoPhoenix: the Slate 7 Pro of OpenWrt main (00f7f33), without the panel
define Device/glinet_gl-be10000
  DEVICE_VENDOR := GL.iNet
  DEVICE_MODEL := GL-BE10000
  DEVICE_DTS := mt7987a-glinet-gl-be10000
  DEVICE_DTS_DIR := ../dts
  DEVICE_DTC_FLAGS := --pad 4096
  DEVICE_DTS_LOADADDR := 0x4ff00000
  DEVICE_PACKAGES := mt7987-2p5g-phy-firmware kmod-mt7996-233-firmware kmod-hwmon-pwmfan kmod-usb3
  UBINIZE_OPTS := -E 5
  BLOCKSIZE := 256k
  PAGESIZE := 4096
  IMAGE_SIZE := 482304k
  IMAGE/sysupgrade.bin := sysupgrade-tar | append-metadata
endef
TARGET_DEVICES += glinet_gl-be10000
EOF

# The kernel with this device tree. OpenWrt's build makes one file for every
# router it knows and the Image Builder only picks it up, so this one is made
# here, the way "KERNEL = kernel-bin | lzma | fit lzma" of the target does
# (include/image-commands.mk), from the Image Builder's own kernel.
KV=$(basename "$(ls -d "$IB"/build_dir/target-*/linux-mediatek_filogic/linux-6.12* | head -n 1)"); KV=${KV#linux-}
HB=$IB/staging_dir/host/bin
K=$KD/glinet_gl-be10000-kernel.bin
[ -s "$KD/Image" ] || { echo "no kernel Image in $KD:"; ls "$KD" | head -n 40; exit 1; }
"$HB/lzma" e "$KD/Image" -lc1 -lp2 -pb2 "$K.tmp"
"$IB/scripts/mkits.sh" -D glinet_gl-be10000 -o "$K.its" -k "$K.tmp" -C lzma \
	-d "$KD/image-mt7987a-glinet-gl-be10000.dtb" -a 0x48000000 -e 0x48000000 -s 0x4ff00000 \
	-c config-1 -A arm64 -v "$KV"
PATH=$(dirname "$DTC"):$HB:$PATH mkimage -f "$K.its" "$K.new"
mv "$K.new" "$K"; rm -f "$K.tmp" "$K.its"
ls -l "$K"
