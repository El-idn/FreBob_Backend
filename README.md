# FreBob API server

Express + TypeScript API for the FreBob MVP.

## Local

```bash
cd server
cp .env.example .env
# Fill SUPABASE_*, GEMINI_API_KEY, YARNGPT_API_KEY (never commit .env)
npm install
npm run dev
```

Health: `GET http://localhost:4000/v1/health`  
Swagger UI: `http://localhost:4000/docs`  
OpenAPI JSON: `http://localhost:4000/v1/openapi.json`

**Env reload:** `tsx watch` does **not** reload `.env`. After changing `GEMINI_API_KEY` (or any env), stop the process and run `npm run dev` again. Use the same `GEMINI_API_KEY` value as Render (`frebob-backend` → Environment). Health returns a redacted `geminiKeyHint` (prefix + length) so you can confirm local matches production without printing the secret.

**Local vs production:** stay on `main`. Secrets live in gitignored `.env` locally and in the Render dashboard for production — not on separate git branches. Point the Expo app with `npm run use:local` / `use:render` in `mobile/`.

**Free Render:** the API spins down after ~15 minutes idle and can take ~1 minute to wake. Prefer `npm run use:local` for daily Ask Bob / extract work so you do not burn free instance hours or wait on cold starts. Before an investor demo, hit `GET /v1/health` once to wake the service. CI runs `npm run typecheck` and `npm test` (memory-store approve tests; no Gemini/Render required).

**Approve on free Supabase:** migration `006_approve_extraction_rpc.sql` adds `approve_extraction(jsonb)` (service_role only). Memory Vitest covers claim/stock/double-approve; after deploying API + migration, smoke one real approve against Render (order + stock + extraction `confirmed` in one shot).

**Payment / cancel + merge sync:** migrations `007_payment_cancel_rpcs.sql` (`record_payment`, `cancel_order`) and `008_updated_at_sync.sql` (`updated_at` + triggers). Bundle accepts `?since=` for deltas. Smoke: pay then cancel one order on Render after deploy.

**Phase 4:** migration `009_payment_idempotency_stock_rpc.sql` — idempotent `record_payment` (client `paymentId`) + `adjust_product_stock`. Orders list supports `?before=&beforeId=` for load-older. Smoke: retry the same payment id; Load older on Orders.

**Phase 5:** migration `010_persist_approved_order_rpc.sql` — `persist_approved_order(jsonb)` for seed/non-extraction writes (service_role only; no extraction claim). Customers and payments lists support `?before=&beforeId=&limit=` like orders; sync bundle caps customers at 200 and keeps local history beyond the window. Smoke (Supabase): run WhatsApp onboarding seed once, confirm orders/payments; Load older on Customers and Load older payments on Reports.

**createBusiness RPC:** migration `011_create_business_rpc.sql` — `create_business(jsonb)` atomically creates app user (if needed), business, owner membership, starter products, and optional onboarding notes. Retries return the existing owned business. Smoke: create a business twice with the same auth user; second call should not orphan a second business.

**Phase 6:** YarnGPT TTS languages advertised on `/v1/health` (`yarnGptVoiceLanguages`, Pidgin text-only). Browser pitches: wake API then open `frebob-web` (`mobile` `npm run wake:demo`). Live WhatsApp Business API remains out of scope until funded.

Without Supabase, send `X-Demo-Mode: 1` and use business id  
`00000000-0000-4000-8000-000000000001`. In Swagger, click **Authorize**, set `demoMode` to `1`.

## Build / start (Render-compatible)

```bash
npm ci
npm run build   # tsc → dist/
npm start       # node dist/index.js
```

- **Build command:** `npm ci && npm run build`
- **Start command:** `npm start`
- **Root directory:** `server`
- **Node:** 20+
- **Health check path:** `/v1/health`
- Listens on `0.0.0.0:$PORT` (Render injects `PORT`)

You can also deploy from [`render.yaml`](render.yaml) (Blueprint) with rootDir `server`.

### Env vars on Render

| Variable | Required | Notes |
|----------|----------|--------|
| `PORT` | auto | Set by Render |
| `HOST` | no | Defaults to `0.0.0.0` |
| `CORS_ORIGINS` | no | `*` or comma-separated origins |
| `SUPABASE_URL` | no | Enables Postgres persistence |
| `SUPABASE_SERVICE_ROLE_KEY` | no | With URL |
| `GEMINI_API_KEY` | no | Live extract + grounded chat; mock/rules fallback |
| `YARNGPT_API_KEY` | no | TTS via YarnGPT; Pidgin stays text-only |

## Supabase

See the full runbook: [`docs/SUPABASE_SETUP.md`](docs/SUPABASE_SETUP.md).

1. Create a project.
2. Run migrations in order: `001` → `002` → `003` → `004_auth_onboarding_rls.sql`.
3. Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on the server.
4. Set `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` on mobile.

Without server Supabase env vars the API boots in **memory mode** (demo seed).

## AI providers

- **Gemini** (`GEMINI_API_KEY`): multimodal extract + business-grounded chat  
- **YarnGPT** (`YARNGPT_API_KEY`): `POST /v1/tts` — English, Yoruba, Hausa, Igbo. **Pidgin voice is not claimed** (returns `supported: false`).

## Smoke test

```bash
npm run dev
# other terminal
npm run smoke
```

## Mobile client

From `mobile/`:

```bash
npm run use:local    # EXPO_PUBLIC_API_URL=http://localhost:4000/v1
# or
npm run use:render   # production Render API
npx expo start --clear
```

The app sends `X-Demo-Mode: 1` in Explore Demo / when appropriate.

## Auth

- Memory / Explore Demo: header `X-Demo-Mode: 1`
- Supabase mode: `Authorization: Bearer <access_token>` + business membership
- Setup: [`docs/SUPABASE_SETUP.md`](docs/SUPABASE_SETUP.md)
