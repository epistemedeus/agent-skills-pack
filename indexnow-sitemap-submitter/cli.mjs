#!/usr/bin/env node
import {
  VERSION, TOOL, DEFAULT_ENDPOINT, MAX_BATCH, UsageError,
  extractSitemap, verifyKey, submit,
} from "./lib.mjs";

const HELP = TOOL + " " + VERSION + "\n" + [
"IndexNow key verifier, sitemap URL extractor, and batch submission CLI.",
"",
"Usage:",
"  indexnow-sitemap-submitter extract <sitemap-url-or-file> [--limit <n>] [--filter <substring>] [--timeout <ms>] [--json]",
"  indexnow-sitemap-submitter verify-key <host-or-url> --key <key> [--key-location <url>] [--timeout <ms>] [--json]",
"  indexnow-sitemap-submitter submit --host <host> --key <key> [--url <u> ...] [--sitemap <url-or-file>]",
"                                    [--endpoint <url>] [--key-location <url>] [--batch-size <n>]",
"                                    [--filter <substring>] [--limit <n>] [--dry-run | --live] [--timeout <ms>] [--json]",
"",
"Commands:",
"  extract      Parse a <urlset> or nested <sitemapindex> and list deduplicated https URLs",
"  verify-key   Check the key format and that https://<host>/<key>.txt serves the exact key",
"  submit       Build IndexNow JSON payloads ({ host, key, keyLocation, urlList }) and preview them;",
"               add --live to POST each batch to the endpoint (default " + DEFAULT_ENDPOINT + ")",
"",
"Options:",
"  --url <u>            URL to submit (repeatable; comma separated values accepted)",
"  --sitemap <src>      Add URLs extracted from a sitemap URL or file",
"  --batch-size <n>     URLs per batch, 1 to " + MAX_BATCH + " (default " + MAX_BATCH + ")",
"  --dry-run            Preview payloads without sending (default)",
"  --live               POST the batches to the endpoint",
"  --timeout <ms>       Per-request timeout (default 15000)",
"  --json               Print the JSON report",
"  --help               Show this help",
"  --version            Print the version",
"",
"Exit codes:",
"  0  Success",
"  1  Verification or submission failure",
"  2  Usage error",
""].join("\n");

const VALUE_FLAGS = new Set(["--limit", "--filter", "--timeout", "--key", "--key-location", "--host", "--url", "--sitemap", "--endpoint", "--batch-size"]);
const BOOL_FLAGS = new Set(["--json", "--dry-run", "--live", "--help", "--version"]);

function parseArgs(argv) {
  const opts = { _: [], urls: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (BOOL_FLAGS.has(name)) { if (eq > 0) throw new UsageError(name + " takes no value"); opts[name.slice(2)] = true; continue; }
      if (!VALUE_FLAGS.has(name)) throw new UsageError("Unknown option " + name);
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined) throw new UsageError(name + " needs a value");
      if (name === "--url") opts.urls.push(...v.split(",").map((s) => s.trim()).filter(Boolean));
      else opts[name.slice(2)] = v;
      continue;
    }
    opts._.push(a);
  }
  return opts;
}

function posInt(v, name) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) === 0) throw new UsageError(name + " must be a positive integer");
  return Number(v);
}

function emit(report, json, text) {
  process.stdout.write(json ? JSON.stringify(report, null, 2) + "\n" : text(report));
}

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { return usage(e.message, argv.includes("--json")); }
  const json = !!opts.json;
  if (opts.help || argv.length === 0) { process.stdout.write(HELP); return argv.length === 0 && !opts.help ? 2 : 0; }
  if (opts.version) { process.stdout.write(VERSION + "\n"); return 0; }
  const [cmd, ...rest] = opts._;
  try {
    const timeout = posInt(opts.timeout, "--timeout") ?? 15000;
    if (cmd === "extract") {
      if (rest.length !== 1) throw new UsageError("extract needs exactly one <sitemap-url-or-file>");
      const limit = posInt(opts.limit, "--limit") ?? Infinity;
      const r = await extractSitemap(rest[0], { limit, filter: opts.filter ?? null, timeout });
      const report = { tool: TOOL, version: VERSION, command: "extract", ...r, exitCode: r.ok ? 0 : 1 };
      emit(report, json, (x) => {
        const lines = [TOOL + " " + VERSION + ": extract " + (x.ok ? "OK" : "FAILED") + "  " + x.count + " https URL(s) from " + x.source];
        for (const s of x.sitemaps) lines.push("  sitemap  " + s.kind.padEnd(12) + " " + s.source + (s.entries !== undefined ? "  (" + s.entries + " entries)" : "") + (s.error ? "  " + s.error : ""));
        lines.push("  duplicates removed: " + x.duplicates + "  filtered out: " + x.filtered + "  rejected: " + x.rejected.length);
        for (const rj of x.rejected) lines.push("  rejected " + rj.url + "  (" + rj.reason + ")");
        lines.push(...x.urls);
        return lines.join("\n") + "\n";
      });
      return report.exitCode;
    }
    if (cmd === "verify-key") {
      if (rest.length !== 1) throw new UsageError("verify-key needs exactly one <host-or-url>");
      if (!opts.key) throw new UsageError("verify-key needs --key <key>");
      const r = await verifyKey(rest[0], opts.key, { keyLocation: opts["key-location"] ?? null, timeout });
      const report = { tool: TOOL, version: VERSION, command: "verify-key", ...r, exitCode: r.ok ? 0 : 1 };
      emit(report, json, (x) => TOOL + " " + VERSION + ": " + x.status + "  " + x.keyLocation + "\n  " + x.message + "\n");
      return report.exitCode;
    }
    if (cmd === "submit") {
      if (rest.length) throw new UsageError("submit takes options only, unexpected argument " + rest[0]);
      if (!opts.host) throw new UsageError("submit needs --host <host>");
      if (!opts.key) throw new UsageError("submit needs --key <key>");
      if (opts.urls.length === 0 && !opts.sitemap) throw new UsageError("submit needs --url <u> or --sitemap <url-or-file>");
      if (opts.live && opts["dry-run"]) throw new UsageError("Use either --dry-run or --live");
      const batchSize = posInt(opts["batch-size"], "--batch-size") ?? MAX_BATCH;
      if (batchSize > MAX_BATCH) throw new UsageError("--batch-size must be at most " + MAX_BATCH);
      const limit = posInt(opts.limit, "--limit") ?? Infinity;
      const r = await submit({
        host: opts.host, key: opts.key, urls: opts.urls, sitemap: opts.sitemap ?? null,
        endpoint: opts.endpoint ?? DEFAULT_ENDPOINT, dryRun: !opts.live, batchSize,
        keyLocation: opts["key-location"] ?? null, filter: opts.filter ?? null, limit, timeout,
      });
      const report = { tool: TOOL, version: VERSION, command: "submit", ...r, exitCode: r.ok ? 0 : 1 };
      emit(report, json, (x) => {
        const lines = [TOOL + " " + VERSION + ": submit " + (x.dryRun ? "DRY RUN" : "LIVE") + " " + (x.ok ? "OK" : "FAILED") + "  " + x.urlCount + " URL(s), " + x.batchCount + " batch(es)  host " + x.host];
        if (x.error) lines.push("  " + x.error);
        lines.push("  endpoint: " + x.endpoint + "  keyLocation: " + x.keyLocation);
        for (const rj of x.rejected || []) lines.push("  rejected " + rj.url + "  (" + rj.reason + ")");
        for (const b of x.batches) {
          if (x.dryRun) { lines.push("  batch " + b.index + ": " + b.urlCount + " URL(s)"); lines.push(JSON.stringify(b.payload, null, 2)); }
          else lines.push("  batch " + b.index + ": " + b.urlCount + " URL(s)  HTTP " + b.httpStatus + "  " + b.message);
        }
        if (x.dryRun) lines.push("  Preview only. Add --live to POST these batches.");
        return lines.join("\n") + "\n";
      });
      return report.exitCode;
    }
    throw new UsageError("Unknown command " + JSON.stringify(cmd) + "; use extract, verify-key, or submit");
  } catch (e) {
    if (e instanceof UsageError) return usage(e.message, json);
    const report = { tool: TOOL, version: VERSION, command: cmd, ok: false, error: e.message, exitCode: 1 };
    if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    else process.stderr.write(TOOL + ": " + e.message + "\n");
    return 1;
  }
}

function usage(msg, json) {
  if (json) process.stdout.write(JSON.stringify({ tool: TOOL, version: VERSION, verdict: "ERROR", exitCode: 2, error: msg }) + "\n");
  else process.stderr.write(TOOL + ": " + msg + "\nRun with --help for usage.\n");
  return 2;
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(TOOL + ": " + (e && e.message ? e.message : String(e)) + "\n");
  process.exitCode = 1;
});
