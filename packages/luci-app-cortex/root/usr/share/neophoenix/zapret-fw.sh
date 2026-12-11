#!/bin/sh
# fw4 script include: the Zapret fast-path exemption after each firewall load
[ -x /usr/sbin/neophoenix-zapret ] && /usr/sbin/neophoenix-zapret fastpath
exit 0
