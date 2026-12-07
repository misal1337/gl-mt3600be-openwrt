#
# cortex-clientid: client identification backend for the NeoPhoenix LuCI UI.
#
# A ucode daemon names the LAN clients (passive DHCP and mDNS, active mDNS,
# reverse DNS, NetBIOS), looks up their vendor in an offline OUI table and
# classifies them; rpcd object "cortex.clientid" serves the result and the
# user's aliases (uci cortex, "config client").
#
# The OUI table comes from the public IEEE registries (MA-L, MA-M, MA-S,
# IAB). IEEE rejects some automated downloads, so a compacted snapshot is
# kept in data/oui.tsv (refresh it with tools/update-oui.py --fetch) and
# packed for the device here. Set CORTEX_CLIENTID_OUI_FETCH=1 to fetch the
# registries during the build instead (falls back to the snapshot).
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-clientid
PKG_VERSION:=1.0
PKG_RELEASE:=6
PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Ankur Pandey <ankurpandeyvns@gmail.com>

include $(INCLUDE_DIR)/package.mk

define Package/cortex-clientid
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Client identification (names, vendors, device types) for NeoPhoenix
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-socket +ucode-mod-uloop +ucode-mod-ubus \
	+ucode-mod-uci +ucode-mod-rtnl +ucode-mod-digest +rpcd +rpcd-mod-ucode +uclient-fetch
  PKGARCH:=all
endef

define Package/cortex-clientid/description
 Collects per-MAC identity for LAN clients: DHCP option 12/60/55/77/81
 seen passively on the bridge, mDNS/DNS-SD (passive and periodic active
 queries), reverse DNS through the upstream resolver, NetBIOS node status
 and an offline IEEE OUI vendor table. Derives a display name, device
 class, OS, model and icon, and serves them with user aliases through the
 rpcd object cortex.clientid, along with per-client icon overrides. No
 client fingerprint is sent to a remote lookup service. With
 "Device icons from ui.com" on (the default), Ubiquiti's public device
 list is downloaded once a day into /tmp to match clients to product
 images, which browsers load from static.ui.com.
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)
endef

define Build/Configure
endef

define Build/Compile
	if [ "$(CORTEX_CLIENTID_OUI_FETCH)" = 1 ] && \
	   python3 ./tools/update-oui.py --fetch -o $(PKG_BUILD_DIR)/oui.tsv; then \
		python3 ./tools/update-oui.py --pack $(PKG_BUILD_DIR)/oui.tsv -o $(PKG_BUILD_DIR)/oui.gz; \
	else \
		python3 ./tools/update-oui.py --pack ./data/oui.tsv -o $(PKG_BUILD_DIR)/oui.gz; \
	fi
endef

define Package/cortex-clientid/install
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/etc/init.d $(1)/lib/upgrade/keep.d \
		$(1)/usr/share/ucode/cortex/clientid $(1)/usr/share/cortex-clientid \
		$(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d
	$(INSTALL_BIN) ./files/cortex-clientid.uc $(1)/usr/sbin/cortex-clientid
	$(INSTALL_BIN) ./files/cortex-clientid.init $(1)/etc/init.d/cortex-clientid
	$(INSTALL_DATA) ./files/lib/cortex/clientid/*.uc $(1)/usr/share/ucode/cortex/clientid/
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/oui.gz $(1)/usr/share/cortex-clientid/oui.gz
	$(INSTALL_DATA) ./files/rpcd-cortex-clientid.uc $(1)/usr/share/rpcd/ucode/cortex-clientid.uc
	$(INSTALL_DATA) ./files/acl-cortex-clientid.json $(1)/usr/share/rpcd/acl.d/cortex-clientid.json
	$(INSTALL_DATA) ./files/cortex-clientid.keep $(1)/lib/upgrade/keep.d/cortex-clientid
endef

define Package/cortex-clientid/postinst
#!/bin/sh
# SIGHUP re-execs rpcd with its sessions kept, loading the new plugin
[ -n "$${IPKG_INSTROOT}" ] || /etc/init.d/rpcd reload
exit 0
endef

$(eval $(call BuildPackage,cortex-clientid))
