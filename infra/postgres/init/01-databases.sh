#!/bin/bash
set -euo pipefail

: "${TEMPORAL_DB_PASSWORD:?TEMPORAL_DB_PASSWORD is required}"
: "${KEYCLOAK_DB_PASSWORD:?KEYCLOAK_DB_PASSWORD is required}"
: "${MAGNET_DB_PASSWORD:?MAGNET_DB_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v temporal_pw="$TEMPORAL_DB_PASSWORD" \
  -v keycloak_pw="$KEYCLOAK_DB_PASSWORD" \
  -v magnet_pw="$MAGNET_DB_PASSWORD" <<'EOSQL'
CREATE ROLE temporal LOGIN PASSWORD :'temporal_pw';
CREATE ROLE keycloak LOGIN PASSWORD :'keycloak_pw';
-- magnet runs db/migrations: CREATEROLE for the NOLOGIN schema-owner roles, and
-- createrole_self_grant (PG16) so it can SET to them for ALTER ... OWNER TO.
CREATE ROLE magnet LOGIN CREATEROLE PASSWORD :'magnet_pw';
ALTER ROLE magnet SET createrole_self_grant = 'set, inherit';
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
CREATE DATABASE keycloak OWNER keycloak;
CREATE DATABASE magnet OWNER magnet;
-- pgvector is not a trusted extension; create it as superuser so 0001's
-- CREATE EXTENSION IF NOT EXISTS is a no-op for the non-superuser migrator.
\connect magnet
CREATE EXTENSION IF NOT EXISTS vector;
EOSQL
