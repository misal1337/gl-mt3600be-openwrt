#
# cortex-tailscale: Tailscale for the NeoPhoenix UI, using the official static
# build from pkgs.tailscale.com (installed and updated from the web page or
# with "tailscale update"; it is not part of the image).
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-tailscale
PKG_VERSION:=1.0
PKG_RELEASE:=3
PKG_LICENSE:=Apache-2.0

include $(INCLUDE_DIR)/package.mk

define Package/cortex-tailscale
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=VPN
  TITLE:=Tailscale (official build) for the NeoPhoenix UI
  DEPENDS:=+kmod-tun +kmod-mtd-rw +ca-bundle +curl +jsonfilter +rpcd +rpcd-mod-ucode +ucode-mod-fs +ucode-mod-uci \
	+kmod-nft-nat +kmod-nft-core
  CONFLICTS:=tailscale
  PKGARCH:=all
endef

define Package/cortex-tailscale/conffiles
/etc/config/cortex-tailscale
/etc/tailscale/
endef

define Build/Compile
endef

define Package/cortex-tailscale/install
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/config $(1)/etc/uci-defaults $(1)/usr/libexec \
		$(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d $(1)/lib/upgrade/keep.d
	$(INSTALL_BIN) ./files/tailscale.init $(1)/etc/init.d/tailscale
	$(INSTALL_CONF) ./files/cortex-tailscale.config $(1)/etc/config/cortex-tailscale
	$(INSTALL_BIN) ./files/uci-defaults $(1)/etc/uci-defaults/60-cortex-tailscale
	$(INSTALL_BIN) ./files/installer.sh $(1)/usr/libexec/cortex-tailscale
	$(INSTALL_BIN) ./files/keep.sh $(1)/usr/libexec/cortex-tailscale-keep
	$(INSTALL_BIN) ./files/keep.uci-defaults $(1)/etc/uci-defaults/59-cortex-tailscale-keep
	$(INSTALL_DATA) ./files/rpcd-cortex-tailscale.uc $(1)/usr/share/rpcd/ucode/cortex-tailscale.uc
	$(INSTALL_DATA) ./files/acl-cortex-tailscale.json $(1)/usr/share/rpcd/acl.d/cortex-tailscale.json
	echo /etc/tailscale/ > $(1)/lib/upgrade/keep.d/cortex-tailscale
endef

define Package/cortex-tailscale/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || /etc/init.d/rpcd reload
exit 0
endef

$(eval $(call BuildPackage,cortex-tailscale))
