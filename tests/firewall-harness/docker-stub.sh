#!/bin/sh
if [ "${1:-}" = inspect ]; then
  printf '{"smoke":{"IPAddress":"172.21.0.2"}}\n'
  exit 0
fi
exit 1
