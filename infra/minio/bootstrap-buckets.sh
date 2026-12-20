#!/bin/sh
set -eu

: "${MINIO_ROOT_USER:?MINIO_ROOT_USER is required}"
: "${MINIO_ROOT_PASSWORD:?MINIO_ROOT_PASSWORD is required}"
: "${MINIO_PLATFORM_API_PASSWORD:?MINIO_PLATFORM_API_PASSWORD is required}"
: "${MINIO_AGENT_WORKER_PASSWORD:?MINIO_AGENT_WORKER_PASSWORD is required}"
: "${MINIO_COMPUTER_RUNTIME_PASSWORD:?MINIO_COMPUTER_RUNTIME_PASSWORD is required}"
: "${MINIO_MEMORY_ENGINE_PASSWORD:?MINIO_MEMORY_ENGINE_PASSWORD is required}"
endpoint="${MINIO_ENDPOINT:-http://minio:9000}"

SHARED_BUCKET="${SHARED_FILES_S3_BUCKET:-magnet-shared}"
MIN_SECRET_LENGTH=8
CHECKPOINT_PREFIX=step-checkpoints
CHECKPOINT_EXPIRE_DAYS=7
RUNTIME_PREFIX=shared
policy_dir="$(mktemp -d)"
trap 'rm -rf "$policy_dir"' EXIT

require_length() {
  if [ "${#2}" -lt "$MIN_SECRET_LENGTH" ]; then
    echo "$1 must be at least $MIN_SECRET_LENGTH characters" >&2
    exit 1
  fi
}

wait_for_minio() {
  tries=0
  until mc alias set local "$endpoint" "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 30 ]; then
      echo "minio at $endpoint did not become ready" >&2
      exit 1
    fi
    sleep 2
  done
}

worker_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$SHARED_BUCKET"],
  "Condition":{"StringLike":{"s3:prefix":["$CHECKPOINT_PREFIX/*"]}}}]}
EOF
}

platform_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$SHARED_BUCKET"]},
 {"Effect":"Deny","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]}]}
EOF
}

runtime_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/*"]},
 {"Effect":"Allow","Action":["s3:PutObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$RUNTIME_PREFIX/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket","s3:GetBucketVersioning"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET"]},
 {"Effect":"Deny","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]}]}
EOF
}

memory_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::$SHARED_BUCKET/*"]},
 {"Effect":"Deny","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]}]}
EOF
}

provision_user() {
  user="$1"
  password="$2"
  policy="$3"
  "${policy}_policy" >"$policy_dir/$user.json"
  mc admin user add local "$user" "$password" >/dev/null
  mc admin policy create local "$user" "$policy_dir/$user.json" >/dev/null
  info="$(mc admin user info local "$user")"
  case "$info" in
    *"PolicyName: $user") return 0 ;;
    *"PolicyName: $user"[[:space:]]*) return 0 ;;
  esac
  mc admin policy attach local "$user" --user "$user" >/dev/null
}

require_length MINIO_PLATFORM_API_PASSWORD "$MINIO_PLATFORM_API_PASSWORD"
require_length MINIO_AGENT_WORKER_PASSWORD "$MINIO_AGENT_WORKER_PASSWORD"
require_length MINIO_COMPUTER_RUNTIME_PASSWORD "$MINIO_COMPUTER_RUNTIME_PASSWORD"
require_length MINIO_MEMORY_ENGINE_PASSWORD "$MINIO_MEMORY_ENGINE_PASSWORD"
wait_for_minio

for bucket in "$@"; do
  mc mb --ignore-existing "local/$bucket"
  mc anonymous set none "local/$bucket"
done

rules="$(mc ilm rule ls "local/$SHARED_BUCKET" 2>/dev/null || true)"
case "$rules" in
  *"$CHECKPOINT_PREFIX/"*) ;;
  *) mc ilm rule add --prefix "$CHECKPOINT_PREFIX/" --expire-days "$CHECKPOINT_EXPIRE_DAYS" \
       "local/$SHARED_BUCKET" >/dev/null ;;
esac

provision_user magnet-platform-api "$MINIO_PLATFORM_API_PASSWORD" platform
provision_user magnet-agent-worker "$MINIO_AGENT_WORKER_PASSWORD" worker
provision_user magnet-computer-runtime "$MINIO_COMPUTER_RUNTIME_PASSWORD" runtime
provision_user magnet-memory-engine "$MINIO_MEMORY_ENGINE_PASSWORD" memory
