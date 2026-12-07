#
# cortex-speedtest: internet speed test for the NeoPhoenix LuCI UI.
#
# A ucode client for the speedtest.net (Ookla) TCP protocol with parallel
# streams: no extra binaries. Only the server list comes over HTTPS (curl).
# rpcd object "cortex.speedtest" starts, cancels and reports tests, keeps a
# history (/etc/cortex/speedtest.jsonl, last 100, kept across sysupgrade)
# and stages the schedule (uci cortex-speedtest), which the init script
# turns into a crontab entry.
#
# kmod-cortex-speedtest (src/, GPL-2.0-only) moves the bulk data in the
# kernel: the client hands it the connected sockets and polls byte counters,
# so nothing is copied to userspace. It is not autoloaded; the client loads
# it on demand and falls back to its own userspace loop without it.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-speedtest
PKG_VERSION:=1.1
PKG_RELEASE:=2
PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Ankur Pandey <ankurpandeyvns@gmail.com>

include $(INCLUDE_DIR)/kernel.mk
include $(INCLUDE_DIR)/package.mk

define KernelPackage/cortex-speedtest
  SUBMENU:=Network Support
  TITLE:=In-kernel data path for the NeoPhoenix speed test
  FILES:=$(PKG_BUILD_DIR)/src/cortex_speedtest.ko
endef

define KernelPackage/cortex-speedtest/description
 Misc device /dev/cortex-speedtest: the speed-test client hands it its
 connected TCP sockets, and kernel threads discard the download
 (recvmsg MSG_TRUNC) and send the upload from a few random pages
 (MSG_SPLICE_PAGES), so no payload is copied to or from userspace.
 Root only, one session at a time. Not autoloaded: cortex-speedtest
 loads it when a test starts.
endef

define Package/cortex-speedtest
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Internet speed test (speedtest.net servers) for NeoPhoenix
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-socket +ucode-mod-ubus +ucode-mod-uci \
	+curl +rpcd +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/cortex-speedtest/description
 Measures latency, jitter, download and upload to the nearest
 speedtest.net server over parallel TCP streams, from ucode. Tests run at
 nice 10, one at a time, at most 60 s per phase. Results and the schedule
 are served by the rpcd object cortex.speedtest.
endef

define Package/cortex-speedtest/conffiles
/etc/config/cortex-speedtest
endef

define Build/Prepare
	mkdir -p $(PKG_BUILD_DIR)/src
	$(CP) ./src/* $(PKG_BUILD_DIR)/src/
endef

define Build/Configure
endef

define Build/Compile
	+$(KERNEL_MAKE) M=$(PKG_BUILD_DIR)/src modules
endef

define Package/cortex-speedtest/install
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/etc/init.d $(1)/etc/config $(1)/lib/upgrade/keep.d \
		$(1)/usr/share/ucode/cortex $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d
	$(INSTALL_BIN) ./files/cortex-speedtest.uc $(1)/usr/sbin/cortex-speedtest
	$(INSTALL_BIN) ./files/cortex-speedtest.init $(1)/etc/init.d/cortex-speedtest
	$(INSTALL_CONF) ./files/cortex-speedtest.config $(1)/etc/config/cortex-speedtest
	$(INSTALL_DATA) ./files/lib/cortex/speedtest.uc $(1)/usr/share/ucode/cortex/speedtest.uc
	$(INSTALL_DATA) ./files/rpcd-cortex-speedtest.uc $(1)/usr/share/rpcd/ucode/cortex-speedtest.uc
	$(INSTALL_DATA) ./files/acl-cortex-speedtest.json $(1)/usr/share/rpcd/acl.d/cortex-speedtest.json
	$(INSTALL_DATA) ./files/cortex-speedtest.keep $(1)/lib/upgrade/keep.d/cortex-speedtest
endef

define Package/cortex-speedtest/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-speedtest enable; /etc/init.d/cortex-speedtest restart; /etc/init.d/rpcd reload; }
exit 0
endef

define Package/cortex-speedtest/prerm
#!/bin/sh
# drop our crontab line
[ -n "$${IPKG_INSTROOT}" ] || {
	f=/etc/crontabs/root
	if [ -f $$f ] && grep -q '# cortex-speedtest' $$f; then
		grep -v '# cortex-speedtest' $$f | crontab -
	fi
}
exit 0
endef

$(eval $(call KernelPackage,cortex-speedtest))
$(eval $(call BuildPackage,cortex-speedtest))
