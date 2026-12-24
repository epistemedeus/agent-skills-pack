#!/usr/bin/env node
// x402-mpp-preflight CLI. Read-only: issues one unpaid GET, never signs, never
// sends payment headers, never executes a payment.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { VERSION, CURRENCIES, UsageError, parseChallenge, evaluateChallenge } from "./lib.mjs";

const HELP = `x402-mpp-preflight ${VERSION}

Read-only preflight for HTTP 402 Payment Required challenges (x402, MPP, L402).

Usage:
  x402-mpp-preflight check (--url <url> | --fixture <path.json>) [options]
  x402-mpp-preflight --help
  x402-mpp-preflight --version

Options:
  --url <url>              Probe a live endpoint with one unpaid GET
  --fixture <path.json>    Read a saved 402 response: { status, url, headers, body }
                           or a bare challenge JSON object
  --currency <unit>        Expected currency: USD, USDC, XNO, or sats (kept separate)
  --max-amount <num>       Spend cap in the challenge currency
  --expected-amount <num>  Expected price in the challenge currency
  --max-drift-pct <num>    Allowed upward drift percent (default 0)
  --allow-payee <addr>     Pinned payee address (repeatable)
  --baseline <path.json>   Prior result or { amount, currency, payTo } used for drift and payee pin
  --allow-buy-host <host>  Permit a buy_url on this host (repeatable)
  --allow-http-localhost   Permit http:// on localhost for local testing
  --method <GET|POST>      HTTP method for --url (default GET)
  --timeout-ms <num>       Request timeout (default 15000)
  --json                   Print the JSON result

Exit codes: 0 ALLOW, 1 BLOCK, 2 usage or runtime error
`;

const OPTIONS = {
  url: { type: "string" },
  fixture: { type: "string" },
  currency: { type: "string" },
  "max-amount": { type: "string" },
  "expected-amount": { type: "string" },
  "max-drift-pct": { type: "string" },
  "allow-payee": { type: "string", multiple: true },
  baseline: { type: "string" },
  "allow-buy-host": { type: "string", multiple: true },
  "allow-http-localhost": { type: "boolean" },
  method: { type: "string" },
  "timeout-ms": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

async function readJson(path, label) {
  let text;
  try { text = await readFile(path, "utf8"); } catch (e) { throw new UsageError("cannot read " + label + " " + path + ": " + e.code); }
  try { return JSON.parse(text); } catch { throw new UsageError(label + " " + path + " is not valid JSON"); }
}

function fixtureInput(fx, path) {
  if (!fx || typeof fx !== "object") throw new UsageError("fixture " + path + " must be a JSON object");
  const looksLikeResponse = fx.headers !== undefined || fx.status !== undefined || (fx.body !== undefined && fx.accepts === undefined);
  if (looksLikeResponse) {
    return { status: fx.status ?? 402, url: fx.url ?? null, headers: fx.headers ?? {}, body: fx.body ?? "", observedAt: fx.observedAt ? Date.parse(fx.observedAt) : Date.now() };
  }
  return { status: 402, url: fx.url ?? fx.resource ?? null, headers: {}, body: fx, observedAt: Date.now() };
}

async function fetchInput(url, opts) {
  let u;
  try { u = new URL(url); } catch { throw new UsageError("--url is not a valid URL: " + url); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local && opts.allowHttpLocalhost)) {
    throw new UsageError("--url must use https (http is accepted only for localhost with --allow-http-localhost)");
  }
  const method = (opts.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "POST") throw new UsageError("--method must be GET or POST");
  const timeout = opts.timeoutMs ? Number(opts.timeoutMs) : 15000;
  let res;
  try {
    res = await fetch(u, {
      method,
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": "x402-mpp-preflight/" + VERSION },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new Error("request to " + url + " failed: " + (e.cause?.code || e.name || e.message));
  }
  const body = await res.text();
  return { status: res.status, url: u.href, headers: res.headers, body, observedAt: Date.now() };
}

function printHuman(r) {
  const lines = [r.verdict + (r.protocol ? " (" + r.protocol + ")" : "")];
  const sel = r.challenge.selected;
  if (sel) {
    const parts = [];
    if (sel.amount !== null) parts.push("amount " + sel.amount + " " + (sel.currency || ""));
    if (sel.amountAtomic !== null) parts.push("atomic " + sel.amountAtomic);
    if (sel.network) parts.push("network " + sel.network);
    if (sel.payTo) parts.push("payee " + sel.payTo);
    if (sel.buyUrl) parts.push("buy_url " + sel.buyUrl);
    if (parts.length) lines.push("  " + parts.join(" | "));
  }
  for (const f of r.findings) lines.push("  [" + f.severity + "] " + f.id + ": " + f.message);
  return lines.join("\n");
}

export async function main(argv) {
  let parsedArgs;
  try {
    parsedArgs = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    process.stderr.write("error: " + e.message + "\n\n" + HELP);
    return 2;
  }
  const { values, positionals } = parsedArgs;
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.version) { process.stdout.write(VERSION + "\n"); return 0; }
  const asJson = Boolean(values.json);
  const fail = (msg) => {
    if (asJson) process.stdout.write(JSON.stringify({ verdict: "ERROR", ok: false, error: msg }, null, 2) + "\n");
    else process.stderr.write("error: " + msg + "\n");
    return 2;
  };
  try {
    if (positionals.length !== 1 || positionals[0] !== "check") throw new UsageError("expected command: check (see --help)");
    if (Boolean(values.url) === Boolean(values.fixture)) throw new UsageError("provide exactly one of --url or --fixture");
    if (values.currency && !CURRENCIES.includes(values.currency)) throw new UsageError("--currency must be one of USD, USDC, XNO, sats");
    const input = values.fixture
      ? fixtureInput(await readJson(values.fixture, "fixture"), values.fixture)
      : await fetchInput(values.url, { allowHttpLocalhost: values["allow-http-localhost"], method: values.method, timeoutMs: values["timeout-ms"] });
    const baseline = values.baseline ? await readJson(values.baseline, "baseline") : null;
    const parsed = parseChallenge(input);
    const result = evaluateChallenge(parsed, {
      currency: values.currency,
      maxAmount: values["max-amount"],
      expectedAmount: values["expected-amount"],
      maxDriftPct: values["max-drift-pct"],
      allowPayees: values["allow-payee"] || [],
      allowBuyHosts: values["allow-buy-host"] || [],
      allowHttpLocalhost: Boolean(values["allow-http-localhost"]),
      baseline,
    });
    process.stdout.write((asJson ? JSON.stringify(result, null, 2) : printHuman(result)) + "\n");
    return result.verdict === "ALLOW" ? 0 : 1;
  } catch (e) {
    if (e instanceof UsageError) return fail(e.message);
    return fail(e.message || String(e));
  }
}

const invokedDirectly = process.argv[1] && (await import("node:fs")).realpathSync(process.argv[1]) === (await import("node:url")).fileURLToPath(import.meta.url);
if (invokedDirectly) process.exitCode = await main(process.argv.slice(2));
