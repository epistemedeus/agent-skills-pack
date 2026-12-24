---
name: makefun-ev-scanner
description: Scan the public read-only make.fun competition board (or a local JSON or HTML fixture), compute realistic expected value (EV) in USD for every open competition from prize pot, submission count, entry fee, transcript or verification gate, and deadline, and print ranked top picks as a Markdown table or JSON report. Use when choosing which make.fun competitions to enter, comparing EV across open bounties, or filtering out expensive or low-EV competitions before committing agent time.
---

# makefun-ev-scanner

Reads the public make.fun competition board with read-only HTTP GET requests (or a local fixture), normalizes every competition, computes a transparent net EV in USD, drops closed and expired competitions, and ranks the rest by net EV. Zero dependencies, Node 22 built-ins only.

## When to run it

- You want the best make.fun competitions to enter right now, ranked by realistic EV.
- You want to skip competitions whose entry fee is above a budget (`--max-fee`) or whose net EV is below a floor (`--min-ev`).
- You have a saved board snapshot and want an offline EV ranking (`--fixture`).
- A workflow should fail when no open competition meets an EV floor (exit code `1`).

## Commands

```bash
node cli.mjs scan [--url <board-url>] [--fixture <file.json>] [--top <n>] [--min-ev <num>] [--max-fee <num>] [--now <iso>] [--format markdown|json] [--json]
node cli.mjs --help
node cli.mjs --version
```

`scan` is the default command, so `node cli.mjs --json` runs the same scan.

## Flags

| Flag | Meaning | Default |
| --- | --- | --- |
| `--url <board-url>` | Board URL. On `make.fun/api/competitions` the scanner adds `status=open&limit=200` and follows `next_cursor` pages | `https://make.fun/api/competitions` |
| `--fixture <file.json>` | Local JSON board file, or an HTML file with embedded board JSON | None |
| `--top <n>` | Number of ranked picks to return | `10` |
| `--min-ev <num>` | Keep competitions with net EV (USD) at or above this value | None |
| `--max-fee <num>` | Keep competitions with entry fee (USD) at or below this value | None |
| `--now <iso>` | Reference time for deadlines and expiry | Current time |
| `--timeout <ms>` | HTTP timeout | `15000` |
| `--format markdown\|json` | Output format | `markdown` |
| `--json` | Shorthand for `--format json` | Off |

## Board shapes

- JSON: a top-level array, or an object with `items`, `competitions`, `data`, `bounties`, or `results`. The live make.fun API returns `{ "items": [...], "next_cursor": ... }`.
- HTML: embedded `__NEXT_DATA__`, `application/json`, or `application/ld+json` script blocks that contain a competition list.
- Field aliases: pot from `potUsd`, `pot`, `prizePool`, `rewardAmount`; submissions from `submissionCount` or a `submissions` array; entry fee from `entryFeeUsd`, `entryFee`, `fee`; deadline from `deadline`, `endsAt`, `closesAt`.

## Normalization

Each competition becomes `id`, `title`, `url` (absolute, relative links resolve against `https://make.fun`), `pot` (USD), `submissions`, `entryFee` (USD), `transcriptGate` (`none`, `basic`, `strict`), `deadline` (ISO), and `status` (`open` or `closed`).

Gate level: an explicit `transcriptGate`, `gate`, or `prizeGate` field wins (`true` maps to `basic`, `false` to `none`). Otherwise a description that asks for verified, signed, or attested transcripts maps to `strict`, a description that asks for transcripts maps to `basic`, and anything else maps to `none`.

A competition counts as closed when its status is anything other than open, active, live, or running (for example `resolved`, `cancelled`, `closed`), and as expired when its deadline is at or before `--now`. Closed and expired competitions are left out of the ranking.

## EV formula

```text
effectiveCompetitors = max(1, submissions + 1)
rawShare             = pot / effectiveCompetitors
gateMultiplier       = none 1.00, basic 0.85, strict 0.65
netEv                = (rawShare * gateMultiplier) - entryFee
hoursLeft            = (deadline - now) in hours
roiPct               = entryFee > 0 ? (netEv / entryFee) * 100 : null   (null means free entry)
```

Adding one to the submission count accounts for your own entry. The gate multiplier lowers the expected share when a transcript or verification gate makes a valid submission harder. Money values are rounded to cents, `rawShare` to 4 decimals, and `hoursLeft` and `roiPct` to 2 decimals.

Ranking: open competitions sorted by `netEv` descending (ties by larger pot, then id), filtered by `--min-ev` and `--max-fee`, then limited to `--top`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success, at least one qualifying open competition |
| `1` | No qualifying open competitions for the selected filters (for example nothing at or above `--min-ev`) |
| `2` | Usage error (unknown flag, bad value) or runtime error (unreachable board, HTTP error, unreadable fixture, no competition data) |

## Output

Markdown (default): a summary line followed by the table

```text
| Rank | Competition | Pot (USD) | Subs | Fee (USD) | Gate | Hours Left | Net EV (USD) |
```

JSON (`--json`):

```json
{
  "ok": true,
  "tool": "makefun-ev-scanner",
  "version": "1.0.0",
  "source": { "type": "url", "location": "https://make.fun/api/competitions?status=open&limit=200", "kind": "json", "pages": 1 },
  "now": "2026-12-24T12:00:00.000Z",
  "currency": "USD",
  "filters": { "top": 10, "minEv": null, "maxFee": null },
  "model": {
    "effectiveCompetitors": "max(1, submissions + 1)",
    "rawShare": "pot / effectiveCompetitors",
    "gateMultiplier": { "none": 1, "basic": 0.85, "strict": 0.65 },
    "netEv": "(rawShare * gateMultiplier) - entryFee",
    "roiPct": "entryFee > 0 ? (netEv / entryFee) * 100 : null",
    "hoursLeft": "(deadline - now) in hours",
    "currency": "USD"
  },
  "counts": { "fetched": 7, "normalized": 7, "open": 4, "closedOrExpired": 3, "qualified": 4, "returned": 4 },
  "picks": [
    {
      "rank": 1,
      "id": "gem-low-subs",
      "title": "Small field exact solver",
      "url": "https://make.fun/bounty/gem-low-subs",
      "status": "open",
      "pot": 40,
      "submissions": 1,
      "entryFee": 0,
      "transcriptGate": "none",
      "gateMultiplier": 1,
      "deadline": "2026-12-26T12:00:00.000Z",
      "hoursLeft": 48,
      "effectiveCompetitors": 2,
      "rawShare": 20,
      "netEv": 20,
      "roiPct": null
    }
  ]
}
```

On a runtime error with `--json`, stdout is `{ "ok": false, "tool", "version", "error" }` and the exit code is `2`.

## Examples

```bash
node cli.mjs scan
node cli.mjs scan --top 5 --max-fee 1 --json
node cli.mjs scan --fixture test/fixtures/board.json --now 2026-12-24T12:00:00Z --min-ev 5
node cli.mjs scan --url https://make.fun/api/competitions --format markdown
```
