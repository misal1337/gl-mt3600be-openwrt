# The traffic history as it is now goes along. Called first, so that its files
# exist when the files to keep are collected (/etc/nlbwmon: keep.d). Flows and
# the devices' graphs only into the archive of a firmware update, never into a
# backup somebody downloads.
neophoenix_keep_save() {
	if [ -n "$IMAGE" ]; then
		/usr/sbin/neophoenix-keep save
		find /etc/neophoenix-keep -name '*.gz' 2>/dev/null >> "$1"
	else
		/usr/sbin/neophoenix-keep usage
	fi
}
sysupgrade_init_conffiles="neophoenix_keep_save $sysupgrade_init_conffiles"
