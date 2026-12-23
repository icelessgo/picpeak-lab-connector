# picpeak-lab-connector

Standalone, zero-dependency companion connector service implementing **`print-lab-connector/v1`** for PicPeak `#2341`.

- **Zero provider code in `picpeak-upstream`** — runs as a small (~40–60 MiB RSS) Node 22 Alpine container (`linux/amd64` and `linux/arm64` / Raspberry Pi 4).
- **Strict contract & crypto parity** — timestamped HMAC-SHA256 (`X-PicPeak-Lab-Signature`, ±300s window, `timingSafeEqual`), strict unknown-field rejection, mode parity (`422 MODE_MISMATCH`), bounded LRU idempotency cache (`409 IDEMPOTENCY_CONFLICT`).
- **Locked conventions** — `externalProductCode` is strictly 1:1 with provider SKUs (no `SKU_ALIAS_MAP`), zero built-in ACME/TLS, and `POLL_INTERVAL_SECONDS` defaults to `0`.

## Quick Start (`--init` + Docker Compose)

1. Generate distinct secrets and verify your Prodigi key belongs to the configured mode:

   ```bash
   docker run --rm \
     -e LAB_MODE=test \
     -e PRODIGI_API_KEY=<your-sandbox-key> \
     ghcr.io/icelessgo/picpeak-lab-connector:v0.4.0 --init
   ```

   Or locally with Node 22+:

   ```bash
   LAB_MODE=test PRODIGI_API_KEY=<your-sandbox-key> node bin/cli.js --init
   ```

2. Save the printed connector `.env` block and copy the matching `PICPEAK_PRINT_LAB_*` and `INTEGRATION_PRIVATE_ORIGINS` variables into PicPeak's backend environment.
3. Start the container using [`docker-compose.example.yml`](docker-compose.example.yml) (`read_only: true`, `mem_limit: 128m`).
4. In PicPeak → **Settings → Print Sales → API Connections**, paste the printed **Base URL**, **Mode**, **Secret Source (`env_ref`)**, and **Secret Prefix**.

## Preconfigured Lab Bundles

Ready-to-copy per-lab Docker Compose bundles live under `examples/`:

- **Prodigi (`v5`)**: [`examples/prodigi/`](examples/prodigi/) (drop-in [`docker-compose.yml`](examples/prodigi/docker-compose.yml) + [quick-start](examples/prodigi/README.md)), paired with verified starter SKU preset [`presets/prodigi-eu-standard.v1.json`](presets/prodigi-eu-standard.v1.json) (`https://api.prodigi.com/v5`, `sandbox_`/`live_` key prefix).
- **WHCC**: [`examples/whcc/`](examples/whcc/) (drop-in [`docker-compose.yml`](examples/whcc/docker-compose.yml) + [quick-start](examples/whcc/README.md)), paired with verified starter preset [`presets/whcc-us-standard.v1.json`](presets/whcc-us-standard.v1.json) (WHCC Fulfillment API `2026-10`).

`examples/prodigi/` establishes the layout pattern for future lab bundles. The generic root [`docker-compose.example.yml`](docker-compose.example.yml) remains available as a minimal reference.

## Artwork Delivery Modes (`ARTWORK_MODE`)

| Mode | `requireSignedArtworkFetch` | Behavior |
|---|---|---|
| `direct` (default for Prodigi) | `false` | Passes PicPeak's short-lived capability URL straight to Prodigi. Zero image bytes transit the connector. Requires PicPeak's artwork endpoint to be publicly reachable via HTTPS by Prodigi. |
| `proxy` | `true` | Connector issues ephemeral `/artwork-proxy/:grantId` URLs (`PUBLIC_BASE_URL` **required** for Prodigi; S3/R2 staging is deferred). On pull, the connector signs the request to PicPeak with `X-PicPeak-Lab-Signature` (`OUTBOUND_SECRET`), verifies `Content-Length` + streaming `SHA-256`, and holds back the final chunk until verified — **zero disk writes**. |

## Webhooks & NAT-Friendly Updates

- **PicPeak-driven polling (default, `POLL_INTERVAL_SECONDS=0`)**: PicPeak's built-in reconciliation worker polls `GET /v1/submissions/:submissionId`. Works behind NAT with no port forwarding.
- **Inbound Prodigi push relay (`POST /webhooks/prodigi/:labWebhookToken`)**: Requires `PUBLIC_BASE_URL`, `LAB_WEBHOOK_TOKEN` (16–128 URL-safe chars, distinct from HMAC secrets), `PICPEAK_CONNECTION_ID`, and `PICPEAK_WEBHOOK_URL`. Uses zero-trust verification: ignores status fields in the inbound CloudEvent body, performs an authoritative read-only `GET /v5/orders/:id`, and relays a signed `WebhookEventEnvelope` to PicPeak with 3-attempt exponential backoff on `5xx`/`429`/network errors.
- **Optional connector-side poller (`POLL_INTERVAL_SECONDS=300`)**: For private Docker networks where PicPeak and the connector can reach each other without exposing public webhooks. Requires `PICPEAK_CONNECTION_ID` and `PICPEAK_WEBHOOK_URL`.

## Network & TLS Rules (`INTEGRATION_PRIVATE_ORIGINS`)

PicPeak's `connectorClient.js` enforces strict transport rules:

- **`LAB_MODE=test` on Docker/LAN (`http://`)**: Add `INTEGRATION_PRIVATE_ORIGINS="http://picpeak-lab-connector:8080"` to PicPeak's backend environment.
- **`LAB_MODE=live` (`https://` mandatory)**: Terminate TLS in front of this container using Traefik, Caddy, Nginx, or Cloudflare Tunnel (e.g. `https://lab-connector.yourdomain.com`). This container does **not** include built-in ACME/Let's Encrypt TLS. If the hostname resolves to a private/LAN IP, also include it in `INTEGRATION_PRIVATE_ORIGINS`.

## Presets & Provider Adapters

- Starter SKU presets live under `presets/` (`schema.json`, `prodigi-eu-standard.v1.json`, and `whcc-us-standard.v1.json`).
- **Adapters**: `prodigi` (v5, unified `https://api.prodigi.com/v5` with `sandbox_`/`live_` key prefix safety, verified against live Prodigi sandbox) and `whcc` (Fulfillment API `2026-10`, verified against live WHCC staging).

## Testing & Conformance

```bash
npm test            # Unit + integration tests (native node:test)
npm run conformance # Runs PicPeak's unmodified printLabConnectorConformance.test.js over HTTP
```

## CI/CD & GHCR Publishing

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on pushes to `main`, pull requests, and `v*` tags:

- **`test`**: Runs `npm test`, validates `presets/*.json`, and smoke-tests `node bin/cli.js --init` on Node 22.
- **`conformance`**: Optional job gated on the repository variable `PICPEAK_UPSTREAM_REPO` (e.g. `owner/picpeak`, with optional `PICPEAK_UPSTREAM_REF`). Skips cleanly with a notice when unset so CI stays green out of the box.
- **`docker`**: Builds `linux/amd64` and `linux/arm64` images from [`Dockerfile`](Dockerfile) on every PR/push (no push on PRs or `main`). Pushing a `v*` tag (e.g. `git tag v0.2.0 && git push origin v0.2.0`) publishes to `ghcr.io/<github-owner>/<repo>` with semver tags (`v0.2.0`, `0.2.0`, `0.2`, `v0`).

Image tags are published to `ghcr.io/icelessgo/picpeak-lab-connector` (`v0.4.0`, `0.4.0`, `0.4`, `v0`, and `latest` on non-prerelease tags).

## Future Tier 2 Multi-Tenant Seam

Every route resolves a `TenantConfig` via `src/tenants/resolver.js` before invoking an adapter, and adapters never read `process.env`. Upgrading to a multi-tenant hosted gateway requires swapping `singleTenantShim.js` for a DB/Redis-backed resolver, replacing the in-memory `IdempotencyCache` / `ArtworkProxyGrantStore` with shared stores, and encrypting per-tenant credentials — with zero adapter rewrites.
