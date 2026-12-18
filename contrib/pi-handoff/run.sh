#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
: "${PI_BIN:?}" "${CAPSULE_PI_DIR:?}" "${FABRIC_BRIDGE:?}" "${FABRIC_BIN:?}"
export CENTAUR_TARGET="${CENTAUR_TARGET:-$(cd ../.. && pwd)/target/debug}"
unset PGHOST PGHOSTADDR PGDATABASE PGOPTIONS PGUSER PGPASSWORD PGSERVICE PGSSLMODE
export PGPORT=5432
tmp=$(mktemp -d /tmp/pi-db.XXXXXXXX)
cleanup() {
  if test -f "$tmp/data/postmaster.pid"; then
    pg_ctl -D "$tmp/data" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
initdb -D "$tmp/data" -U pi_demo --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
pg_ctl -D "$tmp/data" -l "$tmp/db.log" -o "-c listen_addresses='' -k $tmp -p 5432" -w start >/dev/null
for db in pi_demo pi_session; do createdb -h "$tmp" -U pi_demo "$db"; done
node revoke.mjs "$tmp"
dropdb -h "$tmp" -U pi_demo pi_demo
createdb -h "$tmp" -U pi_demo pi_demo
node demo.mjs "$tmp"
