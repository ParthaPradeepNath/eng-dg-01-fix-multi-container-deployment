# Evidence

Captured from the live Docker Compose stack on 24 December 2026 (Docker Server 29.10.2, macOS arm64).

| File | What it shows |
| --- | --- |
| `working-app.png` | Main working screenshot: full-page desktop dashboard at `http://localhost:8080`, 1440 px wide. All three services healthy, hero state `ok`, MongoDB handshake connected via `mongodb:27017` with `authSource=admin`, topology all healthy, checklist 5 of 5 verified, 4 of 4 live connectivity checks passing. |
| `working-app-mobile.png` | Responsive layout at 390 px wide with stacked topology and usable checklist controls. |
| `degraded-state.png` | Dashboard while `stackpulse-mongodb` is stopped: `degraded` hero, MongoDB disconnected, topology `web healthy / api degraded / mongodb offline`, checklist locked with an explanation. |
| `degraded-health.json` | Raw `GET /api/health` response through Nginx while MongoDB is stopped: HTTP 503, `status: "degraded"`, `web-proxy` still passing, URI still masked. |
| `degraded-checks.json` | Raw `GET /api/checks` response while MongoDB is stopped: HTTP 503, `DATABASE_UNAVAILABLE`. |
| `smoke-test.txt` | Full output of `./scripts/smoke-test.sh --with-restart`: 32/32 checks passed, including container health, network exposure, proxied health, direct API behavior, credential masking, checklist CRUD, and data surviving a full `docker compose restart`. |

Reproduce from the repository root:

```bash
docker compose up -d --build --wait
./scripts/smoke-test.sh --with-restart

docker compose stop mongodb
curl -s -o evidence/degraded-health.json -w '%{http_code}\n' http://localhost:8080/api/health
curl -s -o evidence/degraded-checks.json -w '%{http_code}\n' http://localhost:8080/api/checks
docker compose start mongodb
```
