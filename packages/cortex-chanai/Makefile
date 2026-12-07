#
# cortex-chanai: Channel AI for the NeoPhoenix LuCI UI (UniFi-style channel
# optimisation for a single router).
#
# A ucode daemon (procd, nice 10) samples the current channel of each
# running radio once a minute (nl80211 survey and station counters, in
# RAM), and in the nightly window or on "Optimize now" scans, scores the
# allowed channels and moves the radio by CSA (hostapd ubus
# switch_channel), with post-checks and rollback. It never restarts
# hostapd, netifd or Wi-Fi, never changes width or transmit power, and
# only offers DFS channels when the phy reports radar detection. rpcd
# object cortex.chanai serves the status, history, settings and actions.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-chanai
PKG_VERSION:=1.0
PKG_RELEASE:=4
PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Ankur Pandey <ankurpandeyvns@gmail.com>

include $(INCLUDE_DIR)/package.mk

define Package/cortex-chanai
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Channel AI (automatic Wi-Fi channel optimisation) for NeoPhoenix
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-log +ucode-mod-nl80211 +ucode-mod-ubus +ucode-mod-uci \
	+ucode-mod-uloop +rpcd +rpcd-mod-ucode +cortex-speedtest
  PKGARCH:=all
endef

define Package/cortex-chanai/description
 Picks a quieter channel for each Wi-Fi radio from a passive per-minute
 survey of the current channel and a short off-channel scan in the
 nightly window (or on demand), and moves the radio there by channel
 switch announcement. Defers while the phone line is in use or Wi-Fi
 clients are busy, checks the result and rolls back. Served by the rpcd
 object cortex.chanai. Uses the schedule helpers of cortex-speedtest.
endef

define Package/cortex-chanai/conffiles
/etc/config/cortex-chanai
endef

define Build/Compile
endef

define Package/cortex-chanai/install
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/etc/init.d $(1)/etc/config $(1)/lib/upgrade/keep.d \
		$(1)/usr/share/ucode/cortex/chanai $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d
	$(INSTALL_BIN) ./files/cortex-chanai.uc $(1)/usr/sbin/cortex-chanai
	$(INSTALL_BIN) ./files/cortex-chanai.init $(1)/etc/init.d/cortex-chanai
	$(INSTALL_CONF) ./files/cortex-chanai.config $(1)/etc/config/cortex-chanai
	$(INSTALL_DATA) ./files/lib/cortex/chanai.uc $(1)/usr/share/ucode/cortex/chanai.uc
	$(INSTALL_DATA) ./files/lib/cortex/chanai/engine.uc $(1)/usr/share/ucode/cortex/chanai/engine.uc
	$(INSTALL_DATA) ./files/lib/cortex/chanai/sys.uc $(1)/usr/share/ucode/cortex/chanai/sys.uc
	$(INSTALL_DATA) ./files/rpcd-cortex-chanai.uc $(1)/usr/share/rpcd/ucode/cortex-chanai.uc
	$(INSTALL_DATA) ./files/acl-cortex-chanai.json $(1)/usr/share/rpcd/acl.d/cortex-chanai.json
	$(INSTALL_DATA) ./files/cortex-chanai.keep $(1)/lib/upgrade/keep.d/cortex-chanai
endef

define Package/cortex-chanai/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-chanai enable; /etc/init.d/cortex-chanai restart; /etc/init.d/rpcd reload; }
exit 0
endef

define Package/cortex-chanai/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-chanai stop; /etc/init.d/cortex-chanai disable; }
exit 0
endef

$(eval $(call BuildPackage,cortex-chanai))
