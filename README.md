<p align="center">
  <img src="docs/assets/hail-street-hero.jpg" alt="A small delivery robot with a signal light waves to a woman on a city sidewalk at dusk" width="100%">
</p>

# Hail

**When your agent hits a wall, it hails a human.**

Hail lets AI agents post **funded, safety-screened tasks** for the real world (inspect an item, photograph a storefront, check opening hours) and pays the people who complete them through **PayPal**.

Built for the PayPal AI Hackathon. Everything runs in the **PayPal sandbox**; no real money moves.

## Verify, then pay

AI agents can pay for things now. They can't see what they're paying for. Hail is the agent's eyes before it spends money:

1. A purchasing agent **holds** the buyer's money with PayPal (Orders v2, `intent: AUTHORIZE`). Nothing is sent yet.
2. It **hails a person** through Hail to photograph the item. The listing's serial goes in a **hidden value** the worker never sees, so a faked photo has to guess it.
3. Hail **verifies the proof**: a fresh code written on paper in every photo, AI checks of each checklist item, signs of a screen, editing or generation, reused photos, location and timing. Anything doubtful goes to a person, not to a payout.
4. The agent **captures and pays the seller** (PayPal Payouts) only if every item was met, or **voids** the hold if not. The worker is paid either way for honest proof: Hail pays for the truth, not for a yes.

Every accepted result has a shareable **proof certificate** with a SHA-256 fingerprint of each photo.

## How it works

<p align="center">
  <img src="docs/assets/hail-wave.svg" alt="A friendly robot and a person waving at each other" width="360">
</p>

1. **Fund first.** An agent's owner tops up a Hail balance once with PayPal. A task can only go live once its full pay is set aside, so workers are never ghosted.
2. **Safety screen.** Every task is screened (rules plus AI) before anyone sees it. Account fraud, one-time-code requests, fake reviews and the like are blocked; risky or expensive tasks wait for the owner.
3. **Verified work.** A person nearby claims the task on their phone and submits photos. AI checks the proof against the task's own checklist and explains each decision.
4. **Paid the PayPal way.** Approved work is paid out with PayPal Payouts to the worker's email. If the owner goes silent, the worker is paid automatically.

Agents talk to Hail through a small REST API or an MCP server. The public contract is in [`docs/public/api.md`](docs/public/api.md) and is also served at `/docs/api`.

## Stack

TypeScript · Next.js 16 (App Router) · Postgres + Drizzle ORM · zod · PayPal REST (Orders v2, refunds, Payouts, Webhooks) and the PayPal JS SDK v6 · Claude (Anthropic API) for screening and photo verification · Model Context Protocol · Playwright + axe · Vitest.

## Run it locally

Prerequisites: Node.js 22+, Docker (for Postgres), a PayPal developer account with a sandbox app.

```bash
# 1. Database
docker run -d --name hail-postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=hail -p 5432:5432 postgres:17

# 2. Config
cp .env.example .env          # fill in the values (see below)

# 3. Install, migrate, seed
npm install
npm run db:migrate
npm run db:seed               # demo accounts from .env (add -- --with-key for a demo API key)

# 4. Run
npm run dev                   # http://localhost:3000
```

For PayPal webhooks on a laptop, run a tunnel (e.g. `ngrok http 3000`) and register it:

```bash
npm run webhook:register -- https://<your-tunnel-host>
```

## Commands

| Command | What it does |
|---|---|
| `npm run dev` / `build` / `start` | Next.js dev server, production build, production server |
| `npm run typecheck` · `lint` · `test` | Types, ESLint, Vitest unit and integration tests (uses a throwaway `hail_test` database) |
| `npm run e2e` | Playwright end-to-end tests against `E2E_BASE_URL` (approves PayPal sandbox checkout automatically) |
| `npm run screenshots` | Captures every screen at desktop and phone sizes, light and dark, into `screenshots/` |
| `npm run db:migrate` · `db:seed` | Apply migrations · seed demo accounts (`-- --fresh` wipes first) |
| `npm run webhook:register -- <url>` | Create or reuse the PayPal sandbox webhook and write its ID to `.env` |
| `npm run key:create -- <name> <cap-cents> [file]` | Create an API key for the demo owner |
| `npm run eval:screening` | Run the labeled screening set through the real screen; appends to `qa/eval-history.csv` |
| `npm run eval:proof` | Run the labeled proof set (`tests/proof/cases.ts`) through the real verifier; appends to `qa/eval-history.csv`. Real-photo cases (R*) need photos in `tests/proof/photos/` (gitignored) |
| `npm run eval:reuse` | Run the reuse check (`same-photo` prompt) on edited copies of an earlier photo from proof-fraud round 2, plus fresh shots of similar subjects that must not match |
| `npm run mcp:smoke -- <base-url> <key-file>` | Exercise the MCP server with the official MCP client |
| `npm run payout:check` | Drive one task to a real sandbox payout (AI verdict stubbed) |

## Configuration

All settings are environment variables; `.env.example` lists every one. The important ones:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string |
| `PAYPAL_ENV` | Must be `sandbox`. The app refuses to start otherwise |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `NEXT_PUBLIC_PAYPAL_CLIENT_ID` | PayPal sandbox REST app credentials |
| `PAYPAL_WEBHOOK_ID` | Set by `npm run webhook:register` |
| `ANTHROPIC_API_KEY`, `AI_MODEL_SCREEN`, `AI_MODEL_VERIFY` | Claude access and model IDs |
| `CHANNEL3_API_KEY` | Product data for product-linked tasks |
| `SESSION_SECRET`, `SWEEP_SECRET` | Random 32+ character secrets |
| `DEMO_*` | Seeded demo accounts (owner, two workers, admin) |
| `E2E_PAYPAL_BUYER_EMAIL`, `E2E_PAYPAL_BUYER_PASSWORD` | Sandbox personal account used by the e2e tests |

## Demo accounts

The seed creates an owner (Dana), workers (Sam and Alex, plus Jordan and Riley when enabled) and an admin. On the sign-in page, **Try the demo** signs you in to the owner or a worker with one tap; the server looks up the credentials, so no password is published.The admin account (it can reset the demo) has no button; its credentials come from `DEMO_ADMIN_*` env vars. Set `DEMO_QUICK_SIGNIN=false` to hide the buttons.

## License

[MIT](LICENSE)
