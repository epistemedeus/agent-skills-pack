// solana-usdc-escrow-check: read-only Solana USDC balance, mint, and escrow authority verifier.
// Node 22 built-ins only. Uses read-only JSON-RPC methods: getAccountInfo, getTokenAccountsByOwner, getTokenAccountBalance.
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const SOLANA_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA_USDC_DECIMALS = 6;
export const DEFAULT_RPC_URL = "https://api.mainnet-beta.solana.com";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const READ_ONLY_METHODS = Object.freeze(["getAccountInfo", "getTokenAccountsByOwner", "getTokenAccountBalance"]);
export const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const RULE_IDS = Object.freeze(["SOL-ADDR", "SOL-MINT", "SOL-STATE", "SOL-BAL", "SOL-OWNER", "SOL-ESCROW-AUTH"]);

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const UNIT = 10n ** BigInt(SOLANA_USDC_DECIMALS);

export class UsageError extends Error {}
export class RpcError extends Error {}

/** Decode base58 to bytes. Returns null on invalid characters. */
export function base58Decode(s) {
  if (typeof s !== "string" || s.length === 0) return null;
  let n = 0n;
  for (const ch of s) {
    const i = B58_ALPHABET.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** True when the string is a base58 Solana public key that decodes to exactly 32 bytes. */
export function isValidSolanaAddress(s) {
  if (typeof s !== "string" || !BASE58_RE.test(s)) return false;
  const b = base58Decode(s);
  return b !== null && b.length === 32;
}

/** Parse a decimal USDC amount string into atomic units (6 decimals) with exact integer math. */
export function parseUsdcToAtomic(input) {
  const s = String(input ?? "").trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new UsageError(`invalid USDC amount "${s}": use a non-negative decimal with up to 6 decimals`);
  const frac = m[2] ?? "";
  if (frac.length > SOLANA_USDC_DECIMALS) {
    throw new UsageError(`invalid USDC amount "${s}": USDC has ${SOLANA_USDC_DECIMALS} decimals`);
  }
  return BigInt(m[1]) * UNIT + BigInt(frac.padEnd(SOLANA_USDC_DECIMALS, "0") || "0");
}

/** Format atomic units as a USDC decimal string with 6 decimals. */
export function formatAtomic(atomic) {
  const a = BigInt(atomic);
  const whole = a / UNIT;
  const frac = (a % UNIT).toString().padStart(SOLANA_USDC_DECIMALS, "0");
  return `${whole}.${frac}`;
}

function normalizeAuthority(v) {
  return v === undefined || v === null || v === "" ? null : String(v);
}

/** Extract the token account fields we verify from a jsonParsed account value. */
export function normalizeTokenAccount(pubkey, value) {
  if (!value) return { address: pubkey, exists: false };
  const programOwner = value.owner ?? null;
  const parsed = value.data && typeof value.data === "object" && !Array.isArray(value.data) ? value.data.parsed : null;
  if (!parsed || parsed.type !== "account" || !parsed.info) {
    return { address: pubkey, exists: true, isTokenAccount: false, programOwner };
  }
  const info = parsed.info;
  const ta = info.tokenAmount ?? {};
  return {
    address: pubkey,
    exists: true,
    isTokenAccount: true,
    programOwner,
    mint: info.mint ?? null,
    owner: info.owner ?? null,
    state: info.state ?? null,
    amountAtomic: typeof ta.amount === "string" || typeof ta.amount === "number" ? String(ta.amount) : null,
    decimals: typeof ta.decimals === "number" ? ta.decimals : null,
    delegate: normalizeAuthority(info.delegate),
    delegatedAmountAtomic: info.delegatedAmount && info.delegatedAmount.amount != null ? String(info.delegatedAmount.amount) : null,
    closeAuthority: normalizeAuthority(info.closeAuthority),
  };
}

/** JSON-RPC transport over fetch (read-only methods only) or over an offline fixture. */
export function createRpcClient({ rpcUrl, timeoutMs = 15000, fixture = null, fetchImpl = globalThis.fetch } = {}) {
  const calls = [];
  async function call(method, params) {
    if (!READ_ONLY_METHODS.includes(method)) throw new RpcError(`refusing non read-only RPC method ${method}`);
    calls.push(method);
    if (fixture) return fixtureResponse(fixture, method, params);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: calls.length, method, params }),
        signal: ctrl.signal,
      });
    } catch (e) {
      throw new RpcError(`RPC request failed for ${method}: ${e && e.name === "AbortError" ? `timeout after ${timeoutMs} ms` : e?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new RpcError(`RPC HTTP ${res.status} for ${method}`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new RpcError(`RPC returned non-JSON body for ${method}`);
    }
    if (body && body.error) throw new RpcError(`RPC error for ${method}: ${body.error.message ?? JSON.stringify(body.error)} (code ${body.error.code ?? "?"})`);
    if (!body || !("result" in body)) throw new RpcError(`RPC response for ${method} has no result`);
    return body.result;
  }
  return { call, calls };
}

async function callWithRetry(rpc, method, params) {
  try {
    return await rpc.call(method, params);
  } catch (e) {
    if (!(e instanceof RpcError) || !/HTTP 429/.test(e.message)) throw e;
    await new Promise((r) => setTimeout(r, 1200));
    return rpc.call(method, params);
  }
}

function fixtureResponse(fixture, method, params) {
  const key = params[0];
  const table = fixture[method];
  let entry;
  if (table && typeof table === "object" && key in table) entry = table[key];
  else if (fixture.responses && typeof fixture.responses === "object") {
    const k2 = `${method}:${key}`;
    if (k2 in fixture.responses) entry = fixture.responses[k2];
  }
  if (entry === undefined) {
    if (method === "getAccountInfo") return { context: { slot: 0 }, value: null };
    if (method === "getTokenAccountsByOwner") return { context: { slot: 0 }, value: [] };
    throw new RpcError(`fixture has no ${method} response for ${key}`);
  }
  if (entry && typeof entry === "object" && entry.error) {
    throw new RpcError(`RPC error for ${method}: ${entry.error.message ?? JSON.stringify(entry.error)} (code ${entry.error.code ?? "?"})`);
  }
  if (entry && typeof entry === "object" && "result" in entry) return entry.result;
  return entry;
}

export async function loadFixture(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read fixture ${path}: ${e.message}`);
  }
  try {
    const fx = JSON.parse(text);
    if (!fx || typeof fx !== "object" || Array.isArray(fx)) throw new Error("fixture must be a JSON object");
    return fx;
  } catch (e) {
    throw new UsageError(`invalid fixture ${path}: ${e.message}`);
  }
}

async function fetchMintDecimals(rpc, mint) {
  const r = await rpc.call("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  const v = r?.value;
  const parsed = v && v.data && typeof v.data === "object" ? v.data.parsed : null;
  if (parsed && parsed.type === "mint" && parsed.info && typeof parsed.info.decimals === "number") return parsed.info.decimals;
  return null;
}

/**
 * Verify a Solana USDC escrow or balance.
 * opts: { owner?, tokenAccount?, minUsdc?, expectedOwner?, forbidDelegate?, forbidCloseAuthority?, rpcUrl?, fixture?, timeoutMs?, fetchImpl? }
 * Returns { report, exitCode }. Throws UsageError (exit 2) for bad input and RpcError (exit 2) for RPC failures.
 */
export async function checkEscrow(opts) {
  const hasOwner = opts.owner != null;
  const hasTa = opts.tokenAccount != null;
  if (hasOwner === hasTa) throw new UsageError("provide exactly one of --owner <pubkey> or --token-account <ata>");

  const checks = [];
  const add = (id, ok, message, extra = {}) => checks.push({ id, ok, message, ...extra });

  // SOL-ADDR
  const addrErrors = [];
  if (hasOwner && !isValidSolanaAddress(opts.owner)) addrErrors.push(`--owner "${opts.owner}" is not a valid base58 Solana public key`);
  if (hasTa && !isValidSolanaAddress(opts.tokenAccount)) addrErrors.push(`--token-account "${opts.tokenAccount}" is not a valid base58 Solana public key`);
  if (opts.expectedOwner != null && !isValidSolanaAddress(opts.expectedOwner)) addrErrors.push(`--expected-owner "${opts.expectedOwner}" is not a valid base58 Solana public key`);
  if (addrErrors.length) throw new UsageError(addrErrors.join("; "));

  const minAtomic = opts.minUsdc != null ? parseUsdcToAtomic(opts.minUsdc) : 0n;
  if (opts.timeoutMs != null && !(Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0)) throw new UsageError("--timeout must be a positive number of milliseconds");

  const rpcUrl = opts.fixture ? null : opts.rpcUrl || process.env.SOLANA_RPC_URL || DEFAULT_RPC_URL;
  const rpc = createRpcClient({ rpcUrl, timeoutMs: opts.timeoutMs ?? 15000, fixture: opts.fixture ?? null, fetchImpl: opts.fetchImpl });
  add("SOL-ADDR", true, "All supplied addresses are valid base58 Solana public keys (32 bytes)");

  let accounts = [];
  const notes = [];
  let otherTokenAccounts;
  if (hasTa) {
    const r = await callWithRetry(rpc, "getAccountInfo", [opts.tokenAccount, { encoding: "jsonParsed", commitment: "confirmed" }]);
    accounts.push(normalizeTokenAccount(opts.tokenAccount, r?.value ?? null));
  } else {
    // Filter by the USDC mint on the RPC side so busy wallets return a small response.
    const r = await callWithRetry(rpc, "getTokenAccountsByOwner", [opts.owner, { mint: SOLANA_USDC_MINT }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    const list = Array.isArray(r?.value) ? r.value : [];
    for (const item of list) accounts.push(normalizeTokenAccount(item.pubkey, item.account));
  }

  // Resolve mint decimals (cached per mint) for accounts whose token amount omits decimals.
  const mintDecimalsCache = new Map();
  for (const a of accounts) {
    if (!a.exists || !a.isTokenAccount) continue;
    if (a.decimals == null && a.mint) {
      if (!mintDecimalsCache.has(a.mint)) mintDecimalsCache.set(a.mint, await fetchMintDecimals(rpc, a.mint));
      a.decimals = mintDecimalsCache.get(a.mint);
      a.decimalsSource = "mint";
    } else {
      a.decimalsSource = "tokenAmount";
    }
  }

  // Cross-check balances with getTokenAccountBalance for the inspected accounts.
  for (const a of accounts) {
    if (!a.exists || !a.isTokenAccount) continue;
    // Only USDC accounts feed the balance, so only they need the cross-check.
    if (hasOwner && a.mint !== SOLANA_USDC_MINT) continue;
    let r;
    try {
      r = await callWithRetry(rpc, "getTokenAccountBalance", [a.address, { commitment: "confirmed" }]);
    } catch (e) {
      if (!(e instanceof RpcError) || a.amountAtomic == null) throw e;
      notes.push(`${a.address}: getTokenAccountBalance unavailable (${e.message}); balance read from account data`);
      continue;
    }
    const v = r?.value;
    if (v && v.amount != null) {
      a.rpcBalanceAtomic = String(v.amount);
      if (typeof v.decimals === "number") a.rpcBalanceDecimals = v.decimals;
      if (a.amountAtomic != null && a.rpcBalanceAtomic !== a.amountAtomic) a.balanceMismatch = true;
      if (a.amountAtomic == null) a.amountAtomic = a.rpcBalanceAtomic;
      if (a.decimals == null && typeof v.decimals === "number") a.decimals = v.decimals;
    }
  }

  const existing = accounts.filter((a) => a.exists);

  // SOL-MINT
  const mintProblems = [];
  if (existing.length === 0) {
    if (hasTa) mintProblems.push(`token account ${opts.tokenAccount} does not exist`);
  }
  for (const a of existing) {
    if (!a.isTokenAccount) {
      mintProblems.push(`${a.address} is not an SPL token account`);
      continue;
    }
    const isUsdc = a.mint === SOLANA_USDC_MINT;
    if (hasTa && !isUsdc) mintProblems.push(`${a.address} mint is ${a.mint}, expected Solana USDC mint ${SOLANA_USDC_MINT}`);
    if (isUsdc && a.decimals !== SOLANA_USDC_DECIMALS) mintProblems.push(`${a.address} reports ${a.decimals} decimals, expected ${SOLANA_USDC_DECIMALS}`);
    if (isUsdc && a.rpcBalanceDecimals != null && a.rpcBalanceDecimals !== SOLANA_USDC_DECIMALS) mintProblems.push(`${a.address} balance reports ${a.rpcBalanceDecimals} decimals, expected ${SOLANA_USDC_DECIMALS}`);
    if (a.programOwner && a.programOwner !== TOKEN_PROGRAM_ID && a.programOwner !== TOKEN_2022_PROGRAM_ID) mintProblems.push(`${a.address} is owned by program ${a.programOwner}, not the SPL Token program`);
  }
  const usdcAccounts = existing.filter((a) => a.isTokenAccount && a.mint === SOLANA_USDC_MINT);
  const otherAccounts = existing.filter((a) => !(a.isTokenAccount && a.mint === SOLANA_USDC_MINT));
  if (hasOwner && existing.length > 0 && usdcAccounts.length === 0) {
    mintProblems.push(`owner ${opts.owner} holds no account for Solana USDC mint ${SOLANA_USDC_MINT} (${existing.length} other token account(s) found)`);
  }
  if (hasOwner && existing.length === 0) {
    // No USDC account under the mint filter: list every SPL token account to tell "no tokens" from "only look-alike tokens".
    const all = await callWithRetry(rpc, "getTokenAccountsByOwner", [opts.owner, { programId: TOKEN_PROGRAM_ID }, { encoding: "jsonParsed", commitment: "confirmed" }]);
    const allList = (Array.isArray(all?.value) ? all.value : []).map((item) => normalizeTokenAccount(item.pubkey, item.account));
    otherTokenAccounts = allList.length;
    if (allList.length === 0) mintProblems.push(`owner ${opts.owner} has no SPL token accounts`);
    else {
      mintProblems.push(`owner ${opts.owner} holds no account for Solana USDC mint ${SOLANA_USDC_MINT} (${allList.length} other token account(s) found)`);
      accounts = allList.slice(0, 20);
    }
  } else if (hasOwner && otherAccounts.length) {
    notes.push(`${otherAccounts.length} non-USDC token account(s) excluded from the USDC balance`);
  }
  add("SOL-MINT", mintProblems.length === 0, mintProblems.length ? mintProblems.join("; ") : `Every inspected USDC token account uses mint ${SOLANA_USDC_MINT} with ${SOLANA_USDC_DECIMALS} decimals`);

  // SOL-STATE
  const stateProblems = [];
  const stateTargets = hasTa ? existing.filter((a) => a.isTokenAccount) : usdcAccounts;
  if (stateTargets.length === 0 && mintProblems.length) stateProblems.push("no USDC token account available to verify state");
  for (const a of stateTargets) {
    if (a.state !== "initialized") stateProblems.push(`${a.address} state is ${a.state == null ? "missing" : `"${a.state}"`}, expected "initialized"`);
  }
  add("SOL-STATE", stateProblems.length === 0, stateProblems.length ? stateProblems.join("; ") : "Every USDC token account state is initialized");

  // SOL-BAL (exact BigInt atomic math)
  let total = 0n;
  let balParseProblem = null;
  for (const a of usdcAccounts) {
    if (a.balanceMismatch) balParseProblem = `${a.address} balance mismatch between account data (${a.amountAtomic}) and getTokenAccountBalance (${a.rpcBalanceAtomic})`;
    try {
      total += BigInt(a.amountAtomic ?? "0");
    } catch {
      balParseProblem = `${a.address} has an unreadable balance amount`;
    }
  }
  const balOk = balParseProblem == null && total >= minAtomic;
  add(
    "SOL-BAL",
    balOk,
    balParseProblem ?? `Balance ${formatAtomic(total)} USDC ${total >= minAtomic ? "meets" : "is below"} minimum ${formatAtomic(minAtomic)} USDC`,
    { balanceAtomic: total.toString(), balanceUsdc: formatAtomic(total), minAtomic: minAtomic.toString(), minUsdc: formatAtomic(minAtomic) },
  );

  // SOL-OWNER
  const ownerProblems = [];
  const ownerTargets = hasTa ? existing.filter((a) => a.isTokenAccount) : usdcAccounts;
  if (opts.expectedOwner != null) {
    if (ownerTargets.length === 0) ownerProblems.push("no token account available to verify owner");
    for (const a of ownerTargets) {
      if (a.owner !== opts.expectedOwner) ownerProblems.push(`${a.address} owner is ${a.owner}, expected ${opts.expectedOwner}`);
    }
    if (hasOwner && opts.owner !== opts.expectedOwner) ownerProblems.push(`--owner ${opts.owner} differs from --expected-owner ${opts.expectedOwner}`);
  } else if (hasOwner) {
    for (const a of usdcAccounts) {
      if (a.owner !== opts.owner) ownerProblems.push(`${a.address} owner is ${a.owner}, expected ${opts.owner}`);
    }
  }
  add("SOL-OWNER", ownerProblems.length === 0, ownerProblems.length ? ownerProblems.join("; ") : opts.expectedOwner != null ? `Token account owner matches ${opts.expectedOwner}` : hasOwner ? `Token accounts belong to owner ${opts.owner}` : "Owner recorded (no --expected-owner supplied)");

  // SOL-ESCROW-AUTH
  const authProblems = [];
  for (const a of hasTa ? existing.filter((x) => x.isTokenAccount) : usdcAccounts) {
    if (opts.forbidDelegate && a.delegate) authProblems.push(`${a.address} has active delegate ${a.delegate}${a.delegatedAmountAtomic ? ` (delegated amount ${a.delegatedAmountAtomic} atomic)` : ""}`);
    if (opts.forbidCloseAuthority && a.closeAuthority) authProblems.push(`${a.address} has close authority ${a.closeAuthority}`);
  }
  const authChecked = Boolean(opts.forbidDelegate || opts.forbidCloseAuthority);
  add(
    "SOL-ESCROW-AUTH",
    authProblems.length === 0,
    authProblems.length ? authProblems.join("; ") : authChecked ? `No forbidden ${[opts.forbidDelegate && "delegate", opts.forbidCloseAuthority && "close authority"].filter(Boolean).join(" or ")} found` : "Delegate and close authority recorded",
    { enforced: authChecked },
  );

  const ok = checks.every((c) => c.ok);
  const report = {
    ok,
    verdict: ok ? "VERIFIED" : "FAILED",
    exitCode: ok ? 0 : 1,
    mode: hasTa ? "token-account" : "owner",
    target: hasTa ? opts.tokenAccount : opts.owner,
    source: opts.fixture ? "fixture" : rpcUrl,
    usdcMint: SOLANA_USDC_MINT,
    decimals: SOLANA_USDC_DECIMALS,
    balanceAtomic: total.toString(),
    balanceUsdc: formatAtomic(total),
    minUsdc: formatAtomic(minAtomic),
    expectedOwner: opts.expectedOwner ?? null,
    checks,
    accounts: accounts.map((a) => ({
      address: a.address,
      exists: a.exists,
      isTokenAccount: a.isTokenAccount ?? false,
      mint: a.mint ?? null,
      isUsdcMint: a.mint === SOLANA_USDC_MINT,
      owner: a.owner ?? null,
      state: a.state ?? null,
      decimals: a.decimals ?? null,
      amountAtomic: a.amountAtomic ?? null,
      amountUsdc: a.amountAtomic != null ? safeFormat(a.amountAtomic) : null,
      delegate: a.delegate ?? null,
      delegatedAmountAtomic: a.delegatedAmountAtomic ?? null,
      closeAuthority: a.closeAuthority ?? null,
      programOwner: a.programOwner ?? null,
    })),
    notes,
    rpcMethods: [...new Set(rpc.calls)],
  };
  return { report, exitCode: report.exitCode };
}

function safeFormat(atomic) {
  try {
    return formatAtomic(BigInt(atomic));
  } catch {
    return null;
  }
}

export function formatText(report) {
  const lines = [];
  lines.push(`${report.verdict}: ${report.mode} ${report.target}`);
  lines.push(`Source: ${report.source}`);
  lines.push(`Balance: ${report.balanceUsdc} USDC (minimum ${report.minUsdc} USDC)`);
  for (const c of report.checks) lines.push(`  [${c.ok ? "PASS" : "FAIL"}] ${c.id}: ${c.message}`);
  for (const a of report.accounts) {
    if (!a.exists) {
      lines.push(`  account ${a.address}: not found`);
      continue;
    }
    lines.push(`  account ${a.address}: mint=${a.mint} owner=${a.owner} state=${a.state} amount=${a.amountUsdc ?? a.amountAtomic} delegate=${a.delegate ?? "none"} closeAuthority=${a.closeAuthority ?? "none"}`);
  }
  for (const n of report.notes) lines.push(`  note: ${n}`);
  return lines.join("\n");
}
