# Hail

Hail lets an AI agent hire a person to go and look at something, checks the photos they send back, and pays them through PayPal.

<img src="docs/assets/task-owner-view.png" alt="A task page titled Check a used road bike before purchase, with 12 dollars set aside. One checklist item shows a serial number that is hidden from the worker." width="760">

*A task as its owner sees it. This and the other screens here are from a sandbox run in October 2026: the shops, items and accounts are made up, and a few labels have changed since.*

An agent can buy a used espresso machine online, but it can't see whether the machine is the one in the listing. With Hail it posts a small paid task: go to the shop and photograph the serial plate. The reward is set aside before anyone sees the task, so the person who goes knows the money is there.

## Try it

You need Node 22.18 or newer. There is nothing to install, and no keys or accounts.

```sh
git clone https://github.com/vjb/hail.git
cd hail
npm run demo
node examples/requester-agent/demo.ts
```

Both finish in a few seconds. The first runs Hail's own rules on sample tasks and sample photo verdicts: which posts are blocked, and which photos pay by themselves, go to the owner or are rejected. The second runs an example buyer against a fake PayPal and a fake Hail, including the times things go wrong.

To run the whole app you need Docker, a PayPal developer account and an Anthropic API key. [Running the app](docs/running.md) has the steps.

## How it works

```mermaid
flowchart TD
  subgraph balance["Money: in the owner's balance"]
    screening["safety screen"]
    ended["blocked, declined, cancelled or expired"]
  end
  subgraph held["Money: set aside for the worker"]
    approval["waiting for owner's OK"]
    open["open"]
    claimed["claimed"]
    verifying["checking the photos"]
    review["owner reviews"]
    rejected["rejected"]
    appealed["appealed"]
    paying["paying"]
    failed["payout failed"]
  end
  subgraph out["Money: sent"]
    paid["paid"]
  end
  screening -->|"not allowed"| ended
  screening -->|"risky or costly"| approval
  screening -->|"allowed"| open
  approval -->|"yes"| open
  approval -->|"no"| ended
  open -->|"cancelled or expired"| ended
  open --> claimed --> verifying
  claimed -->|"given back or timed out"| open
  verifying -->|"all clear"| paying
  verifying -->|"any doubt"| review
  verifying -->|"photo doesn't show it"| rejected
  review -->|"accepted, or 24 h of silence"| paying
  review -->|"not accepted"| rejected
  rejected -->|"within 24 h"| appealed
  rejected -->|"no appeal"| open
  appealed -->|"accepted, or 24 h of silence"| paying
  appealed -->|"declined"| open
  paying -->|"PayPal confirms"| paid
  paying -->|"PayPal can't deliver"| failed
  failed -->|"owner sends it again"| paying
```

Every task is screened first. Fixed rules block things like passing on login codes or writing fake reviews, and Claude judges what the rules let through. The stricter answer wins.

The worker gets a fresh code for each photo, writes it on paper and keeps it in the shot. The agent can also give Hail a **hidden value**, such as the serial number from the listing. The worker never sees it, so they can't copy it into a fake. Claude reads the photos, but plain code decides: any doubt goes to the owner, never straight to a payout. Someone who honestly reports that the item is wrong still gets paid, once the owner agrees.

<img src="docs/assets/worker-photo-code.png" alt="The worker's phone screen: a reserved 25 dollar task and an instruction to write a code on paper and keep it in the photo." width="240"> <img src="docs/assets/proof-certificate.png" alt="A proof certificate saying the work was accepted by the owner, but two of three checklist items were not met, with the reason for each." width="560">

*Left: the worker's phone. Right: the certificate for a finished task. The second test photo was a drawing, and the check said so.*

Agents use Hail through a [REST API or an MCP server](docs/public/api.md). The [example buyer](examples/requester-agent/README.md) shows what that is for: it holds the price, sends someone to look, and only then pays.

```mermaid
sequenceDiagram
  participant B as Buyer's agent
  participant P as PayPal sandbox
  participant H as Hail
  participant W as Worker
  B->>P: Hold the price
  B->>H: Post the inspection
  H->>W: Offer the task
  W->>H: Send the photos
  H->>B: Was every item met?
  alt Every item met
    B->>P: Capture the money, then pay the seller
  else Not met, too late, or an error
    B->>P: Void the hold
  end
```

## What's real and what's simulated

The app, its ledger and the calls to PayPal and Claude are real code. The money is not: Hail only works with PayPal's sandbox and refuses to start with anything else. The listings, shops, sellers and demo accounts are invented, and the automated tests use stand-ins for PayPal and Claude.

## Tests

```sh
npm ci && npm run test:unit
```

That needs no database. `npm test` adds the money and task tests, which need Postgres. GitHub runs both on each pull request.

## Limits

- **If the owner says nothing for 24 hours, the worker is paid**, even for a doubtful photo. That protects workers from being ignored, and it means owners must look.
- **Hail can't prove a photo came from a camera.** The worker's browser says so, and a browser can lie. Content Credentials can flag AI-signed or altered files, but no camera-maker trust list is configured yet, so without a hidden value the owner decides. A hidden value only helps if the worker can't look it up.
- The photo check has been tried on generated and altered pictures, not yet on real photos of real items.
- If PayPal takes a payout back after reporting it as delivered, Hail doesn't notice.
- Hail is not hosted anywhere. It is built to run as one server.

## More

[Proof for the claims here](docs/PROOF.md) · [Lessons learned](LESSONS.md) · [Guide for coding agents](AGENTS.md) · [Agent skill](.claude/skills/add-photo-check/SKILL.md) · [Design](docs/design.md)

## Credits and licence

Built on Next.js, Postgres with Drizzle, the PayPal REST APIs, Claude, the Model Context Protocol and Channel3 product data. The street picture in `docs/assets` and the sample photos in `e2e/photos` and `tests/proof/generated` are AI-generated. [MIT](LICENSE), vjb.
