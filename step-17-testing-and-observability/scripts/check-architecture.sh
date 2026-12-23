#!/usr/bin/env bash
#
# Architecture check for step-17-testing-and-observability.
#
# What this check cannot catch:
# - It is a text search, not a TypeScript parser. Aliases, re-exports, dynamic
#   import(), generated code and runtime construction can cross a boundary
#   without matching these patterns.
# - It cannot prove tenant isolation, that every SQL query has an org_id filter,
#   or that row-level security is enabled. It checks only the named source-level
#   boundaries.
# - It cannot tell a real secret from a placeholder, and it does not scan
#   .dev.vars, CI files, the Cloudflare configuration or Git history for secrets.
# - It cannot check dependencies, package scripts, bindings, SQL migrations or
#   database policies.
# - It cannot verify a tool input schema that is assembled indirectly or by
#   composition. The orgId/userId check reads inputSchema blocks and schemas
#   named *Input.
# - It does not run the app, the tests or the eval set.
#
# It fails (non-zero) when a required folder or file is missing, when a search
# cannot run, or when a rule finds a crossing outside the files it allows.

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || {
  echo "[ERROR] Could not enter the step folder." >&2
  exit 2
}

failures=0
errors=0

require_dir() {
  if [ ! -d "$1" ]; then
    echo "[ERROR] Required folder is missing: $1" >&2
    errors=$((errors + 1))
  fi
}

require_file() {
  if [ ! -f "$1" ]; then
    echo "[ERROR] Required file is missing: $1" >&2
    errors=$((errors + 1))
  fi
}

# Run a search. Exit 0 with output is a violation; exit 1 is no match; any
# other exit is a broken search and must fail the check.
record() {
  local rule="$1"
  shift
  local output status
  output="$("$@" 2>&1)"
  status=$?
  if [ "$status" -eq 0 ]; then
    if [ -n "$output" ]; then
      echo "[FAIL] $rule"
      printf '%s\n' "$output" | sed 's/^/  /'
      failures=$((failures + 1))
    else
      echo "[PASS] $rule"
    fi
  elif [ "$status" -eq 1 ]; then
    echo "[PASS] $rule"
  else
    echo "[ERROR] $rule: search failed with exit $status" >&2
    if [ -n "$output" ]; then
      printf '%s\n' "$output" | sed 's/^/  /' >&2
    fi
    errors=$((errors + 1))
  fi
}

# Like record, but removes allowed matches before deciding. The filter is an
# extended regular expression applied to each matching line.
record_filtered() {
  local rule="$1"
  local filter="$2"
  shift 2
  local output status filtered filter_status
  output="$("$@" 2>&1)"
  status=$?
  if [ "$status" -eq 1 ]; then
    echo "[PASS] $rule"
    return
  fi
  if [ "$status" -ne 0 ]; then
    echo "[ERROR] $rule: search failed with exit $status" >&2
    if [ -n "$output" ]; then
      printf '%s\n' "$output" | sed 's/^/  /' >&2
    fi
    errors=$((errors + 1))
    return
  fi
  filtered="$(printf '%s\n' "$output" | grep -vE "$filter")"
  filter_status=$?
  if [ "$filter_status" -gt 1 ]; then
    echo "[ERROR] $rule: filter failed with exit $filter_status" >&2
    errors=$((errors + 1))
    return
  fi
  if [ -n "$filtered" ]; then
    echo "[FAIL] $rule"
    printf '%s\n' "$filtered" | sed 's/^/  /'
    failures=$((failures + 1))
  else
    echo "[PASS] $rule"
  fi
}

for directory in \
  src \
  scripts \
  test \
  widgets \
  widgets/order-form \
  widgets/orders-table \
  widgets/sales-chart \
  widgets/task-status \
  widgets/shared
do
  require_dir "$directory"
done

for file in \
  src/database.ts \
  src/tenant.ts \
  src/tenant-router.ts \
  src/user-state.ts \
  src/company-settings.ts \
  src/auth.ts \
  src/index.ts \
  scripts/migrate.ts
do
  require_file "$file"
done

if [ "$errors" -gt 0 ]; then
  echo "Architecture check could not run: required paths are missing." >&2
  exit 2
fi

# 1. Database driver and transaction boundary.
record_filtered \
  "Rule 1a: only src/database.ts may import pg at runtime" \
  '^[^:]+:[0-9]+:[[:space:]]*import[[:space:]]+type' \
  grep -RInE --include='*.ts' --exclude='database.ts' \
    '^[[:space:]]*import([[:space:]]+type)?[[:space:]].*from[[:space:]]+["'\'']pg["'\'']' src

record \
  "Rule 1a: no require(\"pg\") outside src/database.ts" \
  grep -RInE --include='*.ts' --exclude='database.ts' \
    'require[[:space:]]*\([[:space:]]*["'\'']pg["'\'']' src

record_filtered \
  "Rule 1b: only src/database.ts may open or close a transaction or set the tenant (ROLLBACK TO SAVEPOINT is allowed)" \
  'ROLLBACK[[:space:]]+TO[[:space:]]+SAVEPOINT' \
  grep -RInE --include='*.ts' --exclude='database.ts' \
    '(^|[^A-Za-z_])(BEGIN|COMMIT|ROLLBACK|set_config)([^A-Za-z_]|$)' src

record \
  "Rule 1b: only src/tenant-router.ts may call forTenant or withTransaction" \
  grep -RInE --include='*.ts' --exclude='database.ts' --exclude='tenant-router.ts' \
    '(^|[^A-Za-z0-9_])(forTenant|withTransaction)[[:space:]]*\(' src

record \
  "Rule 1b: only src/database.ts may create a pg Client" \
  grep -RInE --include='*.ts' --exclude='database.ts' \
    'new[[:space:]]+Client[[:space:]]*\(' src

# 2. Tenant key and Durable Object name boundary.
record \
  "Rule 2a: only src/tenant.ts may define tenantKey or tenantObjectName" \
  grep -RInE --include='*.ts' --exclude='tenant.ts' \
    '(function|const|let|var)[[:space:]]+(tenantKey|tenantObjectName)([^A-Za-z0-9_]|$)' src

record_filtered \
  "Rule 2a: only src/tenant.ts may build raw org: keys or object names" \
  '^[^:]+:[0-9]+:[[:space:]]*(\*|//|/\*)' \
  grep -RIn --include='*.ts' --exclude='tenant.ts' 'org:' src

record \
  "Rule 2b: only src/company-settings.ts may use the settings KV binding" \
  grep -RIn --include='*.ts' --exclude='company-settings.ts' \
    'learn_mcp_step_17_settings' src

record \
  "Rule 2c: only src/user-state.ts may resolve a Durable Object" \
  grep -RInE --include='*.ts' --exclude='user-state.ts' \
    '\.(getByName|idFromName)[[:space:]]*\(' src

record_filtered \
  "Rule 2c: src/user-state.ts must resolve objects with tenantObjectName" \
  'tenantObjectName' \
  grep -nE '\.(getByName|idFromName)[[:space:]]*\(' src/user-state.ts

# 3. Secret-reading boundary.
record \
  "Rule 3a: only src/auth.ts may read BETTER_AUTH_SECRET" \
  grep -RIn --include='*.ts' --exclude='auth.ts' \
    'env\.BETTER_AUTH_SECRET' src

record \
  "Rule 3b: only src/index.ts may read CONFIRMATION_HMAC_KEY" \
  grep -RIn --include='*.ts' --exclude='index.ts' \
    'env\.CONFIRMATION_HMAC_KEY' src

record \
  "Rule 3c: only scripts/migrate.ts may use process.env" \
  grep -RIn --include='*.ts' --exclude='migrate.ts' \
    'process\.env' scripts

record \
  "Rule 3c: only scripts/migrate.ts may read .dev.vars directly" \
  grep -RInE --include='*.ts' --exclude='migrate.ts' \
    'readFile(Sync)?\(.*\.dev\.vars' scripts

# 4. Folder import boundary.
record_filtered \
  "Rule 4a: src must not import scripts/, test/ or widgets/ source" \
  'widgets/dist/' \
  grep -RInE --include='*.ts' \
    'from[[:space:]]+["'\''](\.\./)+(scripts|test|widgets)/' src

record \
  "Rule 4a: src must not import node:* or use process" \
  grep -RInE --include='*.ts' \
    'from[[:space:]]+["'\'']node:|require\([[:space:]]*["'\'']node:|(^|[^A-Za-z0-9_])process\.' src

record \
  "Rule 4b: widgets must not import server, scripts, tests, pg, cloudflare:* or node:*" \
  grep -RInE --include='*.ts' --include='*.tsx' --exclude-dir=dist \
    'from[[:space:]]+["'\'']([^"'\'']*/)?(src|scripts|test)/|from[[:space:]]+["'\''](pg|cloudflare:[^"'\'']*|node:[^"'\'']*)["'\'']' \
    widgets

record_filtered \
  "Rule 4c: scripts must not import test/ or widgets/ source" \
  'widgets/dist/' \
  grep -RInE --include='*.ts' \
    'from[[:space:]]+["'\''](\.\./)+(test|widgets)/' scripts

# 5. Tool inputs never carry the tenant.
record \
  "Rule 5: no tool input schema may have an orgId or userId field" \
  awk '
function brace_delta(s,   i, c, n) {
  n = 0
  for (i = 1; i <= length(s); i++) {
    c = substr(s, i, 1)
    if (c == "{") n++
    else if (c == "}") n--
  }
  return n
}
/inputSchema[[:space:]]*:/ {
  in_schema = 1
  depth = brace_delta($0)
  if ($0 ~ /(^|[^A-Za-z0-9_])(orgId|userId)([^A-Za-z0-9_]|$)/) print FILENAME ":" FNR ": " $0
  if (depth <= 0) in_schema = 0
  next
}
in_schema {
  if ($0 ~ /(^|[^A-Za-z0-9_])(orgId|userId)([^A-Za-z0-9_]|$)/) print FILENAME ":" FNR ": " $0
  depth += brace_delta($0)
  if (depth <= 0) in_schema = 0
  next
}
/const[[:space:]]+[A-Za-z_][A-Za-z0-9_]*Input[[:space:]]*=[[:space:]]*z\.object\(/ {
  in_input = 1
  depth = brace_delta($0)
  if ($0 ~ /(^|[^A-Za-z0-9_])(orgId|userId)([^A-Za-z0-9_]|$)/) print FILENAME ":" FNR ": " $0
  if (depth <= 0) in_input = 0
  next
}
in_input {
  if ($0 ~ /(^|[^A-Za-z0-9_])(orgId|userId)([^A-Za-z0-9_]|$)/) print FILENAME ":" FNR ": " $0
  depth += brace_delta($0)
  if (depth <= 0) in_input = 0
  next
}
' src/*.ts

if [ "$errors" -gt 0 ]; then
  echo "Architecture check could not complete: $errors search error(s)." >&2
  exit 2
fi

if [ "$failures" -gt 0 ]; then
  echo "Architecture check failed: $failures rule check(s) found a crossing." >&2
  exit 1
fi

echo "Architecture check passed: all enforced boundaries hold."
exit 0
