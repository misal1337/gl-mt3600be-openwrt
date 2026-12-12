# NeoPhoenix

> **Beryl 7 (GL-MT3600BE)** firmware. Have a **Beryl AX (GL-MT3000)**? Use [NeoPhoenix for the Beryl AX](https://github.com/misal1337/gl-mt3000-openwrt) instead: the images are not interchangeable.

Open-source firmware for the **GL.iNet Beryl 7 (GL-MT3600BE)** travel router: OpenWrt with a UniFi-style web interface. No GL.iNet software and no cloud services: the router contacts only what you turn on.

![NeoPhoenix dashboard](docs/dashboard.png)

<sub>Dashboard with example data: the WAN IP addresses are for representational purposes only (documentation addresses), and the ISP is shown as an example.</sub>

## Features

- **Dashboard** with ISP name and logo, latency, throughput, an hourly Internet health line per WAN, device pictures, and the NeoPhoenix, OpenWrt and Linux kernel versions
- **Topology** map with your ISP, the router and its WAN link speed, ports, radios and clients
- **Wi-Fi 7** with the newest MediaTek driver: DFS channels, 160 MHz, Channel AI; the country is set from your Internet location after a reset
- **Wi-Fi settings** per network (fast roaming 802.11r/k/v, multicast to unicast, MAC filter and more), IoT mode and a one-click IoT network on 2.4 GHz
- **Hotel Wi-Fi repeater**, including captive-portal login pages, shared with every device
- **Internet over USB**: Android and iPhone tethering, 4G/5G modems
- **IPv6 Passthrough** on by default; hardware NAT (PPPoE included); Detect MTU
- **Tailscale** (official build, login link or auth key; can keep its login through factory resets) and **AmneziaWG**
- **Dynamic DNS** (Cloudflare and more) with **SSL certificates** from Let's Encrypt, ZeroSSL or Google, or your own (upload and download)
- **WAN access** to the web page, separately for IPv4 and IPv6, and one-click IPv6 access through an OpenWrt 4G/5G modem in front
- **Region Blocking** by country (banIP)
- Firmware updates from this repository or from a file, LED colour, full LuCI and a root web terminal (LAN, Tailscale and your DDNS name)

## Install

1. Download `beryl7-neophoenix-sysupgrade.bin` from [Releases](../../releases) and check its SHA-256.
2. From GL.iNet firmware: hold **Reset** while powering on until the LED turns solid white, set your PC to **192.168.1.2/24**, open **http://192.168.1.1** and upload the file.
3. Open **https://192.168.8.1** and set a password.

Recovery and going back to GL.iNet firmware: [docs/recovery.md](docs/recovery.md).

## Credits

The web interface is based on Cortex from [g2425g-openwrt](https://github.com/dtechterminal/g2425g-openwrt) (GPL-2.0). Built on [OpenWrt](https://openwrt.org). Not affiliated with GL.iNet, Ubiquiti, Tailscale or any ISP. Logo: [Phoenix logo concept](https://www.magnific.com/free-vector/phoenix-logo-concept_7335796.htm), designed by Freepik.
