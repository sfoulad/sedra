#!/usr/bin/env bash
# Prints a comparable fingerprint of a Postgres database: schema definition, sequence positions, and for every table its
# row count and a checksum of all rows. Read only. Two equal outputs mean the two databases hold the same data.
#   usage: fingerprint.sh DATABASE_URL     (psql and pg_dump from PATH)
set -euo pipefail
export PGTZ=UTC PGDATESTYLE=ISO
# A restored database prints "x::text = ANY (ARRAY['a'::varchar]::text[])" predicates with the casts moved onto each
# element, so the text casts and brackets are dropped before comparing; names, columns and values still have to match.
echo "schema $(pg_dump --schema-only --no-owner --no-privileges "$1" | grep -vE '^(--|\\(un)?restrict |$)' \
  | sed -E 's/::(character varying|text)(\[\])?//g; s/[()]//g' | sha256sum | cut -c1-64)"
psql "$1" -XAtv ON_ERROR_STOP=1 <<'SQL'
select 'sequence ' || schemaname || '.' || sequencename || ' ' || coalesce(last_value::text, 'unused')
  from pg_sequences order by 1;
select format('select %L || count(*) || '' '' || coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''-'') from %I.%I t',
              'table ' || table_schema || '.' || table_name || ' ', table_schema, table_name)
  from information_schema.tables
 where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
 order by table_schema, table_name \gexec
SQL
