#!/bin/sh
set -eu
export PGDATA=/pg/data
mkdir -p /pg/socket
chmod 700 /pg/socket
initdb -D "$PGDATA" -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=reject
cat > "$PGDATA/pg_hba.conf" <<'HBA'
local all postgres trust
host practice learner 127.0.0.1/32 trust
host all all 0.0.0.0/0 reject
HBA
pg_ctl -D "$PGDATA" -o "-k /pg/socket -c listen_addresses=''" -w start
psql -X -h /pg/socket -U postgres -v ON_ERROR_STOP=1 postgres <<'SQL'
CREATE ROLE learner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 10;
CREATE DATABASE practice;
REVOKE ALL ON DATABASE practice FROM PUBLIC;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE practice TO learner;
ALTER ROLE learner SET statement_timeout='5s';
ALTER ROLE learner SET idle_in_transaction_session_timeout='5min';
ALTER ROLE learner SET search_path=public;
\connect practice
ALTER SCHEMA public OWNER TO learner;
SQL
pg_ctl -D "$PGDATA" -m fast -w stop
exec postgres -D "$PGDATA" -k /pg/socket -c listen_addresses=127.0.0.1 -c max_connections=20 -c shared_buffers=48MB -c temp_file_limit=64MB
