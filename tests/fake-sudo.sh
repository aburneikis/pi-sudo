#!/bin/bash
# Mimics `sudo -k -S -p PROMPT -- COMMAND...` without becoming root.
[[ $1 == -k && $2 == -S && $3 == -p && $5 == -- ]] || { echo "fake sudo: unexpected arguments: $*" >&2; exit 1; }
prompt=$4
shift 5
for _ in 1 2 3; do
  printf %s "$prompt" >&2
  read -r password || { echo "sudo: no password was provided" >&2; exit 1; }
  [[ $password == right ]] && exec "$@"
  echo "Sorry, try again." >&2
done
exit 1
