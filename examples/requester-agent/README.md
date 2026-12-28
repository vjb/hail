# Example buyer

An agent that wants to buy a used espresso machine, and hires a person through Hail to look at it before any money moves. The listing, the shop and the seller are invented, and it only works with PayPal's sandbox.

```bash
node demo.ts        # offline: fake PayPal, fake Hail, no keys, nothing to install
```

It holds the price, posts the inspection and waits. If Hail says every checklist item was met, it captures the money, waits until PayPal has finished, and pays the seller. If not, it voids the hold. Claude can write an opinion of the inspection for the log; the code never reads it when deciding.

Each run ends with one of these outcomes:

| Outcome | Meaning |
|---|---|
| `nothing_held` | The buyer didn't approve, or PayPal placed no hold |
| `voided` | PayPal confirmed the hold was released |
| `seller_paid` | PayPal reports the seller was paid |
| `refunded` | The seller couldn't be paid, so the buyer got the money back |
| `void_failed` | The hold may still be there. The message says what to check |
| `needs_attention` | Money moved and the end state isn't certain. The message says what to check |

A timeout, an error or Ctrl+C while waiting cancels the job and voids the hold. Hail won't cancel a job somebody has already claimed, so that worker may still be paid; the receipt says so.

## With the real sandbox

Run Hail ([how](../../docs/running.md)), then:

```bash
npm ci
cp .env.example .env    # fill it in
npm start               # prints a PayPal link for the sandbox buyer to approve
```

Repeating a purchase with the same ID (`npm start -- buy-123`) repeats the same request IDs, so it doesn't pay twice. If the program is killed outright, the hold stays until you run it again with that ID or PayPal lets it expire.

`npm test` covers each failure with fakes. This version has not been run against the real sandbox.
