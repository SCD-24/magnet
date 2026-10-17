#!/bin/sh
# DEV-ONLY: idempotently create the given private buckets on the dev MinIO.
# Usage: bootstrap-buckets.sh <bucket>...   (the compose `minio-init` service passes magnet-shared)
# Needs MINIO_ROOT_USER and MINIO_ROOT_PASSWORD; MINIO_ENDPOINT defaults to http://minio:9000.
# Safe to re-run: existing buckets are kept and their contents untouched.
set -eu

: "${MINIO_ROOT_USER:?MINIO_ROOT_USER is required}"
: "${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is required}"
endpoint="${MINIO_ENDPOINT:-http://minio:9000}"

tries=0
until mc alias set local "$endpoint" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 30 ]; then
    echo "minio at $endpoint did not become ready" >&2
    exit 1
  fi
  sleep 2
done

for bucket in "$@"; do
  mc mb --ignore-existing "local/$bucket"
  # Objects are only reachable with credentials or presigned URLs.
  mc anonymous set none "local/$bucket"
done
