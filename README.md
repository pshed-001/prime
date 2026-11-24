# PRIME — Offline-First Personal Finance & Productivity Platform

PRIME is an offline-first personal finance and budget management app: an Expo
SDK 57 mobile client (React Native) backed by a Node.js 24 Express 5 API and
PostgreSQL 16. Mutations are written to on-device SQLite and queued for sync,
so the app keeps working without a connection.

The app covers expenses and income, categories, budgets, daily/monthly reports,
tasks, assets/net worth, FX conversion, optional biometric unlock and TOTP MFA.
It deliberately has **no live-market board and no AI receipt scanning**.

Built by **ITGEL (Infinite Technology Global Enterprise Limited)**, Ogun State, Nigeria.

---

## Architecture

```
Android phone (Expo SDK 57)
  ├─ SQLite offline store + sync_queue / tombstones
  └─ HTTPS REST + JWT  ──▶ Node.js 24 API (apps/api, Express 5 + Prisma 7)
                              │  Row-Level Security (RLS), role prime_app (NOBYPASSRLS)
                              ▼
                         PgBouncer (transaction mode, host :6432)
                              ▼
                         PostgreSQL 16 (host :5432)
```

- `apps/api` — Express routes, services, Prisma schema/migrations and seed.
- `apps/mobile` — expo-router app, Zustand stores, SQLite sync engine,
  `eas.json` build profiles.
- `packages/shared` — `@prime/shared`, Zod schemas and constants imported by
  both API and mobile.
- `docker/` — Compose stack, Postgres init scripts, PgBouncer template, API image.
- `tests/` — Node test-runner regression suite (shared contracts, RLS coverage,
  deleted-feature guards, Docker config invariants).
- `.github/workflows/ci.yml` — CI gates for install, Prisma, tests, syntax and
  Compose config.

This is an npm workspace monorepo (Node 24+). All commands below run from the
repo root unless stated otherwise.

---

## Prerequisites

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | 24+ | Prisma 7 and the API require it (`node -v` must show v24). |
| npm | 11+ (bundled with Node 24) | npm workspaces; **no pnpm/yarn**. |
| Docker Desktop / Compose | latest | Recommended path for Postgres 16 + PgBouncer. |
| Android Studio (optional) | latest | Emulator and/or local APK builds. |
| EAS CLI (optional) | `npm i -g eas-cli` | Remote APK builds; needs an Expo account. |

```bash
npm install                      # installs every workspace from the root lockfile
```

---

## 1. Backend — database + API

### Recommended: Docker Compose

```bash
cp docker/.env.example docker/.env    # edit credentials/JWT secrets before release
docker compose -f docker/docker-compose.yml up -d --build
```

The stack starts `postgres` (PostgreSQL 16), `pgbouncer` (transaction pooling,
host port 6432), a **one-shot `api-migrate` job**, `api` (host port 3000) and
`pgadmin` (host port 5050).

On first boot `docker/init.sql` + `docker/init.sh` create the extensions and
RLS helpers, provision `prime_app` with **NOBYPASSRLS**, and grant DML via
`ALTER DEFAULT PRIVILEGES`. `docker/make_userlist.sh` regenerates PgBouncer's
SCRAM `userlist.txt` on every start from the same credentials.

`api-migrate` runs `prisma migrate deploy` once as the owner (`POSTGRES_USER`)
directly against Postgres, then exits. The API container only starts after that
job reports `service_completed_successfully`; it always connects as
`prime_app` through PgBouncer. Re-run migrations by hand with:

```bash
docker compose -f docker/docker-compose.yml run --rm api-migrate
```

Verify:

```bash
curl http://localhost:3000/health    # {"success":true,"data":{"status":"ok"},...}
```

`NODE_ENV` is owned by Compose and defaults to `production`. Override it with
`NODE_ENV=development` in `docker/.env` only for local debugging; the image
itself does not bake in a value.

### Alternative: local PostgreSQL 16

Create the owner and app roles yourself, then point `apps/api/.env` at them:

```bash
psql -U postgres -h localhost -c "CREATE ROLE prime_user LOGIN PASSWORD 'prime_password' SUPERUSER;"
psql -U postgres -h localhost -c "CREATE DATABASE prime_db OWNER prime_user;"
psql -U postgres -h localhost -d prime_db \
  -c "CREATE ROLE prime_app LOGIN PASSWORD 'prime_app_password' NOSUPERUSER NOBYPASSRLS;"
psql -U postgres -h localhost -d prime_db -c "GRANT USAGE ON SCHEMA public TO prime_app;"
psql -U postgres -h localhost -d prime_db \
  -c "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO prime_app;"
```

### Migrations, generation and seed (local/no-Docker path)

Migrations and seeding must run as the **schema owner** (`prime_user`), not as
`prime_app`: the app role cannot run DDL and RLS rejects its unflagged inserts.
`npm run migrate -w api` runs `prisma migrate dev` (interactive, development);
`npm run deploy -w api` runs `prisma migrate deploy` (non-interactive).

```bash
cp apps/api/.env.example apps/api/.env    # pre-filled for the Docker stack

# Docker path (PgBouncer on localhost:6432):
DATABASE_URL="postgresql://prime_user:prime_password@localhost:6432/prime_db" npm run deploy -w api
DATABASE_URL="postgresql://prime_user:prime_password@localhost:6432/prime_db" npm run generate -w api
DATABASE_URL="postgresql://prime_user:prime_password@localhost:6432/prime_db" NODE_ENV=development npm run seed -w api

# Local Postgres path (port 5432):
DATABASE_URL="postgresql://prime_user:prime_password@localhost:5432/prime_db" npm run deploy -w api
DATABASE_URL="postgresql://prime_user:prime_password@localhost:5432/prime_db" NODE_ENV=development npm run seed -w api
```

For an interactive development migration loop use
`DATABASE_URL=<owner-url> npm run migrate -w api`. The runtime API always uses
the `prime_app` `DATABASE_URL` in `apps/api/.env`.

### Run the API

```bash
npm run dev:api                     # nodemon, reloads on change
# or production-style:
npm run start -w api
```

API notes for client developers:

- `POST /api/sync` returns one result per operation (`status`, `code`, optional
  `serverRecord`) plus `tombstones` and an authoritative `serverTimestamp`.
  Clients must use that server timestamp as the sync watermark and acknowledge
  every operation that received a result. `userId`, ids, versions, timestamps
  and derived money columns sent by clients are ignored by the server.
- MFA enrollment requires recent password re-authentication:
  `POST /api/auth/mfa/setup` with `{ password }`, then
  `POST /api/auth/mfa/enable` with `{ password, totpCode }`. Disabling requires
  only `{ totpCode }`.
- Refresh tokens rotate atomically; reuse of a consumed token revokes the
  whole token family.

### API environment variables (`apps/api/.env`)

| Variable | Purpose | Default |
| --- | --- | --- |
| `DATABASE_URL` | Runtime DB connection as `prime_app` via PgBouncer | `postgresql://prime_app:prime_app_password@localhost:6432/prime_db` |
| `ADMIN_DATABASE_URL` | Owner URL for local migrations/docs only — override `DATABASE_URL` on the command line | `postgresql://prime_user:prime_password@localhost:6432/prime_db` |
| `JWT_SECRET` / `JWT_REFRESH_SECRET` | Auth signing secrets (**change in production**) | — |
| `JWT_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | Token lifetimes | `15m` / `7d` |
| `EXCHANGE_RATE_API_URL` / `EXCHANGE_RATE_API_KEY` | FX rates for base-currency conversion | `open.er-api.com` |
| `EMAIL_API_KEY` | Transactional e-mail (verify / reset) | — |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` | Request throttling | `900000` / `100` |
| `CORS_ORIGINS` | Allowed web origins | `http://localhost:8081` |
| `TRUST_PROXY_IPS` | IPs/CIDRs allowed to set `X-Forwarded-For` | empty |

---

## 2. Mobile app

### API URL / phone networking

The app reads the base URL from `EXPO_PUBLIC_API_URL` (defaults to
`http://localhost:3000/api`).

```bash
cp apps/mobile/.env.example apps/mobile/.env
# Android emulator: http://10.0.2.2:3000/api
# Physical phone:   http://<computer-LAN-IP>:3000/api  (same Wi-Fi)
# Production:       https://api.prime.itgel.com/api
```

After changing it, restart Metro with `npm run dev:mobile -- --clear`. Both
port 3000 (API) and 8081 (Metro) must be reachable from the phone.

### Run it

```bash
npm run dev:mobile                  # Expo Metro; scan QR with Expo Go, press 'a' for an AVD
npm run android -w mobile           # build/launch the native Android app
```

Background-sync modules are limited in Expo Go — use a development build or
APK to test them.

### Building the APK

`apps/mobile/eas.json` defines `development`, `preview` and `production`
profiles; the Android application id is `com.itgel.prime`.

```bash
npm i -g eas-cli
eas login
eas build:configure                 # one-time: replaces the placeholder projectId
npm run build:preview -w mobile     # EAS cloud APK (development / production also available)
npm run build:production -w mobile
```

Local alternatives: `eas build --platform android --local` from `apps/mobile`
(Java 17 + Android SDK), or `npx expo prebuild --platform android` followed by
`cd apps/mobile/android && ./gradlew assembleRelease` for a locally signed APK.
Install with `adb install -r path/to/app.apk`.

---

## 3. Tests and shared package

```bash
npm test                            # node --test over tests/**/*.test.{js,mjs}
npm run build                       # @prime/shared is source-only ESM (no-op)

# Validation used by CI (run these before a release):
(cd apps/api && DATABASE_URL=postgresql://x:x@localhost:5432/x npx prisma validate)
docker compose -f docker/docker-compose.yml --env-file docker/.env.example config -q
```

CI runs `npm ci`, Prisma validate/generate with a dummy URL, the test suite,
JavaScript syntax checks and Compose config validation on every push/PR. Docker
image builds and APK builds are not part of CI.

---

## Sync / RLS notes

- Every offline mutation writes the SQLite row and its `sync_queue` entry in
  one transaction.
- The API applies **FORCE Row-Level Security** as `prime_app` (NOBYPASSRLS) and
  sets `app.current_user_id` in each transaction. Connecting as an owner with
  BYPASSRLS silently disables that isolation.
- Deletes are soft deletes plus a `tombstone` row; tombstones always win.
- Sync idempotency results are stored in `sync_queue.result`, so a replay after
  a restart does not apply the same mutation twice.
- While the app is active, pending changes are retried every 15 seconds; an
  explicit **Sync now** also resurrects dead-lettered changes.
- Daily reports are generated on-device (foreground/background/manual). The
  Reports screen has a date picker so any past day can be generated or
  re-exported; PDFs are copied to stable document storage.
- Biometric unlock is scoped to the signed-in account. Choose **Every launch**,
  **After 15 minutes**, or **After 1 hour** in Settings → Security. The password
  fallback verifies credentials in place and keeps offline data intact.

---

## Security note before release

- Run `eas build:configure` and commit the **real** EAS `projectId` in
  `apps/mobile/app.json`; the current `prime-itgel` value is a placeholder.
- Replace every example `JWT_SECRET` / `JWT_REFRESH_SECRET` (and Postgres,
  PgAdmin and EAS credentials) with unique production secrets.
- Keep local `.env` files out of git and out of Docker build contexts (see
  `.dockerignore`).
- Access and refresh JWTs carry a `typ` claim and are verified as HS256 only;
  the two signing secrets must differ (checked at boot).
- TOTP enrollment requires a password; failed TOTP attempts count toward the
  lockout.
- HTTPS is enforced in production builds; certificate pinning is **not**
  implemented (the old dead config was removed).

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `ERR_PRS_CLIENT_ENGINE_NOT_FOUND` | Prisma 7 needs `@prisma/adapter-pg` + `pg` (already installed) and a `DATABASE_URL`. |
| API returns 0 rows / 404s | RLS context missing, or connected as the owner instead of `prime_app`. Check `pg_roles.rolbypassrls` is false for `prime_app`. |
| `P1001: Can't reach database server at localhost:6432` | Start the Compose stack first; local Postgres uses 5432 instead. |
| `P1000: authentication failed for 'prime_user'` | Create/override the owner role or fix `docker/.env`. |
| Seed says "must only run in development" | Pass `NODE_ENV=development` explicitly. |
| Seed blocked by RLS | Seed with the owner URL, never with `prime_app`. |
| Phone can't reach the API | Use the LAN IP (emulator: `10.0.2.2`), same Wi-Fi, firewall open on 3000/8081. |
| `eas build` errors | Run `eas build:configure`, confirm you are logged in, and prebuild if `android/` is missing for `--local`. |
| Node version errors | `node -v` must be ≥ 24. |

---

## Conventions

- UUIDv7 is generated in the service layer via `uuidv7()`; never omit `id`.
- Prisma 7 reads `DATABASE_URL` from the environment (no `url` in the schema).
- Money is `Decimal`, never `Float`.
- Soft deletes write a `Tombstone` and financial mutations an `AuditLog` in
  the same transaction.
