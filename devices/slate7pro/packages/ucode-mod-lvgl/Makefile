# ucode-mod-lvgl (blogic/ucode-mod-lvgl, GPL-2.0-only), as in blogic/feed-blogic,
# with NeoPhoenix's patch: lv.display_spi() and lv.indev_cst3530(), for the
# Slate 7 Pro's panel and touch without kernel drivers (OpenWrt 25.12).
# files/fonts: Inter 4.1 (OFL-1.1) in more sizes, made with lv_font_conv
# (--bpp 4 --format bin --no-compress, the characters of the other ones).
include $(TOPDIR)/rules.mk

PKG_NAME:=ucode-mod-lvgl
PKG_RELEASE:=102

PKG_SOURCE_PROTO:=git
PKG_SOURCE_URL:=https://github.com/blogic/ucode-mod-lvgl.git
PKG_SOURCE_DATE:=2026-10-26
PKG_SOURCE_VERSION:=df617f0018616bd860ad1a0a1aa77e088ce7b1d4
PKG_MIRROR_HASH:=skip

PKG_BUILD_DEPENDS:=lvgl

PKG_LICENSE:=GPL-2.0-only
PKG_LICENSE_FILES:=LICENSE.txt

include $(INCLUDE_DIR)/package.mk
include $(INCLUDE_DIR)/cmake.mk

CMAKE_INSTALL:=1

define Package/ucode-mod-lvgl
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=LVGL module for ucode
  DEPENDS:=+libucode +libubox +libdrm
endef

define Package/ucode-mod-lvgl/description
Binds LVGL to ucode, so a user interface for a small display can be written
in ucode. With NeoPhoenix's SPI panel and CST3530 touch support.
endef

define Package/ucode-mod-lvgl/install
	$(INSTALL_DIR) $(1)/usr/lib/ucode $(1)/usr/share/ucode $(1)/usr/share/lvgl
	$(CP) $(PKG_INSTALL_DIR)/usr/lib/ucode/lv.so $(1)/usr/lib/ucode/
	$(CP) $(PKG_INSTALL_DIR)/usr/share/ucode/lvgl $(1)/usr/share/ucode/
	$(CP) $(PKG_INSTALL_DIR)/usr/share/lvgl/. $(1)/usr/share/lvgl/
	$(INSTALL_DATA) ./files/fonts/*.bin $(1)/usr/share/lvgl/fonts/
endef

$(eval $(call BuildPackage,ucode-mod-lvgl))
