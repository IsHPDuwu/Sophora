#!/bin/sh
set -eu

if [ "${RUN_MIGRATIONS:-false}" = "true" ]; then
  echo "[sophora-api] Running Alembic migrations..."
  alembic upgrade head
fi

exec "$@"
