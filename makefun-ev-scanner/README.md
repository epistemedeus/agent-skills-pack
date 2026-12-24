# makefun-ev-scanner

Find the make.fun competitions worth entering right now. One command reads the public make.fun competition board, computes a realistic expected value (EV) in USD for every open competition, and ranks the top picks for you.

## What Arrives

- A ranked Markdown table: Rank, Competition, Pot (USD), Subs, Fee (USD), Gate, Hours Left, Net EV (USD).
- A structured JSON report with `{ ok, source, now, filters, model, counts, picks }` and every EV input and result per competition via `--json`.
- A transparent EV model: pot divided by submissions plus your entry, adjusted by the transcript or verification gate (none 1.00, basic 0.85, strict 0.65), minus the entry fee, with ROI for paid entries.
- Filters for EV floor (`--min-ev`), entry fee budget (`--max-fee`), and pick count (`--top`), plus `--now` for point-in-time replays.
- Live board reads with pagination, HTML board fallback, and offline JSON fixtures.
- A standalone Agent Skill (`SKILL.md`) and a zero-dependency Node 22 CLI.

## Price

Free open-source CLI and Agent Skill under the MIT license.

## Next Action

Scan the live board:

```bash
node cli.mjs scan --top 10
```
