# NeoPhoenix: a libcurl with HTTP/3 (QUIC), for DNS over HTTP/3 only.
# OpenWrt's libcurl has none. This one goes to a folder of its own,
# /usr/lib/neophoenix/h3, and only an https-dns-proxy started with -q loads it
# (LD_LIBRARY_PATH, set by its init script: ci/build.sh). Everything else on
# the router (curl, the repeater, certificates, DNS over HTTPS without HTTP/3)
# keeps OpenWrt's own libcurl.
# At every security check: is there a newer curl?
include $(TOPDIR)/rules.mk

PKG_NAME:=neophoenix-h3
PKG_VERSION:=8.24.0
PKG_RELEASE:=1

PKG_SOURCE:=curl-$(PKG_VERSION).tar.xz
PKG_SOURCE_URL:=https://github.com/curl/curl/releases/download/curl-$(subst .,_,$(PKG_VERSION))/ \
	https://curl.se/download/
PKG_HASH:=fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174
PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)/curl-$(PKG_VERSION)

PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=COPYING
PKG_CPE_ID:=cpe:/a:haxx:libcurl

PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

define Package/neophoenix-h3
  SECTION:=libs
  CATEGORY:=Libraries
  TITLE:=libcurl with HTTP/3, for DNS over HTTP/3
  URL:=https://curl.se/
  DEPENDS:=+libopenssl +libnghttp2 +libnghttp3 +libngtcp2 +zlib +ca-bundle
endef

define Package/neophoenix-h3/description
  libcurl with HTTP/3 in /usr/lib/neophoenix/h3, used by https-dns-proxy for
  the DNS servers that are asked over HTTP/3.
endef

TARGET_CFLAGS += $(FPIC)
TARGET_LDFLAGS += -Wl,--gc-sections

CONFIGURE_ARGS += \
	--enable-shared --disable-static \
	--disable-debug --disable-docs --disable-manual --disable-ares \
	--enable-ipv6 --enable-http --enable-proxy --enable-verbose \
	--disable-ftp --disable-file --disable-ldap --disable-ldaps --disable-rtsp \
	--disable-dict --disable-telnet --disable-tftp --disable-pop3 --disable-imap \
	--disable-smb --disable-smtp --disable-gopher --disable-mqtt --disable-ipfs \
	--without-libpsl --without-libidn2 --without-libssh2 --without-librtmp \
	--without-zstd --without-brotli --without-gssapi --without-ca-path \
	--with-ca-bundle=/etc/ssl/certs/ca-certificates.crt \
	--with-openssl="$(STAGING_DIR)/usr" \
	--with-zlib="$(STAGING_DIR)/usr" \
	--with-nghttp2="$(STAGING_DIR)/usr" \
	--with-nghttp3="$(STAGING_DIR)/usr" \
	--with-ngtcp2="$(STAGING_DIR)/usr"

# without HTTP/3 it would be of no use: configure only leaves it out
define Build/Configure
	$(call Build/Configure/Default)
	grep -q '^#define USE_NGTCP2 1' $(PKG_BUILD_DIR)/lib/curl_config.h
	grep -q '^#define USE_NGHTTP3 1' $(PKG_BUILD_DIR)/lib/curl_config.h
endef

define Build/Compile
	+$(MAKE) $(PKG_JOBS) -C $(PKG_BUILD_DIR)/lib libcurl.la
endef

define Package/neophoenix-h3/install
	$(INSTALL_DIR) $(1)/usr/lib/neophoenix/h3
	$(CP) $(PKG_BUILD_DIR)/lib/.libs/libcurl.so.4* $(1)/usr/lib/neophoenix/h3/
endef

$(eval $(call BuildPackage,neophoenix-h3))
