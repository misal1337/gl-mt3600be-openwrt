#
# Realtek's own USB Ethernet driver (r8152, GPL-2.0), built against this
# firmware's kernel. It replaces the kernel's r8152, which on 6.12 knows the
# RTL8152/8153/8156 but not the RTL8157 (5G, mainline from 7.1) or the
# RTL8159 (10G, not in mainline). Chips: RTL8152 (100M), RTL8153/8154 (1G),
# RTL8156/8156B/8156BG (2.5G), RTL8157 (5G), RTL8159 (10G), also under OEM
# IDs (Lenovo, TP-Link, Microsoft, ...). Its config selector puts a dongle in
# Realtek mode (not the slower CDC NCM/ECM mode) when it is plugged in.
# Source: Realtek's release as mirrored on GitHub (wget/realtek-r8152-linux).
#
include $(TOPDIR)/rules.mk
include $(INCLUDE_DIR)/kernel.mk

PKG_NAME:=r8152-vendor
PKG_VERSION:=2.22.1.20261021
PKG_RELEASE:=1

PKG_SOURCE_PROTO:=git
PKG_SOURCE_URL:=https://github.com/wget/realtek-r8152-linux.git
PKG_SOURCE_VERSION:=v$(PKG_VERSION)
PKG_MIRROR_HASH:=skip

PKG_LICENSE:=GPL-2.0-only
PKG_LICENSE_FILES:=LICENSE

include $(INCLUDE_DIR)/package.mk

define KernelPackage/usb-net-rtl8152-vendor
  SUBMENU:=USB Support
  TITLE:=Realtek RTL8152/8153/8156/8157/8159 USB Ethernet (Realtek driver)
  URL:=https://www.realtek.com/
  DEPENDS:=+kmod-usb-net +kmod-mii
  CONFLICTS:=kmod-usb-net-rtl8152
  FILES:=$(PKG_BUILD_DIR)/r8152.ko
  AUTOLOAD:=$(call AutoProbe,r8152)
endef

define KernelPackage/usb-net-rtl8152-vendor/description
 Realtek's r8152 driver for USB 1G/2.5G/5G/10G Ethernet adapters,
 including the RTL8157 (5G) and RTL8159 (10G).
endef

define Build/Compile
	+$(KERNEL_MAKE) M="$(PKG_BUILD_DIR)" modules
endef

$(eval $(call KernelPackage,usb-net-rtl8152-vendor))
