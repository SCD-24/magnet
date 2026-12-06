#!/bin/sh
# DEV-ONLY: idempotently create the given private buckets on the dev store (PGSTY Silo, a MinIO
# fork that keeps the MINIO_* variables and the `mc admin` API), then one MinIO-style user
# and policy per service that reaches the shared-files bucket (so no service needs root).
# Usage: bootstrap-buckets.sh <bucket>...   (the compose `minio-init` service passes magnet-shared)
# The service policies name SHARED_FILES_S3_BUCKET (default magnet-shared), as the services do.
# Needs MINIO_ROOT_USER, MINIO_ROOT_PASSWORD and one password per service user:
# MINIO_PLATFORM_API_PASSWORD, MINIO_AGENT_WORKER_PASSWORD, MINIO_COMPUTER_RUNTIME_PASSWORD,
# MINIO_MEMORY_ENGINE_PASSWORD
# (at least 8 characters each). MINIO_ENDPOINT defaults to http://minio:9000.
# Safe to re-run: existing buckets and objects are untouched; users get the current password and
# policies the current document.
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
# Checkpoints belong to no user and no release row, so no sweep reaches them: the store expires
# them (#1430 R7, decision D5).
CHECKPOINT_EXPIRE_DAYS=7
RUNTIME_PREFIX=shared
policy_dir="$(mktemp -d)"
trap 'rm -rf "$policy_dir"' EXIT

# Fail before touching MinIO when a service password is too short for MinIO to accept.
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

# Prefix-limited access of agent-worker (the untrusted tier): checkpointed tool results only.
# ListBucket (this prefix only) lets a missing checkpoint read as 404 instead of 403.
worker_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]},
 {"Effect":"Allow","Action":["s3:ListBucket"],"Resource":["arn:aws:s3:::$SHARED_BUCKET"],
  "Condition":{"StringLike":{"s3:prefix":["$CHECKPOINT_PREFIX/*"]}}}]}
EOF
}

# platform-api reads, writes and deletes every shared-file object (keys <user>/<ulid>), never the
# worker's checkpoints.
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

# computer-runtime (and the VMs holding its presigned URLs) reads any shared-file object and only
# writes under shared/. It also deletes an object an agent delete or overwrite orphans, which may be
# a platform-api upload (<user>/<ulid>), so Delete covers every key but the checkpoints. HEAD of a
# missing object needs ListBucket to read as 404. GetBucketVersioning (on the bucket only) lets the
# retention sweep check that the bucket is unversioned before it deletes anything (#1430, R8).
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

# memory-engine reads every shared-file object (uploads <user>/<ulid> and shared/...) to index it,
# never the worker's checkpoints. It writes, deletes and lists nothing, so a missing object reads
# as AccessDenied, not 404.
memory_policy() {
  cat <<EOF
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["s3:GetObject"],"Resource":["arn:aws:s3:::$SHARED_BUCKET/*"]},
 {"Effect":"Deny","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],
  "Resource":["arn:aws:s3:::$SHARED_BUCKET/$CHECKPOINT_PREFIX/*"]}]}
EOF
}

# Create or update the user (a new password replaces the old one), its policy, and attach it
# once. `mc admin policy attach` errors when the policy is already attached, so check first and
# let any other failure stop the script.
provision_user() {
  user="$1"
  password="$2"
  policy="$3"
  "${policy}_policy" >"$policy_dir/$user.json"
  mc admin user add local "$user" "$password" >/dev/null
  mc admin policy create local "$user" "$policy_dir/$user.json" >/dev/null
  # The Silo image has no grep (ubi-micro): match the `PolicyName: <user>` line with a shell pattern.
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
  # Objects are only reachable with credentials or presigned URLs.
  mc anonymous set none "local/$bucket"
done

# Expire the worker's checkpoints after CHECKPOINT_EXPIRE_DAYS. The rule names this prefix only
# (a rule with no prefix would expire the shared files), and the bucket is unversioned, so an
# expiry removes the bytes. Adding a rule appends one every time, so add one only
# when the bucket's rules do not already name the prefix. The Silo image has no grep: match with
# a shell pattern.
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
