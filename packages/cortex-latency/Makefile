#
# cortex-latency: internet latency for the NeoPhoenix LuCI UI (UniFi's
# Google / Microsoft / Cloudflare latency strip).
#
# A ucode daemon (procd, nice 10) probes a few hosts every minute: ICMP
# echo, or the TCP handshake time to port 443 for hosts that drop ICMP.
# History is kept in RAM (/tmp/cortex-latency, the last day). Favicons are
# fetched by the router with curl (HTTPS, small limits), checked by their
# magic bytes (no SVG) and served to the UI as data: URIs by the rpcd
# object cortex.latency; they are kept in /etc/cortex/latency-icons/.
#
include $(TOPDIR)/rules.mk

PKG_NAME:=cortex-latency
PKG_VERSION:=1.0
PKG_RELEASE:=3
PKG_LICENSE:=GPL-2.0-only
PKG_MAINTAINER:=Ankur Pandey <ankurpandeyvns@gmail.com>

include $(INCLUDE_DIR)/package.mk

define Package/cortex-latency
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Internet latency monitor (Google, Microsoft, Cloudflare) for NeoPhoenix
  DEPENDS:=+ucode +ucode-mod-fs +ucode-mod-socket +ucode-mod-uci \
	+curl +rpcd +rpcd-mod-ucode
  PKGARCH:=all
endef

define Package/cortex-latency/description
 Measures the latency, jitter and loss from the router to a few internet
 hosts (Google, Microsoft and Cloudflare by default, up to 6, editable)
 every minute, by ICMP echo or by TCP connect time to port 443. Served,
 with the hosts' favicons, by the rpcd object cortex.latency.
endef

define Package/cortex-latency/conffiles
/etc/config/cortex-latency
endef

define Build/Compile
endef

define Package/cortex-latency/install
	$(INSTALL_DIR) $(1)/usr/sbin $(1)/etc/init.d $(1)/etc/config $(1)/lib/upgrade/keep.d \
		$(1)/usr/share/ucode/cortex $(1)/usr/share/rpcd/ucode $(1)/usr/share/rpcd/acl.d
	$(INSTALL_BIN) ./files/cortex-latency.uc $(1)/usr/sbin/cortex-latency
	$(INSTALL_BIN) ./files/cortex-latency.init $(1)/etc/init.d/cortex-latency
	$(INSTALL_CONF) ./files/cortex-latency.config $(1)/etc/config/cortex-latency
	$(INSTALL_DATA) ./files/lib/cortex/latency.uc $(1)/usr/share/ucode/cortex/latency.uc
	$(INSTALL_DATA) ./files/rpcd-cortex-latency.uc $(1)/usr/share/rpcd/ucode/cortex-latency.uc
	$(INSTALL_DATA) ./files/acl-cortex-latency.json $(1)/usr/share/rpcd/acl.d/cortex-latency.json
	$(INSTALL_DATA) ./files/cortex-latency.keep $(1)/lib/upgrade/keep.d/cortex-latency
endef

define Package/cortex-latency/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-latency enable; /etc/init.d/cortex-latency restart; /etc/init.d/rpcd reload; }
exit 0
endef

define Package/cortex-latency/prerm
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || { /etc/init.d/cortex-latency stop; /etc/init.d/cortex-latency disable; }
exit 0
endef

$(eval $(call BuildPackage,cortex-latency))
