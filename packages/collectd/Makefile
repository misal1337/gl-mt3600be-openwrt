#
# Copyright (C) 2006-2016 OpenWrt.org
#
# This is free software, licensed under the GNU General Public License v2.
# See /LICENSE for more information.
#

# NeoPhoenix: the packages feed's collectd 5.12.1 (openwrt-25.12, commit
# 40286ea), only the plugins the image has. On 2026-12-15 the feed lost
# collectd for aarch64_cortex-a53 (its build failed: "Some plugins are missing
# dependencies") and no image could be made. PKG_RELEASE 100 so the image
# takes this one when the feed has it again with the same version; a newer one
# of the feed is taken instead (5.12.3 since 2026-12-19).

include $(TOPDIR)/rules.mk

PKG_NAME:=collectd
PKG_VERSION:=5.12.1
PKG_RELEASE:=100

PKG_SOURCE:=$(PKG_NAME)-$(PKG_VERSION).tar.bz2
PKG_SOURCE_URL:=https://github.com/collectd/collectd/releases/download/collectd-$(PKG_VERSION)
PKG_HASH:=d4b70449d0baeebecbe7c1f77c834d575a10faf112bceb36cee2753032d04b5e

PKG_FIXUP:=autoreconf
PKG_REMOVE_FILES:=aclocal.m4 libltdl/aclocal.m4
PKG_MAINTAINER:=Hannu Nyman <hannu.nyman@iki.fi>
PKG_CPE_ID:=cpe:/a:collectd:collectd
PKG_LICENSE:=MIT GPL-2.0-or-later
PKG_LICENSE_FILES:=COPYING

PKG_INSTALL:=1
PKG_BUILD_PARALLEL:=1
PKG_BUILD_FLAGS:=no-mips16
PKG_BUILD_DEPENDS:=PACKAGE_collectd-mod-write-prometheus:protobuf-c/host

PKG_CONFIG_DEPENDS:= \
	PACKAGE_COLLECTD_ENCRYPTED_NETWORK \
	PACKAGE_COLLECTD_DEBUG_OUTPUT_ENABLE

COLLECTD_PLUGINS_DISABLED:= \
	amqp \
	amqp1 \
	apple_sensors \
	aquaero \
	barometer \
	battery \
	buddyinfo \
	capabilities \
	ceph \
	cgroups \
	cpusleep \
	curl_jolokia \
	curl_json \
	curl_xml \
	dbi \
	dcpmm \
	dpdkevents \
	dpdkstat \
	dpdk_telemetry \
	drbd \
	fhcount \
	genericjmx \
	gmond \
	gps \
	gpu_nvidia \
	grpc \
	hddtemp \
	hugepages \
	infiniband \
	intel_pmu \
	intel_rdt \
	ipc \
	ipmi \
	ipstats \
	ipvs \
	java \
	logparser \
	log_logstash \
	lvm \
	lpar \
	madwifi \
	mbmon \
	mcelog \
	md \
	mdevents \
	memcachec \
	memcached \
	mic \
	monitorus \
	multimeter \
	netapp \
	netstat_udp \
	nfs \
	notify_desktop \
	notify_email \
	notify_nagios \
	numa \
	onewire \
	openldap \
	openvz \
	oracle \
	ovs_events \
	ovs_stats \
	pcie_errors \
	perl \
	pf \
	pinba \
	procevent \
	python \
	redfish \
	redis \
	rrdcached \
	serial \
	sigrok \
	slurm \
	snmp_agent \
	synproxy \
	sysevent \
	tape \
	tokyotyrant \
	turbostat \
	uuid \
	varnish \
	virt \
	vserver \
	write_influxdb_udp \
	write_kafka \
	write_log \
	write_mongodb \
	write_redis \
	write_riemann \
	write_sensu \
	write_stackdriver \
	write_syslog \
	write_tsdb \
	xencpu \
	xmms \
	zfs_arc \
	zone \
	zookeeper

COLLECTD_PLUGINS_SELECTED:= \
	apache \
	apcups \
	ascent \
	bind \
	chrony \
	conntrack \
	contextswitch \
	cpu \
	cpufreq \
	csv \
	curl \
	df \
	dhcpleases \
	disk \
	dns \
	email \
	entropy \
	ethstat \
	exec \
	filecount \
	fscache \
	interface \
	ipstatistics \
	iptables \
	irq \
	iwinfo \
	load \
	logfile \
	lua \
	match_empty_counter \
	match_hashed \
	match_regex \
	match_timediff \
	match_value \
	memory \
	modbus \
	mqtt \
	mysql \
	netlink \
	network \
	nginx \
	ntpd \
	nut \
	olsrd \
	openvpn \
	ping \
	postgresql \
	powerdns \
	processes \
	protocols \
	routeros \
	rrdtool \
	sensors \
	smart \
	snmp \
	snmp6 \
	statsd \
	swap \
	syslog \
	table \
	tail \
	tail_csv \
	tcpconns \
	teamspeak2 \
	ted \
	thermal \
	threshold \
	ubi \
	unixsock \
	uptime \
	users \
	vmem \
	wireless \
	write_graphite \
	write_http \
	write_prometheus

PKG_CONFIG_DEPENDS:= \
	$(patsubst %,CONFIG_PACKAGE_collectd-mod-%,$(subst _,-,$(COLLECTD_PLUGINS_SELECTED))) \

include $(INCLUDE_DIR)/package.mk
include $(INCLUDE_DIR)/kernel.mk
# collectd-mod-mysql needs iconv
include $(INCLUDE_DIR)/nls.mk

define Package/collectd/Default
  SECTION:=utils
  CATEGORY:=Utilities
  TITLE:=Lightweight system statistics collection daemon
  URL:=https://collectd.org/
endef

define Package/collectd
$(call Package/collectd/Default)
  DEPENDS:= +libpthread \
	  +zlib \
	  +libltdl \
	  +jshn
  MENU:=1
endef

define Package/collectd/description
 collectd is a small daemon which collects system information periodically
 and provides mechanismns to store the values in a variety of ways.
endef

define Package/collectd/config
	config PACKAGE_COLLECTD_ENCRYPTED_NETWORK
	bool "Enable ability to use encrypted networking"
	default n
	depends on PACKAGE_collectd
	select PACKAGE_collectd-mod-network

	config PACKAGE_COLLECTD_DEBUG_OUTPUT_ENABLE
	bool "Enable debug output"
	default n
	depends on PACKAGE_collectd
	help
	  Enables the compiler option that collectd is compiled with
	  debugging support. This is used at development stages to get
	  more messages from the collectd during development.
endef

# common configure args
CONFIGURE_ARGS+= \
	--disable-werror \
	--enable-daemon \
	--with-nan-emulation \
	--with-libyajl=no \
	--without-perl-bindings

CONFIGURE_VARS+= \
	CFLAGS="$$$$CFLAGS $(FPIC)" \
	LDFLAGS="$$$$LDFLAGS -lm -lz" \
	KERNEL_DIR="$(LINUX_DIR)"

ifneq ($(CONFIG_PACKAGE_COLLECTD_ENCRYPTED_NETWORK),)
CONFIGURE_ARGS+= \
	--with-libgcrypt=$(STAGING_DIR)/usr
CONFIGURE_VARS+= \
	GCRYPT_LIBS="-lgcrypt"
else
CONFIGURE_ARGS+= \
	--without-libgcrypt
endif

ifeq ($(CONFIG_PACKAGE_COLLECTD_DEBUG_OUTPUT_ENABLE),y)
CONFIGURE_ARGS+= \
	--enable-debug
else
CONFIGURE_ARGS+= \
	--disable-debug
endif

CONFIGURE_PLUGIN= \
	$(foreach m, $(1), \
		$(if $(CONFIG_PACKAGE_collectd-mod-$(subst _,-,$(m))),--enable-$(m),--disable-$(m)) \
	)

CONFIGURE_ARGS+= \
	$(call CONFIGURE_PLUGIN,$(COLLECTD_PLUGINS_SELECTED)) \
	$(call CONFIGURE_PLUGIN,$(COLLECTD_PLUGINS_DISABLED)) \

# exception: mod-ascent needs libxml2
ifneq ($(CONFIG_PACKAGE_collectd-mod-ascent),)
  CONFIGURE_VARS+= \
	CPPFLAGS="$$$$CPPFLAGS -I$(STAGING_DIR)/usr/include/libxml2"
endif

ifneq ($(CONFIG_BIG_ENDIAN),)
  CONFIGURE_ARGS+= --with-fp-layout=endianflip
else
  CONFIGURE_ARGS+= --with-fp-layout=nothing
endif

ifneq ($(CONFIG_PACKAGE_collectd-mod-postgresql),)
  CONFIGURE_ARGS+= --with-libpq="$(STAGING_DIR)/usr/"
endif

ifneq ($(CONFIG_PACKAGE_collectd-mod-mysql),)
  CONFIGURE_ARGS+= --with-libmysql="$(STAGING_DIR)/usr/"
endif

# exception: mod-netlink needs libnetlink from iproute
ifneq ($(CONFIG_PACKAGE_collectd-mod-netlink),)
  CONFIGURE_ARGS+= --with-libnetlink="$(STAGING_DIR)/usr"
endif

# exception: mod-modbus needs libmodbus
ifneq ($(CONFIG_PACKAGE_collectd-mod-modbus),)
  CONFIGURE_ARGS+= --with-libmodbus="$(STAGING_DIR)/usr"
endif

# exception: mod-rrdtool needs rrdtool-1.0.x
ifneq ($(CONFIG_PACKAGE_collectd-mod-rrdtool),)
  CONFIGURE_ARGS+= --with-librrd="$(STAGING_DIR)/usr/lib/rrdtool-1.0"
endif

# exception: mod-smart needs libatasmart and libudev
ifneq ($(CONFIG_PACKAGE_collectd-mod-smart),)
  CONFIGURE_ARGS+= \
	--with-libatasmart="$(STAGING_DIR)/usr" \
	--with-libudev="$(STAGING_DIR)/usr"
endif

# exception: mod-disk needs libudev
ifneq ($(CONFIG_PACKAGE_collectd-mod-disk),)
  CONFIGURE_ARGS+= \
	--with-libudev="$(STAGING_DIR)/usr"
endif

define Package/collectd/conffiles
/etc/collectd.conf
/etc/config/collectd
endef

define Package/collectd/install
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) $(PKG_INSTALL_DIR)/usr/sbin/collectd $(1)/usr/sbin/

	$(INSTALL_DIR) $(1)/usr/share/collectd
	$(INSTALL_DATA) $(PKG_INSTALL_DIR)/usr/share/collectd/types.db $(1)/usr/share/collectd/

	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/collectd.init $(1)/etc/init.d/collectd

	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) files/collectd.uci $(1)/etc/config/collectd
endef

# 1: plugin name
# 2: plugin title/description
# 3: files
# 4: extra dependency
define BuildPlugin

  PKG_CONFIG_DEPENDS+= CONFIG_PACKAGE_collectd-mod-$(1)

  define Package/collectd-mod-$(1)
  $$(call Package/collectd/Default)
    TITLE:=$(2) plugin
    DEPENDS:= collectd $(4)
  endef

  define Package/collectd-mod-$(1)/install
	$(INSTALL_DIR) $$(1)/usr/lib/collectd
	for m in $(3); do \
		$(CP) \
			$(PKG_INSTALL_DIR)/usr/lib/collectd/$$$$$$$${m}.so \
			$$(1)/usr/lib/collectd/ ; \
	done
	if [ -f ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json ]; then \
		$(INSTALL_DIR) $$(1)/usr/share/collectd/plugin ; \
		$(INSTALL_DATA) ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json \
			$$(1)/usr/share/collectd/plugin/$(subst -,_,$(1)).json ; \
	fi
  endef

  $$(eval $$(call BuildPackage,collectd-mod-$(1)))

endef

define BuildScriptLuaPlugin
  PKG_CONFIG_DEPENDS+= CONFIG_PACKAGE_collectd-mod-$(1)

  define Package/collectd-mod-$(1)
  $$(call Package/collectd/Default)
    TITLE:=$(2) plugin
    DEPENDS:= $(4)
  endef

  define Package/collectd-mod-$(1)/install
	$(INSTALL_DIR) $$(1)/usr/lib/collectd-mod-lua
	for m in $(3); do \
		${INSTALL_DATA} \
			./files/lua-scripts/$$$$$$$${m}.lua $$(1)/usr/lib/collectd-mod-lua/ ; \
	done
	if [ -f ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json ]; then \
		$(INSTALL_DIR) $$(1)/usr/share/collectd/plugin ; \
		$(INSTALL_DATA) ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json \
			$$(1)/usr/share/collectd/plugin/$(subst -,_,$(1)).json ; \
	fi
  endef

  $$(eval $$(call BuildPackage,collectd-mod-$(1)))

endef

define BuildScriptPlugin
  PKG_CONFIG_DEPENDS+= CONFIG_PACKAGE_collectd-mod-$(1)

  define Package/collectd-mod-$(1)
  $$(call Package/collectd/Default)
    TITLE:=$(2) plugin
    DEPENDS:= $(4)
  endef

  define Package/collectd-mod-$(1)/install
	$(INSTALL_DIR) $$(1)/usr/libexec/collectd
	for m in $(3); do \
		${INSTALL_BIN} \
			./files/exec-scripts/$$$$$$$${m}.sh $$(1)/usr/libexec/collectd/ ; \
	done
	if [ -f ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json ]; then \
		$(INSTALL_DIR) $$(1)/usr/share/collectd/plugin ; \
		$(INSTALL_DATA) ./files/usr/share/collectd/plugin/$(subst -,_,$(1)).json \
			$$(1)/usr/share/collectd/plugin/$(subst -,_,$(1)).json ; \
	fi
  endef

  $$(eval $$(call BuildPackage,collectd-mod-$(1)))

endef

$(eval $(call BuildPackage,collectd))

#$(eval $(call BuildPlugin,NAME,DESCRIPTION,FILES,DEPENDENCIES))
$(eval $(call BuildPlugin,conntrack,connection tracking table size input,conntrack,))
$(eval $(call BuildPlugin,cpu,CPU input,cpu,))
#$(eval $(call BuildPlugin,dbi,relational database input,dbi,+PACKAGE_collectd-mod-dbi:libdbi))
$(eval $(call BuildPlugin,interface,network interfaces input,interface,))
$(eval $(call BuildPlugin,iwinfo,libiwinfo wireless statistics,iwinfo,+PACKAGE_collectd-mod-iwinfo:libiwinfo))
$(eval $(call BuildPlugin,load,system load input,load,))
$(eval $(call BuildPlugin,memory,physical memory usage input,memory,))
$(eval $(call BuildPlugin,network,network input/output,network,+PACKAGE_COLLECTD_ENCRYPTED_NETWORK:libgcrypt))
$(eval $(call BuildPlugin,rrdtool,RRDtool output,rrdtool,+PACKAGE_collectd-mod-rrdtool:librrd1))

