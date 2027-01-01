# The traffic history as it is now goes along. Saved first, so that the files
# exist when the files to keep are collected (/etc/nlbwmon: keep.d). Flows and
# the devices' graphs are added to that list after it was made, and only for
# the archive of a firmware update, never for a backup somebody downloads.
neophoenix_keep_save() {
	if [ -n "$IMAGE" ]; then
		/usr/sbin/neophoenix-keep save
	else
		/usr/sbin/neophoenix-keep usage
	fi
}
neophoenix_keep_list() {
	[ -z "$IMAGE" ] || find /etc/neophoenix-keep -name '*.gz' 2>/dev/null >> "$1"
}
sysupgrade_init_conffiles="neophoenix_keep_save $sysupgrade_init_conffiles neophoenix_keep_list"
