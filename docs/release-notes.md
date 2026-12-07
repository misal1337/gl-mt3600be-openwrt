# NeoPhoenix firmware for the GL.iNet Beryl 7 (GL-MT3600BE)

**For the GL.iNet Beryl 7 (GL-MT3600BE) only.** Do not flash it on any other router, not even other GL.iNet models.

NeoPhoenix on OpenWrt __OPENWRT__: a UniFi-style web interface, Wi-Fi repeater with hotel login pages, Internet over USB (phone tethering, 4G/5G modems), Tailscale and AmneziaWG.

## Files

| File | Use |
|---|---|
| `beryl7-neophoenix-sysupgrade.bin` | The firmware for the Beryl 7: flash it in the U-Boot recovery page, or as an update from this firmware |
| `SHA256SUMS` | Checksum of the firmware file |

SHA-256 (`beryl7-neophoenix-sysupgrade.bin`): `__SHA256__`

## Install, recovery and going back to GL.iNet firmware

See [docs/recovery.md](https://github.com/misal1337/gl-mt3600be-openwrt/blob/main/docs/recovery.md). Nothing needs opening: the Beryl 7's U-Boot recovery page (hold Reset while powering on) is never overwritten by this firmware.

## Changes

__CHANGES__
