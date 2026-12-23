// Used by the Docker HEALTHCHECK. Exits 0 when the server answers /healthz.
const port = process.env.PORT || 8080;
const ctl = new AbortController();
setTimeout(() => ctl.abort(), 4000);
fetch(`http://127.0.0.1:${port}/healthz`, { signal: ctl.signal })
  .then(r => process.exit(r.ok ? 0 : 1))
  .catch(() => process.exit(1));
