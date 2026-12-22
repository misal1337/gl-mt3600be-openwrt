#
# AmneziaWG kernel module, built from the official Amnezia sources
# (GPL-2.0) against this firmware's own kernel, so it always loads.
#
include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=amneziawg-linux-kernel-module
# upstream tag v3.1.20261113-02 (apk versions cannot have the -02)
PKG_VERSION:=3.1.20261113.2
PKG_RELEASE:=1

PKG_SOURCE_PROTO:=git
PKG_SOURCE_URL:=https://github.com/amnezia-vpn/amneziawg-linux-kernel-module.git
PKG_SOURCE_VERSION:=v3.1.20261113-02
PKG_MIRROR_HASH:=skip

PKG_LICENSE:=GPL-2.0-only
PKG_LICENSE_FILES:=COPYING

include $(INCLUDE_DIR)/package.mk

define KernelPackage/amneziawg
  SUBMENU:=Network Support
  TITLE:=AmneziaWG VPN kernel module
  URL:=https://amnezia.org/
  FILES:=$(PKG_BUILD_DIR)/src/amneziawg.ko
  DEPENDS:=+kmod-udptunnel4 +kmod-udptunnel6 \
	+kmod-crypto-lib-chacha20poly1305 +kmod-crypto-lib-curve25519
endef

define KernelPackage/amneziawg/description
 AmneziaWG: WireGuard with traffic obfuscation (junk packets, padding,
 custom headers, header protection) to get through DPI.
endef

define Build/Compile
	+$(KERNEL_MAKE) M="$(PKG_BUILD_DIR)/src" \
		WIREGUARD_VERSION="$(PKG_VERSION)" modules
endef

$(eval $(call KernelPackage,amneziawg))
