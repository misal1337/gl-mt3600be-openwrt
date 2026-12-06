# OpenWrt firmware for the GL.iNet Beryl 7 (GL-MT3600BE)

**For the GL.iNet Beryl 7 (GL-MT3600BE) only.** Do not flash it on any other router, not even other GL.iNet models.

OpenWrt __OPENWRT__ with the Cortex web interface (UniFi-style), Wi-Fi repeater with hotel login pages, Tailscale and AmneziaWG.

## Files

| File | Use |
|---|---|
| `beryl7-cortex-sysupgrade.bin` | The firmware for the Beryl 7: flash it in the U-Boot recovery page, or as an update from this firmware |
| `SHA256SUMS` | Checksum of the firmware file |

SHA-256 (`beryl7-cortex-sysupgrade.bin`): `__SHA256__`

## Install, recovery and going back to GL.iNet firmware

See [docs/recovery.md](https://github.com/misal1337/gl-mt3600be-openwrt/blob/main/docs/recovery.md). Nothing needs opening: the Beryl 7's U-Boot recovery page (hold Reset while powering on) is never overwritten by this firmware.

## Changes

__CHANGES__
