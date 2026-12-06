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
