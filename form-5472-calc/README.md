# form-5472-calc

Know your IRS Form 5472 deadline, filing status, and IRC 6038A penalty exposure in USD in one command.

## What arrives

- Filing deadline: 15th day of the 4th month after your tax year ends, moved to the next business day for weekends and DC legal holidays.
- Form 7004 extension deadline, six months later.
- Status: on-time, extended, or late, with days remaining or days late.
- Penalty exposure in USD: 25,000 USD base per late Form 5472, continuation penalties after an IRS notice, scaled by related parties and unfiled years.
- A direct next step to EIN.LLC.

## Price

Free. Zero dependencies, runs on Node 22 or newer.

## Quick start

```bash
node cli.mjs estimate --tax-year 2025 --entity foreign-owned-smllc --as-of 2026-05-01 --json
```

```bash
npm test
```

## Next action

Start Form 5472 filing at https://ein.llc
