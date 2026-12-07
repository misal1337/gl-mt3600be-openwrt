# NeoPhoenix

Open-source firmware for the **GL.iNet Beryl 7 (GL-MT3600BE)** travel router: OpenWrt with a UniFi-style web interface. No GL.iNet software and no cloud services: the router contacts only what you turn on.

![NeoPhoenix dashboard](docs/dashboard.png)

<sub>Dashboard with example data: the addresses are documentation addresses, and the ISP is shown as an example.</sub>

## Features

- **Dashboard** with ISP name and logo, latency, throughput, device pictures, and the NeoPhoenix, OpenWrt and Linux kernel versions
- **Wi-Fi 7**: country list, DFS channels, 160 MHz, Channel AI
- **Hotel Wi-Fi repeater**, including captive-portal login pages, shared with every device
- **Internet over USB**: Android and iPhone tethering, 4G/5G modems
- **IPv6 Passthrough** on by default; hardware NAT (PPPoE included); Detect MTU
- **Tailscale** (official build, login link or auth key) and **AmneziaWG**
- **Dynamic DNS** (Cloudflare and more) with **SSL certificates** from Let's Encrypt, ZeroSSL or Google
- **WAN access** to the web page, separately for IPv4 and IPv6
- Firmware updates from this repository, LED colour, full LuCI and a root web terminal

## Install

1. Download `beryl7-neophoenix-sysupgrade.bin` from [Releases](../../releases) and check its SHA-256.
2. From GL.iNet firmware: hold **Reset** while powering on until the LED turns solid white, set your PC to **192.168.1.2/24**, open **http://192.168.1.1** and upload the file.
3. Open **https://192.168.8.1** and set a password.

Recovery and going back to GL.iNet firmware: [docs/recovery.md](docs/recovery.md).

## Credits

The web interface is based on Cortex from [g2425g-openwrt](https://github.com/dtechterminal/g2425g-openwrt) (GPL-2.0). Built on [OpenWrt](https://openwrt.org). Not affiliated with GL.iNet, Ubiquiti, Tailscale or any ISP.
