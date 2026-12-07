# PRIME — Offline-First Personal Finance & Productivity App

PRIME is a mobile app (React Native / Expo) for tracking income and expenses, assets, and tasks. It is **offline-first**: every change is written to an encrypted on-device SQLite database and queued for sync with a Node.js / PostgreSQL API, so the app keeps working without a connection.

Built by **pshed-001 (Philip Shedrack )**, Lagos State, Nigeria.

> **How this document was produced.** It was written by reading the source in this repository (commit `260ce61`, 2026‑10‑30). Nothing was executed end-to-end: the API was not started, the database was not migrated and the app was not built. Behaviour described below is what the code does as written. Two specific claims were checked by experiment (Argon2 salting, SQLite duplicate column handling); they are marked where they appear. Anything that could not be confirmed from code is labelled *unverified*.

---

## Contents

1. [What's in the box](#1-whats-in-the-box)
2. [Architecture](#2-architecture)
3. [Tech stack](#3-tech-stack)
4. [Repository layout](#4-repository-layout)
5. [Prerequisites](#5-prerequisites)
6. [Quick start (local development)](#6-quick-start-local-development)
7. [Configuration](#7-configuration)
8. [Database](#8-database)
9. [API reference](#9-api-reference)
10. [Authentication & security model](#10-authentication--security-model)
11. [Offline sync protocol](#11-offline-sync-protocol)
12. [Mobile app](#12-mobile-app)
13. [Building an APK](#13-building-an-apk)
14. [Docker](#14-docker)
15. [Scripts reference](#15-scripts-reference)
16. [Code conventions](#16-code-conventions)
17. [Known issues & gaps](#17-known-issues--gaps)
18. [Troubleshooting](#18-troubleshooting)

---

## 1. What's in the box

| Area | Status | Notes |
| --- | --- | --- |
| Income / expense records (multi-currency) | Server + mobile | 10 currencies on the server, estimated-rate fallback when offline |
| Assets & net worth | Server + mobile | Mobile shows total asset value; server also has a net-worth breakdown endpoint |
| Tasks (priority, status, due date) | Server + mobile | |
| Dashboard (balance, daily budget, 30-day chart, category donut) | Mobile | Computed locally from SQLite |
| Offline-first sync (queue, conflicts, tombstones, dead-letter) | Server + mobile | See [§11](#11-offline-sync-protocol) |
| Daily PDF reports | Mobile | Generated on-device with `expo-print`; the server also has a (PDF-less) reports API that the app does not call |
| Live markets tab (crypto, indices, news) | Server + mobile | Server proxies CoinGecko / Yahoo Finance / Stooq / RSS |
| Biometric unlock | Mobile | Optional, toggled in Settings |
| Email verification, login, refresh rotation, lockout | Server (+ mobile login/register/verify screens) | Token lookups are currently broken, see [§17](#17-known-issues--gaps) |
| TOTP two-factor auth | **Server only** | No mobile UI; mobile login does not send a TOTP code |
| Forgot / reset password | **Server only** | No mobile screens |
| AI receipt scanning (Qwen via Hugging Face, SSE stream) | **Server only** | No mobile UI calls it; the Settings "AI features" switch only stores consent |
| Push notifications | Disabled | `expo-notifications` code is commented out |

---

## 2. Architecture

```
┌────────────────────────────────────────────┐
│ Android / iOS device                        │
│  Expo app (React Native, expo-router)       │
│   • SQLite + SQLCipher (offline store)      │
│   • sync_queue + tombstones                 │
│   • Zustand stores, background sync task    │
└───────────────────┬────────────────────────┘
                    │ HTTPS · REST · JWT (Bearer) · X-Device-ID
┌───────────────────▼────────────────────────┐
│ Node.js API  (apps/api)                     │
│  Express 5 · Zod validation · Winston logs  │
│  Prisma 7 + @prisma/adapter-pg              │
│  sets app.current_user_id per transaction   │
└───────────────────┬────────────────────────┘
                    │ role: prime_app (NOBYPASSRLS)
┌───────────────────▼────────────────────────┐
│ PgBouncer (transaction pooling, :6432)      │
└───────────────────┬────────────────────────┘
┌───────────────────▼────────────────────────┐
│ PostgreSQL 16 — Row-Level Security FORCEd   │
└────────────────────────────────────────────┘
```

Zod schemas and constants live in `packages/shared` (`@prime/shared`) and are imported by the API. The mobile app lists `@prime/shared` as a dependency, but the mobile source files read for this document do not import it; its password rules are duplicated by hand in `app/(auth)/register.jsx`.

External services the API can call: Resend (email), Hugging Face Inference (AI scan), open.er-api.com (FX rates), CoinGecko, Yahoo Finance, Stooq and Google News RSS (markets board).

---

## 3. Tech stack

**API (`apps/api`)** — Node.js ≥ 24 (ESM) · Express 5.2 · Prisma 7 (`@prisma/client`, `@prisma/adapter-pg`, `pg`) · Zod 4 · `argon2` · `jsonwebtoken` · `helmet` · `cors` · `compression` · `express-rate-limit` 8 · `express-slow-down` · `multer` · `winston` · `uuid` (v7) · `nodemon` (dev).

**Mobile (`apps/mobile`)** — Expo SDK 57 · React Native 0.86 · React 19.2 · `expo-router` · Zustand 5 · `expo-sqlite` (SQLCipher enabled) · `expo-secure-store` · `expo-local-authentication` · `expo-print` · `expo-background-fetch` + `expo-task-manager` · `@react-native-community/netinfo` · `@shopify/react-native-skia` (charts) · `react-native-svg` · `axios`. `nativewind` is a dependency, but the screens read for this document style with React Native `StyleSheet` and the tokens in `constants/theme.js`.

**Shared (`packages/shared`)** — Zod 4 schemas and constants, source-only ESM.

**Infra** — PostgreSQL 16 (alpine image), PgBouncer (alpine, built locally), pgAdmin 4, Docker Compose.

**Package manager** — npm workspaces (`apps/*`, `packages/*`), `package-lock.json` v3.

---

## 4. Repository layout

```
prime/
├── apps/
│   ├── api/
│   │   ├── prisma/            schema.prisma, migrations/, seed.js
│   │   ├── prisma.config.ts   Prisma 7 config (reads DATABASE_URL)
│   │   └── src/
│   │       ├── index.js       server bootstrap + graceful shutdown
│   │       ├── app.js         middleware stack, /health, /api/version
│   │       ├── config/env.js  environment parsing
│   │       ├── routes/        auth, tasks, expenses, assets, reports, sync, ai,
│   │       │                  exchange-rates, market (health.js exists but is not mounted)
│   │       ├── services/      business logic per resource
│   │       ├── middleware/    authenticate, rateLimit, deviceFingerprint, errorHandler
│   │       └── lib/           prisma, rls, argon2, totp, email, exchange-rate,
│   │                          idempotency, errors, response, serialize, validate,
│   │                          logger, trustProxy
│   └── mobile/
│       ├── app/               expo-router screens: (auth)/, (tabs)/, sync-status.jsx
│       ├── components/        bottom sheets, charts, badges, banners
│       ├── constants/         theme.js, categories.js
│       ├── lib/               api, database, sync, repo, queue, midnight, device,
│       │                      exchange-rates, market, network-security
│       ├── store/             Zustand: auth, settings, sync, tasks, expenses, assets, market
│       ├── utils/             format.js, uuid.js (UUIDv7)
│       ├── app.json           Expo config (plugins, permissions, package id)
│       └── eas.json           EAS build profiles
├── packages/shared/           @prime/shared — validators/ and constants/
├── docker/                    compose file, Dockerfiles, PgBouncer config, Postgres init
├── package.json               workspace root + scripts
└── package-lock.json
```

---

## 5. Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | **≥ 24** (`engines` in the root and `apps/api` `package.json`; `Dockerfile.api` uses `node:24-alpine`) | API, tooling |
| npm | the version bundled with Node 24 | installs (workspaces) |
| Docker + Docker Compose | recent | Postgres + PgBouncer (or install Postgres 16 yourself) |
| Android Studio (SDK, platform-tools / `adb`) | recent | running the app on a device or emulator |
| JDK | 17 *(stated in the project's earlier README; unverified for Expo SDK 57)* | Android builds |
| Android NDK | `30.0.16248370` (pinned as `android.ndkVersion` in `app.json`) | Android native build; install via SDK Manager if Gradle does not fetch it |
| Android phone with USB debugging | — | testing on hardware |
| Expo account + `eas-cli` | — | only for EAS cloud/local builds |

Expo Go is **not** supported: the app compiles `expo-sqlite` with SQLCipher and uses `expo-dev-client`, which require a development or release build (the code comments in `lib/database.js` say the same).

---

## 6. Quick start (local development)

Commands are for Linux/macOS shells. All paths are relative to the repo root unless noted.

### 6.1 Install

```bash
nvm install 24 && nvm use 24     # or any way of getting Node ≥ 24
npm install                      # installs all workspaces
```

### 6.2 Start PostgreSQL and PgBouncer

```bash
cp docker/.env.example docker/.env      # edit passwords/secrets as needed
docker compose -f docker/docker-compose.yml up -d postgres pgbouncer
```

This starts only the database containers. The compose `api` service is not used here because its Dockerfile is out of date (see [§14](#14-docker)).

On first boot `docker/init.sh` creates the `prime_app` role (`NOSUPERUSER NOBYPASSRLS`). `POSTGRES_USER` (`prime_user` by default) is the Postgres superuser and database owner.

Host ports (all bound to `127.0.0.1`): Postgres `5432` (`POSTGRES_HOST_PORT`), PgBouncer `6432`.

### 6.3 Migrate and seed (as the owner role)

Migrations and the seed **must** run as `prime_user`, not `prime_app`. `prime_app` cannot run DDL, and RLS is forced, so its inserts without a user context are rejected. Prisma Migrate uses advisory locks, which PgBouncer's transaction pooling can break, so use the direct Postgres port `5432` for these commands.

```bash
OWNER_URL="postgresql://prime_user:prime_password@localhost:5432/prime_db"

DATABASE_URL="$OWNER_URL" npm run deploy   -w api   # prisma migrate deploy
DATABASE_URL="$OWNER_URL" npm run generate -w api   # prisma generate
DATABASE_URL="$OWNER_URL" NODE_ENV=development npm run seed -w api
```

A `DATABASE_URL` set on the command line wins over `apps/api/.env` (dotenv does not override existing variables). The seed refuses to run unless `NODE_ENV=development`.

Seeded accounts (both already email-verified):

| Email | Password | Base currency | Data |
| --- | --- | --- | --- |
| `dev@prime.itgel.com` | `DevPass@123!` | NGN | 5 tasks, 10 income/expense records, 4 assets |
| `test@prime.itgel.com` | `TestPass@123!` | USD | settings only |

### 6.4 Run the API

```bash
cp apps/api/.env.example apps/api/.env   # DATABASE_URL points at PgBouncer as prime_app
npm run dev:api                          # nodemon src/index.js
curl http://localhost:3000/health
curl http://localhost:3000/api/version
```

Replace the placeholder `JWT_SECRET` / `JWT_REFRESH_SECRET` in `apps/api/.env` with your own long random strings.

With no `EMAIL_API_KEY`, emails are not sent. The message text (including the verification/reset token) is written to the API log instead (console and `apps/api/logs/app.log`).

### 6.5 Run the mobile app on a physical Android phone (no Expo Go, no APK file)

`expo run:android` compiles a debug build locally and installs it straight onto the connected device.

```bash
adb devices                         # the phone must be listed as "device"
adb reverse tcp:3000 tcp:3000       # phone's localhost:3000  -> computer's API
adb reverse tcp:8081 tcp:8081       # phone's localhost:8081  -> Metro bundler

cp apps/mobile/.env.example apps/mobile/.env
# set:  EXPO_PUBLIC_API_URL=http://localhost:3000/api

cd apps/mobile
npx expo run:android                # generates android/ if absent, builds, installs, starts Metro
```

Later runs only need Metro (the app is already installed):

```bash
cd apps/mobile && npx expo start --dev-client
```

Use `npx expo start --clear` after changing `EXPO_PUBLIC_API_URL`. Do not rely on `npm run dev:mobile -- --clear`: the root script forwards to a second `npm run`, so the flag is read by npm rather than Expo (this is npm's argument handling, not tested here).

Alternatives to `adb reverse`:

- **Same Wi-Fi:** set `EXPO_PUBLIC_API_URL=http://<computer-LAN-IP>:3000/api`; the API started with `npm run dev:api` listens on all interfaces. Allow ports 3000 and 8081 through the firewall.
- **Android emulator:** `http://10.0.2.2:3000/api`.

The API container in `docker-compose.yml` publishes only on `127.0.0.1`, so a phone on the LAN cannot reach it; use `adb reverse` or run the API on the host.

> Registration is currently blocked by a known bug ([§17](#17-known-issues--gaps), item 1). Use the seeded accounts to sign in.

---

## 7. Configuration

### 7.1 API — `apps/api/.env`

Loaded with `dotenv`. `DATABASE_URL`, `JWT_SECRET` and `JWT_REFRESH_SECRET` are "required": missing in production the process throws at boot; elsewhere it only logs a warning.

| Variable | Default (from code) | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` tightens CORS and requires the secrets above |
| `PORT` | `3000` | HTTP port |
| `DATABASE_URL` | — | Runtime connection; use the `prime_app` role through PgBouncer (`…@localhost:6432/prime_db`) |
| `ADMIN_DATABASE_URL` | — | **Documentation only** — no code reads it. Override `DATABASE_URL` with the owner URL for migrate/seed |
| `JWT_SECRET` | — | Signs access tokens |
| `JWT_REFRESH_SECRET` | — | Signs refresh tokens |
| `JWT_EXPIRES_IN` | `15m` | Access-token lifetime |
| `JWT_REFRESH_EXPIRES_IN` | `7d` | Refresh-token JWT lifetime (the DB row's expiry is hard-coded to 7 days, see §17) |
| `ARGON2_MEMORY_COST` / `ARGON2_TIME_COST` / `ARGON2_PARALLELISM` | `65536` / `3` / `4` | Argon2id parameters |
| `QWEN_API_URL` | HF Inference URL for `Qwen/Qwen2.5-VL-7B-Instruct` | AI scan model endpoint |
| `QWEN_API_KEY` | empty | Without it, scans fail with `AI_PARSE_FAILED` |
| `EXCHANGE_RATE_API_URL` | `https://open.er-api.com/v6/latest` | Request is `<url>/<FROM>` |
| `EXCHANGE_RATE_API_KEY` | empty | Sent as an `apikey` header when set |
| `RATE_LIMIT_WINDOW_MS` | `900000` (15 min) | Rate-limit window |
| `RATE_LIMIT_MAX` | `100` | Requests per window, per IP and per user |
| `AI_RATE_LIMIT_PER_HOUR` | `30` | AI scans per user per hour |
| `MAX_AI_AMOUNT_NGN` | `10000000` | Declared in `env.js`; the AI routes use the constant from `@prime/shared` (same value) |
| `EMAIL_FROM` | `noreply@prime.itgel.com` | Sender address |
| `EMAIL_API_KEY` | empty | Resend API key; empty = log emails instead of sending |
| `CORS_ORIGINS` | `http://localhost:8081` | Comma-separated; only enforced when `NODE_ENV=production` (any origin otherwise) |
| `TRUST_PROXY_IPS` | empty | Comma-separated IPs/CIDRs (IPv4/IPv6) allowed to set `X-Forwarded-For`. Empty = never trust it |
| `APP_SCHEME` | `prime` | Deep-link scheme used in emails |
| `PRIVACY_POLICY_URL` | `https://itgel.com/privacy` | Read by `env.js` |
| `LOG_DIR` | `apps/api/logs` | Where Winston writes `app.log` and `error.log` (5 MB × 5 files each) |

### 7.2 Docker Compose — `docker/.env`

Copy from `docker/.env.example`. Compose reads it because it lives next to the compose file.

| Variable | Example value | Used by |
| --- | --- | --- |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `prime_user` / `prime_password` / `prime_db` | Postgres owner account; also PgBouncer's admin entry |
| `POSTGRES_APP_PASSWORD` | `prime_app_password` | Password of the `prime_app` role |
| `POSTGRES_HOST_PORT` | `5432` | Host port for Postgres |
| `PGADMIN_EMAIL` / `PGADMIN_PASSWORD` | `admin@prime.itgel.com` / `prime_admin_password` | pgAdmin login (`http://localhost:5050`) |
| `API_HOST_PORT` | `3000` | Host port for the `api` service |
| `NODE_ENV`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `TRUST_PROXY_IPS` | — | Passed to the `api` service |

The compose `api` service receives only those variables plus `DATABASE_URL` and `PORT`. Email, AI, FX and CORS settings are not forwarded to it.

### 7.3 Mobile — `apps/mobile/.env`

Variables prefixed `EXPO_PUBLIC_` are inlined into the JS bundle at build/start time. `.env` is git-ignored.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EXPO_PUBLIC_API_URL` | `http://localhost:3000/api` | API base URL as reachable from the phone |
| `EXPO_PUBLIC_API_PINS` | empty | Comma-separated `sha256/<base64>` public-key pins. Parsed, but **not enforced** — see §12.5 |

`apps/mobile/.env.example` currently contains the LAN address `http://10.17.96.51:3000/api`. Replace it with your own.

**Release-build rule.** When `__DEV__` is false (release/preview/production builds), `lib/api.js` throws at startup unless the URL is `https://…` or its host is one of `localhost`, `127.0.0.1`, `::1`, `10.0.2.2`, `10.0.3.2`. A release APK pointed at a plain-HTTP LAN IP will not start.

---

## 8. Database

PostgreSQL via Prisma 7. The datasource block in `schema.prisma` has no `url`; the connection string comes from `DATABASE_URL` (`prisma.config.ts` for the CLI, `lib/prisma.js` for the runtime adapter, pool max 10, 2 s connection timeout).

### 8.1 Models

| Table (model) | Key fields | RLS |
| --- | --- | --- |
| `users` (User) | `email` (unique), `emailVerified`, `passwordHash`, `failedAttempts`, `lockedUntil`, `mfaSecret`, `mfaEnabled` | no |
| `user_settings` | `userId` (unique), `timezone` (`Africa/Lagos`), `baseCurrency` (`NGN`), `dailyBudget`, `aiConsentGiven`, `theme` | yes |
| `password_reset_tokens` | `tokenHash` (unique), `purpose` (`PASSWORD_RESET` / `EMAIL_VERIFY`), `expiresAt`, `usedAt` | no |
| `refresh_tokens` | `tokenFamilyId`, `tokenHash` (unique), `consumed`, `expiresAt` | no |
| `tasks` | `title`, `description`, `priority`, `status`, `dueDate`, `version`, `source`, `deletedAt`, `syncedAt` | yes |
| `expenses` | `amount`, `currency`, `amountBase`, `exchangeRate`, `rateIsEstimate`, `type`, `category`, `note`, `date`, `version`, `source`, `deletedAt`, `syncedAt` | yes |
| `assets` | `name`, `category`, `value`, `currency`, `valueBase`, `exchangeRate`, `rateIsEstimate`, `acquiredAt`, `version`, `source`, `deletedAt`, `syncedAt` | yes |
| `reports` | `date`, `baseCurrency`, `totalIncome`, `totalExpense`, `netBalance`, `pdfUrl`; unique `(userId, date)` | yes |
| `sync_queue` | idempotency/operation columns — **defined but not used by the API** | yes |
| `audit_logs` | `tableName`, `recordId`, `operation`, `changedFields`, `previousValues` | yes |
| `exchange_rate_snapshots` | `fromCurrency`, `toCurrency`, `rate`, `source`, `fetchedAt` | yes |
| `tombstones` | `tableName`, `recordId`, `deletedAt`; unique `(userId, tableName, recordId)` | yes |

Enums: `Priority` (LOW, MEDIUM, HIGH, CRITICAL) · `TaskStatus` (PENDING, IN_PROGRESS, COMPLETED, CANCELLED) · `TransactionType` (INCOME, EXPENSE) · `AssetCategory` (DEVICE, VEHICLE, PROPERTY, BANK_ACCOUNT, INVESTMENT, OTHER) · `SyncOp` (CREATE, UPDATE, DELETE) · `Source` (MANUAL, AI, IMPORTED).

Money columns are `Decimal(12,2)`; exchange rates are `Decimal(18,6)`. Primary keys default to `uuid()` (v4) as a safety net, but services always pass a UUIDv7 `id`.

### 8.2 Row-Level Security

Migration `20260919120000_rls_user_isolation` creates `prime_current_user_id()` (reads the `app.current_user_id` setting) and, for each RLS table above, runs `ENABLE` + `FORCE ROW LEVEL SECURITY` with a policy `userId = prime_current_user_id()` for both `USING` and `WITH CHECK`.

How the API sets the user:

- `authenticateJWT` puts `req.user.id` on the request, then `injectRLSContext` stores it in an `AsyncLocalStorage`.
- The Prisma client in `lib/prisma.js` is extended so that every query inside that context runs in a transaction that first executes `SELECT set_config('app.current_user_id', <id>, true)`. This keeps PgBouncer's transaction pooling from leaking the setting between requests.
- Multi-statement writes use `withRls()` (`lib/rls.js`), which opens one transaction on the base client, sets the variable, then runs the work.
- With no user context (public routes) the policies fail closed: zero rows / `WITH CHECK` violation. Registration explicitly sets the new user id inside its own transaction.

Roles: the API connects as `prime_app` (not a superuser, no `BYPASSRLS`). Superusers and `BYPASSRLS` roles skip RLS, which is why migrations/seed (owner role) are separate from the runtime role.

### 8.3 Migrations and seed

```bash
DATABASE_URL="<owner url>" npm run deploy   -w api     # apply migrations (prisma migrate deploy)
npm run migrate  -w api                                # prisma migrate dev — creates new migrations while developing
npm run generate -w api                                # prisma generate
DATABASE_URL="<owner url>" NODE_ENV=development npm run seed -w api
```

---

## 9. API reference

Base URL: `http://<host>:3000`. Everything except `/health` is under `/api`. JSON bodies are limited to 1 MB.

### 9.1 Response envelope

Success (`Cache-Control: no-store, private`):

```json
{ "success": true, "data": { }, "error": null, "timestamp": "2026-11-15T10:00:00.000Z" }
```

Failure:

```json
{ "success": false, "data": null, "error": "Human-readable message", "code": "VALIDATION_FAILED",
  "errors": [{ "field": "password", "message": "Must contain a symbol" }], "timestamp": "…" }
```

`errors` appears only for validation failures. Decimals are serialised as numbers and dates as ISO strings. Prisma errors never reach the client: they map to `SERVICE_UNAVAILABLE` (503, database unreachable) or `INTERNAL_ERROR` (500).

### 9.2 Endpoints

Auth column: **public** = no token · **refresh** = refresh token as Bearer · **JWT** = access token as Bearer.

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /health` | public | Liveness: `{ status: "ok" }` |
| `GET /api/version` | public | `{ name, version, environment }` |
| `POST /api/auth/register` | public | Body: `email`, `password`, `confirmPassword`, `timezone`, `baseCurrency` (default NGN), `privacyAccepted: true`. Creates user + settings, emails a verification token (24 h) |
| `GET /api/auth/verify-email?token=` | public | Marks the email verified |
| `POST /api/auth/login` | public | Body: `email`, `password`, optional `totpCode`. Returns `accessToken`, `refreshToken`, `user` |
| `POST /api/auth/forgot-password` | public | Always returns the same message (no user enumeration); token valid 30 min |
| `POST /api/auth/reset-password` | public | Body: `token` (UUID), `newPassword`. Revokes all refresh tokens |
| `POST /api/auth/refresh` | refresh | Rotates the token pair |
| `POST /api/auth/logout` | JWT | Body `{ tokenFamilyId? }`; without it, revokes **all** sessions |
| `GET /api/auth/me` | JWT | Profile + settings + `mfaEnabled` |
| `GET /api/auth/sessions` | JWT | Active (unconsumed) refresh-token families |
| `PATCH /api/auth/settings` | JWT | `timezone`, `baseCurrency`, `dailyBudget`, `theme`, `aiConsentGiven`. Changing `baseCurrency` recomputes `amountBase` / `valueBase` for all non-deleted expenses and assets. `mfaEnabled` is rejected here |
| `GET /api/auth/mfa/setup` | JWT | New TOTP secret + `otpauth://` URL |
| `POST /api/auth/mfa/enable` · `/disable` | JWT | Body `{ totpCode }` (6 digits) |
| `GET /api/tasks` | JWT | Query: `page`, `limit` (≤ 100, default 20), `status`, `priority`, `includeDeleted` |
| `POST /api/tasks` | JWT | Body: `id` (UUID), `title`, `description?`, `priority`, `status`, `dueDate?`, `source` |
| `GET` · `PATCH` · `DELETE /api/tasks/:id` | JWT | PATCH needs ≥ 1 field; DELETE is a soft delete + tombstone |
| `GET /api/expenses` | JWT | Query: `page`, `limit`, `from`, `to` (ISO datetimes), `type`, `includeDeleted` |
| `POST /api/expenses` | JWT | Body: `id`, `amount` (> 0, ≤ 100,000,000), `currency`, `type`, `category`, `note?`, `date` (ISO datetime with offset), `source` |
| `GET /api/expenses/summary/today` · `/summary/range?from&to` | JWT | Totals in base currency, budget usage, transaction count |
| `GET` · `PATCH` · `DELETE /api/expenses/:id` | JWT | PATCH and DELETE write an audit log |
| `GET /api/assets` | JWT | All non-deleted assets |
| `POST /api/assets` | JWT | Body: `id`, `name`, `category`, `value`, `currency`, `note?`, `acquiredAt?`, `source` |
| `GET /api/assets/net-worth` | JWT | Total, per-category breakdown, estimated-rate flags |
| `GET` · `PATCH` · `DELETE /api/assets/:id` | JWT | PATCH and DELETE write an audit log |
| `GET /api/reports` · `POST /api/reports/generate` · `GET /api/reports/:id` | JWT | Generate body `{ date: "YYYY-MM-DD" }`; one report per user per UTC day (409 if it exists); `pdfUrl` is always `null` |
| `POST /api/sync` | JWT | Batch of 1–50 operations, see [§11](#11-offline-sync-protocol) |
| `GET /api/sync/tombstones?since=` | JWT | Up to 500 deletions since an ISO timestamp |
| `GET /api/exchange-rates` | JWT | All supported currencies → user's base currency. With `?from=XXX&to=YYY`, a single pair |
| `GET /api/market/live` | JWT | `{ crypto, indices, news, updatedAt }` |
| `POST /api/ai/scan` | JWT | Multipart field `image` (JPEG/PNG ≤ 10 MB). Needs `aiConsentGiven`. Returns 202 + `jobId` |
| `GET /api/ai/scan/:jobId/stream` | JWT | Server-Sent Events: `token`, `complete`, `error` |
| `POST /api/ai/confirm/:jobId` | JWT | Body `{ entries: [...] }` (1–50, all fields filled). Inserts expenses with `source: "AI"`, warns on duplicates |
| `DELETE /api/ai/cancel/:jobId` | JWT | Discards the job |

Public paths are the ones in `PUBLIC_ENDPOINTS` (`@prime/shared`): `/health`, `/api/version`, and the `register`, `login`, `forgot-password`, `reset-password`, `verify-email` auth routes. `/api/auth/refresh` is exempted separately.

Validation constants (`@prime/shared`):

- Currencies: NGN, USD, GBP, EUR, GHS, KES, ZAR, XOF, CAD, AUD.
- Password: ≥ 12 characters with an uppercase letter, a lowercase letter, a digit and a symbol.
- Expense categories listed in constants: Food and Dining, Transport, Housing, Health, Education, Entertainment, Shopping, Utilities, Salary, Business, Investment, Transfer, Other. The expense validator accepts any category string up to 100 characters.

### 9.3 Middleware order (`app.js`)

1. `helmet` → 2. `cors` (any origin unless `NODE_ENV=production`, then `CORS_ORIGINS`) → 3. `compression` → 4. `express.json` (1 MB) → 5. IP rate limiter → 6. slow-down → 7. device fingerprint (`X-Device-ID`, max 128 chars) → 8. JWT authentication → 9. per-user rate limiter → 10. RLS context → request logger → routes → 404 → global error handler.

Rate limits: `RATE_LIMIT_MAX` (100) requests per `RATE_LIMIT_WINDOW_MS` (15 min) per IP (IPv6-aware key) and, separately, per authenticated user. After 80 % of the limit the slow-down limiter adds `min(hits × 100, 1000)` ms per request. Exceeding the limit returns 429 `RATE_LIMIT_EXCEEDED`. `X-Forwarded-For` is honoured only from addresses in `TRUST_PROXY_IPS`.

### 9.4 Error codes

| Code | HTTP | Code | HTTP |
| --- | --- | --- | --- |
| `INVALID_VERIFICATION_TOKEN` | 400 | `NOT_FOUND` | 404 |
| `INVALID_RESET_TOKEN` | 400 | `CONFLICT` | 409 |
| `INVALID_CREDENTIALS` | 401 | `DUPLICATE_IDEMPOTENCY_KEY` | 409 |
| `TOKEN_EXPIRED` / `TOKEN_INVALID` | 401 | `REPORT_ALREADY_EXISTS` | 409 |
| `REFRESH_TOKEN_REUSED` / `REFRESH_TOKEN_EXPIRED` | 401 | `EMAIL_ALREADY_EXISTS` | 409 |
| `INVALID_MFA_CODE` | 401 | `GONE` | 410 |
| `EMAIL_NOT_VERIFIED` / `MFA_REQUIRED` / `FORBIDDEN` | 403 | `VALIDATION_FAILED` | 422 |
| `ACCOUNT_LOCKED` / `RATE_LIMIT_EXCEEDED` / `AI_RATE_LIMIT_EXCEEDED` | 429 | `IMAGE_TOO_LARGE` / `INVALID_IMAGE_FORMAT` / `AI_PARSE_FAILED` | 400 |
| `JOB_NOT_FOUND` | 404 | `INTERNAL_ERROR` / `SERVICE_UNAVAILABLE` | 500 / 503 |

---

## 10. Authentication & security model

**Passwords** — Argon2id (`memoryCost 65536`, `timeCost 3`, `parallelism 4` by default). Wrong-password and unknown-email responses are identical (`INVALID_CREDENTIALS`). Ten consecutive failures lock the account for 10 minutes (429 `ACCOUNT_LOCKED`); a successful login resets the counter. Login requires a verified email.

**Tokens** — Access JWT (15 min) and refresh JWT (7 days), signed with separate secrets and carrying `{ userId, tokenFamilyId }`. Each login starts a token *family*. Refresh tokens are stored hashed (Argon2id), marked `consumed` when used, and replaced with a new pair in the same family. Presenting an already-consumed refresh token invalidates the whole family (`REFRESH_TOKEN_REUSED`). Password reset revokes every family. `POST /api/auth/logout` revokes one family when given a `tokenFamilyId`, otherwise all of the user's families.

**One-time tokens** — Email-verification and password-reset tokens are random UUIDs stored hashed, single-use, with 24 h / 30 min expiry. They share the `password_reset_tokens` table, distinguished by `purpose`.

**TOTP (RFC 6238, SHA-1, 6 digits, 30 s, ±1 step)** — implemented in `lib/totp.js` with a constant-time comparison. Enable flow: `GET /auth/mfa/setup` → scan the `otpauth://` URL → `POST /auth/mfa/enable`. When enabled, login without `totpCode` returns 403 `MFA_REQUIRED`; a wrong code returns 401 `INVALID_MFA_CODE`.

**Tenant isolation** — Postgres RLS as described in [§8.2](#82-row-level-security), plus `userId` filters in services.

**Transport / headers** — `helmet` defaults; production CORS restricted to `CORS_ORIGINS`; stack traces removed in production error responses.

**AI scan privacy controls** — requires `aiConsentGiven`; image kept only in memory for the job (60 s TTL, cleared on confirm/cancel); 30 scans/user/hour (in memory); the system prompt tells the model to ignore instructions inside the image; model output is validated with Zod (max 50 entries, amount ≤ 10,000,000).

**On the device** — see [§12.5](#125-device-side-security).

---

## 11. Offline sync protocol

### 11.1 Client side (`apps/mobile/lib`)

1. Every create/update/delete goes through `repo.js`, which **in one SQLite transaction** writes the row and inserts a `sync_queue` entry (`queue.js`) with a client-generated UUIDv7 `idempotency_key`, the operation, the record id, a JSON payload and the row's `client_version`.
2. `sync.js` flushes the queue (`ORDER BY idempotency_key`, batches of 50) to `POST /api/sync`. It runs on: app start after login, every connectivity restore (NetInfo), every return to the foreground, the manual "Sync now"/retry buttons, and a registered background task (`prime-background-sync`, `minimumInterval: 30`).
3. After the queue drains, an "over-read" pulls `GET /tasks`, `/expenses`, `/assets` (`page=1&limit=100`) and merges rows that have no tombstone and no pending local edit. Then it stores `last_sync_ts`.
4. On a failed request the batch's `retries` counter increments and the client waits with exponential back-off (2 s doubling to 60 s). Once every item in a batch has reached 5 retries the batch is marked `dead_lettered`. Dead-lettered items appear on the Sync Status screen and in Settings, where they can be retried or discarded.

### 11.2 Server side (`sync.service.js`)

Request: `{ operations: [{ idempotencyKey, operation, tableName, recordId, payload, clientVersion }], lastSyncTimestamp }` — 1 to 50 operations, `tableName` one of `tasks | expenses | assets`, ids must be UUIDs.

For each operation the server returns `{ idempotencyKey, status, serverRecord }`:

| Operation | Condition | Status |
| --- | --- | --- |
| CREATE | record already exists for this user (a retry) | `201` with the existing record |
| CREATE | otherwise | `201`, record created with the client's id |
| UPDATE | record unknown to the server | `201`, treated as a create |
| UPDATE | record is soft-deleted | `410` |
| UPDATE | server `version` > `clientVersion` | `409`, server record returned |
| UPDATE | otherwise | `200`, update applied (last write wins), `version` incremented |
| DELETE | unknown or already deleted | `410` |
| DELETE | otherwise | `200`, soft delete + tombstone in one transaction |

The response also carries `tombstones` (deletions since `lastSyncTimestamp`, max 500) and `serverTimestamp`. Per-operation idempotency results are cached in a process-local `Map` for 24 hours (`lib/idempotency.js`), so the cache is lost on restart and not shared between instances. Any other error aborts the whole batch.

### 11.3 Reconciliation on the client

- `200` / `201` → apply the server record locally, delete the queue entry.
- `409` → server wins: overwrite the local row, drop the queued operation.
- `410` → mark the local row deleted and record a tombstone.
- Server tombstones are applied locally; a tombstoned id is never re-inserted ("tombstones always win").

---

## 12. Mobile app

### 12.1 Navigation (expo-router)

- `(auth)` — `login`, `register`, `verify-email` (paste the token from the email), `biometric`.
- `(tabs)` — **Dashboard**, **Markets**, **Records** (income/expenses), **Tasks**, **Assets**, **Reports**, **Settings**.
- `sync-status` — modal listing queued/dead-lettered operations with retry/discard.

`app/_layout.jsx` restores the session from SecureStore on launch, redirects between `(auth)` and `(tabs)` depending on whether a session exists, starts/stops auto-sync with the session, and triggers the previous-day report on each foreground. When biometric unlock is enabled and a session exists, it redirects to the `biometric` screen when the user is in the auth group (exact launch-time behaviour not run/unverified).

### 12.2 Screens

- **Dashboard** — cash balance (sum of income minus expenses over all local records), total assets, today's spend against the daily budget, last-30-days spending chart, spending by category donut (Skia), up to five open tasks, "Add Record" sheet.
- **Markets** — crypto (Bitcoin, Ethereum, Solana, Ripple, Dogecoin in USD), indices (S&P 500, Dow Jones, Nasdaq, FTSE 100, Nikkei 225, DAX) and headlines; polls `/api/market/live` every 45 s while the app is active, plus pull-to-refresh.
- **Records** — filter All / Expense / Income, newest 200 shown, swipe left to delete, "+ Add Record" sheet (type, amount, currency, category, date, note; shows the converted amount and an "estimated" badge when the rate is a fallback).
- **Tasks** — open and completed lists, priority bar, tap the circle to toggle complete, delete, "+ New Task" sheet (title, description, priority, due date).
- **Assets** — total in base currency, list with delete, "+ New Asset" sheet (name, category, value, currency, acquired date, note).
- **Reports** — list of locally generated daily reports; "Generate yesterday report"; share the PDF path via the OS share sheet.
- **Settings** — theme (system/light/dark), base currency (NGN, USD, EUR, GBP, GHS, KES), report timezone (Africa/Lagos, Africa/Accra, Africa/Nairobi, Europe/London, America/New_York), daily budget (±1000 steps), biometric switch, "Allow AI features" switch (stores consent only), failed-sync retry/discard, sign out.

### 12.3 Local database (`lib/database.js`)

SQLite file `prime.db`, encrypted with SQLCipher. A random 32-byte key is generated on first launch and kept in SecureStore under `prime_db_key`; `PRAGMA key` runs right after opening. If a pre-encryption plaintext database is found ("file is not a database"), it is deleted and recreated.

Tables: `user_settings`, `tasks`, `expenses`, `assets`, `reports`, `sync_queue`, `tombstones`, `exchange_rate_snapshots`. Rows use `user_id = 'local-user'` (the local DB is single-user and is wiped on logout/session expiry). Money is stored as `REAL` locally (the server uses `Decimal`). Settings, theme, last sync timestamp and the sync queue all live in this database.

### 12.4 Money, time and currencies

- Local amounts are converted to the base currency with `lib/exchange-rates.js`: in-memory + SQLite cache (24 h), live fetch via `GET /api/exchange-rates?from&to`, and on failure the last known rate or `1.0`, flagged **estimated**.
- Record dates are saved as RFC 3339 strings with the device's UTC offset so "calendar day" matches what the user sees. Daily reports split days by the `substr(date, 1, 10)` of that string and use the timezone chosen in Settings to decide which day is "yesterday".
- Currency chips on the mobile forms: NGN, USD, EUR, GBP, GHS, KES, ZAR, XOF, CAD, AED (the server supports AUD, not AED — see §17).

### 12.5 Device-side security

- Tokens, the DB key, the device id and the biometric flag are stored with `expo-secure-store` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`).
- Every request sends `Authorization: Bearer <access token>` and `X-Device-ID` (a UUIDv7 created once). A 401 triggers one shared refresh attempt and a retry; if refresh fails the session is cleared and local data wiped.
- Logout calls `POST /auth/logout` with an empty body, which revokes **all** of the user's sessions, then deletes the tokens and clears the local database.
- Release builds refuse a clear-text, non-loopback API URL (see §7.3).
- Certificate pinning is **not** implemented. `EXPO_PUBLIC_API_PINS` is parsed into `PINNED_CERTS`, but no code consumes it; the comments say a native module would be needed.
- Android permissions requested in `app.json`: `USE_BIOMETRIC`, `USE_FINGERPRINT`, `CAMERA` (`expo-camera` and `expo-image-picker` are installed but unused by any screen).

### 12.6 Theme

Tokens in `constants/theme.js`: primary `#059669` / `#34d399` (light/dark), secondary `#0d9488` / `#2dd4bf`, spacing 4–32, radii 4–8. `useTheme()` follows the user's `theme` setting (system/light/dark).

---

## 13. Building an APK

App identifiers: Android package and iOS bundle id `com.itgel.prime`, URL scheme `prime`. `eas.json` profiles:

| Profile | Distribution | Android output | Notes |
| --- | --- | --- | --- |
| `development` | internal | APK | `developmentClient: true` |
| `preview` | internal | APK | for testers |
| `production` | store | APK | `autoIncrement: true` |

Make sure `EXPO_PUBLIC_API_URL` is an **https** URL (or a loopback alias) before building a release profile — see §7.3. Environment variables from a git-ignored `.env` may not reach an EAS cloud build; if the API URL is not picked up, define it in the profile's `env` block in `eas.json` (not verified here).

### EAS cloud build

```bash
npm i -g eas-cli
eas login
cd apps/mobile
eas build:configure          # one time; replaces the placeholder projectId ("prime-itgel") in app.json
eas build --profile preview --platform android
```

Shortcuts defined in `apps/mobile/package.json`: `npm run build:development | build:preview | build:production -w mobile`.

### EAS local build

```bash
cd apps/mobile
eas build --profile preview --platform android --local   # needs JDK + Android SDK
```

### Gradle (no EAS account)

```bash
cd apps/mobile
npx expo prebuild --platform android      # generates the git-ignored android/ folder
cd android && ./gradlew assembleRelease
# output: android/app/build/outputs/apk/release/app-release.apk
```

Unless you configure a keystore in the generated `android/app/build.gradle`, the release variant is signed with the debug key (default behaviour of the Expo template).

### Install

```bash
adb install -r path/to/app.apk
```

---

## 14. Docker

`docker/docker-compose.yml` (project name `prime`) defines:

| Service | Image / build | Host port | Notes |
| --- | --- | --- | --- |
| `postgres` | `postgres:16-alpine` | `127.0.0.1:${POSTGRES_HOST_PORT}` | runs `init.sql` + `init.sh` on first boot |
| `pgbouncer` | built from `Dockerfile.pgbouncer` | `127.0.0.1:6432` | `pool_mode = transaction`, `scram-sha-256`, `max_client_conn 200`, `default_pool_size 20`; `make_userlist.sh` regenerates `userlist.txt` from env on every start |
| `api` | built from `Dockerfile.api` | `127.0.0.1:${API_HOST_PORT}` | runs `npx prisma generate && node src/index.js`; **does not run migrations** |
| `pgadmin` | `dpage/pgadmin4` | `127.0.0.1:5050` | |

`init.sh` creates `prime_app`, grants `CONNECT` / `USAGE` and sets default privileges (`SELECT, INSERT, UPDATE, DELETE, TRUNCATE` on tables; `USAGE, SELECT` on sequences). `init.sql` enables `uuid-ossp` and defines a helper `set_app_current_user()`.

Data persists in the named volumes `pgdata` and `pgadmin`. `docker compose … down -v` deletes them.

> `Dockerfile.api` still installs `pnpm` and copies `pnpm-workspace.yaml`, which no longer exists, so `docker compose … up --build` for the `api` service fails at the build step. Run the API on the host (§6.4) or update the Dockerfile to use npm workspaces.

---

## 15. Scripts reference

Root `package.json`:

| Script | Runs |
| --- | --- |
| `npm run dev` | `dev` in every workspace that defines one (API only) |
| `npm run dev:api` | `nodemon src/index.js` in `apps/api` |
| `npm run dev:mobile` | `expo start` in `apps/mobile` |
| `npm run seed` | `node prisma/seed.js` in `apps/api` |
| `npm run migrate` | `prisma migrate dev` in `apps/api` |
| `npm run generate` | `prisma generate` in `apps/api` |
| `npm run build` | no-op (`@prime/shared` is source-only) |
| `npm run audit` | `npm audit` |

Other workspace scripts: `npm run start -w api` (`node src/index.js`), `npm run deploy -w api` (`prisma migrate deploy`), `npm run android -w mobile` (`expo run:android`), `npm run ios -w mobile` (`expo run:ios`), `npm run build:development|preview|production -w mobile` (EAS Android builds).

There is no test script and no linter configured in any `package.json`.

---

## 16. Code conventions

Rules the code follows (with where):

- **UUIDv7 ids** are generated by the caller (mobile `utils/uuid.js`) or by the service (`id ?? uuidv7()`); the schema's `uuid()` default is only a fallback.
- **Money is `Decimal`** in PostgreSQL (`Decimal(12,2)`); conversions use `Prisma.Decimal`.
- **Soft deletes** set `deletedAt` and write a `tombstones` row in the same transaction (tasks, expenses, assets, and the sync DELETE path).
- **Audit logs** are written in the same transaction for expense and asset **updates and deletes**. Creates are not audited, and tasks are not audited at all.
- **Validation** happens at the route with `parse(schema, input)` using `@prime/shared` schemas (422 with per-field `errors`). Sync payloads are only checked at the envelope level, not per-table.
- **Errors** are thrown as `AppError(code, message, { status })`; the global handler formats them. Express 5 forwards async errors automatically.
- **Responses** always use the envelope in §9.1.

---

## 17. Known issues & gaps

Found while reading the code. Items 1–3 were reasoned from the source; item 1 additionally relies on an experiment with the `argon2` package. Nothing was run against a live stack.

**Functional**

1. **Email verification, token refresh and password reset cannot match their stored tokens.** `verifyEmail`, `refresh` and `resetPassword` (`services/auth.service.js`) hash the incoming token with Argon2 and then look the record up by that hash (`findUnique({ where: { tokenHash } })`). Argon2 uses a random salt, so hashing the same token twice gives different strings (confirmed by running `argon2@0.44.0` with this project's options: two hashes of one input differed, while `verify` succeeded). The lookup therefore never finds the stored row. Effect: new accounts cannot be verified, so they cannot log in; and once the 15-minute access token expires the refresh call fails and the app signs the user out. Seeded users are pre-verified, which hides the verification part. A fix is to store a deterministic digest of these high-entropy tokens (for example SHA-256) for lookup, or look the row up by a non-secret id and then `argon2.verify`.
2. **Mobile and server disagree on asset categories.** The mobile asset form offers `CASH, BANK_ACCOUNT, CRYPTO, VEHICLE, REAL_ESTATE, INVESTMENT, RECEIVABLE, OTHER` (default `CASH`); the database enum is `DEVICE, VEHICLE, PROPERTY, BANK_ACCOUNT, INVESTMENT, OTHER`. Sync payloads are not validated per table, so `CASH`, `CRYPTO`, `REAL_ESTATE` and `RECEIVABLE` reach Prisma and are rejected there, which fails the whole sync batch (the client then retries and eventually dead-letters it).
3. **Currency lists differ.** Mobile offers `AED`; the server supports `AUD` instead. `AED` fails validation on `/exchange-rates` and settings updates (the app falls back to an estimated rate of 1), and `AUD` is not selectable on mobile.
4. **The initial sync pull is limited.** The over-read fetches only page 1 (100 rows) per table and ignores `lastSyncTimestamp`, so a fresh install of an account with more than 100 tasks, expenses or assets will not receive the older ones.
5. **Asset values near the validator maximum overflow the column.** The validator allows up to 100,000,000,000 but the column is `Decimal(12,2)` (max 9,999,999,999.99).
6. **Features present on the server only:** forgot/reset password, TOTP MFA, AI receipt scan, server reports. Enabling MFA through the API would lock the mobile app out of login because it never sends a TOTP code.
7. **Server reports** are never turned into PDFs (`pdfUrl` is always `null`); the app builds its own reports locally and does not sync them.
8. **Refresh-token row expiry is hard-coded to 7 days** (`storeRefreshTokenHash`) regardless of `JWT_REFRESH_EXPIRES_IN`.
9. **Sync idempotency is in memory** and the `sync_queue` table is never used server-side. Tombstones are never purged (`TOMBSTONE_RETENTION_DAYS` is defined but unused).
10. **Notifications are commented out** (`lib/midnight.js`, `app/_layout.jsx`).

**Security hardening**

11. `prime_app` is granted `TRUNCATE` (default privileges in `docker/init.sh`). `TRUNCATE` is not subject to row-level security, so any bug or injection running as `prime_app` could empty a whole table. Granting only `SELECT, INSERT, UPDATE, DELETE` is enough for the code read here.
12. `users.mfaSecret` (the TOTP secret) is stored in plain text.
13. Pinning is not enforced (§12.5), and `apps/mobile/.env.example` ships a private LAN address.
14. Refresh and verification tokens are hashed with full-cost Argon2 on every call (see item 1 for the functional problem).

**Housekeeping**

15. Defined but unused: `ADMIN_DATABASE_URL`, `routes/health.js`, `deleteAccountSchema`, `generateBackupCodes`, `verifyTokenHash`, `SYNC_BATCH_SIZE`, `SYNC_MAX_RETRIES`.
16. `apps/api/package.json` and `apps/mobile/package.json` declare `@prime/shared` with an empty version string (`""`); it resolves to the workspace link in the lockfile, but `"*"` would be the conventional spelling.
17. `docker/Dockerfile.api` is stale (pnpm) and `prisma/seed.js` still mentions `pnpm` in a comment.
18. The Settings screen reads `user.name`, which the API does not return.

---

## 18. Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| `P1001: Can't reach database server` | The containers are not up, or the port is wrong. Start them (§6.2) and use `5432` (direct) or `6432` (PgBouncer) as intended |
| `P1000: authentication failed` | Wrong credentials for the role; compare with `docker/.env` |
| `permission denied` during migrate/seed | Ran as `prime_app`; use the owner URL (`prime_user`) |
| Seed: "must only run in development" | Add `NODE_ENV=development` |
| API runs but queries return nothing / 404 | RLS context missing, or connected as a role that does not match the policy. Log in through the app/API, and make sure `DATABASE_URL` uses `prime_app` |
| API crashes at boot in production with "Missing required environment variable" | Set `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET` |
| Phone cannot reach the API | Use `adb reverse tcp:3000 tcp:3000` with `http://localhost:3000/api`, or the computer's LAN IP on the same Wi-Fi with ports 3000/8081 open |
| Release APK crashes immediately | `EXPO_PUBLIC_API_URL` is plain HTTP to a non-loopback host (§7.3); use HTTPS |
| `adb devices` shows `unauthorized` | Accept the USB-debugging prompt on the phone |
| Changed `EXPO_PUBLIC_API_URL` but nothing changed | Restart Metro with `npx expo start --clear` (from `apps/mobile`) |
| App stops syncing / user is signed out every ~15 minutes | See §17 item 1 |
| New sync entries land in "failed" | See §17 item 2 (asset categories) or check the server log in `apps/api/logs/error.log` |
| `docker compose up` fails building `api` | See §14 (stale Dockerfile) |
| "Background sync not firing" | Background tasks need a real build, not Expo Go; also check OS battery restrictions |
| Express-rate-limit IPv6 warning | The code already routes keys through `ipKeyGenerator`; if it appears after edits, keep that wrapper |

---

*ITGEL — Infinite Technology Global Enterprise Limited.* No `LICENSE` file is present in the repository.
