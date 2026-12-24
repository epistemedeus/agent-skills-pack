#!/usr/bin/env node
// solana-usdc-escrow-check CLI. Read-only Solana JSON-RPC verifier for Solana USDC escrow accounts.
import { checkEscrow, formatText, loadFixture, UsageError, RpcError, VERSION, DEFAULT_RPC_URL, SOLANA_USDC_MINT } from "./lib.mjs";

const HELP = `solana-usdc-escrow-check ${VERSION}

Read-only Solana USDC balance, mint, and escrow verifier for mint ${SOLANA_USDC_MINT}.

Usage:
  solana-usdc-escrow-check check (--owner <base58-pubkey> | --token-account <base58-ata>) [options]
  solana-usdc-escrow-check --help
  solana-usdc-escrow-check --version

Options:
  --owner <pubkey>            Wallet owner; lists its SPL token accounts with getTokenAccountsByOwner
  --token-account <ata>       Specific token account; reads it with getAccountInfo
  --min-usdc <num>            Minimum USDC balance required (exact 6 decimal math). Default 0
  --expected-owner <pubkey>   Require the token account owner to equal this wallet
  --forbid-delegate           Fail when a token account has an active delegate
  --forbid-close-authority    Fail when a token account has a close authority set
  --rpc <url>                 Solana JSON-RPC URL. Default SOLANA_RPC_URL or ${DEFAULT_RPC_URL}
  --fixture <file.json>       Offline mode: read recorded RPC responses from a JSON fixture
  --timeout <ms>              RPC timeout in milliseconds. Default 15000
  --json                      Print the structured JSON report

Exit codes:
  0  VERIFIED
  1  FAILED: insufficient balance, wrong mint, frozen account, owner mismatch, or unsafe authority
  2  Usage error or RPC error
`;

const VALUE_FLAGS = new Set(["--owner", "--token-account", "--min-usdc", "--expected-owner", "--rpc", "--fixture", "--timeout"]);
const BOOL_FLAGS = new Set(["--forbid-delegate", "--forbid-close-authority", "--json", "--help", "--version"]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(0, eq) : a;
      if (VALUE_FLAGS.has(name)) {
        let v;
        if (eq > 0) v = a.slice(eq + 1);
        else {
          v = argv[++i];
          if (v === undefined) throw new UsageError(`${name} requires a value`);
        }
        out[name.slice(2)] = v;
      } else if (BOOL_FLAGS.has(name)) {
        out[name.slice(2)] = true;
      } else {
        throw new UsageError(`unknown option ${a}`);
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`error: ${e.message}\n`);
    return 2;
  }
  if (args.help || args._[0] === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const cmd = args._[0];
  if (cmd !== "check") {
    process.stderr.write(cmd ? `error: unknown command "${cmd}"\n` : "error: missing command\n");
    process.stderr.write(HELP);
    return 2;
  }
  if (args._.length > 1) {
    process.stderr.write(`error: unexpected argument "${args._[1]}"\n`);
    return 2;
  }
  try {
    const fixture = args.fixture ? await loadFixture(args.fixture) : null;
    let timeoutMs;
    if (args.timeout != null) {
      timeoutMs = Number(args.timeout);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout must be a positive number of milliseconds");
    }
    const { report, exitCode } = await checkEscrow({
      owner: args.owner,
      tokenAccount: args["token-account"],
      minUsdc: args["min-usdc"],
      expectedOwner: args["expected-owner"],
      forbidDelegate: Boolean(args["forbid-delegate"]),
      forbidCloseAuthority: Boolean(args["forbid-close-authority"]),
      rpcUrl: args.rpc,
      fixture,
      timeoutMs,
    });
    process.stdout.write((args.json ? JSON.stringify(report, null, 2) : formatText(report)) + "\n");
    return exitCode;
  } catch (e) {
    if (e instanceof UsageError || e instanceof RpcError) {
      const kind = e instanceof UsageError ? "usage" : "rpc";
      if (args.json) {
        process.stdout.write(JSON.stringify({ ok: false, verdict: "ERROR", exitCode: 2, error: { kind, message: e.message } }, null, 2) + "\n");
      } else {
        process.stderr.write(`error (${kind}): ${e.message}\n`);
      }
      return 2;
    }
    process.stderr.write(`error: ${e?.message ?? e}\n`);
    return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`error: ${e?.message ?? e}\n`);
    process.exitCode = 2;
  },
);
