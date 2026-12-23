# WHCC Bundle (`examples/whcc/`)

Drop-in Tier 1 DIY setup for the **WHCC Fulfillment API (`2026-10`)** (`test` → `apis-stage.whcc.com/api`, `live` → `apis.whcc.com/api`), following the same layout as [`examples/prodigi/`](../prodigi/).

> **Verified against WHCC staging (`2026-10`):** Uses direct `sk_...` API keys (`Authorization: Bearer`), `WHCC-API-Version: 2026-10`, `GET /v1/fulfillment/account` startup probe, `configured-products` → `submissions/calculate` quotes, async `202` `submissions`, and two-step token cancellation (`cancel-actions` → `cancellation`). Starter SKUs in [`../../presets/whcc-us-standard.v1.json`](../../presets/whcc-us-standard.v1.json) are verified against the live staging catalog.

## Quick Start

1. **Generate distinct secrets & probe your WHCC token**:

   ```bash
   # Via Docker
   docker run --rm \
     -e LAB_PROVIDER=whcc \
     -e LAB_MODE=test \
     -e WHCC_API_KEY=<your-whcc-sandbox-bearer-token> \
     ghcr.io/icelessgo/picpeak-lab-connector:v0.4.0 --init

   # Or locally with Node 22+
   LAB_PROVIDER=whcc LAB_MODE=test WHCC_API_KEY=<your-whcc-sandbox-bearer-token> node ../../bin/cli.js --init
   ```

2. **Start the container**:

   Copy [`docker-compose.yml`](docker-compose.yml) beside your stack (with a `.env` file containing the values printed by `--init`):

   ```bash
   docker compose up -d
   ```

   Health check (no auth required): `GET http://picpeak-lab-connector:8080/healthz`

3. **Configure PicPeak**:

   - Add the matching `PICPEAK_PRINT_LAB_WHCC_TEST_OUTBOUND`, `PICPEAK_PRINT_LAB_WHCC_TEST_WEBHOOK`, and `INTEGRATION_PRIVATE_ORIGINS` variables to PicPeak's backend environment and restart it.
   - In **Settings → Print Sales → API Connections**, add a connection using the values printed by `--init` and click **Test** (calls signed `GET /v1/capabilities`).
   - For **`LAB_MODE=live`**, terminate **`https://`** in front of the connector via Traefik, Caddy, Nginx, or Cloudflare Tunnel (no built-in ACME/TLS).

4. **Import verified SKU mappings**:

   Start from [`../../presets/whcc-us-standard.v1.json`](../../presets/whcc-us-standard.v1.json) (`photo-print` and `fine-art-print` with `dropship_*` shipping priorities) and run **Quote** in PicPeak before placing a sandbox order.

## Optional Push Updates

After creating the connection in PicPeak, copy its UUID into `.env`:
- **Behind NAT (no public port forwarding)**: leave `POLL_INTERVAL_SECONDS=0` to rely on PicPeak's built-in reconciliation, or set `PICPEAK_CONNECTION_ID`, `PICPEAK_WEBHOOK_URL` (private Docker URL), and `POLL_INTERVAL_SECONDS=300`.
- **Public inbound webhooks**: set `PUBLIC_BASE_URL`, `LAB_WEBHOOK_TOKEN`, `PICPEAK_CONNECTION_ID`, and `PICPEAK_WEBHOOK_URL`, then configure WHCC to call `${PUBLIC_BASE_URL}/webhooks/whcc/${LAB_WEBHOOK_TOKEN}`.
