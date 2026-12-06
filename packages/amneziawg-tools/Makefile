#
# awg: the AmneziaWG configuration tool, from the official Amnezia sources.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=amneziawg-tools
PKG_VERSION:=3.1.20260812
PKG_RELEASE:=1

PKG_SOURCE_PROTO:=git
PKG_SOURCE_URL:=https://github.com/amnezia-vpn/amneziawg-tools.git
PKG_SOURCE_VERSION:=v$(PKG_VERSION)
PKG_MIRROR_HASH:=skip

PKG_LICENSE:=GPL-2.0-only
PKG_LICENSE_FILES:=COPYING

include $(INCLUDE_DIR)/package.mk

MAKE_PATH:=src
MAKE_VARS += PLATFORM=linux

define Package/amneziawg-tools
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=VPN
  TITLE:=AmneziaWG configuration tool (awg)
  URL:=https://amnezia.org/
  DEPENDS:=+kmod-amneziawg
endef

define Package/amneziawg-tools/description
 The awg tool, which configures AmneziaWG interfaces (like wg).
endef

define Build/Compile
	+$(MAKE_VARS) $(MAKE) -C $(PKG_BUILD_DIR)/src \
		CC="$(TARGET_CC)" CFLAGS='-I uapi/linux $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) -std=gnu11 -D_GNU_SOURCE -DRUNSTATEDIR="\"/var/run\""' \
		LDFLAGS="$(TARGET_LDFLAGS)" PLATFORM=linux WITH_WGQUICK=no WITH_BASHCOMPLETION=no WITH_SYSTEMDUNITS=no wg
endef

define Package/amneziawg-tools/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/src/wg $(1)/usr/bin/awg
endef

$(eval $(call BuildPackage,amneziawg-tools))
