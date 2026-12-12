#
# NeoPhoenix views: dashboard, devices, client list, ports, topology, insights
# (nlbwmon) and events (logread), built on LuCI's existing ubus/rpc calls.
# Styled by luci-theme-cortex; basic fallback tokens under other themes.
#

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-cortex
LUCI_NAME:=luci-app-cortex
PKG_VERSION:=1.0.0
PKG_RELEASE:=26

LUCI_TITLE:=NeoPhoenix network views
LUCI_DESCRIPTION:=Dashboard, devices, client list with actions, ports, \
	topology, traffic insights and an event log.
LUCI_DEPENDS:=+luci-base +luci-theme-cortex +ucode-mod-socket
LUCI_PKGARCH:=all
# csstidy is off (see luci-theme-cortex); comments and insignificant
# whitespace are stripped instead.
LUCI_MINIFY_CSS:=0
# jsmin is off too: it treats a template literal as a plain string, so a
# backtick nested in ${...} flips its state and it strips spaces that
# belong to the string (`u-frow${c ? ` ${c}` : ''}` lost the space
# before the extra class).
LUCI_MINIFY_JS:=0

define Build/Prepare/luci-app-cortex
	$(FIND) $(PKG_BUILD_DIR)/htdocs -type f -name '*.css' | $(XARGS) perl -0777 -i -pe 's|/\*[^!].*?\*/||gs; s|^[ \t]+||gm; s|[ \t]+\n|\n|g; s|\n+|\n|g; s|([;{},])\n|\1|g; s|\n(?=[}])||g; s|\s*([{;,])\s*|\1|g; s|:\s+|:|g; s|\s*}\s*|}|g; s|;}|}|g'
endef

PKG_LICENSE:=Apache-2.0

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
