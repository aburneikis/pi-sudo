#!/bin/sh
# SUDO_ASKPASS for everything pi starts: a real password request is the only reliable sign that a script uses sudo.
echo "pi-sudo: sudo is not available here. Use the sudo tool instead, or if you do not have it, report that root is needed." >&2
exit 1
