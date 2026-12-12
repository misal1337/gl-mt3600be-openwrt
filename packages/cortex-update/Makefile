#
# cortex-update: firmware updates for the NeoPhoenix LuCI UI, UniFi style.
#
# A ucode CLI asks GitHub for the project's latest release once a day
# (cron, cached, within the unauthenticated rate limit), downloads the
# sysupgrade image into /tmp on request, checks it against the release's
# SHA256SUMS and with sysupgrade -T, and starts sysupgrade (settings kept).
# The image's own platform code makes the first boot a trial that falls
# back to the previous firmware if it does not come up healthy.
#
# Dev builds (the owner's, with an SSH key in the image) never install by
# themselves, and a manual install needs an explicit flavour confirmation.
# rpcd object "cortex.update" serves the web UI's popup and Firmware tab.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-update
PKG_VERSION:=1.0
PKG_RELEASE:=10
PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Ankur Pandey <ankurpandeyvns@gmail.com>

include $(INCLUDE_DIR)/package.mk

define Package/cortex-update
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Firmware updates from GitHub releases for NeoPhoenix
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-ubus +ucode-mod-uci \
	+curl +ca-bundle +fwtool +rpcd +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/cortex-update/description
 Checks the project's latest GitHub release daily, shows its changelog in
 the NeoPhoenix web UI, and downloads, verifies (SHA-256, fwtool metadata,
 sysupgrade -T) and installs it with sysupgrade, keeping the settings.
 Automatic installation is opt-in and only for release builds.
endef

define Package/cortex-update/conffiles
/etc/config/cortex-update
endef

define Build/Compile
endef

define Package/cortex-update/install
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/etc/init.d $(1)/etc/config $(1)/lib/upgrade/keep.d \
		$(1)/usr/share/ucode/cortex $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d \
		$(1)/etc/uci-defaults $(1)/usr/libexec
	$(INSTALL_BIN) ./files/cortex-update.uc $(1)/usr/sbin/cortex-update
	$(INSTALL_BIN) ./files/neophoenix-essentials $(1)/usr/libexec/neophoenix-essentials
	$(INSTALL_BIN) ./files/neophoenix-reset $(1)/usr/libexec/neophoenix-reset
	$(INSTALL_BIN) ./files/cortex-update.init $(1)/etc/init.d/cortex-update
	$(INSTALL_CONF) ./files/cortex-update.config $(1)/etc/config/cortex-update
	$(INSTALL_DATA) ./files/lib/cortex/update.uc $(1)/usr/share/ucode/cortex/update.uc
	$(INSTALL_DATA) ./files/rpcd-cortex-update.uc $(1)/usr/share/rpcd/ucode/cortex-update.uc
	$(INSTALL_DATA) ./files/acl-cortex-update.json $(1)/usr/share/rpcd/acl.d/cortex-update.json
	$(INSTALL_DIR) $(1)/www/cgi-bin
	$(INSTALL_BIN) ./files/cortex-resume.cgi $(1)/www/cgi-bin/cortex-resume
	$(INSTALL_DATA) ./files/cortex-update.keep $(1)/lib/upgrade/keep.d/cortex-update
endef

define Package/cortex-update/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-update enable; /etc/init.d/cortex-update restart; /etc/init.d/rpcd reload; }
exit 0
endef

define Package/cortex-update/prerm
#!/bin/sh
# drop our crontab line
[ -n "$${IPKG_INSTROOT}" ] || {
	f=/etc/crontabs/root
	if [ -f $$f ] && grep -q '# cortex-update' $$f; then
		grep -v '# cortex-update' $$f | crontab -
	fi
	/etc/init.d/cortex-update disable
}
exit 0
endef

$(eval $(call BuildPackage,cortex-update))
