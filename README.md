# NeoPhoenix

> **Beryl 7 (GL-MT3600BE)** firmware. NeoPhoenix for the other routers: [Beryl AX (GL-MT3000)](https://github.com/misal1337/gl-mt3000-openwrt), [Slate 7 Pro (GL-BE10000)](https://github.com/misal1337/gl-be10000-openwrt) and [Flint 2 (GL-MT6000)](https://github.com/misal1337/gl-mt6000-openwrt). The images are not interchangeable.

Open-source firmware for the **GL.iNet Beryl 7 (GL-MT3600BE)** travel router: OpenWrt with a clean, familiar web interface. No GL.iNet software and no cloud services: the router contacts only what you turn on. Free, with updates from this page's releases.

![NeoPhoenix dashboard](docs/screenshots/1-dashboard.png)

<sub>Public addresses and names are blurred or removed.</sub>

## Features

### Dashboard
- **Your ISP at a glance**: name and logo for every Internet connection, IPv4 and IPv6 addresses, uptime and the link speed of each port
- **Internet chart** for the last hour, day, week or month: throughput, latency to up to 3 services you pick, packet loss and connections, a line per ISP
- **Internet health bars**: an hourly bar per connection for the last 31 days, green, yellow or red, grey while the router was off
- **Speed test** and latency of each connection, **Wake on LAN** for wired devices (pin the ones you wake often), monthly data usage
- Router picture, NeoPhoenix, OpenWrt and Linux kernel versions, and a retro dot-matrix clock in the top bar
- **Blur IPs** in the user menu: one switch that blurs every IPv4 and IPv6 address and the router's own domain names (Dynamic DNS, certificates) in the web interface, for screenshots and for showing it to others
- **Topology** map, **Clients** with device pictures, **Ports** and **Insights**

### Internet
- **Multi-WAN failover** across the WAN port, the Wi-Fi repeater and USB tethering: order them with WAN Priority, and the dashboard follows
- **Hotel Wi-Fi repeater** with captive-portal login pages, shared with every device; saved networks join automatically
- **Internet over USB**: Android and iPhone tethering, 4G/5G modems and sticks of any maker, with their model, band, signal and USB link speed shown
- **USB Ethernet adapters** (1G to 10G: Realtek, ASIX, Aquantia and more) become extra LAN ports when plugged in
- **Gateway Ports**: each port coloured by its link speed, with its chipset, a speed setting (Auto, or a maximum), and its role: the WAN port can serve the LAN while the Internet comes by the repeater or USB, and gets its WAN settings back afterwards
- **IPv6 for every device** by the same connection as IPv4, also where the provider gives the router a single address; IPv6 Passthrough to try otherwise, hardware NAT (PPPoE included), Detect MTU, Smart Queues
- **Router Mode**: Access Point or DMZ
- **Zapret Unblocking**: opens sites a provider blocks by name, with no VPN and at full speed

### Wi-Fi
- **Wi-Fi 7 (BE3600: up to 2882 Mbps on 5 GHz)** with OpenWrt's MediaTek driver: DFS channels, 160 MHz, Channel AI to pick the clearest channel
- Per-network settings: fast roaming (802.11r/k/v), multicast to unicast, MAC filter, IoT mode and a one-click IoT network on 2.4 GHz
- The Wi-Fi country is set from your Internet location after a reset

### VPN and remote access
- **Tailscale** (official build): login link or auth key, exit node, subnet routes, Network Check with the nearest relays, Taildrop to a USB drive (FAT32, NTFS or ext4; refused without one), updates from the admin console, and a login that can survive a factory reset
- **ZeroTier**: join a network with its ID and choose whether its devices may open the router and your LAN
- **Address clashes** between your LAN and any VPN are shown, and your LAN always stays reachable
- **AmneziaWG**: import from the Amnezia app; shows the country, server and last handshake
- **PIA VPN**, **NordVPN** and **Proton VPN**: pick regions or import the provider's files; **Mullvad VPN** and any other WireGuard provider: import the files; **OpenVPN** for everyone else
- **WireGuard** tunnels; **Route All** and **Kill Switch** switches on every VPN, one VPN carrying all traffic at a time
- **Dynamic DNS** (Cloudflare, No-IP, Duck DNS, Porkbun and about 60 more) with **SSL certificates** from Let's Encrypt, ZeroSSL or Google, or your own; it follows the connection in use
- **WAN Access** to the web page, separately for IPv4 and IPv6
- **Ping from the Internet** answered or ignored, separately for IPv4 and IPv6

### Network and security
- **Networks**: LAN, guest and IoT networks, VLANs, and every VPN tunnel by name
- **CyberSecure**: Region Blocking by country, Parental Controls, Content Filter, encrypted DNS (DoH, DoH3, DoT)
- **Policy Engine**: zones, firewall policies, and routes that send chosen devices, addresses or domains through a chosen connection or VPN
- **File Sharing** from a USB drive: Samba, DLNA and WebDAV

### Management
- **One-click firmware updates** from this repository, checked every 6 hours, with optional automatic installs at a set time; or upload a file and choose what to keep
- **Search Settings**: type a setting's name (or a short one, such as DDNS or SSID); the result opens its page and marks it
- **Setup wizard** on first start; country, time zone (automatic from your connection), language and 12- or 24-hour clock
- Root password with a strength bar, SSH, scheduled restart, LED colour and night mode
- Full LuCI and a root web terminal (LAN, Tailscale and your DDNS name)

## Screenshots

| | |
|:-:|:-:|
| [![Dashboard](docs/screenshots/1-dashboard.png)](docs/screenshots/1-dashboard.png)<br>**Dashboard** | [![Dashboard with a VPN carrying all traffic](docs/screenshots/2-dashboard-vpn.png)](docs/screenshots/2-dashboard-vpn.png)<br>**Dashboard with a VPN carrying all traffic** |
| [![Topology](docs/screenshots/3-topology.png)](docs/screenshots/3-topology.png)<br>**Topology** | [![Overview](docs/screenshots/4-overview.png)](docs/screenshots/4-overview.png)<br>**Overview** |
| [![Networks](docs/screenshots/5-networks.png)](docs/screenshots/5-networks.png)<br>**Networks** | [![Internet](docs/screenshots/6-internet.png)](docs/screenshots/6-internet.png)<br>**Internet** |
| [![Repeater](docs/screenshots/7-repeater.png)](docs/screenshots/7-repeater.png)<br>**Repeater** | [![VPN](docs/screenshots/8-vpn.png)](docs/screenshots/8-vpn.png)<br>**VPN** |

## Install

1. Download `beryl7-neophoenix-sysupgrade.bin` from [Releases](../../releases) and check its SHA-256.
2. From GL.iNet firmware: hold **Reset** while powering on until the LED turns solid white, set your PC to **192.168.1.2/24**, open **http://192.168.1.1** and upload the file.
3. Open **https://192.168.8.1** and set a password.

Later updates install from the dashboard. Recovery and going back to GL.iNet firmware: [docs/recovery.md](docs/recovery.md).

## Support this project

NeoPhoenix is free and stays free. If it is useful to you, you can [buy me a coffee with PayPal](https://www.paypal.com/paypalme/misal1337). Donations are optional and unlock nothing extra.

## Credits

The web interface is based on Cortex from [g2425g-openwrt](https://github.com/dtechterminal/g2425g-openwrt) (GPL-2.0). Built on [OpenWrt](https://openwrt.org). Licensed under GPL-2.0. "Beryl" is a GL.iNet product name, used only to identify the hardware; not affiliated with GL.iNet, Tailscale, Amnezia or any ISP. Logo: [Phoenix logo concept](https://www.magnific.com/free-vector/phoenix-logo-concept_7335796.htm), designed by Freepik. Country flags: [circle-flags](https://github.com/HatScripts/circle-flags) by HatScripts (MIT).
