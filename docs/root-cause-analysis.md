# Root Cause Analysis — Multi-Container Deployment Failure

This document explains why a naive deployment of this three-tier stack fails and how each failure is prevented in [`docker-compose.yml`](../docker-compose.yml), the API code, and the Nginx configuration. The StackPulse dashboard exists to make every one of these failure modes visible from the browser.

---

## 1. Failure cascade

A typical broken deployment produces a chain of errors. Fixing only the first one uncovers the next:

```text
Browser loads the page
  └─ XHR to the API fails (wrong origin / CORS, or API not published)         → symptom 1
       └─ API container logs MongoServerSelectionError: connect ECONNREFUSED
          because MONGO_URI points at localhost or 127.0.0.1                   → symptom 2
            └─ After fixing the host, logs show AuthenticationFailed
               because the root user lives in the admin database               → symptom 3
                 └─ With credentials fixed, intermittent failures remain
                    whenever the API boots before mongod is ready              → symptom 4
                      └─ Data disappears after `docker compose down && up`
                         because nothing is mounted at /data/db                → symptom 5
```

Each section below describes one link in that chain.

---

## 2. Failure modes and fixes

### 2.1 The API cannot reach MongoDB: `localhost` is the wrong host

**Symptom**
API logs show `MongoServerSelectionError` / `ECONNREFUSED 127.0.0.1:27017`.

**Root cause**
Every container has its own network namespace and its own loopback interface. From inside the `api` container, `localhost` refers to the API container. Nothing listens on port 27017 there; MongoDB is a separate container.

**Why it may seem to work during development**
If the developer runs MongoDB on the host while testing the API locally with `npm start`, `localhost:27017` works. The same `.env` then fails as soon as the API is containerized.

**Fix**
- Put all services on a user-defined bridge network, `stackpulse-net`.
- Address MongoDB by its Compose service name:

```yaml
MONGO_URI: "mongodb://${MONGO_USERNAME:-stackpulse}:${MONGO_PASSWORD:-stackpulse_local_2026}@mongodb:27017/${MONGO_DATABASE:-stackpulse}?authSource=admin"
```

- Docker's embedded DNS resolves `mongodb` to the `mongodb` container's IP on that network.
- The health endpoint reports the parsed host (`mongodb`) and checks that it is **not** a loopback alias (`isLoopbackHost` in `api/src/config.js`), so a regression to `localhost` makes the `service-discovery` check fail visibly.

**Verify**

```bash
curl -s http://localhost:8080/api/health | python3 -m json.tool
# database.host should be "mongodb", checks[service-discovery].passed should be true
```

---

### 2.2 Authentication fails even with the right username and password

**Symptom**
`MongoServerError: Authentication failed` (code 18) after the host is fixed.

**Root cause**
The image's `MONGO_INITDB_ROOT_USERNAME` / `MONGO_INITDB_ROOT_PASSWORD` create a root user in the **`admin`** database. If the connection string has no `authSource` parameter, the driver authenticates against the database named in the path — here `stackpulse` — where that user does not exist.

**Fix**
- Append `?authSource=admin` to `MONGO_URI`.
- The MongoDB healthcheck authenticates the same way:

```sh
mongosh --quiet --host 127.0.0.1 \
  --username "$MONGO_INITDB_ROOT_USERNAME" \
  --password "$MONGO_INITDB_ROOT_PASSWORD" \
  --authenticationDatabase admin \
  --eval 'quit(db.adminCommand("ping").ok ? 0 : 2)'
```

**Why the healthcheck matters here**
A plain TCP check (`nc -z localhost 27017`) would pass even while authentication is broken. This probe only returns healthy after an authenticated command succeeds, so a credential mismatch keeps `mongodb` unhealthy instead of letting a broken API start.

**Verify**

```bash
docker compose exec mongodb sh -c 'mongosh --quiet \
  --username "$MONGO_INITDB_ROOT_USERNAME" \
  --password "$MONGO_INITDB_ROOT_PASSWORD" \
  --authenticationDatabase admin --eval "db.runCommand({ ping: 1 })"'
```

---

### 2.3 Startup race: the API starts before MongoDB is ready

**Symptom**
The API crashes on startup with a connection timeout/selection error; `docker compose ps` shows `api` exited, and the page stays offline even though the database is healthy seconds later.

**Root cause**
`depends_on` in its short form (`depends_on: [mongodb]`) waits only for the container to be *started*, not for `mongod` to accept authenticated connections. MongoDB's first boot initializes its data directory and can take several seconds. The API's first connection attempt lands in that window.

**Fix — three layers**

1. **Real healthcheck on MongoDB** (`docker/mongo/healthcheck.sh`, interval 10 s, start period 20 s).
2. **Health-gated dependency with restart propagation:**

```yaml
api:
  depends_on:
    mongodb:
      condition: service_healthy
      restart: true
```

3. **Retry with exponential backoff inside the API** (`api/src/db.js`): connection attempts start at 1 s and double up to a 10 s cap, logging each failed attempt and retrying until MongoDB answers or the process receives a shutdown signal. Once connected, Mongoose's driver handles reconnection automatically if MongoDB restarts later.

The API's own Compose healthcheck requires `GET /api/health` to return HTTP 200 — which requires a live ping — so `web` likewise waits for a genuinely working backend.

**Verify**

```bash
docker compose up -d --wait      # blocks until all three are healthy
docker compose logs -f api       # look for "Connected to MongoDB ... on attempt N"
```

---

### 2.4 Data disappears when the stack is recreated

**Symptom**
Checklist steps and other data vanish after `docker compose down && docker compose up`, or after rebuilding images.

**Root cause**
Writes made inside a container go to its writable layer, which is tied to that container instance. Recreating the container discards it.

**Fix**
A named volume is mounted at MongoDB's data directory:

```yaml
services:
  mongodb:
    volumes:
      - mongo_data:/data/db

volumes:
  mongo_data:
    name: stackpulse-mongo-data
```

`docker compose down` removes containers and the network but **keeps named volumes**, so data survives. `docker compose down -v` is the explicit way to erase it.

**Verify**

```bash
./scripts/smoke-test.sh --with-restart
# creates a step, runs `docker compose restart`, confirms the step still exists,
# then deletes it. Output is archived in evidence/smoke-test.txt.
```

The UI also proves persistence on every page load: toggling or adding a step writes to MongoDB via the API, and the change is still there after a browser reload.

> Note: `docker compose restart` restarts containers in place. The named volume is what carries the data across both restarts and full recreation (`down` followed by `up`).

---

### 2.5 The browser cannot reach the API, or the database is dangerously exposed

**Symptom (broken variants)**
- The page is served from `http://localhost:8080` but calls `http://localhost:5000/api/...`, producing CORS errors or failing for anyone not running the app locally.
- Or `27017:27017` is published "to make it work", exposing the database to the host network and beyond.

**Root cause**
Compose service names (`api`, `mongodb`) exist only on the internal Docker network; browsers cannot resolve them. And the frontend should not need to know about the backend's host or port.

**Fix**
- **Only `web` is publicly reachable** (`${WEB_PORT:-8080}:80`).
- **`api` is bound to loopback only** (`127.0.0.1:${API_PORT:-5000}:5000`) for local debugging with `curl`; it is not reachable from other machines.
- **`mongodb` publishes no port.** It is reachable only from containers attached to `stackpulse-net`.
- **Nginx reverse-proxies `/api/`:**

```nginx
location /api/ {
    proxy_pass http://api:5000;      # no trailing slash → /api/... path is preserved
    proxy_set_header X-StackPulse-Proxy web;
    ...
}
```

The missing trailing slash is deliberate. `proxy_pass http://api:5000/;` would strip `/api/` and turn `/api/health` into `/health`, which the API does not serve. With no URI after the host, Nginx forwards `/api/health` unchanged.

- **Same-origin frontend.** `web/public/app.js` only calls `/api/...`, so there is no CORS configuration to get wrong.
- **Proxy verification.** The API marks the `web-proxy` check as passed only when `X-StackPulse-Proxy: web` is present. That header is set by Nginx and cannot come from a browser through the proxy (it is overwritten). A direct loopback request is correctly reported as not proxied.

**Verify**

```bash
docker compose port mongodb 27017      # → :0 (no host port)
docker compose port api 5000           # → 127.0.0.1:5000
curl -s http://127.0.0.1:5000/api/health | grep -o '"reachedViaWeb":[a-z]*'   # false
curl -s http://localhost:8080/api/health | grep -o '"reachedViaWeb":[a-z]*'   # true
```

---

### 2.6 Silent failures and unsafe failure behavior

**Symptom**
Containers show `Up` while the app is broken; the frontend shows a blank page or infinite spinner; nothing recovers without manual intervention.

**Root cause**
No healthchecks, no restart policy, and no distinction between "API unreachable" and "API up, database down".

**Fix**

| Service | Healthcheck | Failure behavior |
| --- | --- | --- |
| `mongodb` | Authenticated `mongosh` ping, 10 s interval, 5 retries, 20 s start period | `restart: unless-stopped` |
| `api` | `node healthcheck.js` → HTTP 200 from `/api/health`, 10 s interval, 5 retries, 10 s start period | `restart: unless-stopped`; retries MongoDB connection with backoff |
| `web` | `wget --spider http://127.0.0.1/healthz`, 15 s interval, 3 retries, 5 s start period | `restart: unless-stopped` |

On the frontend:

- `ok` — green hero, all connectivity checks pass, checklist is editable.
- `degraded` — API reachable but MongoDB not connected: amber hero, topology shows `web healthy / api degraded / mongodb offline`, checklist mutations are disabled with an explanation, and the error from the API is surfaced.
- `offline` — API unreachable: neutral error state with a retry button.
- A background refresh runs every 30 seconds while the tab is visible and idle; **Run health check** forces an immediate check and shows a toast.

**Observed behavior (live run, 24 December 2026):**

```bash
docker compose stop mongodb
curl -i http://localhost:8080/api/health   # HTTP 503, "status":"degraded", web-proxy still passed
curl -i http://localhost:8080/api/checks   # HTTP 503, DATABASE_UNAVAILABLE
docker compose start mongodb
# GET /api/health returned 200 with status "ok" again after ~7 s, without restarting api or web.
```

Evidence: [`evidence/degraded-health.json`](../evidence/degraded-health.json), [`evidence/degraded-checks.json`](../evidence/degraded-checks.json), and [`evidence/degraded-state.png`](../evidence/degraded-state.png).

---

## 3. Why not just use container names or host networking?

| Alternative | Why it was not chosen |
| --- | --- |
| `network_mode: host` | Linux-only semantics, breaks isolation, and makes `localhost` "work" by accident. Service-name DNS on a user-defined bridge network is the portable Compose approach. |
| `container_name` + IP addresses | Container names are not DNS names on the default bridge network, and IPs can change. The custom network `stackpulse-net` provides embedded DNS for service names. |
| `links` | Legacy Docker feature; user-defined networks supersede it. |
| Publishing MongoDB's port | Unnecessary attack surface; the database only needs to be reachable by `api`. |
| Frontend calling `localhost:5000` directly | Breaks for any user other than the developer, requires CORS, and couples the browser to the backend layout. |

---

## 4. Defense-in-depth summary

1. **Ordering:** MongoDB healthcheck + `depends_on: service_healthy` + `restart: true`.
2. **Recovery:** API reconnect loop with exponential backoff; driver auto-reconnect; `restart: unless-stopped`.
3. **Correct addressing:** Compose service DNS, never `localhost`, validated at startup.
4. **Correct authentication:** `authSource=admin` in both the app URI and the health probe.
5. **Durability:** named volume `stackpulse-mongo-data` at `/data/db`.
6. **Least exposure:** one public port (`web`), loopback-only API port, no published database port.
7. **Same-origin delivery:** Nginx proxies `/api` to `api:5000` and tags requests so the API can verify the path.
8. **Observability:** healthchecks on every service, structured `/api/health` payload, a dashboard that distinguishes `ok`, `degraded`, and `offline`, and a 32-check smoke test including a full-restart persistence test.
