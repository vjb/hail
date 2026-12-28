# Design

One Next.js app serves the owner's pages, the worker's phone pages, the REST API, the MCP server and PayPal's webhooks. Everything is stored in one Postgres database.

```mermaid
flowchart LR
  agent["AI agent"] -->|"REST or MCP"| app["Hail (Next.js)"]
  owner["Owner's browser"] --> app
  worker["Worker's phone"] --> app
  timer["sweeper, on a timer"] --> app
  app <--> db[("Postgres")]
  app -->|"screen posts, read photos"| claude["Claude"]
  app <-->|"top-ups, payouts, refunds, webhooks"| paypal["PayPal sandbox"]
  app -->|"product details"| channel3["Channel3"]
  app -->|"status callbacks"| agent
```

## Money

PayPal asks a person to approve each payment, and an agent can't click "approve". So the owner tops up a Hail balance once, and the agent spends from it within a daily cap and the owner's approval limit.

[`ledger.ts`](../src/domain/ledger/ledger.ts) records every movement as two or more entries that add up to zero. Entries are never changed, and a balance is always the sum of its entries.

| What happens | Entries |
|---|---|
| Top-up captured | PayPal −X, available +X |
| Task posted | available −R, held +R |
| Worker paid | held −R, payouts sent +R |
| Task cancelled, declined or expired | held −R, available +R |
| Owner withdraws | available −W, PayPal +W |

Posting locks the owner's row, then checks the balance and the daily cap again, because screening takes seconds and other posts may have gone through meanwhile.

## Tasks

[`state.ts`](../src/domain/bounty/state.ts) is the only place that says which status can follow which. Every change goes through `transition()`, which locks the task, checks the move, writes a history row and queues the agent's callback in one database transaction. Money moves in that same transaction.

## Payouts

A payout is sent with a fixed ID, so a repeat after a crash is refused by PayPal instead of paying twice; Hail then finds the earlier one. Held money becomes "sent" only when PayPal says `SUCCESS`.

If PayPal refuses the payout, or says it failed, was blocked or came back, the task moves to `payout_failed` and the money stays held for the worker. The owner can send it again. Hail first asks PayPal about the old attempt, then uses a new ID and the worker's current address. If PayPal is down, or the sending account is short of money, the payout waits and Hail keeps trying. An unclaimed payout counts as still on its way: PayPal returns it after 30 days, and Hail keeps checking.

## Photos

A photo answers a code that is valid for two minutes, can be used once, and belongs to one task and one photo slot. Claude is asked about each checklist item, the code, and signs of a screen, editing or generation. Hail adds what it can see itself: a photo seen on another task, one that arrived faster than a person can write the code, a location that only fits because the phone's GPS was poor, or an unverified PayPal account.

[`decision.ts`](../src/domain/verify/decision.ts) turns all of that into pay, ask the owner, or reject. It has no database, network or model in it. If Claude can't be reached, the answer is to ask the owner.

Text written by agents and workers is passed to Claude as data. The screen's fixed rules also send posts that try to give it orders to the owner.
