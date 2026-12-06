# GL.iNet Beryl 7 (GL-MT3600BE): flashing, recovery, going back to GL.iNet firmware

Nothing here needs the case opened or a serial (UART) cable. The Beryl 7 has a
recovery web page in its bootloader (U-Boot), and neither this firmware nor
GL.iNet's ever overwrites that bootloader: OpenWrt marks the BL2, Factory
(Wi-Fi calibration) and FIP (U-Boot) flash partitions read-only. Whatever
happens to the firmware, the recovery page below still works.

## The U-Boot recovery page (works from any state)

1. Use a PC with an Ethernet port. Disconnect the PC from Wi-Fi and turn off
   any VPN on it (Tailscale too).
2. Give the PC's Ethernet adapter a fixed address:
   - IP address **192.168.1.2**, subnet mask **255.255.255.0**, no gateway, no DNS.
   - Windows: Settings > Network & internet > Ethernet > IP assignment > Edit > Manual > IPv4.
3. Unplug the Beryl 7's power. Connect the PC to the Beryl's **LAN** port (2.5G; not the WAN port).
   Leave the WAN port and USB unconnected.
4. Press and hold the **Reset** button, then plug the power in while holding it.
5. Keep holding until the LED **flashes blue 7 times and then turns solid white**
   (about 5-10 seconds), then release.
6. Open **http://192.168.1.1** in a browser (Chrome or Edge; use a private window
   if an old page is cached).
7. Choose the firmware file, upload it, and confirm. **Do not power off.** The
   router writes the image and restarts by itself, about 3 minutes.
8. Set the PC's Ethernet adapter back to automatic (DHCP).

If http://192.168.1.1 does not open: check the PC's address is 192.168.1.2,
check the cable is in the LAN port (not WAN), and repeat from step 4 (the LED sequence must be
blue ×7 then white).

## Installing this firmware

From GL.iNet's firmware, either:
- **U-Boot page (recommended, works always):** follow the steps above and upload
  `beryl7-cortex-sysupgrade.bin`.
- **Or** GL.iNet's web UI > System > Upgrade > Local Upgrade with the same file,
  **with "Keep Settings" turned off**. If that page refuses the file, use the U-Boot page.

After about 3 minutes, set the PC back to DHCP and open **https://192.168.8.1**
(accept the certificate warning: the certificate is made by the router itself).
The setup wizard asks for a root password first.

Later updates: Settings > Updates in the web UI (settings kept), or upload a new
`beryl7-cortex-sysupgrade.bin` there by hand.

## Going back to GL.iNet firmware (4.11.0 Beta 2)

1. Download the GL.iNet firmware. For **4.11.0 Beta 2**:
   - page: https://dl.gl-inet.com/router/mt3600be/beta
   - file: `mt3600be-4.11.0_beta2-1204-1113-1794568402.bin` (95.6 MB)
   - direct link: https://fw.gl-inet.com/firmware/mt3600be/testing/mt3600be-4.11.0_beta2-1204-1113-1794568402.bin
   - SHA-256: `f7fe329a7d0fb786caa320c7714fdf3fb3215ac83501dbfa55283ea91aa02890`
   - Check it on Windows: `certutil -hashfile mt3600be-4.11.0_beta2-1204-1113-1794568402.bin SHA256`
   - Any newer GL.iNet release from https://dl.gl-inet.com/router/mt3600be/ works the same way.
2. Flash it with the **U-Boot recovery page** above (steps 1-8). Do not use
   OpenWrt's own upgrade page for GL.iNet firmware.
3. After about 3 minutes, set the PC back to DHCP and open **http://192.168.8.1**.
   The router is as new: GL.iNet's first-run wizard asks for language and
   admin password. All settings from this firmware are gone.
