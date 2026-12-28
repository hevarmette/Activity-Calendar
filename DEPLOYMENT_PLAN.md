# Cloud Deployment & Activity Ingestion Plan

Deployment plan for hosting the **TypeScript Activity Calendar** (`typescript/`) on cloud infrastructure under a generic personal domain, securing access for a single user (with read-only student schema viewing), and migrating the companion parser (`~/Github/Fitness-File-Parser`) from local-only execution to cloud ingestion.

> **Scope note:** This plan covers **only** `typescript/` (React 19 / Vite SPA + Hono / Bun server) and `~/Github/Fitness-File-Parser`. The legacy `streamlit/` app is out of scope and will not be deployed.

---

## 1. Architecture & Chosen Stack

### Selected Services & Estimated Monthly Cost

| Layer | Service | Role | Estimated Cost |
|---|---|---|---|
| **Domain & DNS** | **Cloudflare Registrar + DNS** | Generic personal domain (`yourdomain.com`), DNS, TLS | **~$10.46/yr** (`.com`) / ~$10–$15/yr (`.dev`) (~$0.90/mo amortized) |
| **Edge Auth & Zero Trust** | **Cloudflare Zero Trust Access** | Authenticates you at the edge before requests reach Cloud Run (up to 50 users free); `cloudflared` tunnels for future home services | **$0/mo** |
| **Object Storage** | **Cloudflare R2** *(or GCS)* | Raw `.fit` uploads/archive + automated `pg_dump` backups (10 GB free, $0 egress on R2) | **$0/mo** |
| **Web App & API** | **Google Cloud Run** | Runs the single `typescript/Dockerfile` container (Hono API + static Vite SPA), scales to zero when idle | **$0/mo** within Always Free tier (~$0.10/mo Artifact Registry image storage) |
| **Database** | **Neon Postgres (Launch plan)** | Managed Postgres >1 GB with no monthly base fee: $0.35/GB-mo storage, $0.106/CU-hr compute (5-min scale-to-zero), $0.20/GB-mo PITR history | **~$1.50–$3.00/mo** (assuming ~1.5–2 GB total DB + light daily use) |
| **Total** | | | **~$2.50–$4.00/mo** |

### System & Multi-Service Domain Layout

Using a generic domain allows each service—whether in the cloud or later on a home PC—to live on its own subdomain (leaving the root domain's existing static "Hello World" Cloudflare Worker untouched):

- `calendar.yourdomain.com` → **Google Cloud Run** (Activity Calendar TypeScript app)
- `other-app.yourdomain.com` → Future cloud services (Cloud Run / Cloudflare Pages / Workers)
- `home-app.yourdomain.com` → Future home PC / home server service via **Cloudflare Tunnel (`cloudflared`)**

```mermaid
flowchart LR
    User["Your Browser"] -->|"HTTPS"| CFAccess["Cloudflare DNS + Zero Trust Access"]
    CFAccess -->|"Verified Cf-Access-Jwt-Assertion"| CloudRun["Google Cloud Run: TypeScript App (Bun + Hono + Vite SPA)"]
    CloudRun -->|"TLS + calendar_app role"| Neon["Neon Postgres (Launch)"]

    Phone["Android + Gadgetbridge / PC"] -->|"Auto-sync or Upload"| Bucket["Cloudflare R2 or GCS (uploads/schema/)"]
    Bucket -->|"Trigger / Sync"| ParserJob["Cloud Run Job or Local PC (Fitness-File-Parser)"]
    ParserJob -->|"TLS + fit_parser role (Direct Endpoint)"| Neon
    HomePC["Future Home PC Service"] <-->|"Outbound cloudflared Tunnel"| CFAccess
```

---

## 2. Phase 0: Baseline Checks & Account Setup

- [ ] **Measure local Postgres size** (total and per-schema) so you know exact Neon Launch storage usage before migrating:
  ```sql
  SELECT pg_size_pretty(pg_database_size(current_database())) AS db_size;

  SELECT
      nspname AS schema_name,
      pg_size_pretty(SUM(pg_total_relation_size(c.oid))) AS total_size
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
  GROUP BY nspname
  ORDER BY SUM(pg_total_relation_size(c.oid)) DESC;
  ```
- [ ] **Register a generic domain** on Cloudflare Registrar (e.g., `yourname.com` or `yourbrand.dev`) so unrelated services can share subdomains cleanly.
- [ ] **Create a Neon Launch project** in a US region close to Cloud Run (e.g., Neon `aws-us-east-1` paired with Cloud Run `us-east1` or `us-east4`) to minimize round-trip query latency.
  - Set Neon compute autoscaling minimum to `0.25 CU` and **scale-to-zero** to `5 minutes`.
  - Keep **Instant Restore / History (PITR)** retention short (e.g., `1 day`) to keep `$0.20/GB-month` history charges minimal.
- [ ] **Export GCP deployment variables in `~/.zshrc_local`** (sourced by `~/.zshrc`, so all subsequent CLI commands work across terminal sessions; `SERVICE_NAME` is whatever name you choose for your Cloud Run service):
  ```zsh
  export GCP_PROJECT_ID="<your-gcp-project-id>"
  export GCP_REGION="us-east1"   # pair with Neon aws-us-east-1
  export SERVICE_NAME="activity-calendar"
  export IMAGE_URI="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/apps/${SERVICE_NAME}:latest"
  ```
- [ ] **Create a Google Cloud (GCP) project**, link your billing account, and enable the required APIs via CLI (assuming the variables above are exported in `~/.zshrc_local`):
  ```bash
  gcloud auth login

  # Create project (skip if already created) and select it
  gcloud projects create "$GCP_PROJECT_ID" --name="Activity Calendar"
  gcloud config set project "$GCP_PROJECT_ID"

  # List billing accounts and link one to the project
  gcloud billing accounts list
  export BILLING_ACCOUNT_ID="<your-billing-account-id>"
  gcloud billing projects link "$GCP_PROJECT_ID" --billing-account="$BILLING_ACCOUNT_ID"

  # Enable Cloud Run, Artifact Registry, and Secret Manager APIs
  gcloud services enable \
    run.googleapis.com \
    artifactregistry.googleapis.com \
    secretmanager.googleapis.com
  ```

---

## 3. Phase 1: Database Provisioning, Least-Privilege Roles & Migration

### 3.1 Extensions & Missing Foreign-Key Indexes (Automated via `migrations/` & `schema_garmin_data.sql`)

All extension, FK index, and role setup SQL now lives in `~/Github/Fitness-File-Parser/migrations/` (`001_extensions.sql`, `002_fk_indexes.sql`, `003_roles_and_grants.sql`) and `~/Github/Fitness-File-Parser/schema_garmin_data.sql`, orchestrated by `~/Github/Fitness-File-Parser/run_migrations.py`:

- **Fresh schema from scratch:**
  ```bash
  cd ~/Github/Fitness-File-Parser
  # Set DATABASE_URL (direct Neon URL) or DB_UI_LOCAL in .env, plus SCHEMA, COMPARE_SCHEMAS,
  # CALENDAR_APP_PASSWORD, and FIT_PARSER_PASSWORD, then run:
  python3 run_migrations.py --init-schema
  ```
  *(Or directly with `psql`: `PGOPTIONS="-c search_path=<schema>,public" psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f schema_garmin_data.sql`.)*
- **Existing / migrated database (after `pg_restore`):**
  ```bash
  cd ~/Github/Fitness-File-Parser
  python3 run_migrations.py --dry-run
  python3 run_migrations.py
  ```

1. **Enable `pg_trgm`** (`migrations/001_extensions.sql`, required by `typescript/apps/server/src/routes/search.ts`, `typescript/apps/server/src/routes/similar.ts`, and `typescript/apps/server/src/lib/activity-data.ts`):
   ```sql
   CREATE EXTENSION IF NOT EXISTS pg_trgm;
   ```
2. **Add missing FK indexes** (currently absent in `~/Github/Fitness-File-Parser/schema_garmin_data.sql`; PostgreSQL does not auto-index foreign keys). Run for your primary schema and every student schema:
   ```sql
   -- Repeat replacing <schema> with your primary schema and each student schema
   CREATE INDEX IF NOT EXISTS idx_<schema>_record_activity_ts ON <schema>.record (activity_id, "timestamp");
   CREATE INDEX IF NOT EXISTS idx_<schema>_lap_activity ON <schema>.lap (activity_id);
   CREATE INDEX IF NOT EXISTS idx_<schema>_session_activity ON <schema>.session (activity_id);
   CREATE INDEX IF NOT EXISTS idx_<schema>_event_activity ON <schema>.event (activity_id);
   CREATE INDEX IF NOT EXISTS idx_<schema>_length_activity ON <schema>.length (activity_id);
   CREATE INDEX IF NOT EXISTS idx_<schema>_file_id_activity ON <schema>.file_id (activity_id);
   ```
   *(Adding these reduces sequential scans on large `record` tables, speeding up Activity Details loads and cutting Neon CU-hour consumption.)*

### 3.2 Least-Privilege Postgres Roles (Hardening the Schema Switcher)

The global schema switcher (`typescript/apps/server/src/db.ts` + `typescript/apps/client/src/context/ActiveSchemaContext.tsx`) already validates against an allowlist (`DB_COMPARE_SCHEMAS`), escapes identifiers via `sql(schema)`, blocks cross-schema writes via `assertPrimaryWriteSchema`, and avoids schema enumeration. To enforce read-only student access at the database layer as well:

- [ ] **Create `calendar_app` role** (used by Cloud Run):
  ```sql
  CREATE ROLE calendar_app WITH LOGIN PASSWORD '<strong-random-password>';

  -- Primary schema: full read/write + sequence usage
  GRANT USAGE ON SCHEMA <primary_schema> TO calendar_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA <primary_schema> TO calendar_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA <primary_schema> TO calendar_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA <primary_schema>
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO calendar_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA <primary_schema>
      GRANT USAGE, SELECT ON SEQUENCES TO calendar_app;

  -- Student schemas (repeat per schema in DB_COMPARE_SCHEMAS): strictly read-only
  GRANT USAGE ON SCHEMA <student_schema> TO calendar_app;
  GRANT SELECT ON ALL TABLES IN SCHEMA <student_schema> TO calendar_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA <student_schema>
      GRANT SELECT ON TABLES TO calendar_app;
  ```
- [ ] **Create `fit_parser` role** (used by `Fitness-File-Parser`):
  ```sql
  CREATE ROLE fit_parser WITH LOGIN PASSWORD '<strong-random-password>';
  -- Grant USAGE, SELECT, INSERT (and UPDATE if needed) + sequence USAGE on target schemas
  ```

### 3.3 Data Migration & Off-Platform Backups

- [ ] **Dump local Postgres** (custom format compresses well for 1+ GB of trackpoints):
  ```bash
  pg_dump -Fc -h localhost -U <local_user> -d <local_db> -f activity_calendar.dump
  ```
- [ ] **Restore into Neon** using Neon's **direct (non-pooled)** endpoint with `sslmode=require`:
  ```bash
  pg_restore --no-owner --no-privileges -d "<NEON_DIRECT_ADMIN_URL>" activity_calendar.dump
  ```
- [ ] **Verify** row counts per schema, `pg_trgm` extension, FK indexes, and `calendar_app` permissions (confirm `INSERT`/`UPDATE` fails on a student schema).
- [ ] **Schedule automated backups:** Add a monthly/weekly `pg_dump -Fc` (via GitHub Actions cron or local cron) encrypted and uploaded to a private **Cloudflare R2** bucket.

---

## 4. Phase 2: Required Code Changes — Activity Calendar (`typescript/`)

These changes prepare `typescript/` for secure, stateless cloud container deployment without breaking local development.

### 4.1 Database Connection & TLS (`typescript/apps/server/src/db.ts`)

- [x] Support `DATABASE_URL` alongside the existing `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD` variables.
- [x] Enable TLS in production (`ssl: process.env.DB_SSL === "false" ? false : "require"` when `NODE_ENV === "production"` or non-local `DATABASE_URL` is set).
- [x] Set a conservative connection pool (`max: 5` via `DB_POOL_MAX`) and keep `idle_timeout: 20` so connections drain cleanly and allow Neon to scale to zero.
- [x] Update `typescript/apps/server/.env.example` to document `DATABASE_URL`, `DB_SSL`, `ELEVATION_CACHE_DIR`, and Cloudflare Access env vars.

### 4.2 Port SRTM Elevation Helper to TypeScript (`records.ts`, `lib/elevation.ts`, `Dockerfile`)

- **Solved:** `typescript/Dockerfile` builds on `oven/bun:1.3-slim`, which does **not** include `python3`, `numpy`, or `requests`. Previously, `fetchElevationsPyhigh` ran `execSync(\`python3 ...\`)` synchronously.
- [x] **Ported `elevation_helper.py` to async TypeScript** (`typescript/apps/server/src/lib/elevation.ts`):
  - Fetches `.hgt.zip` tiles asynchronously with `fetch` from `https://terrain.ardupilot.org/SRTM3/<region>/<tile>.hgt.zip`.
  - Decompresses `.hgt.zip` in-process using `fflate` (already a dependency in `typescript/apps/server/package.json`).
  - Samples big-endian 16-bit signed integers (`DataView.getInt16(offset, false)`) over the `1201 x 1201` SRTM3 grid.
  - Applies the same 5-point edge-padded moving average (`smoothElevations` parity).
- [x] Made cache directory configurable via `ELEVATION_CACHE_DIR` (default `/tmp/elevation-cache` in production containers, shared by `routes/records.ts` and `routes/trim.ts`).
- [x] Updated `fetchElevations` in `typescript/apps/server/src/routes/records.ts` to `await` the new async TypeScript helper, keeping the raw-altitude fallback if a tile fetch fails.

### 4.3 Edge Auth Verification & CORS Lockdown (`typescript/apps/server/src/index.ts`)

Because Cloud Run exposes a default `*.run.app` URL that bypasses Cloudflare DNS, the server **must** verify Cloudflare Access JWTs directly so the origin URL cannot be accessed unauthenticated.

- [x] **Lock down CORS** in `typescript/apps/server/src/index.ts`:
  - Replaced `origin: process.env.NODE_ENV === "production" ? "*" : ...` with `process.env.CLIENT_ORIGIN` (e.g., `https://calendar.yourdomain.com`), since the SPA and API are served from the same origin in production.
- [x] **Add Cloudflare Access JWT middleware** on `/api/*` (`typescript/apps/server/src/middleware/cf-access.ts`, leaving `GET /health` unauthenticated for Cloud Run health checks):
  - When `NODE_ENV === "production"` (or `CF_ACCESS_AUD` is configured):
    - Reads `Cf-Access-Jwt-Assertion` header (returns `401` if missing).
    - Verifies RS256 signature against `https://${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (caches JWKS in memory, with key-rotation refresh).
    - Verifies `aud` matches `CF_ACCESS_AUD`, token is not expired, and `email` matches `CF_ACCESS_ALLOWED_EMAIL`.
  - When `NODE_ENV !== "production"` and `CF_ACCESS_AUD` is unset, skips JWT check so local `bun run dev` works seamlessly.

### 4.4 Production Hygiene & Schema Switcher Notes

- [x] Gate debug `sql` strings returned by mutation endpoints (`typescript/apps/server/src/routes/activities.ts`, `typescript/apps/server/src/routes/sessions.ts`, `typescript/apps/server/src/routes/trim.ts`) so they return `sql: null` when `NODE_ENV === "production"`.
- [ ] **Schema switcher UX (optional):** Keep the existing free-text switcher in `ActiveSchemaContext.tsx` as-is (now reinforced by Cloudflare Access + the read-only Postgres `calendar_app` role), or later add an authenticated `GET /api/schemas` endpoint returning `COMPARE_SCHEMAS` to populate a dropdown of student schemas.

---

## 5. Phase 3: Required Code Changes — Companion Parser (`~/Github/Fitness-File-Parser`)

- [x] **Fix `get_conn()` in `~/Github/Fitness-File-Parser/helpers.py`**:
  - Reads `DATABASE_URL` (falling back to `DB_UI_LOCAL`) and connects with TLS (`sslmode=require` for non-local hosts).
  - Sets `search_path` **after** connecting via parameterized `SET search_path` (`psycopg.sql.SQL("SET search_path TO {}, public").format(psycopg.sql.Identifier(schema))`) and commits immediately instead of startup `options=f"-c search_path={schema}"`. This keeps `pg_trgm` functions in `public` visible and avoids startup-parameter rejections on pooled endpoints, while still targeting Neon's **direct** endpoint for bulk `COPY`.
- [x] **Fix OSM Nominatim `User-Agent` in `~/Github/Fitness-File-Parser/parse_fit_watch.py`**:
  - Replaced hardcoded `"User-Agent": "fit-parser"` in `reverse_geocode()` with `os.getenv("NOMINATIM_USER_AGENT", "ActivityCalendarFitParser/1.0 (https://calendar.yourdomain.com)")` so Nominatim does not block cloud datacenter IPs.
- [x] **Target schemas cleanly**:
  - Added `--schema` CLI flag to `parse_fit_watch.py` and `parse_fit_garmin_connect.py` (defaulting to `SCHEMA` env var) so importing your own files vs. a student's files doesn't require editing `.env` each time.
- [x] **Update `~/Github/Fitness-File-Parser/schema_garmin_data.sql` & `migrations/`**:
  - Added `pg_trgm`, FK indexes, and `calendar_app` / `fit_parser` role creation/grants to `schema_garmin_data.sql`, plus standalone `migrations/001_extensions.sql`, `migrations/002_fk_indexes.sql`, `migrations/003_roles_and_grants.sql`, and `run_migrations.py`.

---

## 6. Phase 4: Cloud Run Deployment & Cloudflare Access Setup

### 6.1 Build & Deploy to Google Cloud Run (CLI)

> Assumes `GCP_PROJECT_ID`, `GCP_REGION`, `SERVICE_NAME`, and `IMAGE_URI` are already exported in `~/.zshrc_local` (see Phase 0).

1. **Create an Artifact Registry repository** and configure Docker auth:
   ```bash
   gcloud artifacts repositories create apps \
     --repository-format=docker \
     --location="$GCP_REGION" \
     --description="Activity Calendar container images"

   gcloud auth configure-docker "${GCP_REGION}-docker.pkg.dev"
   ```

2. **Store secrets in GCP Secret Manager** (and grant the Cloud Run runtime service account `secretmanager.secretAccessor`):
   ```bash
   # Create each secret without trailing newlines (printf %s)
   printf %s "postgresql://calendar_app:<password>@<neon-host>/<db>?sslmode=require" | \
     gcloud secrets create DATABASE_URL --data-file=-
   printf %s "<primary_schema>" | \
     gcloud secrets create DB_SCHEMA --data-file=-
   printf %s "<student_schema_1>,<student_schema_2>" | \
     gcloud secrets create DB_COMPARE_SCHEMAS --data-file=-
   printf %s "<your-team>.cloudflareaccess.com" | \
     gcloud secrets create CF_ACCESS_TEAM_DOMAIN --data-file=-
   printf %s "<application-audience-tag>" | \
     gcloud secrets create CF_ACCESS_AUD --data-file=-
   printf %s "<your-login-email>" | \
     gcloud secrets create CF_ACCESS_ALLOWED_EMAIL --data-file=-

   # Grant the default Compute Engine service account used by Cloud Run access to read secrets
   PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT_ID" --format='value(projectNumber)')"
   RUN_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
   for SECRET in DATABASE_URL DB_SCHEMA DB_COMPARE_SCHEMAS CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD CF_ACCESS_ALLOWED_EMAIL; do
     gcloud secrets add-iam-policy-binding "$SECRET" \
       --member="serviceAccount:${RUN_SA}" \
       --role="roles/secretmanager.secretAccessor"
   done
   ```
   *(Tip: to update any secret later—such as `CF_ACCESS_AUD` after creating the Cloudflare Access app—run `printf %s "<new-value>" | gcloud secrets versions add <SECRET_NAME> --data-file=-`.)*

3. **Build & push `typescript/Dockerfile` and deploy to Cloud Run**:
   ```bash
   cd ~/Github/Activity-Calendar/typescript
   docker build -t "$IMAGE_URI" .
   docker push "$IMAGE_URI"

   gcloud run deploy "$SERVICE_NAME" \
     --image="$IMAGE_URI" \
     --region="$GCP_REGION" \
     --platform=managed \
     --allow-unauthenticated \
     --min-instances=0 \
     --max-instances=2 \
     --memory=512Mi \
     --cpu=1 \
     --port=3000 \
     --set-env-vars="NODE_ENV=production,CLIENT_ORIGIN=https://calendar.yourdomain.com,ELEVATION_CACHE_DIR=/tmp/elevation-cache" \
     --set-secrets="DATABASE_URL=DATABASE_URL:latest,DB_SCHEMA=DB_SCHEMA:latest,DB_COMPARE_SCHEMAS=DB_COMPARE_SCHEMAS:latest,CF_ACCESS_TEAM_DOMAIN=CF_ACCESS_TEAM_DOMAIN:latest,CF_ACCESS_AUD=CF_ACCESS_AUD:latest,CF_ACCESS_ALLOWED_EMAIL=CF_ACCESS_ALLOWED_EMAIL:latest"
   ```
   *(Note: `--allow-unauthenticated` only disables Google IAM auth at the load balancer so Cloudflare can reach Cloud Run; all `/api/*` routes are protected by the Cloudflare Access JWT middleware. Increase `--memory=1Gi` if large ZIP `.fit` exports need more memory.)*

### 6.2 Custom Domain & Cloudflare Zero Trust Access

- [ ] **Map `calendar.yourdomain.com` to the Cloud Run service** (leaving the root domain `yourdomain.com` hello-world Cloudflare Worker untouched):
  ```bash
  # Verify domain ownership if not already verified in GCP, then map the subdomain:
  gcloud beta run domain-mappings create \
    --service="$SERVICE_NAME" \
    --domain="calendar.yourdomain.com" \
    --region="$GCP_REGION"

  # Inspect the DNS records Cloud Run expects you to add in Cloudflare:
  gcloud beta run domain-mappings describe \
    --domain="calendar.yourdomain.com" \
    --region="$GCP_REGION"
  ```
  - **DNS/TLS provisioning tip:** Add the CNAME/A/AAAA records in Cloudflare with **DNS-only (gray cloud)** while Google Cloud Run issues its managed TLS certificate, then switch the record to **Proxied (orange cloud)** with Cloudflare SSL/TLS mode set to **Full (Strict)**.
- [ ] **Create a Cloudflare Zero Trust Access Self-Hosted Application** for `calendar.yourdomain.com`:
  - Configure an Allow policy restricted to `Emails: <your-email>` using your preferred IdP (Google, GitHub, Passkey, or One-Time PIN).
  - Copy the generated **Application Audience (AUD) Tag** and update the `CF_ACCESS_AUD` secret (then redeploy or create a new revision so Cloud Run picks up `:latest`):
    ```bash
    printf %s "<application-audience-tag>" | gcloud secrets versions add CF_ACCESS_AUD --data-file=-
    gcloud run services update "$SERVICE_NAME" --region="$GCP_REGION"
    ```

### 6.3 Deployment Verification Checklist

- [ ] Verify raw Cloud Run origin auth & health via CLI:
  ```bash
  RUN_URL="$(gcloud run services describe "$SERVICE_NAME" --region="$GCP_REGION" --format='value(status.url)')"
  curl -i "${RUN_URL}/health"        # Expect: 200 {"status":"ok"}
  curl -i "${RUN_URL}/api/calendar"  # Expect: 401 {"error":"Unauthorized"}
  ```
- [ ] Open `https://calendar.yourdomain.com` in a private/incognito browser → blocked by Cloudflare Access login screen.
- [ ] Log in through Cloudflare Access → verify Calendar, Activity Details (maps, charts, **SRTM elevation correction**), Search (`pg_trgm` fuzzy search), Activity Comparison, Workout Builder, and `.fit` export.
- [ ] Switch to a student schema via the header schema switcher → verify read routes succeed and write/edit controls stay disabled (and direct `PATCH`/`POST` with `?schema=<student>` returns `400`).

---

## 7. Phase 5: Activity Ingestion Workflow (Phased)

### Stage 5A — Immediate Workflow (PC → Cloud Neon DB)

Works as soon as Phase 1 and Phase 3 are complete, with no extra cloud infrastructure:

1. Copy `.fit` files from your phone/watch to your PC as you do today (same for student `.fit` files).
2. Set `DATABASE_URL` (or `DB_UI_LOCAL`) in `~/Github/Fitness-File-Parser/.env` to Neon's **direct (non-pooled)** `fit_parser` connection string with `?sslmode=require`.
3. Run:
   ```bash
   python3 parse_fit_watch.py -c
   ```
4. Refresh `calendar.yourdomain.com` — new activities appear immediately.

### Stage 5B — Automated Mobile Workflow (Android + Gadgetbridge → Cloud)

Eliminates transferring files to your PC:

1. **Phone Export (Gadgetbridge):** Configure Gadgetbridge on Android to automatically write exported `.fit` files into a dedicated phone folder.
2. **Phone → Cloud Sync:** Use **FolderSync** or **Round Sync (rclone)** on Android to sync new `.fit` files over Wi-Fi/cellular to a private bucket (**Cloudflare R2** or **Google Cloud Storage**) under `uploads/<schema>/` (e.g., `uploads/me/`).
3. **Cloud Parser Job:**
   - Package `~/Github/Fitness-File-Parser` into a small `python:3.12-slim` Docker container (`requirements.txt` + `parse_fit_watch.py` + `helpers.py` + `db_insert.py` + `sql_rows.py` + `timing_log.py` + a small bucket-sync entrypoint).
   - Deploy as a **Google Cloud Run Job** (`--max-retries=1`, Neon direct URL in Secret Manager).
   - Trigger on upload (via **GCS + Eventarc**, or a lightweight R2 webhook / protected "Sync Now" button in the web app / Cloud Scheduler).
   - After `parse_fit_watch.py -c` succeeds, move processed `.fit` files from `uploads/<schema>/` to `archive/<schema>/` so you keep a permanent raw `.fit` backup at $0/mo (within R2's 10 GB free tier).

---

## 8. Phase 6: Adding Unrelated Services & a Future Home Server

Because DNS and Cloudflare Access operate per-subdomain, future services plug into the same domain without affecting `calendar.yourdomain.com`:

- **Additional Cloud Services (`other-app.yourdomain.com`):**
  - Deploy to Cloud Run, Cloudflare Pages, or Cloudflare Workers and add a CNAME record for `other-app` in Cloudflare DNS.
  - Attach a Cloudflare Access policy only if the service should be private; leave it off for public sites.
- **Future Home Server Services (`home-app.yourdomain.com`):**
  - Install `cloudflared` on your home PC / server and create a **Cloudflare Tunnel** routing `home-app.yourdomain.com` → `http://localhost:<port>`.
  - Benefits: no router port forwarding, no Dynamic DNS needed (works through changing residential IPs and CGNAT), hides your home IP, and shares the same Cloudflare Access login gate.
