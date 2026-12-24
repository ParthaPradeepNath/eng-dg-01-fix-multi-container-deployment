#!/usr/bin/env bash
#
# StackPulse end-to-end smoke test.
#
# Run this after `docker compose up -d --build --wait` from anywhere in the repo:
#
#   ./scripts/smoke-test.sh                 # connectivity + CRUD checks
#   ./scripts/smoke-test.sh --with-restart  # also proves data survives a full
#                                           # `docker compose restart`
#
# Requires: docker (with Compose v2), curl, python3.

set -euo pipefail

cd "$(dirname "$0")/.."

BASE_URL="${BASE_URL:-http://localhost:8080}"
API_URL="${API_URL:-http://127.0.0.1:5000}"
MONGO_PASSWORD="${MONGO_PASSWORD:-stackpulse_local_2026}"
WITH_RESTART=0

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    --with-restart) WITH_RESTART=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

pass() { printf '  [PASS] %s\n' "$*"; }
fail() { printf '  [FAIL] %s\n' "$*" >&2; exit 1; }
section() { printf '\n%s\n' "$*"; }

wait_for_stack() {
  local timeout_seconds="$1"
  local deadline=$(( $(date +%s) + timeout_seconds ))
  local ready svc line code

  while :; do
    ready=1
    for svc in mongodb api web; do
      line="$(docker compose ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null \
        | awk -v s="$svc" '$1 == s { print $2 "/" $3 }')"
      if [ "$line" != "running/healthy" ]; then
        ready=0
      fi
    done

    if [ "$ready" = "1" ]; then
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$BASE_URL/api/health" || true)"
      if [ "$code" = "200" ]; then
        return 0
      fi
    fi

    if [ "$(date +%s)" -ge "$deadline" ]; then
      docker compose ps || true
      return 1
    fi
    sleep 2
  done
}

printf 'StackPulse smoke test\n'
printf '  web: %s\n' "$BASE_URL"
printf '  api: %s\n' "$API_URL"

section "1. Container health (docker compose)"
if ! wait_for_stack 90; then
  fail "Stack did not become healthy within 90s. Start it with: docker compose up -d --build --wait"
fi
docker compose ps --format 'table {{.Name}}\t{{.Service}}\t{{.Status}}'
pass "mongodb, api, and web are running and healthy"

section "2. Network exposure"
mongo_port="$(docker compose port mongodb 27017 2>/dev/null | tr -d '\r' || true)"
case "$mongo_port" in
  ""|*:0)
    pass "mongodb publishes no host port (internal to stackpulse-net)"
    ;;
  *)
    fail "mongodb should not be published on the host, but docker compose port reports: $mongo_port"
    ;;
esac

api_port="$(docker compose port api 5000 2>/dev/null | tr -d '\r' || true)"
case "$api_port" in
  127.0.0.1:*)
    pass "api is bound to loopback only ($api_port)"
    ;;
  *)
    fail "api should be bound to 127.0.0.1 only, but docker compose port reports: ${api_port:-<empty>}"
    ;;
esac

section "3. Web tier, API, MongoDB, proxy, and checklist CRUD"

python3 - "$BASE_URL" "$API_URL" "$MONGO_PASSWORD" "$WITH_RESTART" <<'PY'
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

base = sys.argv[1].rstrip("/")
api = sys.argv[2].rstrip("/")
password = sys.argv[3]
with_restart = sys.argv[4] == "1"

failures = 0
temporary_id = None


def call(url, method="GET", body=None, timeout=15):
    data = None if body is None else json.dumps(body).encode("utf-8")
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            status = response.status
            response_headers = dict(response.headers)
    except urllib.error.HTTPError as error:
        raw = error.read()
        status = error.code
        response_headers = dict(error.headers)
    if not raw:
        return status, None, response_headers
    text = raw.decode("utf-8", errors="replace")
    try:
        return status, json.loads(text), response_headers
    except json.JSONDecodeError:
        return status, text, response_headers


def check(name, condition, detail=""):
    global failures
    if condition:
        print(f"  [PASS] {name}")
    else:
        failures += 1
        suffix = f" — {detail}" if detail else ""
        print(f"  [FAIL] {name}{suffix}")


def title(text):
    print(f"\n{text}")


# --- 3a. Web tier -----------------------------------------------------------
status, page, headers = call(base + "/")
check(
    "GET / serves the StackPulse dashboard",
    status == 200 and isinstance(page, str) and "StackPulse" in page and "Deployment health" in page,
    f"HTTP {status}",
)
check(
    "dashboard HTML references the local stylesheet and script",
    isinstance(page, str) and "/styles.css" in page and "/app.js" in page,
)
check(
    "security headers are present on the web tier",
    headers.get("X-Content-Type-Options", "").lower() == "nosniff"
    and headers.get("X-Frame-Options", "").upper() == "SAMEORIGIN",
)

status, healthz, _ = call(base + "/healthz")
check("GET /healthz returns 200 ok (web container health probe)", status == 200 and str(healthz).strip() == "ok", f"HTTP {status} {healthz!r}")

# --- 3b. Proxied health -----------------------------------------------------
status, health, _ = call(base + "/api/health")
check("GET /api/health through Nginx returns HTTP 200", status == 200, f"HTTP {status}")

if not isinstance(health, dict):
    print("  [FAIL] /api/health did not return JSON; cannot continue")
    sys.exit(1)

db = health.get("database", {})
check("health status is 'ok'", health.get("status") == "ok", str(health.get("status")))
check("service reports stackpulse-api v1.0.0", health.get("service") == "stackpulse-api" and health.get("version") == "1.0.0")
check(
    "API resolved the Compose service name mongodb:27017",
    db.get("host") == "mongodb" and db.get("port") == 27017,
    f"{db.get('host')}:{db.get('port')}",
)
check(
    "MongoDB database and authSource are correct",
    db.get("name") == "stackpulse" and db.get("authSource") == "admin",
    f"name={db.get('name')} authSource={db.get('authSource')}",
)
check(
    "MongoDB handshake is connected with a live ping",
    db.get("status") == "connected" and isinstance(db.get("pingMs"), (int, float)) and db.get("pingMs") >= 0,
    f"status={db.get('status')} pingMs={db.get('pingMs')}",
)
check("API detected that the request arrived through the web proxy", health.get("proxy", {}).get("reachedViaWeb") is True)

check_ids = {item.get("id"): item for item in health.get("checks", [])}
expected_checks = {"service-discovery", "authentication", "database-ping", "web-proxy"}
check("all four connectivity checks are reported", set(check_ids) == expected_checks, str(sorted(check_ids)))
check(
    "all four connectivity checks pass through the web tier",
    all(bool(check_ids.get(item_id, {}).get("passed")) for item_id in expected_checks),
)
check(
    "web proxy check was satisfied by Nginx's X-StackPulse-Proxy header",
    check_ids.get("web-proxy", {}).get("detail") == "web:80 -> api:5000"
    and check_ids.get("service-discovery", {}).get("detail") == "mongodb:27017"
    and check_ids.get("authentication", {}).get("detail") == "authSource=admin",
)

masked = str(health.get("connection", {}).get("maskedUri", ""))
check(
    "connection URI is masked and never leaks the password",
    "***:***@" in masked
    and "@mongodb:27017/stackpulse?authSource=admin" in masked
    and password not in masked,
    masked,
)

# --- 3c. Direct API ---------------------------------------------------------
status, direct, _ = call(api + "/api/health")
direct_checks = {item.get("id"): item for item in (direct or {}).get("checks", [])} if isinstance(direct, dict) else {}
check(
    "direct loopback API request succeeds and is not marked as proxied",
    status == 200
    and isinstance(direct, dict)
    and direct.get("proxy", {}).get("reachedViaWeb") is False
    and direct_checks.get("web-proxy", {}).get("passed") is False
    and direct_checks.get("web-proxy", {}).get("detail") == "direct API request",
    f"HTTP {status}",
)

# --- 3d. Checklist CRUD through the web tier --------------------------------
title("4. Checklist CRUD through the web tier")
status, listing, _ = call(base + "/api/checks")
items = listing.get("items", []) if isinstance(listing, dict) else []
summary = listing.get("summary", {}) if isinstance(listing, dict) else {}
check("GET /api/checks returns the seeded checklist", status == 200 and len(items) >= 5, f"HTTP {status}, {len(items)} items")
check(
    "checklist summary matches the stored documents",
    summary.get("total") == len(items)
    and summary.get("passed") == sum(1 for item in items if item.get("passed"))
    and summary.get("pending") == len(items) - summary.get("passed", 0),
    str(summary),
)

status, invalid, _ = call(base + "/api/checks", "POST", {"title": "   "})
check(
    "POST /api/checks rejects an empty title with 400 VALIDATION_ERROR",
    status == 400 and isinstance(invalid, dict) and invalid.get("error", {}).get("code") == "VALIDATION_ERROR",
    f"HTTP {status}",
)

smoke_title = f"Smoke test step {int(time.time())}"
status, created, _ = call(base + "/api/checks", "POST", {"title": smoke_title})
created_item = (created or {}).get("item", {}) if isinstance(created, dict) else {}
temporary_id = created_item.get("id")
check(
    "POST /api/checks creates a pending General step (HTTP 201)",
    status == 201
    and bool(re.fullmatch(r"[a-f0-9]{24}", str(temporary_id)))
    and created_item.get("title") == smoke_title
    and created_item.get("passed") is False
    and created_item.get("category") == "General",
    f"HTTP {status}, id={temporary_id}",
)

if temporary_id:
    status, patched, _ = call(base + f"/api/checks/{temporary_id}", "PATCH", {"passed": True})
    patched_item = (patched or {}).get("item", {}) if isinstance(patched, dict) else {}
    check(
        "PATCH /api/checks/:id marks the step as passed",
        status == 200 and patched_item.get("passed") is True and patched_item.get("title") == smoke_title,
        f"HTTP {status}",
    )

    status, listing_after, _ = call(base + "/api/checks")
    items_after = listing_after.get("items", []) if isinstance(listing_after, dict) else []
    stored = next((item for item in items_after if item.get("id") == temporary_id), None)
    check(
        "the updated step is persisted and returned by a fresh GET",
        status == 200 and stored is not None and stored.get("passed") is True,
        f"HTTP {status}",
    )

    status, _, _ = call(base + f"/api/checks/{temporary_id}", "DELETE")
    check("DELETE /api/checks/:id returns HTTP 204", status == 204, f"HTTP {status}")

    status, listing_final, _ = call(base + "/api/checks")
    items_final = listing_final.get("items", []) if isinstance(listing_final, dict) else []
    check(
        "deleted step is gone from MongoDB",
        status == 200 and all(item.get("id") != temporary_id for item in items_final),
        f"HTTP {status}",
    )
    temporary_id = None

status, unknown, _ = call(base + "/api/does-not-exist")
check(
    "unknown /api route returns 404 NOT_FOUND",
    status == 404 and isinstance(unknown, dict) and unknown.get("error", {}).get("code") == "NOT_FOUND",
    f"HTTP {status}",
)

# --- 3e. Optional full restart persistence ----------------------------------
if with_restart:
    title("5. Persistence across a full stack restart")
    persist_title = f"Smoke test restart persistence {int(time.time())}"
    status, created, _ = call(base + "/api/checks", "POST", {"title": persist_title})
    persist_id = ((created or {}).get("item") or {}).get("id") if isinstance(created, dict) else None
    check("created a temporary step before restarting", status == 201 and bool(persist_id), f"HTTP {status}")

    if persist_id:
        print("  [INFO] Running: docker compose restart", flush=True)
        subprocess.run(["docker", "compose", "restart"], check=True, stdout=subprocess.DEVNULL)

        deadline = time.time() + 150
        healthy = False
        last_status = None
        while time.time() < deadline:
            try:
                last_status, probe, _ = call(base + "/api/health", timeout=5)
            except Exception:
                last_status, probe = 0, None
            if last_status == 200 and isinstance(probe, dict) and probe.get("status") == "ok":
                healthy = True
                break
            time.sleep(2)

        check(
            "API, MongoDB, and web recover to healthy on their own after restart",
            healthy,
            f"last HTTP {last_status}",
        )

        if healthy:
            status, listing_after_restart, _ = call(base + "/api/checks")
            surviving = next(
                (
                    item
                    for item in (listing_after_restart or {}).get("items", [])
                    if item.get("id") == persist_id
                ),
                None,
            )
            check(
                "the step survives a full restart in the named volume stackpulse-mongo-data",
                status == 200 and surviving is not None and surviving.get("title") == persist_title,
                f"HTTP {status}",
            )

        status, _, _ = call(base + f"/api/checks/{persist_id}", "DELETE")
        check("deleted the temporary persistence step after the test", status == 204, f"HTTP {status}")

if temporary_id:
    call(base + f"/api/checks/{temporary_id}", "DELETE")

sys.exit(1 if failures else 0)
PY

section "Result"
printf '  All smoke checks passed.\n'
if [ "$WITH_RESTART" = "1" ]; then
  printf '  Persistence across docker compose restart was included.\n'
else
  printf '  Tip: re-run with --with-restart to also prove data survives a full stack restart.\n'
fi
