# OpenWrt for the GL.iNet Beryl 7 (GL-MT3600BE)

Firmware for the **GL.iNet Beryl 7 (GL-MT3600BE)** only: OpenWrt 25.12 with
- the Cortex web interface (from [g2425g-openwrt](https://github.com/dtechterminal/g2425g-openwrt), GPL-2.0), UniFi-style;
- Wi-Fi repeater for hotel / café Wi-Fi, including login (captive portal) pages, shared with every client;
- Tailscale (official build, installed from the web page; `tailscale update` works in the shell);
- AmneziaWG;
- LuCI and a root web terminal.

No GL.iNet software and no cloud services: the router contacts only what you turn on.

Flashing, recovery (no opening the case) and going back to GL.iNet firmware: [docs/recovery.md](docs/recovery.md).

Not affiliated with GL.iNet, Ubiquiti or Tailscale.

## Recovery and going back to GL.iNet firmware

No opening the case and no serial cable: the Beryl 7's recovery page lives in its bootloader (U-Boot), which neither this firmware nor GL.iNet's ever overwrites.

1. Download the GL.iNet firmware for the Beryl 7, e.g. **4.11.0 Beta 2** from https://dl.gl-inet.com/router/mt3600be/beta
   - file: `mt3600be-4.11.0_beta2-1204-1113-1794568402.bin`
   - direct link: https://fw.gl-inet.com/firmware/mt3600be/testing/mt3600be-4.11.0_beta2-1204-1113-1794568402.bin
   - SHA-256: `f7fe329a7d0fb786caa320c7714fdf3fb3215ac83501dbfa55283ea91aa02890` (Windows: `certutil -hashfile <file> SHA256`)
2. Set the PC's Ethernet adapter to IP **192.168.1.2**, mask **255.255.255.0**, no gateway. Turn off Wi-Fi and any VPN or Tailscale on the PC.
3. Unplug the Beryl's power. Connect the PC to the Beryl's **LAN port** (the 2.5G one, not WAN); leave the WAN port and USB unplugged.
4. Hold **Reset** and plug the power in. Release once the LED **flashes blue 7 times and then turns solid white**.
5. Open **http://192.168.1.1**, upload the .bin, and wait about 3 minutes. Do not power off.
6. Set the PC back to automatic (DHCP) and open **http://192.168.8.1**. GL.iNet's first-run wizard appears; all settings are erased.

If http://192.168.1.1 does not open, check that the cable is in the LAN port (not WAN) and repeat from step 4.

The same page installs this firmware: upload `beryl7-cortex-sysupgrade.bin` in step 5 instead, then open **https://192.168.8.1**. Full guide: [docs/recovery.md](docs/recovery.md).
