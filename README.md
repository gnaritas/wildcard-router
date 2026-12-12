# wildcard-router

OnSmalltalk Media infrastructure (websites lane, card t_a5198df8).

One Railway service holding the wildcard custom domain `*.onsmalltalk.com`.
Every subdomain without its own exact DNS record (`<slug>.onsmalltalk.com`)
resolves here; the router maps slug → origin service host and reverse-proxies.

- **Dumb + stateless.** No client logic, no secrets, no database. `map.json`
  is generated from the lane ledger (`lane.db`) by `tools/gen_map.py`; every
  entry curl-verifies 200 before it lands.
- **Adding a site** = deploy its service + run gen_map.py + redeploy this
  router. Zero DNS work, zero cert work (the wildcard cert covers everything).
- 52 legacy sites keep their own exact Railway custom domains + CF CNAMEs and
  are untouched by this router (exact DNS records beat the wildcard).

## Ops
- `GET /healthz` → `{"ok":true,"mapped":N}`
- Unknown slug → 404 friendly page.
- One log line per request: `ts host status ms bytes`.
- Deploy: service `wildcard-router` in `onsmalltalk-fleet-3`
  (`railway up -d -y -p c4a606c9-6c73-406b-b09c-f7b8f1bb16bd -e production -s wildcard-router`).

## Guardrails
- Never touch the 16 infra CF records (PRODUCTION_OPS.md §11).
- Map comes from the ledger, never hand-edited.
