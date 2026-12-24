#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { VERSION, FetchError, fetchPage, htmlToMarkdown, truncateMarkdown, wordCount, format402Text } from "./lib.mjs";

const HELP = `public-page-markdown ${VERSION}

Clean URL-to-Markdown fetcher for AI agents with SSRF-safe redirects and x402 paywall pointers.

Usage:
  public-page-markdown fetch <url> [--max-chars <n>] [--timeout <ms>] [--max-redirects <n>] [--json] [--allow-local]
  public-page-markdown convert <html-file> [--base-url <url>] [--max-chars <n>] [--json]
  public-page-markdown --help
  public-page-markdown --version

Flags:
  --max-chars <n>      Truncate Markdown output to n characters and set truncated: true.
  --timeout <ms>       Per-request timeout in milliseconds (default 15000).
  --max-redirects <n>  Maximum redirect hops, each re-validated before connecting (default 5).
  --json               Print a JSON result instead of Markdown.
  --allow-local        Permit loopback hosts (127.0.0.0/8, ::1, localhost) for local mock testing.
  --base-url <url>     Base URL used to resolve relative links in convert.

Exit codes:
  0  OK
  1  SSRF blocked, HTTP 402 paywall, or fetch error
  2  Usage error
`;

class UsageError extends Error {}

function parseFlags(args, allowed) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a : a.slice(0, eq);
      if (!allowed.includes(name)) throw new UsageError("Unknown flag: " + name);
      if (["--json", "--allow-local"].includes(name)) { flags[name] = true; continue; }
      const v = eq === -1 ? args[++i] : a.slice(eq + 1);
      if (v === undefined || v.startsWith("--")) throw new UsageError("Flag " + name + " needs a value");
      flags[name] = v;
    } else pos.push(a);
  }
  return { flags, pos };
}

function posInt(v, name, { allowZero = false } = {}) {
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || (!allowZero && Number(v) === 0)) throw new UsageError(name + " must be a positive integer");
  return Number(v);
}

function emit(result, json, text) {
  process.stdout.write(json ? JSON.stringify(result, null, 2) + "\n" : text);
}

async function main(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) { process.stdout.write(HELP); return 0; }
  if (argv.includes("--version") || argv.includes("-v")) { process.stdout.write(VERSION + "\n"); return 0; }
  const [cmd, ...rest] = argv;

  if (cmd === "fetch") {
    const { flags, pos } = parseFlags(rest, ["--max-chars", "--timeout", "--max-redirects", "--json", "--allow-local"]);
    if (pos.length !== 1) throw new UsageError("fetch needs exactly one URL");
    const opts = {
      maxChars: posInt(flags["--max-chars"], "--max-chars"),
      timeout: posInt(flags["--timeout"], "--timeout") ?? 15000,
      maxRedirects: posInt(flags["--max-redirects"], "--max-redirects", { allowZero: true }) ?? 5,
      allowLocal: Boolean(flags["--allow-local"]),
    };
    const json = Boolean(flags["--json"]);
    let r;
    try { r = await fetchPage(pos[0], opts); }
    catch (e) {
      const code = e instanceof FetchError ? e.code : "FETCH_ERROR";
      emit({ ok: false, url: pos[0], error: code, message: e.message }, json, "error " + code + ": " + e.message + "\n");
      return 1;
    }
    if (r.ok) { emit(r, json, r.markdown); return 0; }
    if (r.error === "PAYMENT_REQUIRED") { emit(r, json, format402Text(r)); return 1; }
    emit(r, json, "error " + r.error + ": " + r.message + "\n");
    return 1;
  }

  if (cmd === "convert") {
    const { flags, pos } = parseFlags(rest, ["--base-url", "--max-chars", "--json"]);
    if (pos.length !== 1) throw new UsageError("convert needs exactly one HTML file");
    const maxChars = posInt(flags["--max-chars"], "--max-chars");
    const json = Boolean(flags["--json"]);
    let html;
    try { html = await readFile(pos[0], "utf8"); }
    catch (e) {
      emit({ ok: false, file: pos[0], error: "READ_ERROR", message: e.message }, json, "error READ_ERROR: " + e.message + "\n");
      return 1;
    }
    const conv = htmlToMarkdown(html, { baseUrl: flags["--base-url"] || "" });
    const t = truncateMarkdown(conv.markdown, maxChars);
    const r = { ok: true, file: pos[0], format: "html", title: conv.title, canonical_url: conv.canonicalUrl || null, word_count: wordCount(t.markdown), char_count: t.markdown.length, truncated: t.truncated, markdown: t.markdown };
    emit(r, json, t.markdown);
    return 0;
  }

  throw new UsageError("Unknown command: " + cmd);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => {
    if (e instanceof UsageError) { process.stderr.write("usage error: " + e.message + "\nRun with --help for usage.\n"); process.exitCode = 2; }
    else { process.stderr.write("error: " + (e && e.message) + "\n"); process.exitCode = 1; }
  },
);
