# The Slate 7 Pro's touchscreen: blogic/glinet-panel-ui (GPL-2.0-only, fonts
# OFL-1.1) with NeoPhoenix's patch and start script (panel on spidev, touch on
# i2c-dev, backlight on PWM). panel.txt: the panel's init sequence, from
# OpenWrt's package/firmware/mipi-dbi (GPL-2.0-or-later).
include $(TOPDIR)/rules.mk

PKG_NAME:=neophoenix-panel
PKG_RELEASE:=3

PKG_SOURCE_PROTO:=git
PKG_SOURCE_URL:=https://github.com/blogic/glinet-panel-ui.git
PKG_SOURCE_DATE:=2026-10-26
PKG_SOURCE_VERSION:=61df0a1297c3831e2b89940efe9d41ecade70a2f
PKG_MIRROR_HASH:=skip

PKG_LICENSE:=GPL-2.0-only OFL-1.1
PKG_LICENSE_FILES:=LICENSE.txt

include $(INCLUDE_DIR)/package.mk

define Package/neophoenix-panel
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Touchscreen of the GL.iNet Slate 7 Pro (GL-BE10000)
  DEPENDS:=+ucode-mod-lvgl +ucode +ucode-mod-ubus +ucode-mod-uloop \
	+ucode-mod-uci +ucode-mod-fs +ucode-mod-math +ucode-mod-nl80211 +kmod-spi-dev +curl
endef

define Build/Compile
endef

define Package/neophoenix-panel/conffiles
/etc/config/glinet_panel
endef

define Package/neophoenix-panel/install
	$(INSTALL_DIR) $(1)/usr/share/ucode/glinet-panel-ui $(1)/usr/share/glinet-panel-ui
	$(CP) $(PKG_BUILD_DIR)/ucode/. $(1)/usr/share/ucode/glinet-panel-ui/
	$(CP) $(PKG_BUILD_DIR)/assets/. $(1)/usr/share/glinet-panel-ui/
	$(CP) ./files/usr/share/glinet-panel-ui/. $(1)/usr/share/glinet-panel-ui/
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/config $(1)/etc/uci-defaults $(1)/usr/share/neophoenix-panel
	$(INSTALL_BIN) ./files/etc/uci-defaults/91-neophoenix-panel $(1)/etc/uci-defaults/
	$(INSTALL_BIN) ./files/etc/init.d/neophoenix-panel $(1)/etc/init.d/
	$(INSTALL_CONF) ./files/etc/config/glinet_panel $(1)/etc/config/
	$(INSTALL_DATA) ./files/usr/share/neophoenix-panel/panel.txt $(1)/usr/share/neophoenix-panel/
endef

$(eval $(call BuildPackage,neophoenix-panel))
