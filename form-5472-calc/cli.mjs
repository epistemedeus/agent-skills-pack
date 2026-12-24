#!/usr/bin/env node
// form-5472-calc CLI. Zero dependencies, Node 22 built-ins only.
import { parseArgs } from "node:util";
import { VERSION, ENTITIES, UsageError, estimate, formatText } from "./lib.mjs";

const HELP = `form-5472-calc ${VERSION}

IRS Form 5472 filing deadline and IRC 6038A penalty exposure estimator (USD) for
foreign-owned US single-member LLCs and 25% foreign-owned US corporations.

Usage:
  form-5472-calc estimate [options]
  form-5472-calc [options]
  form-5472-calc --help
  form-5472-calc --version

Options:
  --tax-year <YYYY>            Tax year (default: year before the as-of year)
  --entity <type>              ${ENTITIES.join(" | ")} (default: foreign-owned-smllc)
  --fiscal-year-end <MM-DD>    Tax year end month and day (default: 12-31)
  --as-of <YYYY-MM-DD>         Evaluation date (default: today, UTC)
  --extension-filed            Form 7004 six-month extension was filed
  --related-parties <N>        Foreign related parties, one Form 5472 each (default: 1)
  --unfiled-years <N>          Tax years unfiled (default: 1)
  --irs-notice-date <YYYY-MM-DD>  Date of the IRS notice that starts the 90-day continuation window
  --json                       Print JSON
  -h, --help                   Show help
  -v, --version                Show version

Exit codes:
  0  success
  2  usage or validation error

Next action: Start Form 5472 filing at https://ein.llc
`;

function fail(message) {
  process.stderr.write(`form-5472-calc: ${message}\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("-") ? argv.shift() : "estimate";

let parsed;
try {
  parsed = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      "tax-year": { type: "string" },
      entity: { type: "string" },
      "fiscal-year-end": { type: "string" },
      "as-of": { type: "string" },
      "extension-filed": { type: "boolean" },
      "related-parties": { type: "string" },
      "unfiled-years": { type: "string" },
      "irs-notice-date": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
} catch (err) {
  fail(err.message);
}

const v = parsed.values;
if (v.help || command === "help") {
  process.stdout.write(HELP);
  process.exit(0);
}
if (v.version || command === "version") {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (command !== "estimate") fail(`unknown command: ${command}`);

try {
  const result = estimate({
    taxYear: v["tax-year"],
    entity: v.entity,
    fiscalYearEnd: v["fiscal-year-end"],
    asOf: v["as-of"],
    extensionFiled: v["extension-filed"],
    relatedParties: v["related-parties"],
    unfiledYears: v["unfiled-years"],
    irsNoticeDate: v["irs-notice-date"],
  });
  process.stdout.write(v.json ? JSON.stringify(result, null, 2) + "\n" : formatText(result));
  process.exit(0);
} catch (err) {
  if (err instanceof UsageError) fail(err.message);
  throw err;
}
