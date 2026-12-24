# ENG-DG-01 — Fix a Multi-Container Application Deployment

**StackPulse** is a three-tier deployment-health dashboard that proves a repaired Docker Compose stack works end to end: the browser talks to Nginx (`web`), which reverse-proxies `/api/*` to a Node.js/Express API (`api`), which authenticates against MongoDB (`mongodb`) over a private bridge network and stores checklist data in a named volume.

The dashboard is not a static mockup. Every status on screen comes from a live request: the ping next to "Connected" is measured against MongoDB on each health check, and every checklist item is a real document in the `checks` collection that you can toggle, add, and delete.

![StackPulse deployment health dashboard — all services healthy, 5 of 5 checks verified, 4 of 4 connectivity checks live](evidence/working-app.png)

> Also see the [mobile layout](evidence/working-app-mobile.png) and the [graceful degraded state](evidence/degraded-state.png) captured when MongoDB is deliberately stopped.

---

## The assignment

**ENG-DG-01: Fix a Multi-Container Application Deployment.** A multi-container app (web + API + database) has to start reliably with `docker compose up`, survive restarts, and keep its data. The deliverable is a public GitHub repository containing the working `docker-compose.yml`, the application code, a README, and a working screenshot.

| Submission field | Value |
| --- | --- |
| **GitHub repository URL** | `https://github.com/ParthaPradeepNath/eng-dg-01-fix-multi-container-deployment` |
| **Docker Hub / live URL (optional)** | _Not applicable_ — the stack is designed to run locally with Docker Compose. No public deployment is exposed. |
| **Remarks / execution steps (optional)** | See [Submission remarks](#submission-remarks) below. |

---

## What was broken and how it was fixed

Each row is a real failure mode of a naive three-tier Compose deployment and the exact configuration in this repository that prevents it. A longer walk-through is in [`docs/root-cause-analysis.md`](docs/root-cause-analysis.md).

| # | Failure mode | What goes wrong | Fix in this repo | Where |
| --- | --- | --- | --- | --- |
| 1 | Database addressed as `localhost` | Inside the `api` container, `localhost` is the API container itself — nothing listens on `:27017`, so the driver fails with `ECONNREFUSED` / `MongoServerSelectionError`. | Connect to the Compose service name `mongodb:27017`. Docker's embedded DNS resolves it on `stackpulse-net`. | `docker-compose.yml` → `api.environment.MONGO_URI`; parsed and validated in `api/src/config.js` |
| 2 | Missing `authSource=admin` | MongoDB creates the root user in the `admin` database. Without `authSource=admin`, the driver authenticates against the `stackpulse` database and fails with `AuthenticationFailed`. | `MONGO_URI` ends in `?authSource=admin`, and the Mongo health probe passes `--authenticationDatabase admin`. | `docker-compose.yml`; `docker/mongo/healthcheck.sh` |
| 3 | Startup race | MongoDB can take several seconds to initialize. An API that starts first crashes on connect and, without a restart policy, stays down. | Authenticated `mongosh` ping healthcheck on `mongodb`; `depends_on: mongodb: condition: service_healthy, restart: true`; API retries with exponential backoff (1 s → 10 s) as a second line of defense; `restart: unless-stopped` on every service. | `docker-compose.yml`; `docker/mongo/healthcheck.sh`; `api/src/db.js` |
| 4 | Data lost when containers are recreated | Writing to the container's writable layer throws data away on `docker compose down`/`up` or image rebuilds. | Named volume `stackpulse-mongo-data` mounted at `/data/db`. | `docker-compose.yml` → `services.mongodb.volumes`, `volumes.mongo_data` |
| 5 | Database unreachable from the browser, or over-exposed | A browser cannot resolve the Compose name `mongodb`, and publishing `27017:27017` exposes the database to the whole network. | `web` is the only public entry point (`8080:80`); Nginx proxies `/api/` to `api:5000` on the internal network. `api` is bound to loopback only (`127.0.0.1:5000`) for local debugging; `mongodb` publishes no host port at all. | `docker-compose.yml` → `ports`; `web/nginx.conf` |
| 6 | CORS / hard-coded API origin | A page served from `:8080` calling `http://localhost:5000` is cross-origin and breaks for every user except the developer's machine. | The frontend only calls same-origin `/api/...`. Nginx forwards it with `proxy_pass http://api:5000` (no trailing slash, so the `/api/...` path is preserved). The API confirms the request came through Nginx via the `X-StackPulse-Proxy: web` header. | `web/nginx.conf`; `web/public/app.js`; `api/src/app.js` |
| 7 | No health signal or recovery | A running container is not necessarily a working service. Failures are silent and nothing recovers automatically. | Healthchecks on all three services (`mongodb`, `api`, `web`), `depends_on` gated on health, automatic restart policies, a `/api/health` endpoint with per-check diagnostics, and a dashboard that shows `ok`, `degraded`, or `offline` instead of a blank page. | `docker-compose.yml`; `api/healthcheck.js`; `api/src/app.js`; `web/nginx.conf` (`/healthz`) |

---

## Architecture

```text
 Browser (you)
   │  HTTP  http://localhost:8080
   ▼
┌──────────────────────────────┐        published: 8080 → 80
│ web  ·  nginx:1.27-alpine    │
│ serves the static dashboard  │
│ /healthz → 200 "ok"          │
│ /api/*   → proxy_pass        │
└──────────────┬───────────────┘
               │  http://api:5000  (Docker DNS on stackpulse-net)
               ▼
┌──────────────────────────────┐        published: 127.0.0.1:5000 → 5000 (debug only)
│ api  ·  node:24-alpine       │
│ Express 5 + Mongoose 9       │
│ GET /api/health              │
│ GET/POST/PATCH/DELETE        │
│     /api/checks              │
└──────────────┬───────────────┘
               │  mongodb://stackpulse:***@mongodb:27017/stackpulse?authSource=admin
               ▼
┌──────────────────────────────┐        published: none (internal only)
│ mongodb  ·  mongo:7.0        │
│ authenticated ping healthcheck│
└──────────────┬───────────────┘
               │
               ▼
       named volume  stackpulse-mongo-data  →  /data/db
```

All three services share the user-defined bridge network **`stackpulse-net`**, which is what makes service-name DNS (`mongodb`, `api`) work.

---

## Quick start

**Prerequisites:** Docker Desktop (or Docker Engine + Compose v2). Ports `8080` and `5000` must be free on the host; no `.env` file is required.

```bash
# from the repository root
docker compose up -d --build --wait
docker compose ps
```

All three services should report `Up ... (healthy)`:

```text
NAME                 SERVICE   STATUS                    PORTS
stackpulse-api       api       Up ... (healthy)          127.0.0.1:5000->5000/tcp
stackpulse-mongodb   mongodb   Up ... (healthy)          27017/tcp
stackpulse-web       web       Up ... (healthy)          0.0.0.0:8080->80/tcp, [::]:8080->80/tcp
```

Open **<http://localhost:8080>**. You should see "API and MongoDB are in sync.", all four connectivity checks passing, and the five seeded checklist steps stored in MongoDB.

Stop the stack without losing data:

```bash
docker compose down          # keeps the stackpulse-mongo-data volume
```

Reset everything, including the database volume and images:

```bash
docker compose down -v --rmi all
```

### Optional configuration

Compose works out of the box. To change defaults, copy `.env.example` to `.env` and edit it. The checked-in credentials are local-development defaults, not production secrets.

| Variable | Default | Used by | Purpose |
| --- | --- | --- | --- |
| `WEB_PORT` | `8080` | `web` port mapping | Host port for the dashboard. |
| `API_PORT` | `5000` | `api` port mapping | Host loopback port for direct API debugging. |
| `MONGO_USERNAME` | `stackpulse` | `mongodb` init + `api` URI + healthcheck | MongoDB root user. |
| `MONGO_PASSWORD` | `stackpulse_local_2026` | `mongodb` init + `api` URI + healthcheck | MongoDB root password. If it contains URL-reserved characters (`@ : / ? # % & +`), percent-encode them in `.env`. |
| `MONGO_DATABASE` | `stackpulse` | `mongodb` init + `api` URI | Application database. |

The API also accepts `RETRY_INITIAL_DELAY_MS` (1000) and `RETRY_MAX_DELAY_MS` (10000), set in `docker-compose.yml`, to control the reconnect backoff.

---

## Verification

### 1. API unit and route tests (no Docker needed)

```bash
cd api
npm ci
npm test
```

Result in this repository: **16 tests, 16 passing**, covering the health payload (and that credentials are never leaked), the proxy header detection, degraded 503 behavior, checklist validation and CRUD, and Mongo URI parsing/validation.

### 2. End-to-end smoke test (requires the running stack)

```bash
./scripts/smoke-test.sh                 # 28 checks: health, proxy, exposure, CRUD
./scripts/smoke-test.sh --with-restart  # + 4 checks: persistence across a full restart
```

The script verifies, with `curl`/Python and `docker compose`:

- all three services are `running/healthy`;
- `mongodb` publishes **no** host port and `api` is bound to **loopback only**;
- Nginx serves the dashboard with security headers and answers `/healthz` with `ok`;
- `GET /api/health` through Nginx returns `200` with `status: ok`, database host `mongodb`, port `27017`, database `stackpulse`, `authSource=admin`, a live `pingMs`, `proxy.reachedViaWeb: true`, and all four connectivity checks passing;
- the connection URI is masked (`***:***`) and never contains the password;
- a direct request to `127.0.0.1:5000/api/health` works but is correctly **not** marked as proxied;
- checklist CRUD through the web tier: create → toggle → read back → delete, plus validation (`400 VALIDATION_ERROR`) and unknown-route (`404 NOT_FOUND`) handling;
- with `--with-restart`: after `docker compose restart`, the stack returns to healthy on its own and a step created before the restart is still present.

The exact output of the live run is committed in [`evidence/smoke-test.txt`](evidence/smoke-test.txt) — **32/32 checks passed**, including restart persistence.

### 3. Failure handling, observed live

With the stack running:

```bash
docker compose stop mongodb
curl -i http://localhost:8080/api/health   # HTTP 503, status "degraded", web-proxy still passes
curl -i http://localhost:8080/api/checks   # HTTP 503, DATABASE_UNAVAILABLE

docker compose start mongodb
# No restart of api or web needed: the health endpoint returns to 200 within seconds.
```

- Observed recovery time after `docker compose start mongodb`: **~7 seconds** (the Mongoose driver reconnects automatically, and the API's retry loop covers a cold-start race).
- The dashboard stays usable and explains what is wrong: it shows **Degraded · database unreachable**, marks `web` healthy / `api` degraded / `mongodb` offline, disables checklist mutations, and re-enables them on the next successful check. See [`evidence/degraded-state.png`](evidence/degraded-state.png), [`evidence/degraded-health.json`](evidence/degraded-health.json), and [`evidence/degraded-checks.json`](evidence/degraded-checks.json).
- If the API itself is unreachable, the dashboard shows the **offline** state (retry with **Run health check**).

### 4. UI checks

The dashboard was exercised in headless Chrome via Playwright at 1440, 1280, 1024, 768, and 390 px widths: no horizontal overflow, no clipped topology labels, no page errors. Toggling a step, adding a step, and deleting a step all persisted across full page reloads, with inline status updates and toast confirmations.

---

## API reference

All routes are JSON. Through the web tier use the relative prefix `/api`; for direct debugging use `http://127.0.0.1:5000/api`.

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/health` | `200` when MongoDB is connected and a live `ping` succeeds; `503` with `status: "degraded"` otherwise. Includes `database` (host, port, name, authSource, pingMs), `connection.maskedUri`, `proxy.reachedViaWeb`, and four connectivity checks. |
| `GET` | `/api/checks` | `{ items, summary: { total, passed, pending } }`, ordered by `position`, then `createdAt`. |
| `POST` | `/api/checks` | Create a step. Body: `title` (required, ≤ 120 chars), optional `description` (≤ 280), `category` (`Network`, `Boot order`, `Config`, `Persistence`, `Proxy`, `General`; default `General`), `passed` (boolean; default `false`). Returns `201 { item }`. |
| `PATCH` | `/api/checks/:id` | Partially update any of `title`, `description`, `category`, `passed`. Returns `{ item }`. |
| `DELETE` | `/api/checks/:id` | Delete a step. Returns `204` with no body. |

**Error shape:** `{ "error": { "code": "...", "message": "...", "details"?: [...] } }`

| Status | Code | When |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Missing/blank title, too-long text, unknown category, non-boolean `passed`, empty PATCH body. |
| `400` | `INVALID_ID` | `:id` is not a 24-character hex string. |
| `400` | `INVALID_JSON` | Request body is malformed JSON. |
| `404` | `CHECK_NOT_FOUND` | No checklist document with that id. |
| `404` | `NOT_FOUND` | Unknown `/api` route. |
| `503` | `DATABASE_UNAVAILABLE` | MongoDB is not connected (all `/api/checks` routes; `/api/health` instead returns its diagnostic payload). |

Example:

```bash
curl -s http://localhost:8080/api/health | python3 -m json.tool

curl -s -X POST http://localhost:8080/api/checks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Verify backup restore procedure"}'
```

---

## Project structure

```text
.
├── docker-compose.yml            # Fixed three-service deployment
├── .env.example                  # Optional overrides (defaults work without it)
├── .gitattributes                # Normalizes LF for scripts and config files
├── docker/
│   └── mongo/
│       └── healthcheck.sh        # Authenticated mongosh ping used by Compose
├── api/                          # Node.js 24 + Express 5 + Mongoose 9
│   ├── Dockerfile                # Production-only deps, non-root user
│   ├── healthcheck.js            # Compose health probe (HTTP /api/health)
│   ├── package.json / package-lock.json
│   ├── src/
│   │   ├── app.js                # Routes, validation, error handling
│   │   ├── checkStore.js         # Mongoose model + store
│   │   ├── config.js             # Env config + safe Mongo URI parsing
│   │   ├── db.js                 # Connect with retry/backoff, ping, state
│   │   ├── seedChecks.js         # Five seed documents for an empty collection
│   │   └── server.js             # Startup, seeding, graceful shutdown
│   └── test/                     # node:test unit + route tests (16)
├── web/                          # Nginx + static dashboard (no build step)
│   ├── Dockerfile
│   ├── nginx.conf                # Static files, /healthz, /api reverse proxy
│   └── public/                   # index.html, styles.css, app.js
├── docs/
│   └── root-cause-analysis.md    # Why each failure happens and how it is fixed
├── scripts/
│   └── smoke-test.sh             # End-to-end verification script
└── evidence/
    ├── working-app.png           # Working screenshot (1440 px, healthy)
    ├── working-app-mobile.png    # Mobile layout (390 px)
    ├── degraded-state.png        # Dashboard while MongoDB is stopped
    ├── degraded-health.json      # 503 degraded /api/health payload
    ├── degraded-checks.json      # 503 DATABASE_UNAVAILABLE payload
    └── smoke-test.txt            # Live smoke-test output (32/32 passed)
```

---

## Design and implementation notes

- **Two layers of resilience.** Compose's `depends_on: condition: service_healthy` prevents a cold-start race, and the API's connect loop retries with capped exponential backoff (1 s → 10 s) until MongoDB answers or the process is stopped. If MongoDB goes away after startup, the connection is reported as lost, Mongoose reconnects automatically, and the API resumes serving without a process restart.
- **Fail loudly at the right layer.** MongoDB's healthcheck only passes when an *authenticated* `ping` succeeds, not merely when the port is open. The API's healthcheck requires HTTP 200 from `/api/health`, which itself requires a live database ping — so the `web` container is not reported healthy while the stack is broken.
- **Secrets stay out of responses and URLs.** Health output shows `mongodb://***:***@mongodb:27017/stackpulse?authSource=admin`; the real credentials are never returned. The URI parser validates the scheme, host, and port and rejects malformed values early.
- **Safe frontend rendering.** Every server string rendered into the DOM is escaped (`escapeHtml`), checklist ids are encoded into request paths, and toggle/delete actions are disabled while in flight or while the database is unavailable.
- **Accessibility and motion.** The checklist toggles are `role="checkbox"` buttons with `aria-checked`, the progress bar exposes `aria-valuenow`, status changes are paired with text (never color alone), there is a skip link, and `prefers-reduced-motion` disables non-essential animation.
- **No build step, no external assets.** The frontend is plain HTML/CSS/JS with system fonts and inline SVG, so it works offline and adds no toolchain to the image.

---

## Submission remarks

Copy-paste version for the optional "Remarks / execution steps" field:

```text
Repository: https://github.com/ParthaPradeepNath/eng-dg-01-fix-multi-container-deployment

Run:
  docker compose up -d --build --wait
  Open http://localhost:8080

Verify:
  cd api && npm test
  ./scripts/smoke-test.sh --with-restart

Fixes:
- API connects to MongoDB at mongodb:27017 (Compose service DNS), not localhost.
- Root credentials authenticate against authSource=admin.
- MongoDB healthcheck + depends_on (service_healthy) + API retry/backoff remove startup races.
- Named volume stackpulse-mongo-data persists data across restarts.
- MongoDB stays internal; Nginx proxies /api to api:5000 on stackpulse-net.
- Working screenshot: evidence/working-app.png
```

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Bind for 0.0.0.0:8080 failed: port is already allocated` | Another process is using port 8080 (or 5000). | Copy `.env.example` to `.env` and set `WEB_PORT` / `API_PORT` to free ports, then `docker compose up -d --wait` and open the new `WEB_PORT`. |
| Dashboard shows **Degraded** | `mongodb` is stopped or still starting. | `docker compose ps`, then `docker compose start mongodb`; the dashboard recovers on its next 30-second check or when you click **Run health check**. |
| Dashboard shows **Offline** | `web` is up but `api` is not answering (or Nginx cannot reach it). | `docker compose logs api web`; `docker compose up -d --wait` to recreate any stopped service. |
| `AuthenticationFailed` in API logs | `MONGO_PASSWORD` in `.env` differs from the password stored in an existing `stackpulse-mongo-data` volume. | Restore the original password, or reset the local volume with `docker compose down -v` and start again. |
| First start seems slow | MongoDB needs a few seconds to initialize before its healthcheck passes. | This is expected; Compose waits for `service_healthy` before starting the API. Allow ~20–30 s on a cold start. |

---

*Assignment folder: `01-fix-multi-container-application-deployment` · Repository: `eng-dg-01-fix-multi-container-deployment`.*
