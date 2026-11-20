#!/usr/bin/env bash
set -euo pipefail

: "${OPENCDRE_APP_DB_PASSWORD:?OPENCDRE_APP_DB_PASSWORD must be set}"
: "${OPENCDRE_PROXY_DB_PASSWORD:?OPENCDRE_PROXY_DB_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_pw="$OPENCDRE_APP_DB_PASSWORD" \
  -v proxy_pw="$OPENCDRE_PROXY_DB_PASSWORD" <<-'EOSQL'
SET password_encryption = 'scram-sha-256';

SELECT format(
  'CREATE ROLE opencdre_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'app_pw'
) WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencdre_app') \gexec

SELECT format(
  'ALTER ROLE opencdre_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'app_pw'
) \gexec

SELECT format(
  'CREATE ROLE opencdre_proxy WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'proxy_pw'
) WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opencdre_proxy') \gexec

SELECT format(
  'ALTER ROLE opencdre_proxy WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD %L',
  :'proxy_pw'
) \gexec
EOSQL
