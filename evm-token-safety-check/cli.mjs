#!/usr/bin/env node
// evm-token-safety-check CLI. Read-only.
import { checkToken, formatText, normalizeChain, VERSION, UsageError, RpcError } from "./lib.mjs";

const HELP = `evm-token-safety-check ${VERSION}

Read-only EVM token liquidity and contract sanity check using Base or Ethereum public JSON-RPC
and the DexScreener API. Confirms the address is a deployed ERC-20 contract, decodes symbol,
decimals and totalSupply, detects EIP-1967 upgradeable proxies, and verifies active DexScreener
pairs, liquidity and 24h volume before an agent swaps, prices, or accepts a token.

Usage:
  evm-token-safety-check check <token-address> [flags]
  evm-token-safety-check --help
  evm-token-safety-check --version

Flags:
  --chain base|ethereum     Target chain (eth is accepted for ethereum). Default base.
  --min-liquidity <num>     Minimum total DexScreener pair liquidity. Default 10000.
  --min-volume-24h <num>    Minimum total 24h volume across pairs. Default 0.
  --forbid-proxy            Treat an EIP-1967 upgradeable proxy as a failure.
  --rpc <url>               JSON-RPC URL. Default base https://mainnet.base.org,
                            ethereum https://ethereum-rpc.publicnode.com (or EVM_RPC_URL).
  --dex-url <url>           DexScreener API base URL. Default https://api.dexscreener.com
                            (or DEXSCREENER_BASE_URL).
  --fixture <file.json>     Offline mode using recorded RPC and DexScreener responses.
  --timeout <ms>            Request timeout. Default 15000.
  --json                    Structured JSON output.

Exit codes:
  0  PASS
  1  SAFETY_FAIL: EOA or undeployed address, failed ERC-20 sanity checks, zero pairs, low liquidity or volume, forbidden proxy
  2  Usage error or RPC / DexScreener error

Example:
  evm-token-safety-check check 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 --chain base --json
`;

const VALUE_FLAGS = new Set(["--chain", "--min-liquidity", "--min-volume-24h", "--rpc", "--dex-url", "--fixture", "--timeout"]);
const BOOL_FLAGS = new Set(["--forbid-proxy", "--json", "--help", "-h", "--version", "-v"]);

function parseArgs(argv) {
  const out = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && a.includes("=")) {
      const [k, ...rest] = a.split("=");
      if (!VALUE_FLAGS.has(k)) throw new UsageError(`unknown flag ${k}`);
      out.flags[k] = rest.join("=");
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      out.flags[a] = v;
    } else if (BOOL_FLAGS.has(a)) {
      out.flags[a] = true;
    } else if (a.startsWith("-") && a !== "-") {
      throw new UsageError(`unknown flag ${a}`);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

async function main(argv) {
  let parsed;
  let json = argv.includes("--json");
  try {
    parsed = parseArgs(argv);
    const { positional, flags } = parsed;
    if (flags["--help"] || flags["-h"] || positional[0] === "help" || argv.length === 0) {
      process.stdout.write(HELP);
      return 0;
    }
    if (flags["--version"] || flags["-v"]) {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    let address;
    if (positional[0] === "check") address = positional[1];
    else if (/^0x/i.test(positional[0] ?? "")) address = positional[0];
    else throw new UsageError(`unknown command "${positional[0]}": use check <token-address>`);
    if (address == null) throw new UsageError("missing <token-address>");

    const { report, exitCode } = await checkToken({
      address,
      chain: flags["--chain"] ?? "base",
      minLiquidity: flags["--min-liquidity"],
      minVolume24h: flags["--min-volume-24h"],
      forbidProxy: Boolean(flags["--forbid-proxy"]),
      rpcUrl: flags["--rpc"],
      dexUrl: flags["--dex-url"],
      fixture: flags["--fixture"],
      timeoutMs: flags["--timeout"],
    });
    if (json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    else process.stdout.write(formatText(report) + "\n");
    return exitCode;
  } catch (e) {
    const kind = e instanceof UsageError ? "usage" : "rpc";
    if (json) {
      process.stdout.write(JSON.stringify({ ok: false, verdict: "ERROR", exitCode: 2, error: { kind, message: e.message } }, null, 2) + "\n");
    } else {
      process.stderr.write(`ERROR (${kind}): ${e.message}\n`);
      if (kind === "usage") process.stderr.write("Run evm-token-safety-check --help for usage.\n");
    }
    return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`ERROR: ${e?.message ?? e}\n`);
    process.exitCode = 2;
  },
);
