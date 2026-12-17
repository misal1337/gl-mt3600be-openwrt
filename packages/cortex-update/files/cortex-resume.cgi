#!/bin/sh
# Signed in again after a firmware update (cortex-update): the page posts
# the one-time pass it got just before the install (cortex.update
# resume_pass); the router trades it for a new LuCI session and sets the
# login cookie itself (the old one is HttpOnly, a page script cannot
# replace it), then sends the browser to the dashboard. No pass, a wrong
# or an expired one: the login page, as before. The trade is a local ubus
# call as root; cortex.update resume is not open to the web.
# Licensed under the GNU General Public License v2.0 only.

# GET: the page asks whether the router has restarted since it got its pass
# (503: not yet, the install is still saving the settings)
if [ "$REQUEST_METHOD" != POST ]; then
	b=$(jsonfilter -q -i /etc/cortex-update/resume.json -e '@.boot' 2>/dev/null)
	if [ -n "$b" ] && [ "$b" = "$(cat /proc/sys/kernel/random/boot_id)" ]; then
		printf 'Status: 503 Service Unavailable\r\nCache-Control: no-store\r\n\r\n'
		exit 0
	fi
fi

tok=
len=${CONTENT_LENGTH:-0}
case "$len" in ''|*[!0-9]*) len=0 ;; esac
if [ "$REQUEST_METHOD" = POST ] && [ "$len" -gt 0 ] && [ "$len" -le 200 ]; then
	tok=$(head -c "$len" | sed -n 's/^token=\([0-9a-f]\{64\}\)$/\1/p')
fi

sid=
# right after the restart the web server can answer before rpcd has the object
[ -n "$tok" ] && ubus -t 30 wait_for cortex.update 2>/dev/null
[ -n "$tok" ] && sid=$(ubus call cortex.update resume "{\"token\":\"$tok\"}" 2>/dev/null | jsonfilter -q -e '@.sid')
case "$sid" in ''|*[!0-9a-f]*) sid= ;; esac

printf 'Status: 303 See Other\r\nCache-Control: no-store\r\n'
if [ -n "$sid" ]; then
	if [ "$HTTPS" = on ]; then n=sysauth_https; sec='; secure'; else n=sysauth_http; sec=; fi
	printf 'Set-Cookie: %s=%s; path=/cgi-bin/luci/; SameSite=strict; HttpOnly%s\r\n' "$n" "$sid" "$sec"
	printf 'Location: /cgi-bin/luci/admin/dashboard\r\n\r\n'
else
	printf 'Location: /cgi-bin/luci/\r\n\r\n'
fi
