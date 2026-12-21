#!/bin/sh
set -eu

resolve_data_dir() {
  if [ -n "${BRIDGE_DATA_DIR:-}" ]; then
    printf '%s\n' "$BRIDGE_DATA_DIR"
    return
  fi
  if [ -n "${SQLITE_PATH:-}" ]; then
    dirname "$SQLITE_PATH"
    return
  fi
  if [ -d /data ]; then
    printf '%s\n' /data
    return
  fi
  printf '%s\n' ./data
}

DATA_DIR="$(resolve_data_dir)"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R bridge:bridge "$DATA_DIR"
  exec setpriv --reuid=bridge --regid=bridge --init-groups -- "$@"
fi

exec "$@"
