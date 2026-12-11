#
# nfqws: zapret's packet "desync" tool (DPI circumvention), built from the
# official zapret sources (bol-van/zapret, MIT). It changes the first
# packets of a connection on their way out (a decoy TLS hello, the real
# one split) so a provider's DPI cannot read the site name; no tunnel.
# Run by /usr/sbin/neophoenix-zapret (Dashboard › Zapret Unblocking).
#
include $(TOPDIR)/rules.mk

PKG_NAME:=zapret-nfqws
PKG_VERSION:=72.13
PKG_RELEASE:=2

PKG_SOURCE:=zapret-v$(PKG_VERSION).tar.gz
PKG_SOURCE_URL:=https://github.com/bol-van/zapret/releases/download/v$(PKG_VERSION)
PKG_HASH:=25c74e6c5f48963fa244c2955e76694a07c39447245a0457e2efdc74b3317e68
PKG_BUILD_DIR:=$(BUILD_DIR)/zapret-v$(PKG_VERSION)

# sec.h includes <sys/capability.h> (libcap's header; capget/capset
# themselves are in musl, so nothing links libcap at run time)
PKG_BUILD_DEPENDS:=libcap

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=docs/LICENSE.txt

include $(INCLUDE_DIR)/package.mk

define Package/zapret-nfqws
  SECTION:=net
  CATEGORY:=Network
  TITLE:=zapret nfqws (DPI circumvention)
  URL:=https://github.com/bol-van/zapret
  DEPENDS:=+libnetfilter-queue +libnfnetlink +libmnl +zlib +kmod-nft-queue
endef

define Package/zapret-nfqws/description
 nfqws from zapret: changes the first packets of outgoing connections
 (fake and split TLS hellos) so a provider's deep packet inspection cannot
 block sites by name.
endef

define Build/Compile
	+$(MAKE) -C $(PKG_BUILD_DIR)/nfq nfqws \
		CC="$(TARGET_CC)" OPTIMIZE="-Os" \
		CFLAGS="-std=gnu99 $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) -I$(STAGING_DIR)/usr/include" \
		LDFLAGS="$(TARGET_LDFLAGS) -L$(STAGING_DIR)/usr/lib"
endef

define Package/zapret-nfqws/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/nfq/nfqws $(1)/usr/bin/nfqws
endef

$(eval $(call BuildPackage,zapret-nfqws))
