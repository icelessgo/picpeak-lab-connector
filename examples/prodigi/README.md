# Prodigi Bundle (`examples/prodigi/`)

Drop-in Tier 1 DIY setup for **Prodigi v5** (`https://api.prodigi.com/v5`, using `sandbox_...` keys in `test` mode and `live_...` keys in `live` mode).

> `examples/prodigi/` is the template pattern for future lab bundles (e.g. `examples/whcc/`).

## Quick Start

1. **Generate distinct secrets & verify your Prodigi key** (catches swapped sandbox/live keys immediately):

   ```bash
   # Via Docker
   docker run --rm \
     -e LAB_PROVIDER=prodigi \
     -e LAB_MODE=test \
     -e PRODIGI_API_KEY=<your-prodigi-sandbox-key> \
     ghcr.io/icelessgo/picpeak-lab-connector:v0.4.0 --init

   # Or locally with Node 22+
   LAB_PROVIDER=prodigi LAB_MODE=test PRODIGI_API_KEY=<your-prodigi-sandbox-key> node ../../bin/cli.js --init
   ```

2. **Start the container**:

   Copy [`docker-compose.yml`](docker-compose.yml) beside your stack (or run it from this folder with a `.env` file containing the values printed by `--init`):

   ```bash
   docker compose up -d
   ```

   Health check (no auth required): `GET http://picpeak-lab-connector:8080/healthz`

3. **Configure PicPeak**:

   - Add the matching `PICPEAK_PRINT_LAB_PRODIGI_TEST_OUTBOUND`, `PICPEAK_PRINT_LAB_PRODIGI_TEST_WEBHOOK`, and `INTEGRATION_PRIVATE_ORIGINS` variables to PicPeak's backend environment and restart it.
   - In **Settings → Print Sales → API Connections**, add a connection using the values printed by `--init` and click **Test** (calls signed `GET /v1/capabilities`).
   - For **`LAB_MODE=live`**, terminate **`https://`** in front of the connector via Traefik, Caddy, Nginx, or Cloudflare Tunnel (no built-in ACME/TLS).

4. **Import starter SKU mappings**:

   Use [`../../presets/prodigi-eu-standard.v1.json`](../../presets/prodigi-eu-standard.v1.json) (verified against Prodigi's v4 & v5 sandbox APIs — `GLOBAL-PAP-*` and `GLOBAL-FAP-12X18` take `{ "printArea": "default" }` with paper finish baked into each SKU). Run **Quote** in PicPeak before placing your first test order.

## Optional Push Updates

After creating the connection in PicPeak, copy its UUID into `.env`:
- **Behind NAT (no public port forwarding)**: leave `POLL_INTERVAL_SECONDS=0` to use PicPeak's built-in reconciliation, or set `PICPEAK_CONNECTION_ID`, `PICPEAK_WEBHOOK_URL` (private Docker URL), and `POLL_INTERVAL_SECONDS=300`.
- **Public inbound webhooks**: set `PUBLIC_BASE_URL`, `LAB_WEBHOOK_TOKEN`, `PICPEAK_CONNECTION_ID`, and `PICPEAK_WEBHOOK_URL`, then point Prodigi's webhook URL to `${PUBLIC_BASE_URL}/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`.
