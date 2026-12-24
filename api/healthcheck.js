// Container health probe used by Compose (`node healthcheck.js`).
// Returns exit code 0 only when the API reports a live database handshake.
const port = process.env.PORT || 5000;
const url = `http://127.0.0.1:${port}/api/health`;

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) {
    console.error(`API healthcheck failed: HTTP ${response.status} from ${url}`);
    process.exit(1);
  }
  process.exit(0);
} catch (error) {
  console.error(`API healthcheck failed: ${error?.message || error}`);
  process.exit(1);
}
