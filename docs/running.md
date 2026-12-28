# Running the app

You need Node 22.18 or newer, Docker for Postgres, a PayPal developer account with a sandbox REST app (Payouts enabled), and an Anthropic API key. Screening and photo checks call Claude and cost money.

```bash
docker run -d --name hail-postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=hail -p 5432:5432 postgres:17
cp .env.example .env      # fill it in
npm ci
npm run db:migrate
npm run db:seed           # the demo accounts from .env; add "-- --with-key" for an API key
npm run dev               # http://localhost:3000
npm run sweep:loop        # in a second terminal: the timers
```

`SESSION_SECRET` and `SWEEP_SECRET` are random strings of 32 characters or more. "Try the demo" on the sign-in page signs you in as the owner or a worker. `DEMO_TIME_SCALE=60` makes the 24-hour windows last 24 minutes. When hosting Hail behind a reverse proxy that sets `X-Forwarded-For` or `X-Real-IP`, set `TRUST_PROXY=true` so per-IP rate limits on failed sign-ins and invalid API keys apply alongside the per-email and per-key limits.

The sweeper expires tasks, applies the 24-hour rules, checks on payouts and sends callbacks. Without it, none of those happen.

PayPal's webhooks need a public address. Without one Hail still works, because the sweeper asks PayPal how payouts stand. With a tunnel:

```bash
npm run webhook:register -- https://<your-tunnel-host>
```

## Checks that use real services

These need the settings above and are not part of CI.

| Command | What it does |
|---|---|
| `npm run e2e` | Browser tests against the running app, including PayPal sandbox checkout |
| `npm run payout:check` | Takes one task to a PayPal sandbox payout, with the photo verdict stubbed |
| `npm run eval:screening` | Runs the labelled posts through the real screen; adds a row to `qa/eval-history.csv` |
| `npm run eval:proof` | Runs the labelled photo sets through the real check; adds a row to `qa/eval-history.csv` |
| `npm run eval:reuse` | Tries edited copies of an earlier photo against the reuse check |
| `npm run mcp:smoke -- <url> <key-file>` | Calls the MCP server with the official client |
