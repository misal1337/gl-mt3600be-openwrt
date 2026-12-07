#
# cortex-amneziawg: AmneziaWG tunnels for the NeoPhoenix VPN page: the netifd
# protocol "amneziawg" (config kept verbatim as an awg setconf file) and
# the rpcd object cortex.awg.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-amneziawg
PKG_VERSION:=1.0
PKG_RELEASE:=1
PKG_LICENSE:=Apache-2.0

include $(INCLUDE_DIR)/package.mk

define Package/cortex-amneziawg
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=VPN
  TITLE:=AmneziaWG tunnels for the NeoPhoenix UI
  DEPENDS:=+amneziawg-tools +kmod-amneziawg +rpcd +rpcd-mod-ucode +ucode-mod-fs +resolveip
  PKGARCH:=all
endef

define Package/cortex-amneziawg/conffiles
/etc/amneziawg/
endef

define Build/Compile
endef

define Package/cortex-amneziawg/install
	$(INSTALL_DIR) $(1)/lib/netifd/proto $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d $(1)/lib/upgrade/keep.d
	$(INSTALL_BIN) ./files/amneziawg.sh $(1)/lib/netifd/proto/amneziawg.sh
	$(INSTALL_DATA) ./files/rpcd-cortex-awg.uc $(1)/usr/share/rpcd/ucode/cortex-awg.uc
	$(INSTALL_DATA) ./files/acl-cortex-awg.json $(1)/usr/share/rpcd/acl.d/cortex-amneziawg.json
	echo /etc/amneziawg/ > $(1)/lib/upgrade/keep.d/cortex-amneziawg
endef

define Package/cortex-amneziawg/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/rpcd reload; /etc/init.d/network reload; }
exit 0
endef

$(eval $(call BuildPackage,cortex-amneziawg))
