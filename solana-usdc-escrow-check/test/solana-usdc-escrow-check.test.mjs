import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUsdcToAtomic, formatAtomic, isValidSolanaAddress, SOLANA_USDC_MINT } from "../lib.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const FAKE_MINT = "FakeUSDC11111111111111111111111111111111111";
const OWNER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const OTHER_OWNER = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const DELEGATE = "3xJ8i7nVePwBBvHBJJJJJJJJJJJJJJJJJJJJJJJJJJJJ".replace(/J/g, "K");
const ATA_OK = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const ATA_FAKE = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const ATA_FROZEN = "GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ";
const ATA_DELEG = "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH";
const ATA_CLOSE = "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
const ATA_PREC = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const ATA_LOW = "SysvarRent111111111111111111111111111111111";
const ATA_MISSING = "Vote111111111111111111111111111111111111111";
const SYSTEM = "11111111111111111111111111111111";

function tokenAccountValue({ mint = SOLANA_USDC_MINT, owner = OWNER, amount = "100000000", decimals = 6, state = "initialized", delegate = null, delegated = "0", closeAuthority = null }) {
  const info = {
    isNative: false,
    mint,
    owner,
    state,
    tokenAmount: { amount, decimals, uiAmount: Number(amount) / 10 ** decimals, uiAmountString: amount },
  };
  if (delegate) {
    info.delegate = delegate;
    info.delegatedAmount = { amount: delegated, decimals, uiAmountString: delegated };
  }
  if (closeAuthority) info.closeAuthority = closeAuthority;
  return {
    data: { program: "spl-token", parsed: { type: "account", info }, space: 165 },
    executable: false,
    lamports: 2039280,
    owner: TOKEN_PROGRAM,
    rentEpoch: 0,
    space: 165,
  };
}

const db = {
  accounts: {
    [ATA_OK]: tokenAccountValue({ amount: "150000000" }),
    [ATA_FAKE]: tokenAccountValue({ mint: FAKE_MINT, amount: "500000000" }),
    [ATA_FROZEN]: tokenAccountValue({ state: "frozen", amount: "300000000" }),
    [ATA_DELEG]: tokenAccountValue({ delegate: DELEGATE, delegated: "100000000", amount: "100000000" }),
    [ATA_CLOSE]: tokenAccountValue({ closeAuthority: OTHER_OWNER, amount: "100000000" }),
    [ATA_PREC]: tokenAccountValue({ amount: "100000000" }),
    [ATA_LOW]: tokenAccountValue({ amount: "99999999" }),
    [SOLANA_USDC_MINT]: {
      data: { program: "spl-token", parsed: { type: "mint", info: { decimals: 6, isInitialized: true, supply: "1" } }, space: 82 },
      owner: TOKEN_PROGRAM,
      lamports: 1,
      executable: false,
    },
  },
  byOwner: {
    [OWNER]: [
      { pubkey: ATA_OK, account: tokenAccountValue({ amount: "150000000" }) },
      { pubkey: ATA_PREC, account: tokenAccountValue({ amount: "100000000" }) },
      { pubkey: ATA_FAKE, account: tokenAccountValue({ mint: FAKE_MINT, amount: "999000000" }) },
    ],
  },
};

let server;
let rpcUrl;
let rpcDown = false;
const seenMethods = [];

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (rpcDown) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("unavailable");
        return;
      }
      const msg = JSON.parse(body);
      seenMethods.push(msg.method);
      const key = msg.params[0];
      let result;
      if (msg.method === "getAccountInfo") {
        result = { context: { slot: 1 }, value: db.accounts[key] ?? null };
      } else if (msg.method === "getTokenAccountsByOwner") {
        result = { context: { slot: 1 }, value: db.byOwner[key] ?? [] };
      } else if (msg.method === "getTokenAccountBalance") {
        const v = db.accounts[key];
        const ta = v?.data?.parsed?.info?.tokenAmount;
        if (!ta) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid param: could not find account" } }));
          return;
        }
        result = { context: { slot: 1 }, value: { amount: ta.amount, decimals: ta.decimals, uiAmountString: ta.uiAmountString } };
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  rpcUrl = `http://127.0.0.1:${server.address().port}`;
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

const check = (id, c) => c.checks.find((x) => x.id === id);

test("library: base58 validation and exact USDC atomic math", () => {
  assert.equal(isValidSolanaAddress(SOLANA_USDC_MINT), true);
  assert.equal(isValidSolanaAddress(OWNER), true);
  assert.equal(isValidSolanaAddress(SYSTEM), true);
  assert.equal(isValidSolanaAddress("0OIl" + OWNER.slice(4)), false);
  assert.equal(isValidSolanaAddress("abc"), false);
  assert.equal(isValidSolanaAddress("z".repeat(44)), false); // decodes to more than 32 bytes
  assert.equal(parseUsdcToAtomic("99.999999"), 99999999n);
  assert.equal(parseUsdcToAtomic("100"), 100000000n);
  assert.equal(parseUsdcToAtomic("0.1"), 100000n);
  assert.equal(formatAtomic(150000000n), "150.000000");
  assert.throws(() => parseUsdcToAtomic("1.0000001"));
});

test("valid owner lookup via getTokenAccountsByOwner exits 0", async () => {
  const r = await run(["check", "--owner", OWNER, "--min-usdc", "250", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "VERIFIED");
  assert.equal(j.mode, "owner");
  assert.equal(j.balanceAtomic, "250000000");
  assert.equal(j.balanceUsdc, "250.000000");
  assert.ok(j.checks.every((c) => c.ok));
  assert.equal(j.accounts.length, 3);
});

test("valid token account lookup via getAccountInfo exits 0", async () => {
  const r = await run(["check", "--token-account", ATA_OK, "--min-usdc", "150", "--expected-owner", OWNER, "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "VERIFIED");
  assert.equal(j.mode, "token-account");
  assert.equal(j.balanceUsdc, "150.000000");
  assert.deepEqual(j.rpcMethods.sort(), ["getAccountInfo", "getTokenAccountBalance"]);
  const txt = await run(["check", "--token-account", ATA_OK, "--rpc", rpcUrl]);
  assert.equal(txt.code, 0);
  assert.match(txt.stdout, /^VERIFIED/);
});

test("spoofed fake USDC mint is rejected with SOL-MINT and exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_FAKE, "--min-usdc", "1", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, "FAILED");
  assert.equal(check("SOL-MINT", j).ok, false);
  assert.match(check("SOL-MINT", j).message, /FakeUSDC/);
  assert.equal(j.balanceAtomic, "0");
});

test("insufficient balance uses exact BigInt precision: 99.999999 vs 100 exits 1", async () => {
  const r = await run(["check", "--token-account", ATA_LOW, "--min-usdc", "100", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  const b = check("SOL-BAL", j);
  assert.equal(b.ok, false);
  assert.equal(b.balanceAtomic, "99999999");
  assert.equal(b.minAtomic, "100000000");
  const exact = await run(["check", "--token-account", ATA_LOW, "--min-usdc", "99.999999", "--rpc", rpcUrl, "--json"]);
  assert.equal(exact.code, 0, exact.stdout);
});

test("frozen account fails SOL-STATE with exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_FROZEN, "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(check("SOL-STATE", j).ok, false);
  assert.match(check("SOL-STATE", j).message, /frozen/);
});

test("--forbid-delegate catches an active delegate with exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_DELEG, "--forbid-delegate", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(check("SOL-ESCROW-AUTH", j).ok, false);
  assert.match(check("SOL-ESCROW-AUTH", j).message, /delegate/);
  const allowed = await run(["check", "--token-account", ATA_DELEG, "--rpc", rpcUrl, "--json"]);
  assert.equal(allowed.code, 0);
  assert.equal(JSON.parse(allowed.stdout).accounts[0].delegate, DELEGATE);
});

test("--forbid-close-authority catches a close authority with exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_CLOSE, "--forbid-close-authority", "--forbid-delegate", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(check("SOL-ESCROW-AUTH", j).ok, false);
  assert.match(check("SOL-ESCROW-AUTH", j).message, /close authority/);
});

test("--expected-owner mismatch fails SOL-OWNER with exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_OK, "--expected-owner", OTHER_OWNER, "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(check("SOL-OWNER", j).ok, false);
});

test("missing token account fails with exit 1", async () => {
  const r = await run(["check", "--token-account", ATA_MISSING, "--min-usdc", "1", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 1);
  const j = JSON.parse(r.stdout);
  assert.equal(check("SOL-MINT", j).ok, false);
});

test("invalid base58 address exits 2", async () => {
  const r = await run(["check", "--owner", "0xNotBase58OOOO", "--rpc", rpcUrl, "--json"]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).error.kind, "usage");
  const both = await run(["check", "--owner", OWNER, "--token-account", ATA_OK, "--rpc", rpcUrl]);
  assert.equal(both.code, 2);
  const none = await run(["check", "--rpc", rpcUrl]);
  assert.equal(none.code, 2);
  const badMin = await run(["check", "--owner", OWNER, "--min-usdc", "ten", "--rpc", rpcUrl]);
  assert.equal(badMin.code, 2);
});

test("RPC error exits 2", async () => {
  rpcDown = true;
  try {
    const r = await run(["check", "--owner", OWNER, "--rpc", rpcUrl, "--json"]);
    assert.equal(r.code, 2);
    const j = JSON.parse(r.stdout);
    assert.equal(j.verdict, "ERROR");
    assert.equal(j.error.kind, "rpc");
  } finally {
    rpcDown = false;
  }
  const unreachable = await run(["check", "--owner", OWNER, "--rpc", "http://127.0.0.1:1", "--timeout", "2000"]);
  assert.equal(unreachable.code, 2);
});

test("SOLANA_RPC_URL env selects the RPC endpoint", async () => {
  const r = await run(["check", "--token-account", ATA_OK], { SOLANA_RPC_URL: rpcUrl });
  assert.equal(r.code, 0, r.stdout + r.stderr);
});

test("offline --fixture verifies without network", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sol-escrow-"));
  const fx = {
    getAccountInfo: {
      [ATA_OK]: { result: { context: { slot: 1 }, value: db.accounts[ATA_OK] } },
      [ATA_FROZEN]: { result: { context: { slot: 1 }, value: db.accounts[ATA_FROZEN] } },
    },
    getTokenAccountsByOwner: {
      [OWNER]: { result: { context: { slot: 1 }, value: db.byOwner[OWNER] } },
    },
    getTokenAccountBalance: {
      [ATA_OK]: { result: { value: { amount: "150000000", decimals: 6 } } },
      [ATA_FROZEN]: { result: { value: { amount: "300000000", decimals: 6 } } },
      [ATA_PREC]: { result: { value: { amount: "100000000", decimals: 6 } } },
      [ATA_LOW]: { result: { value: { amount: "99999999", decimals: 6 } } },
      [ATA_FAKE]: { result: { value: { amount: "999000000", decimals: 6 } } },
    },
  };
  const path = join(dir, "fixture.json");
  await writeFile(path, JSON.stringify(fx));
  const r = await run(["check", "--token-account", ATA_OK, "--min-usdc", "150", "--fixture", path, "--json"]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).source, "fixture");
  const o = await run(["check", "--owner", OWNER, "--min-usdc", "250", "--fixture", path, "--json"]);
  assert.equal(o.code, 0, o.stdout + o.stderr);
  const f = await run(["check", "--token-account", ATA_FROZEN, "--fixture", path, "--json"]);
  assert.equal(f.code, 1);
  const bad = join(dir, "bad.json");
  await writeFile(bad, "{not json");
  const b = await run(["check", "--owner", OWNER, "--fixture", bad]);
  assert.equal(b.code, 2);
});

test("only read-only RPC methods are sent", () => {
  const allowed = new Set(["getAccountInfo", "getTokenAccountsByOwner", "getTokenAccountBalance"]);
  assert.ok(seenMethods.length > 0);
  for (const m of seenMethods) assert.ok(allowed.has(m), m);
});

test("--help and --version exit 0", async () => {
  const h = await run(["--help"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /--forbid-close-authority/);
  assert.match(h.stdout, /SOL-ESCROW-AUTH|Exit codes/);
  const v = await run(["--version"]);
  assert.equal(v.code, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
  const noCmd = await run([]);
  assert.equal(noCmd.code, 2);
});
