#!/bin/sh
set -eu
# A redeploy must never reset an active sender's daily budget, and a hosted
# server keeps accounts, agent credentials and sealed keys in the ledger.
if [ "${ENABLE_LIVE_SEND:-false}" = true ] || [ -n "${PUBLIC_URL:-}" ]; then
  if ! mountpoint -q /data || [ "${LEDGER_PATH:-}" != "/data/ledger.sqlite" ]; then
    echo "Live sends and hosted mode require a persistent /data mount and LEDGER_PATH=/data/ledger.sqlite." >&2
    exit 1
  fi
fi
if [ "$(id -u)" -eq 0 ]; then
  chown node:node /data
  chmod 700 /data
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
