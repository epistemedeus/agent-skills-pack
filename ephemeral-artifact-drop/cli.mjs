#!/usr/bin/env node
// ephemeral-artifact-drop CLI. Node 22 built-ins only.

import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  VERSION, TOOL, UsageError, DropError, DEFAULT_TTL_SECONDS, defaultStoreDir,
  writeKeyPair, loadPrivateKey, buildEnvelope, verifyEnvelope, storeLocal, retrieveLocal,
  uploadRemote, fetchRemote, artifactUrl, startDropServer, readStdin,
} from "./lib.mjs";

const HELP = `${TOOL} ${VERSION}

Sign, store, retrieve, and verify Ed25519-signed ephemeral agent artifacts.
Works with a local store directory or any HTTP drop server, including the built-in serve command.

Usage:
  ${TOOL} keygen [--out-dir <dir>] [--json]
  ${TOOL} drop <file|-> [--key <private.pem>] [--ttl <seconds>] [--content-type <mime>]
                [--max-reads <n>] [--endpoint <url> | --store-dir <dir>] [--json]
  ${TOOL} fetch <id-or-url> [--out <file>] [--pubkey <public.pem>]
                [--endpoint <url> | --store-dir <dir>] [--json]
  ${TOOL} verify <envelope.json> [--pubkey <public.pem>] [--payload <file>] [--ignore-expiry] [--json]
  ${TOOL} serve [--port <n>] [--host <addr>] [--store-dir <dir>]
  ${TOOL} --help
  ${TOOL} --version

Options:
  --out-dir <dir>          keygen output directory, default current directory
  --key <private.pem>      Ed25519 private key for drop; omitted generates an ephemeral keypair
  --ttl <seconds>          Artifact lifetime, default ${DEFAULT_TTL_SECONDS}
  --content-type <mime>    Content type, default guessed from the file extension
  --max-reads <n>          Burn the artifact after n successful reads
  --endpoint <url>         HTTP drop server base URL (POST /artifacts, GET /artifacts/:id)
  --store-dir <dir>        Local store directory, default ${defaultStoreDir()}
  --out <file>             fetch writes decoded artifact bytes here, default stdout
  --pubkey <public.pem>    Pin verification to this Ed25519 public key
  --payload <file>         verify also requires this file to equal the signed payload
  --ignore-expiry          verify reports expiry without failing on it
  --port <n>               serve port, default 8787, 0 picks a free port
  --host <addr>            serve bind address, default 127.0.0.1
  --json                   Print JSON output

Exit codes:
  0  Success, or verify reports VALID
  1  EXPIRED, READS_EXHAUSTED, NOT_FOUND, invalid signature, hash mismatch, or wrong key
  2  Usage error
`;

const VALUE_FLAGS = new Set([
  "--out-dir", "--key", "--ttl", "--content-type", "--max-reads", "--endpoint", "--store-dir",
  "--out", "--pubkey", "--payload", "--port", "--host",
]);
const BOOL_FLAGS = new Set(["--json", "--help", "-h", "--version", "-v", "--ignore-expiry"]);

function parseArgs(argv) {
  const values = {};
  const flags = new Set();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (BOOL_FLAGS.has(a)) { flags.add(a); continue; }
    let inline;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    if (VALUE_FLAGS.has(a)) {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined || (v.startsWith("--") && v !== "--")) throw new UsageError(a + " needs a value");
      values[a] = v;
      continue;
    }
    if (a.startsWith("-") && a !== "-") throw new UsageError("unknown flag " + a);
    positional.push(a);
  }
  return { values, flags, positional };
}

function parsePositiveNumber(v, name, { integer = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new UsageError(name + " must be a positive " + (integer ? "integer" : "number"));
  }
  return n;
}

async function readPem(p, label) {
  try { return await readFile(p, "utf8"); } catch (e) { throw new UsageError("cannot read " + label + " " + p + ": " + e.code); }
}

function receiptView(env, extra) {
  return {
    id: env.id, filename: env.filename, contentType: env.contentType, sizeBytes: env.sizeBytes,
    sha256: env.sha256, keyId: env.keyId, createdAt: env.createdAt, expiresAt: env.expiresAt,
    maxReads: env.maxReads, signatureBase64: env.signatureBase64, ...extra,
  };
}

function textReceipt(title, r) {
  const lines = [title];
  for (const [k, v] of Object.entries(r)) {
    if (v === undefined || k === "publicKeyPem") continue;
    lines.push("  " + k + ": " + (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v)));
  }
  if (r.publicKeyPem) lines.push("  publicKeyPem:", r.publicKeyPem.trimEnd().split("\n").map((l) => "    " + l).join("\n"));
  return lines.join("\n") + "\n";
}

export async function run(argv, io = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), outBytes: (b) => process.stdout.write(b) }) {
  const jsonMode = argv.includes("--json");
  try {
    const { values, flags, positional } = parseArgs(argv);
    if (flags.has("--help") || flags.has("-h") || argv.length === 0) { io.out(HELP); return 0; }
    if (flags.has("--version") || flags.has("-v")) { io.out(TOOL + " " + VERSION + "\n"); return 0; }
    const cmd = positional[0];
    const args = positional.slice(1);

    if (cmd === "keygen") {
      if (args.length) throw new UsageError("keygen takes no positional arguments");
      const outDir = path.resolve(values["--out-dir"] || ".");
      const k = await writeKeyPair(outDir);
      const r = { tool: TOOL, version: VERSION, command: "keygen", keyId: k.keyId, privateKeyPath: k.privateKeyPath, publicKeyPath: k.publicKeyPath, publicKeyPem: k.publicKeyPem };
      io.out(jsonMode ? JSON.stringify(r, null, 2) + "\n" : textReceipt("KEYGEN OK", r));
      return 0;
    }

    if (cmd === "drop") {
      if (args.length !== 1) throw new UsageError("drop needs exactly one <file> (or - for stdin)");
      if (values["--endpoint"] && values["--store-dir"]) throw new UsageError("use either --endpoint or --store-dir");
      const src = args[0];
      let bytes;
      let filename;
      if (src === "-") { bytes = await readStdin(); filename = "stdin"; }
      else {
        try { bytes = await readFile(src); } catch (e) { throw new UsageError("cannot read " + src + ": " + e.code); }
        filename = path.basename(src);
      }
      let privateKey = null;
      if (values["--key"]) privateKey = loadPrivateKey(await readPem(values["--key"], "--key"), "--key");
      const ttlSeconds = values["--ttl"] !== undefined ? parsePositiveNumber(values["--ttl"], "--ttl") : DEFAULT_TTL_SECONDS;
      const maxReads = values["--max-reads"] !== undefined ? parsePositiveNumber(values["--max-reads"], "--max-reads", { integer: true }) : null;
      const { envelope: env, ephemeral } = buildEnvelope({ bytes, filename, contentType: values["--content-type"], ttlSeconds, maxReads, privateKey });

      let r;
      if (values["--endpoint"]) {
        const up = await uploadRemote(env, values["--endpoint"]);
        r = receiptView(env, { command: "drop", storage: "remote", endpoint: values["--endpoint"], url: up.url });
      } else {
        const dir = path.resolve(values["--store-dir"] || defaultStoreDir());
        const st = await storeLocal(env, dir);
        r = receiptView(env, { command: "drop", storage: "local", path: st.path, storeDir: dir });
      }
      r.ephemeralKey = ephemeral;
      r.publicKeyPem = env.publicKeyPem;
      r = { tool: TOOL, version: VERSION, ...r };
      io.out(jsonMode ? JSON.stringify(r, null, 2) + "\n" : textReceipt("DROP OK", r));
      return 0;
    }

    if (cmd === "fetch") {
      if (args.length !== 1) throw new UsageError("fetch needs exactly one <id-or-url>");
      const target = args[0];
      const isUrl = /^https?:\/\//i.test(target);
      let got;
      let source;
      if (isUrl) { got = await fetchRemote(target); source = target; }
      else if (values["--endpoint"]) { const u = artifactUrl(values["--endpoint"], target); got = await fetchRemote(u); source = u; }
      else {
        const dir = path.resolve(values["--store-dir"] || defaultStoreDir());
        got = await retrieveLocal(target, dir);
        source = path.join(dir, target + ".json");
      }
      const env = got.envelope;
      const pinnedPem = values["--pubkey"] ? await readPem(values["--pubkey"], "--pubkey") : null;
      const v = verifyEnvelope(env, { publicKeyPem: pinnedPem });
      if (!v.valid) {
        const r = { tool: TOOL, version: VERSION, command: "fetch", status: v.status, id: env?.id ?? target, source, pinnedKey: v.pinnedKey, reason: v.reason, checks: v.checks, exitCode: 1 };
        if (jsonMode) io.out(JSON.stringify(r, null, 2) + "\n");
        else io.err(textReceipt("FETCH " + v.status, { id: r.id, reason: v.reason }));
        return 1;
      }
      if (values["--out"]) await writeFile(values["--out"], v.bytes);
      const r = {
        tool: TOOL, version: VERSION, command: "fetch", status: "VERIFIED", id: env.id, source,
        filename: env.filename, contentType: env.contentType, sizeBytes: env.sizeBytes, sha256: env.sha256,
        keyId: env.keyId, expiresAt: env.expiresAt, maxReads: env.maxReads, reads: got.reads,
        remainingReads: got.remainingReads, pinnedKey: v.pinnedKey, signatureValid: true, sha256Valid: true,
        out: values["--out"] ? path.resolve(values["--out"]) : null, checks: v.checks, exitCode: 0,
      };
      if (jsonMode) io.out(JSON.stringify(r, null, 2) + "\n");
      else if (values["--out"]) io.out(textReceipt("FETCH VERIFIED", { ...r, checks: undefined }));
      else io.outBytes(v.bytes);
      return 0;
    }

    if (cmd === "verify") {
      if (args.length !== 1) throw new UsageError("verify needs exactly one <envelope.json>");
      let env;
      try { env = JSON.parse(await readFile(args[0], "utf8")); }
      catch (e) {
        if (e.code === "ENOENT") throw new UsageError("cannot read envelope " + args[0] + ": ENOENT");
        env = null;
      }
      const pinnedPem = values["--pubkey"] ? await readPem(values["--pubkey"], "--pubkey") : null;
      let payloadBytes = null;
      if (values["--payload"]) {
        try { payloadBytes = await readFile(values["--payload"]); } catch (e) { throw new UsageError("cannot read --payload " + values["--payload"] + ": " + e.code); }
      }
      const v = verifyEnvelope(env, { publicKeyPem: pinnedPem, payloadBytes, ignoreExpiry: flags.has("--ignore-expiry") });
      const r = {
        tool: TOOL, version: VERSION, command: "verify", status: v.status, valid: v.valid, id: v.id ?? null,
        keyId: v.keyId ?? null, sha256: v.sha256 ?? null, sizeBytes: v.sizeBytes ?? null, expiresAt: v.expiresAt ?? null,
        expired: v.expired ?? null, pinnedKey: v.pinnedKey, reason: v.reason, checks: v.checks, exitCode: v.valid ? 0 : 1,
      };
      if (jsonMode) io.out(JSON.stringify(r, null, 2) + "\n");
      else io.out(textReceipt("VERIFY " + v.status, { id: r.id, keyId: r.keyId, sha256: r.sha256, pinnedKey: r.pinnedKey, expiresAt: r.expiresAt, reason: r.reason }));
      return r.exitCode;
    }

    if (cmd === "serve") {
      if (args.length) throw new UsageError("serve takes no positional arguments");
      let port = 8787;
      if (values["--port"] !== undefined) {
        port = Number(values["--port"]);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be an integer from 0 to 65535");
      }
      const storeDir = path.resolve(values["--store-dir"] || defaultStoreDir());
      const host = values["--host"] || "127.0.0.1";
      const s = await startDropServer({ port, host, storeDir });
      const url = "http://" + (host.includes(":") ? "[" + host + "]" : host) + ":" + s.port;
      const r = { tool: TOOL, version: VERSION, command: "serve", status: "LISTENING", url, port: s.port, storeDir, routes: ["POST /artifacts", "GET /artifacts/:id", "GET /healthz"] };
      io.out(jsonMode ? JSON.stringify(r) + "\n" : textReceipt("SERVE LISTENING", r));
      await new Promise((resolve) => {
        const stop = () => s.server.close(() => resolve());
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }

    throw new UsageError(cmd ? "unknown command " + cmd : "missing command");
  } catch (e) {
    if (e instanceof UsageError) {
      if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, status: "ERROR", exitCode: 2, error: e.message }, null, 2) + "\n");
      else io.err(TOOL + ": " + e.message + "\nRun with --help for usage.\n");
      return 2;
    }
    if (e instanceof DropError) {
      if (jsonMode) io.out(JSON.stringify({ tool: TOOL, version: VERSION, status: e.code, exitCode: 1, error: e.message }, null, 2) + "\n");
      else io.err(TOOL + ": " + e.code + ": " + e.message + "\n");
      return 1;
    }
    io.err(TOOL + ": " + (e && e.stack ? e.stack : e) + "\n");
    return 2;
  }
}

if (process.argv[1]) {
  let isMain = import.meta.url === pathToFileURL(process.argv[1]).href;
  if (!isMain) {
    try { isMain = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { /* not the entrypoint */ }
  }
  if (isMain) process.exitCode = await run(process.argv.slice(2));
}
