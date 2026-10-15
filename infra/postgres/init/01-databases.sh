#!/bin/bash
set -euo pipefail

: "${TEMPORAL_DB_PASSWORD:?TEMPORAL_DB_PASSWORD is required}"
: "${KEYCLOAK_DB_PASSWORD:?KEYCLOAK_DB_PASSWORD is required}"
: "${MAGNET_DB_PASSWORD:?MAGNET_DB_PASSWORD is required}"
: "${EVENT_INGESTION_DB_PASSWORD:?EVENT_INGESTION_DB_PASSWORD is required}"
: "${PLATFORM_API_DB_PASSWORD:?PLATFORM_API_DB_PASSWORD is required}"
: "${RUNTIME_DB_PASSWORD:?RUNTIME_DB_PASSWORD is required}"
: "${AGENT_WORKER_DB_PASSWORD:?AGENT_WORKER_DB_PASSWORD is required}"
: "${MEMORY_ENGINE_DB_PASSWORD:?MEMORY_ENGINE_DB_PASSWORD is required}"
: "${AGENT_REGISTRY_DB_PASSWORD:?AGENT_REGISTRY_DB_PASSWORD is required}"
: "${TASK_SCHEDULER_DB_PASSWORD:?TASK_SCHEDULER_DB_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v temporal_pw="$TEMPORAL_DB_PASSWORD" \
  -v keycloak_pw="$KEYCLOAK_DB_PASSWORD" \
  -v magnet_pw="$MAGNET_DB_PASSWORD" \
  -v event_ingestion_pw="$EVENT_INGESTION_DB_PASSWORD" \
  -v platform_api_pw="$PLATFORM_API_DB_PASSWORD" \
  -v runtime_pw="$RUNTIME_DB_PASSWORD" \
  -v agent_worker_pw="$AGENT_WORKER_DB_PASSWORD" \
  -v memory_engine_pw="$MEMORY_ENGINE_DB_PASSWORD" \
  -v agent_registry_pw="$AGENT_REGISTRY_DB_PASSWORD" \
  -v task_scheduler_pw="$TASK_SCHEDULER_DB_PASSWORD" <<'EOSQL'
CREATE ROLE temporal LOGIN PASSWORD :'temporal_pw';
CREATE ROLE keycloak LOGIN PASSWORD :'keycloak_pw';
-- magnet runs db/migrations: CREATEROLE for the NOLOGIN schema-owner roles, and
-- createrole_self_grant (PG16) so it can SET to them for ALTER ... OWNER TO.
CREATE ROLE magnet LOGIN CREATEROLE PASSWORD :'magnet_pw';
ALTER ROLE magnet SET createrole_self_grant = 'set, inherit';
-- Per-service dev roles; 0012 grants each the matching NOLOGIN privilege role.
CREATE ROLE magnet_event_ingestion LOGIN PASSWORD :'event_ingestion_pw';
CREATE ROLE magnet_platform_api LOGIN PASSWORD :'platform_api_pw';
CREATE ROLE magnet_runtime LOGIN PASSWORD :'runtime_pw';
CREATE ROLE magnet_agent_worker LOGIN PASSWORD :'agent_worker_pw';
CREATE ROLE magnet_memory_engine LOGIN PASSWORD :'memory_engine_pw';
CREATE ROLE magnet_agent_registry LOGIN PASSWORD :'agent_registry_pw';
CREATE ROLE magnet_task_scheduler LOGIN PASSWORD :'task_scheduler_pw';
CREATE DATABASE temporal OWNER temporal;
CREATE DATABASE temporal_visibility OWNER temporal;
CREATE DATABASE keycloak OWNER keycloak;
CREATE DATABASE magnet OWNER magnet;
-- pgvector is not a trusted extension; create it as superuser so 0001's
-- CREATE EXTENSION IF NOT EXISTS is a no-op for the non-superuser migrator.
\connect magnet
CREATE EXTENSION IF NOT EXISTS vector;
EOSQL
