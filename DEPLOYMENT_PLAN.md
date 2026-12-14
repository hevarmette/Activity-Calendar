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

Using a generic domain allows each service—whether in the cloud or later on a home PC—to live on its own subdomain:

- `activities.yourdomain.com` → **Google Cloud Run** (Activity Calendar TypeScript app)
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
- [ ] **Create a Google Cloud (GCP) project** and enable:
  - Cloud Run Admin API (`run.googleapis.com`)
  - Artifact Registry API (`artifactregistry.googleapis.com`)
  - Secret Manager API (`secretmanager.googleapis.com`)

---

## 3. Phase 1: Database Provisioning, Least-Privilege Roles & Migration

### 3.1 Extensions & Missing Foreign-Key Indexes

1. **Enable `pg_trgm`** (required by `typescript/apps/server/src/routes/search.ts`, `typescript/apps/server/src/routes/similar.ts`, and `typescript/apps/server/src/lib/activity-data.ts`):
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

- [ ] Support `DATABASE_URL` alongside the existing `DB_HOST`/`DB_PORT`/`DB_NAME`/`DB_USER`/`DB_PASSWORD` variables.
- [ ] Enable TLS in production (`ssl: process.env.DB_SSL === "false" ? false : "require"` when `NODE_ENV === "production"` or `DATABASE_URL` is set).
- [ ] Set a conservative connection pool (`max: 5`) and keep `idle_timeout: 20` so connections drain cleanly and allow Neon to scale to zero.
- [ ] Update `typescript/apps/server/.env.example` to document `DATABASE_URL`, `DB_SSL`, `ELEVATION_CACHE_DIR`, and Cloudflare Access env vars.

### 4.2 Port SRTM Elevation Helper to TypeScript (`records.ts`, `elevation_helper.py`, `Dockerfile`)

- **Current issue:** `typescript/Dockerfile` builds on `oven/bun:1.2-slim`, which does **not** include `python3`, `numpy`, or `requests`. In Docker, `fetchElevationsPyhigh` in `typescript/apps/server/src/routes/records.ts` runs `execSync(\`python3 "${HELPER_SCRIPT}"\`)`, which fails silently and falls back to raw Garmin altitude. It also blocks the Bun event loop for up to 30 seconds and writes cache files into `src/routes/.elevation-cache` and `apps/server/.elevation-cache-srtm` (ephemeral in Cloud Run).
- [ ] **Port `typescript/apps/server/elevation_helper.py` to async TypeScript** (e.g., `typescript/apps/server/src/lib/elevation.ts`):
  - Fetch `.hgt.zip` tiles asynchronously with `fetch` from `https://terrain.ardupilot.org/SRTM3/<region>/<tile>.hgt.zip`.
  - Decompress `.hgt.zip` in-process using `fflate` (already a dependency in `typescript/apps/server/package.json`).
  - Sample big-endian 16-bit signed integers (`DataView.getInt16(offset, false)`) over the `1201 x 1201` SRTM3 grid.
  - Apply the same 5-point edge-padded moving average (`smooth_elevations` parity).
- [ ] Make cache directory configurable via `ELEVATION_CACHE_DIR` (default `/tmp/elevation-cache` in production containers). *(Optional future optimization: store/read `.hgt` tiles in Cloudflare R2 so cold Cloud Run containers don't re-download tiles from ArduPilot.)*
- [ ] Update `fetchElevationsPyhigh` in `typescript/apps/server/src/routes/records.ts` to `await` the new async TypeScript helper, keeping the raw-altitude fallback if a tile fetch fails.

### 4.3 Edge Auth Verification & CORS Lockdown (`typescript/apps/server/src/index.ts`)

Because Cloud Run exposes a default `*.run.app` URL that bypasses Cloudflare DNS, the server **must** verify Cloudflare Access JWTs directly so the origin URL cannot be accessed unauthenticated.

- [ ] **Lock down CORS** in `typescript/apps/server/src/index.ts`:
  - Replace `origin: process.env.NODE_ENV === "production" ? "*" : ...` with `process.env.CLIENT_ORIGIN` (e.g., `https://activities.yourdomain.com`), since the SPA and API are served from the same origin in production.
- [ ] **Add Cloudflare Access JWT middleware** on `/api/*` (leaving `GET /health` unauthenticated for Cloud Run health checks):
  - When `NODE_ENV === "production"` (or `CF_ACCESS_AUD` is configured):
    - Read `Cf-Access-Jwt-Assertion` header (return `401` if missing).
    - Verify RS256 signature against `https://${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (cache JWKS in memory).
    - Verify `aud` matches `CF_ACCESS_AUD`, token is not expired, and `email` matches `CF_ACCESS_ALLOWED_EMAIL`.
  - When `NODE_ENV !== "production"` and `CF_ACCESS_AUD` is unset, skip JWT check so local `bun run dev` works seamlessly.

### 4.4 Production Hygiene & Schema Switcher Notes

- [ ] Gate debug `sql` strings returned by mutation endpoints (e.g., `typescript/apps/server/src/routes/activities.ts`, `typescript/apps/server/src/routes/sessions.ts`) so they return `sql: null` when `NODE_ENV === "production"`.
- [ ] **Schema switcher UX (optional):** Keep the existing free-text switcher in `ActiveSchemaContext.tsx` as-is (now reinforced by Cloudflare Access + the read-only Postgres `calendar_app` role), or later add an authenticated `GET /api/schemas` endpoint returning `COMPARE_SCHEMAS` to populate a dropdown of student schemas.

---

## 5. Phase 3: Required Code Changes — Companion Parser (`~/Github/Fitness-File-Parser`)

- [ ] **Fix `get_conn()` in `~/Github/Fitness-File-Parser/helpers.py`**:
  - Read `DATABASE_URL` (falling back to `DB_UI_LOCAL`) and connect with TLS (`?sslmode=require`).
  - Set `search_path` **after** connecting via parameterized `SET search_path` (`psycopg.sql.SQL("SET search_path TO {}, public").format(psycopg.sql.Identifier(schema))`) instead of startup `options=f"-c search_path={schema}"`. This keeps `pg_trgm` functions in `public` visible and avoids startup-parameter rejections on pooled endpoints, while still targeting Neon's **direct** endpoint for bulk `COPY`.
- [ ] **Fix OSM Nominatim `User-Agent` in `~/Github/Fitness-File-Parser/parse_fit_watch.py`**:
  - Replace hardcoded `"User-Agent": "fit-parser"` in `reverse_geocode()` with `os.getenv("NOMINATIM_USER_AGENT", "ActivityCalendarFitParser/1.0 (https://yourdomain.com)")` so Nominatim does not block cloud datacenter IPs.
- [ ] **Target schemas cleanly**:
  - Add an optional `--schema` CLI flag to `parse_fit_watch.py` (defaulting to `SCHEMA` env var) so importing your own files vs. a student's files doesn't require editing `.env` each time.
- [ ] **Update `~/Github/Fitness-File-Parser/schema_garmin_data.sql`**:
  - Include the `CREATE INDEX` statements from Phase 1 so any newly initialized student schema gets FK indexes automatically.

---

## 6. Phase 4: Cloud Run Deployment & Cloudflare Access Setup

### 6.1 Build & Deploy to Google Cloud Run

- [ ] Create an Artifact Registry Docker repository (e.g., `us-east1-docker.pkg.dev/<project>/apps`).
- [ ] Store secrets in GCP Secret Manager:
  - `DATABASE_URL` (Neon pooled or direct URL for `calendar_app` with `?sslmode=require`)
  - `DB_SCHEMA` (your primary schema)
  - `DB_COMPARE_SCHEMAS` (comma-separated student schemas)
  - `CF_ACCESS_TEAM_DOMAIN` (`<your-team>.cloudflareaccess.com`)
  - `CF_ACCESS_AUD` (Cloudflare Access Application Audience tag)
  - `CF_ACCESS_ALLOWED_EMAIL` (your login email)
- [ ] Build & push `typescript/Dockerfile` and deploy Cloud Run service:
  - Region: same region as Neon (e.g., `us-east1` or `us-east4`)
  - Scaling: `--min-instances=0 --max-instances=2`
  - Resources: `--memory=512Mi --cpu=1 --port=3000` (increase to `1Gi` if large ZIP `.fit` exports need more memory)
  - Env vars: `NODE_ENV=production`, `CLIENT_ORIGIN=https://activities.yourdomain.com`, `ELEVATION_CACHE_DIR=/tmp/elevation-cache`

### 6.2 Custom Domain & Cloudflare Zero Trust Access

- [ ] Map `activities.yourdomain.com` to the Cloud Run service (Cloud Run custom domain mapping or Cloudflare Load Balancer / Cloud Run Domain Mapping):
  - **DNS/TLS provisioning tip:** Keep the Cloudflare DNS record **DNS-only (gray cloud)** while Google Cloud Run issues its managed TLS certificate, then switch it to **Proxied (orange cloud)** with Cloudflare SSL/TLS mode set to **Full (Strict)**.
- [ ] Create a **Cloudflare Zero Trust Access** Self-Hosted Application for `activities.yourdomain.com`:
  - Configure an Allow policy restricted to `Emails: <your-email>` using your preferred IdP (Google, GitHub, Passkey, or One-Time PIN).
  - Copy the generated **Application Audience (AUD) Tag** into the `CF_ACCESS_AUD` secret on Cloud Run.

### 6.3 Deployment Verification Checklist

- [ ] Open `activities.yourdomain.com` in a private/incognito browser → blocked by Cloudflare Access login screen.
- [ ] Hit the raw `https://<service>.run.app/api/calendar` URL directly without a Cloudflare JWT → returns `401 Unauthorized`.
- [ ] Hit `https://<service>.run.app/health` → returns `200 { "status": "ok" }`.
- [ ] Log in through Cloudflare Access → verify Calendar, Activity Details (maps, charts, **SRTM elevation correction**), Search (`pg_trgm` fuzzy search), Activity Comparison, Workout Builder, and `.fit` export.
- [ ] Switch to a student schema via the header schema switcher → verify read routes succeed and write/edit controls stay disabled (and direct `PATCH`/`POST` with `?schema=<student>` returns `400`).

---

## 7. Phase 5: Activity Ingestion Workflow (Phased)

### Stage 5A — Immediate Workflow (PC → Cloud Neon DB)

Works as soon as Phase 1 and Phase 3 are complete, with no extra cloud infrastructure:

1. Copy `.fit` files from your phone/watch to your PC as you do today (same for student `.fit` files).
2. Set `DB_UI_LOCAL` in `~/Github/Fitness-File-Parser/.env` to Neon's **direct (non-pooled)** `fit_parser` connection string with `?sslmode=require`.
3. Run:
   ```bash
   python3 parse_fit_watch.py -c
   ```
4. Refresh `activities.yourdomain.com` — new activities appear immediately.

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

Because DNS and Cloudflare Access operate per-subdomain, future services plug into the same domain without affecting `activities.yourdomain.com`:

- **Additional Cloud Services (`other-app.yourdomain.com`):**
  - Deploy to Cloud Run, Cloudflare Pages, or Cloudflare Workers and add a CNAME record for `other-app` in Cloudflare DNS.
  - Attach a Cloudflare Access policy only if the service should be private; leave it off for public sites.
- **Future Home Server Services (`home-app.yourdomain.com`):**
  - Install `cloudflared` on your home PC / server and create a **Cloudflare Tunnel** routing `home-app.yourdomain.com` → `http://localhost:<port>`.
  - Benefits: no router port forwarding, no Dynamic DNS needed (works through changing residential IPs and CGNAT), hides your home IP, and shares the same Cloudflare Access login gate.
