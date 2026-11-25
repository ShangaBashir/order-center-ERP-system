#!/usr/bin/env bash
# Order Center ERP end-to-end suite runner.
#
#   e2e/run.sh [app-folder] [db-file] [-- extra playwright args]
#
# - app-folder: the ERP app to test (default: the repo this script lives in).
# - db-file:    an SQLite file to test against. It is COPIED; the original is never opened.
#               Leave empty (or "fresh") for a freshly seeded database.
#
# Everything runs in a temp copy: the app folder is copied, the DB copy is placed at
# <copy>/data/ordercenter.db, a test admin + test user are added to the COPY with the app's
# own hashPassword(), the server is started on a free localhost port, the tests run,
# and the server is stopped. The suite refuses any URL containing "ordercenteriq.com".
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_SRC="${1:-$(cd "$HERE/.." && pwd)}"
DB_SRC="${2:-fresh}"
shift $(( $# > 2 ? 2 : $# )) || true
[ "${1:-}" = "--" ] && shift

for v in "$APP_SRC" "$DB_SRC" "${BASE_URL:-}"; do
  case "$v" in *ordercenteriq.com*) echo "REFUSED: production URL/path ($v)"; exit 2;; esac
done
[ -f "$APP_SRC/server.js" ] && [ -f "$APP_SRC/db.js" ] || { echo "Not an ERP app folder: $APP_SRC"; exit 2; }
if [ "$DB_SRC" != "fresh" ] && [ ! -f "$DB_SRC" ]; then echo "DB file not found: $DB_SRC"; exit 2; fi

TMP_ROOT="${E2E_TMP:-${TMPDIR:-/tmp}}"
WORK="$(mktemp -d "$TMP_ROOT/erp-e2e.XXXXXX")"
APP="$WORK/app"
SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ "${E2E_KEEP:-0}" != "1" ]; then rm -rf "$WORK"; else echo "Kept work folder: $WORK"; fi
}
trap cleanup EXIT INT TERM

echo "== App:  $APP_SRC"
echo "== DB:   $DB_SRC"
echo "== Work: $WORK"

mkdir -p "$APP"
# Copy the app without its git data, test folder, node_modules or databases.
rsync -a --exclude '.git' --exclude 'e2e' --exclude 'node_modules' \
  --exclude 'data/*.db' --exclude 'data/*.db-*' --exclude 'data/backups' "$APP_SRC/" "$APP/"
mkdir -p "$APP/data"
if [ "$DB_SRC" != "fresh" ]; then
  cp "$DB_SRC" "$APP/data/ordercenter.db"
  # carry a WAL file along if one exists, so the copy is complete
  [ -f "$DB_SRC-wal" ] && cp "$DB_SRC-wal" "$APP/data/ordercenter.db-wal" || true
fi

if [ -d "$APP_SRC/node_modules/express" ]; then
  cp -R "$APP_SRC/node_modules" "$APP/node_modules"
else
  (cd "$APP" && npm ci --omit=dev --no-audit --no-fund >/dev/null)
fi

# Test accounts, created in the COPY with the app's own hashPassword().
export E2E_ADMIN_USER="e2eadmin" E2E_ADMIN_PASS="e2e-Admin-Pass-1"
export E2E_USER_USER="e2euser"   E2E_USER_PASS="e2e-User-Pass-1"
(cd "$APP" && node --no-warnings -e '
  const d = require("./db.js");
  const now = new Date().toISOString().split("T")[0];
  const add = (id, name, u, p, role) => {
    d.db.prepare("DELETE FROM users WHERE LOWER(username)=?").run(u);
    d.db.prepare("INSERT INTO users (id,name,username,password_hash,role,partner,active,created_at) VALUES (?,?,?,?,?,?,1,?)")
      .run(id, name, u, d.hashPassword(p), role, role === "admin" ? "Wazham" : "Staff", now);
  };
  add("usr_e2e_admin", "E2E Admin", process.env.E2E_ADMIN_USER, process.env.E2E_ADMIN_PASS, "admin");
  add("usr_e2e_user",  "E2E User",  process.env.E2E_USER_USER,  process.env.E2E_USER_PASS,  "user");
')

PORT="$(node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
(cd "$APP" && PORT="$PORT" exec node --no-warnings server.js >"$WORK/server.log" 2>&1) &
SERVER_PID=$!
export BASE_URL="http://127.0.0.1:$PORT"
for i in $(seq 1 50); do
  curl -sf "$BASE_URL/api/settings/exchange-rate" >/dev/null 2>&1 && break
  kill -0 "$SERVER_PID" 2>/dev/null || { echo "Server died:"; cat "$WORK/server.log"; exit 3; }
  sleep 0.2
done
echo "== Server pid $SERVER_PID on $BASE_URL"

export E2E_RUN_ID="$(date +%s)"
export E2E_DB_FILE="$APP/data/ordercenter.db"
export E2E_APP_DIR="$APP"
export E2E_DB_MODE="$([ "$DB_SRC" = "fresh" ] && echo fresh || echo copy)"
export E2E_APP_LABEL="${E2E_APP_LABEL:-$(basename "$APP_SRC")}"

set +e
(cd "$HERE" && npx playwright test "$@")
STATUS=$?
set -e
echo "== Server log tail:"; tail -n 15 "$WORK/server.log" || true
exit $STATUS
