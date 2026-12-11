#
# NeoPhoenix: a LuCI theme with a dark icon rail, a section sub-navigation,
# card-based content and light/dark modes.
#
# The stylesheet, templates and menu script are original work for this theme;
# the structural rules for LuCI's widgets follow luci-theme-bootstrap
# (Apache-2.0). Bundled third-party assets:
#   - Google Sans (variable weight, Latin subset), SIL Open Font License 1.1
#   - Lucide icons (SVG sprite subset), ISC License
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-theme-cortex
LUCI_NAME:=luci-theme-cortex
PKG_VERSION:=1.0.0
PKG_RELEASE:=11

LUCI_TITLE:=NeoPhoenix theme
LUCI_DESCRIPTION:=Card-based LuCI theme with a dark icon rail, section \
	sub-navigation, light/dark/auto modes and a bundled Google Sans font.
LUCI_DEPENDS:=+luci-base
LUCI_PKGARCH:=all

# csstidy mangles modern CSS (custom properties, :has(), color-mix), so it
# is off; Build/Prepare instead strips comments (keeping the /*! notice)
# and insignificant whitespace, nothing else.
LUCI_MINIFY_CSS:=0
# jsmin is off too: it treats a template literal as a plain string, so a
# backtick nested in ${...} flips its state and it strips spaces that
# belong to the string (`u-frow${c ? ` ${c}` : ''}` lost the space
# before the extra class).
LUCI_MINIFY_JS:=0

PKG_LICENSE:=Apache-2.0 OFL-1.1 ISC
PKG_LICENSE_FILES:=LICENSE

define Package/luci-theme-cortex/postrm
#!/bin/sh
case "$$1" in *upgrade*) exit 0 ;; esac
[ -n "$${IPKG_INSTROOT}" ] || {
	uci -q delete luci.themes.NeoPhoenix
	uci -q delete luci.themes.NeoPhoenixDark
	uci -q delete luci.themes.NeoPhoenixLight
	uci -q delete luci.themes.Cortex
	uci -q delete luci.themes.CortexDark
	uci -q delete luci.themes.CortexLight
	case "$$(uci -q get luci.main.mediaurlbase)" in
		/luci-static/cortex*)
			uci set luci.main.mediaurlbase=/luci-static/bootstrap ;;
	esac
	uci commit luci
	rm -f /tmp/luci-indexcache* /tmp/luci-modulecache/* >/dev/null 2>&1 || true
}
exit 0
endef

define Build/Prepare/luci-theme-cortex
	$(CP) $(CURDIR)/LICENSE $(PKG_BUILD_DIR)/
	$(FIND) $(PKG_BUILD_DIR)/htdocs -type f -name '*.css' | $(XARGS) perl -0777 -i -pe 's|/\*[^!].*?\*/||gs; s|^[ \t]+||gm; s|[ \t]+\n|\n|g; s|\n+|\n|g; s|([;{},])\n|\1|g; s|\n(?=[}])||g; s|\s*([{;,])\s*|\1|g; s|:\s+|:|g; s|\s*}\s*|}|g; s|;}|}|g'
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
