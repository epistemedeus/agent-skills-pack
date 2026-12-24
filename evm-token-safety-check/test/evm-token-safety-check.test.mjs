// Tests for evm-token-safety-check. Local mock JSON-RPC + DexScreener servers, no external network.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeAbiString, decodeUint, implementationFromSlot, isValidTokenAddress, normalizeChain, formatUnits, SELECTORS } from "../lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "..", "cli.mjs");
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const encString = (s) => {
  const b = Buffer.from(s, "utf8");
  const padded = Buffer.alloc(Math.ceil(b.length / 32) * 32);
  b.copy(padded);
  return "0x" + word(32) + word(b.length) + padded.toString("hex");
};
const encBytes32 = (s) => "0x" + Buffer.from(s, "utf8").toString("hex").padEnd(64, "0");

// Token addresses used by the mock.
const T = {
  healthy: USDC,
  eoa: "0x1111111111111111111111111111111111111111",
  zeroSupply: "0x2222222222222222222222222222222222222222",
  bytes32: "0x3333333333333333333333333333333333333333",
  proxy: "0x4444444444444444444444444444444444444444",
  noPairs: "0x5555555555555555555555555555555555555555",
  lowLiq: "0x6666666666666666666666666666666666666666",
  lowVol: "0x7777777777777777777777777777777777777777",
  otherChain: "0x8888888888888888888888888888888888888888",
  bigDecimals: "0x9999999999999999999999999999999999999999",
};

const tokens = {
  [T.healthy]: { code: "0x6080604052", name: encString("USD Coin"), symbol: encString("USDC"), decimals: "0x" + word(6), supply: "0x" + word(10n ** 15n) },
  [T.eoa]: { code: "0x" },
  [T.zeroSupply]: { code: "0x6080", name: encString("Empty"), symbol: encString("EMP"), decimals: "0x" + word(18), supply: "0x" + word(0) },
  [T.bytes32]: { code: "0x6080", name: encBytes32("Maker"), symbol: encBytes32("MKR"), decimals: "0x" + word(18), supply: "0x" + word(10n ** 24n) },
  [T.proxy]: { code: "0x6080", name: encString("Proxied"), symbol: encString("PRX"), decimals: "0x" + word(6), supply: "0x" + word(5n * 10n ** 6n), impl: "0x000000000000000000000000" + "ab".repeat(20) },
  [T.noPairs]: { code: "0x6080", name: encString("Lonely"), symbol: encString("LONE"), decimals: "0x" + word(18), supply: "0x" + word(1) },
  [T.lowLiq]: { code: "0x6080", name: encString("Thin"), symbol: encString("THIN"), decimals: "0x" + word(18), supply: "0x" + word(1) },
  [T.lowVol]: { code: "0x6080", name: encString("Quiet"), symbol: encString("QUIET"), decimals: "0x" + word(18), supply: "0x" + word(1) },
  [T.otherChain]: { code: "0x6080", name: encString("Elsewhere"), symbol: encString("ELSE"), decimals: "0x" + word(18), supply: "0x" + word(1) },
  [T.bigDecimals]: { code: "0x6080", name: encString("Odd"), symbol: encString("ODD"), decimals: "0x" + word(24), supply: "0x" + word(1) },
};

const pair = (chainId, liq, vol, base) => ({
  chainId,
  dexId: "aerodrome",
  pairAddress: "0x" + "cd".repeat(20),
  baseToken: { symbol: base },
  quoteToken: { symbol: "WETH" },
  priceNative: "0.0003",
  liquidity: { usd: liq },
  volume: { h24: vol },
});

const dex = {
  [T.healthy]: [pair("base", 25_000_000, 40_000_000, "USDC"), pair("base", 3_000_000, 1_000_000, "USDC")],
  [T.zeroSupply]: [pair("base", 50_000, 5_000, "EMP")],
  [T.bytes32]: [pair("ethereum", 9_000_000, 2_000_000, "MKR")],
  [T.proxy]: [pair("base", 500_000, 20_000, "PRX")],
  [T.noPairs]: [],
  [T.lowLiq]: [pair("base", 1_500, 900, "THIN"), pair("base", 2_000, 100, "THIN")],
  [T.lowVol]: [pair("base", 80_000, 10, "QUIET")],
  [T.otherChain]: [pair("ethereum", 900_000, 90_000, "ELSE")],
  [T.bigDecimals]: [pair("base", 900_000, 90_000, "ODD")],
  [T.eoa]: [],
};

let server;
let base;
let rpcDown = false;
const seen = [];

before(async () => {
  server = http.createServer((req, res) => {
    if (req.method === "GET") {
      const m = /^\/latest\/dex\/tokens\/(0x[0-9a-fA-F]{40})$/.exec(req.url);
      if (!m) {
        res.writeHead(404).end("{}");
        return;
      }
      seen.push({ kind: "dex", address: m[1].toLowerCase() });
      const key = Object.keys(dex).find((k) => k.toLowerCase() === m[1].toLowerCase());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ schemaVersion: "1.0.0", pairs: key ? dex[key] : null }));
      return;
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (rpcDown) {
        res.writeHead(503).end("unavailable");
        return;
      }
      const msg = JSON.parse(body);
      seen.push({ kind: "rpc", method: msg.method });
      const reply = (obj) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...obj }));
      };
      const addr = String(msg.params[0]?.to ?? msg.params[0]).toLowerCase();
      const key = Object.keys(tokens).find((k) => k.toLowerCase() === addr);
      const tok = key ? tokens[key] : { code: "0x" };
      if (msg.method === "eth_getCode") return reply({ result: tok.code });
      if (msg.method === "eth_getStorageAt") {
        if (String(msg.params[1]).toLowerCase() !== IMPL_SLOT) return reply({ result: "0x" + "0".repeat(64) });
        return reply({ result: tok.impl ?? "0x" + "0".repeat(64) });
      }
      if (msg.method === "eth_call") {
        const sel = String(msg.params[0].data).slice(0, 10).toLowerCase();
        const map = { [SELECTORS.name]: tok.name, [SELECTORS.symbol]: tok.symbol, [SELECTORS.decimals]: tok.decimals, [SELECTORS.totalSupply]: tok.supply };
        if (!map[sel]) return reply({ error: { code: 3, message: "execution reverted" } });
        return reply({ result: map[sel] });
      }
      return reply({ error: { code: -32601, message: "Method not found" } });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
});

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const mock = (addr, extra = []) => run(["check", addr, "--rpc", base, "--dex-url", base, ...extra]);
const chk = (r, id) => r.checks.find((c) => c.id === id);

test("library: address, chain, ABI decoders, slot parsing, units", () => {
  assert.equal(isValidTokenAddress(USDC), true);
  assert.equal(isValidTokenAddress("0x" + "0".repeat(40)), false);
  assert.equal(isValidTokenAddress("0x1234"), false);
  assert.equal(normalizeChain("eth"), "ethereum");
  assert.equal(normalizeChain(undefined), "base");
  assert.deepEqual(decodeAbiString(encString("USD Coin")), { value: "USD Coin", encoding: "string" });
  assert.deepEqual(decodeAbiString(encBytes32("MKR")), { value: "MKR", encoding: "bytes32" });
  assert.equal(decodeAbiString("0x"), null);
  assert.equal(decodeUint("0x" + word(6)), 6n);
  assert.equal(implementationFromSlot("0x" + "0".repeat(64)), null);
  assert.equal(implementationFromSlot("0x" + "0".repeat(24) + "ab".repeat(20)), "0x" + "ab".repeat(20));
  assert.equal(formatUnits(1234567n, 6), "1.234567");
});

test("healthy Base ERC-20 (Base USDC) passes with exit 0", async () => {
  const r = await mock(USDC, ["--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "PASS");
  assert.equal(j.contract.symbol, "USDC");
  assert.equal(j.contract.decimals, 6);
  assert.equal(j.contract.totalSupply, "1000000000.000000");
  assert.equal(j.proxy.isUpgradeableProxy, false);
  assert.equal(j.market.pairCount, 2);
  assert.equal(j.market.totalLiquidity, 28_000_000);
  for (const id of ["EVM-ADDR", "EVM-CODE", "EVM-ERC20", "EVM-PROXY", "DEX-PAIRS", "DEX-LIQ"]) assert.equal(chk(j, id).ok, true, id);
});

test("only read-only RPC methods are sent", () => {
  const methods = new Set(seen.filter((s) => s.kind === "rpc").map((s) => s.method));
  for (const m of methods) assert.ok(["eth_getCode", "eth_call", "eth_getStorageAt"].includes(m), m);
});

test("EOA (eth_getCode = 0x) fails EVM-CODE with exit 1", async () => {
  const r = await mock(T.eoa, ["--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "SAFETY_FAIL");
  assert.equal(chk(j, "EVM-CODE").ok, false);
  assert.equal(j.contract.hasCode, false);
});

test("zero totalSupply fails EVM-ERC20 with exit 1", async () => {
  const r = await mock(T.zeroSupply, ["--json"]);
  assert.equal(r.code, 1);
  const c = chk(JSON.parse(r.stdout), "EVM-ERC20");
  assert.equal(c.ok, false);
  assert.match(c.message, /totalSupply is zero/);
});

test("decimals outside 0..18 fails EVM-ERC20", async () => {
  const r = await mock(T.bigDecimals, ["--json"]);
  assert.equal(r.code, 1);
  assert.match(chk(JSON.parse(r.stdout), "EVM-ERC20").message, /outside 0\.\.18/);
});

test("bytes32 symbol/name fallback decodes on ethereum", async () => {
  const r = await mock(T.bytes32, ["--chain", "eth", "--json"]);
  assert.equal(r.code, 0, r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.contract.symbol, "MKR");
  assert.equal(j.contract.symbolEncoding, "bytes32");
  assert.equal(j.contract.nameEncoding, "bytes32");
  assert.equal(j.chain, "ethereum");
});

test("EIP-1967 proxy is a warning by default and a failure with --forbid-proxy", async () => {
  const a = await mock(T.proxy, ["--json"]);
  assert.equal(a.code, 0, a.stdout);
  const ja = JSON.parse(a.stdout);
  assert.equal(ja.proxy.isUpgradeableProxy, true);
  assert.equal(ja.proxy.implementation, "0x" + "ab".repeat(20));
  assert.equal(chk(ja, "EVM-PROXY").warning, true);
  assert.equal(ja.warnings.length, 1);

  const b = await mock(T.proxy, ["--forbid-proxy", "--json"]);
  assert.equal(b.code, 1);
  assert.equal(chk(JSON.parse(b.stdout), "EVM-PROXY").ok, false);
});

test("zero DexScreener pairs fails DEX-PAIRS with exit 1", async () => {
  const r = await mock(T.noPairs, ["--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(chk(j, "DEX-PAIRS").ok, false);
  assert.equal(chk(j, "DEX-LIQ").ok, false);
});

test("pairs only on another chain count as zero pairs on base", async () => {
  const r = await mock(T.otherChain, ["--json"]);
  assert.equal(r.code, 1);
  assert.equal(chk(JSON.parse(r.stdout), "DEX-PAIRS").ok, false);
});

test("low liquidity below --min-liquidity fails DEX-LIQ", async () => {
  const r = await mock(T.lowLiq, ["--json"]);
  assert.equal(r.code, 1);
  const c = chk(JSON.parse(r.stdout), "DEX-LIQ");
  assert.equal(c.ok, false);
  assert.match(c.message, /below --min-liquidity 10000/);
  const ok = await mock(T.lowLiq, ["--min-liquidity", "3000", "--json"]);
  assert.equal(ok.code, 0, ok.stdout);
});

test("low 24h volume below --min-volume-24h fails DEX-LIQ", async () => {
  const pass = await mock(T.lowVol, ["--json"]);
  assert.equal(pass.code, 0, pass.stdout);
  const r = await mock(T.lowVol, ["--min-volume-24h", "1000", "--json"]);
  assert.equal(r.code, 1);
  assert.match(chk(JSON.parse(r.stdout), "DEX-LIQ").message, /below --min-volume-24h 1000/);
});

test("zero address is rejected with exit 2", async () => {
  const r = await mock("0x" + "0".repeat(40), ["--json"]);
  assert.equal(r.code, 2);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "ERROR");
  assert.equal(j.error.kind, "usage");
  assert.match(j.error.message, /zero address/);
});

test("invalid hex address is rejected with exit 2", async () => {
  for (const bad of ["0x1234", "833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0xZZ3589fCD6eDb6E08f4c7C32D4f71b54bdA02913"]) {
    const r = await mock(bad);
    assert.equal(r.code, 2, bad);
    assert.match(r.stderr, /not a valid/);
  }
});

test("unknown chain and bad flag are usage errors (exit 2)", async () => {
  assert.equal((await mock(USDC, ["--chain", "polygon"])).code, 2);
  assert.equal((await mock(USDC, ["--bogus"])).code, 2);
  assert.equal((await run([])).code, 0);
});

test("offline --fixture works without network", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evm-fx-"));
  const file = join(dir, "usdc.json");
  await writeFile(
    file,
    JSON.stringify({
      rpc: {
        eth_getCode: "0x6080604052",
        eth_call: { [SELECTORS.name]: encString("USD Coin"), [SELECTORS.symbol]: encString("USDC"), [SELECTORS.decimals]: "0x" + word(6), [SELECTORS.totalSupply]: "0x" + word(10n ** 15n) },
        eth_getStorageAt: { [IMPL_SLOT]: "0x" + "0".repeat(64) },
      },
      dexscreener: { pairs: [pair("base", 12_000_000, 8_000_000, "USDC")] },
    }),
  );
  const r = await run(["check", USDC, "--fixture", file, "--rpc", "http://127.0.0.1:1", "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.contract.symbol, "USDC");
  assert.match(j.sources.rpc, /^fixture:/);

  const bad = await run(["check", USDC, "--fixture", join(dir, "missing.json"), "--json"]);
  assert.equal(bad.code, 2);
});

test("text output lists verdict and rule ids", async () => {
  const r = await mock(USDC);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^PASS 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 on base/);
  for (const id of ["EVM-ADDR", "EVM-CODE", "EVM-ERC20", "EVM-PROXY", "DEX-PAIRS", "DEX-LIQ"]) assert.ok(r.stdout.includes(id), id);
  const f = await mock(T.eoa);
  assert.match(f.stdout, /^SAFETY_FAIL/);
  assert.match(f.stdout, /\[FAIL\] EVM-CODE/);
});

test("RPC outage returns exit 2 with rpc error kind", async () => {
  rpcDown = true;
  try {
    const r = await mock(USDC, ["--json"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).error.kind, "rpc");
  } finally {
    rpcDown = false;
  }
});

test("--help and --version", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /evm-token-safety-check check <token-address>/);
  assert.match(h.stdout, /--forbid-proxy/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("no em or en dashes in shipped files", async () => {
  for (const f of ["cli.mjs", "lib.mjs", "SKILL.md", "README.md", "package.json", "clawhub.yaml"]) {
    const s = await readFile(join(HERE, "..", f), "utf8");
    assert.equal(/[\u2013\u2014]/.test(s), false, f);
  }
});
