#
# cortex-repeater: hotel / café Wi-Fi as the Internet uplink (with captive
# portal login on the clients) for the NeoPhoenix UI, on top of travelmate.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-repeater
PKG_VERSION:=1.0
PKG_RELEASE:=6
PKG_LICENSE:=Apache-2.0

include $(INCLUDE_DIR)/package.mk

define Package/cortex-repeater
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Wi-Fi Repeater (travelmate) for the NeoPhoenix UI
  DEPENDS:=+travelmate +iwinfo +rpcd +rpcd-mod-ucode +ucode-mod-fs +ucode-mod-uci
  PKGARCH:=all
endef

define Build/Compile
endef

define Package/cortex-repeater/install
	$(INSTALL_DIR) $(1)/etc/uci-defaults $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d $(1)/usr/libexec
	$(INSTALL_BIN) ./files/uci-defaults $(1)/etc/uci-defaults/61-cortex-repeater
	$(INSTALL_BIN) ./files/uci-defaults-stable $(1)/etc/uci-defaults/62-cortex-repeater-stable
	$(INSTALL_BIN) ./files/uci-defaults-fetch $(1)/etc/uci-defaults/63-cortex-repeater-fetch
	$(INSTALL_BIN) ./files/uci-defaults-visible $(1)/etc/uci-defaults/64-cortex-repeater-visible
	$(INSTALL_BIN) ./files/uci-defaults-priority $(1)/etc/uci-defaults/65-cortex-repeater-priority
	$(INSTALL_DIR) $(1)/usr/lib
	$(INSTALL_DATA) ./files/neophoenix-repeater.sh $(1)/usr/lib/neophoenix-repeater.sh
	$(INSTALL_BIN) ./files/cortex-trm-fetch $(1)/usr/libexec/cortex-trm-fetch
	$(INSTALL_DATA) ./files/rpcd-cortex-repeater.uc $(1)/usr/share/rpcd/ucode/cortex-repeater.uc
	$(INSTALL_DATA) ./files/acl-cortex-repeater.json $(1)/usr/share/rpcd/acl.d/cortex-repeater.json
endef

define Package/cortex-repeater/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || /etc/init.d/rpcd reload
exit 0
endef

$(eval $(call BuildPackage,cortex-repeater))
