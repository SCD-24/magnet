#!/bin/bash
# Idempotent database/role bootstrap. Runs both as the Compose postgres initdb
# script (docker-entrypoint, unix socket) and as the k8s db-bootstrap Job, where
# PGHOST/PGPORT/PGPASSWORD (libpq env) select the target server. Safe to re-run:
# roles/databases are created only if missing, passwords are always re-applied.
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER is required}"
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
: "${COMPUTER_RUNTIME_DB_PASSWORD:?COMPUTER_RUNTIME_DB_PASSWORD is required}"
: "${TOOL_REGISTRY_DB_PASSWORD:?TOOL_REGISTRY_DB_PASSWORD is required}"
: "${POLICY_GUARD_DB_PASSWORD:?POLICY_GUARD_DB_PASSWORD is required}"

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
  -v task_scheduler_pw="$TASK_SCHEDULER_DB_PASSWORD" \
  -v computer_runtime_pw="$COMPUTER_RUNTIME_DB_PASSWORD" \
  -v tool_registry_pw="$TOOL_REGISTRY_DB_PASSWORD" \
  -v policy_guard_pw="$POLICY_GUARD_DB_PASSWORD" <<'EOSQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'temporal', :'temporal_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'temporal') \gexec
ALTER ROLE temporal LOGIN PASSWORD :'temporal_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'keycloak', :'keycloak_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keycloak') \gexec
ALTER ROLE keycloak LOGIN PASSWORD :'keycloak_pw';
-- magnet runs db/migrations: CREATEROLE for the NOLOGIN schema-owner roles, and
-- createrole_self_grant (PG16) so it can SET to them for ALTER ... OWNER TO.
-- CREATEDB is re-applied by the ALTER (not only CREATE ROLE) so volumes created
-- before it was granted pick it up; `pnpm test` creates per-package databases.
SELECT format('CREATE ROLE %I LOGIN CREATEROLE CREATEDB PASSWORD %L', 'magnet', :'magnet_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet') \gexec
ALTER ROLE magnet LOGIN CREATEROLE CREATEDB PASSWORD :'magnet_pw';
ALTER ROLE magnet SET createrole_self_grant = 'set, inherit';
-- Per-service dev roles; 0012 grants each the matching NOLOGIN privilege role.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_event_ingestion', :'event_ingestion_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_event_ingestion') \gexec
ALTER ROLE magnet_event_ingestion LOGIN PASSWORD :'event_ingestion_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_platform_api', :'platform_api_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') \gexec
ALTER ROLE magnet_platform_api LOGIN PASSWORD :'platform_api_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_runtime', :'runtime_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_runtime') \gexec
ALTER ROLE magnet_runtime LOGIN PASSWORD :'runtime_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_agent_worker', :'agent_worker_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') \gexec
ALTER ROLE magnet_agent_worker LOGIN PASSWORD :'agent_worker_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_memory_engine', :'memory_engine_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_memory_engine') \gexec
ALTER ROLE magnet_memory_engine LOGIN PASSWORD :'memory_engine_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_agent_registry', :'agent_registry_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_registry') \gexec
ALTER ROLE magnet_agent_registry LOGIN PASSWORD :'agent_registry_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_task_scheduler', :'task_scheduler_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_task_scheduler') \gexec
ALTER ROLE magnet_task_scheduler LOGIN PASSWORD :'task_scheduler_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_computer_runtime', :'computer_runtime_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_computer_runtime') \gexec
ALTER ROLE magnet_computer_runtime LOGIN PASSWORD :'computer_runtime_pw';
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_tool_registry', :'tool_registry_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_tool_registry') \gexec
ALTER ROLE magnet_tool_registry LOGIN PASSWORD :'tool_registry_pw';
-- policy-guard login: plain LOGIN, no CREATEROLE/CREATEDB/SUPERUSER/BYPASSRLS. Its
-- policy_owner membership is granted by migration 0108, not here.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'magnet_policy_guard', :'policy_guard_pw')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_policy_guard') \gexec
ALTER ROLE magnet_policy_guard LOGIN PASSWORD :'policy_guard_pw';
SELECT 'CREATE DATABASE temporal OWNER temporal'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'temporal') \gexec
SELECT 'CREATE DATABASE temporal_visibility OWNER temporal'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'temporal_visibility') \gexec
SELECT 'CREATE DATABASE keycloak OWNER keycloak'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'keycloak') \gexec
SELECT 'CREATE DATABASE magnet OWNER magnet'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'magnet') \gexec
SELECT 'CREATE DATABASE magnet_test OWNER magnet'
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'magnet_test') \gexec
-- pgvector is not a trusted extension; create it as superuser so 0001's
-- CREATE EXTENSION IF NOT EXISTS is a no-op for the non-superuser migrator.
\connect magnet
CREATE EXTENSION IF NOT EXISTS vector;
\connect magnet_test
CREATE EXTENSION IF NOT EXISTS vector;
-- Same for the per-package test databases that `pnpm test` creates (magnet has
-- CREATEDB): every CREATE DATABASE copies template1, so they inherit vector.
\connect template1
CREATE EXTENSION IF NOT EXISTS vector;
EOSQL
