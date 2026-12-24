// evm-token-safety-check: read-only EVM token liquidity and contract sanity verifier.
// Node 22 built-ins only. Uses read-only JSON-RPC methods (eth_getCode, eth_call, eth_getStorageAt)
// and a DexScreener GET request.
import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const DEFAULT_RPC = Object.freeze({
  base: "https://mainnet.base.org",
  ethereum: "https://ethereum-rpc.publicnode.com",
});
export const DEFAULT_DEX_URL = "https://api.dexscreener.com";
export const DEFAULT_MIN_LIQUIDITY = 10000;
export const DEFAULT_MIN_VOLUME_24H = 0;
export const READ_ONLY_METHODS = Object.freeze(["eth_getCode", "eth_call", "eth_getStorageAt"]);
export const SELECTORS = Object.freeze({
  name: "0x06fdde03",
  symbol: "0x95d89b41",
  decimals: "0x313ce567",
  totalSupply: "0x18160ddd",
});
export const RULE_IDS = Object.freeze(["EVM-ADDR", "EVM-CODE", "EVM-ERC20", "EVM-PROXY", "DEX-PAIRS", "DEX-LIQ"]);

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export class UsageError extends Error {}
export class RpcError extends Error {}

/** Normalize chain name. Accepts base, ethereum, eth. */
export function normalizeChain(chain) {
  const c = String(chain ?? "base").trim().toLowerCase();
  if (c === "base") return "base";
  if (c === "ethereum" || c === "eth") return "ethereum";
  throw new UsageError(`--chain "${chain}" is not recognized: use base or ethereum`);
}

/** True for a 0x-prefixed 40-hex address that is not the zero address. */
export function isValidTokenAddress(s) {
  if (typeof s !== "string" || !ADDRESS_RE.test(s)) return false;
  return s.toLowerCase() !== ZERO_ADDRESS;
}

function hexToBytes(hex) {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) return null;
  return Buffer.from(hex.slice(2), "hex");
}

function cleanString(buf) {
  const s = buf.toString("utf8").replace(/\0+$/g, "").replace(/\0/g, "");
  // Strip control characters that some contracts leave in padded strings.
  return s.replace(/[\u0001-\u001f\u007f]/g, "").trim();
}

/**
 * Decode an ABI-encoded string returned by name() or symbol().
 * Handles dynamic string encoding (offset, length, data) and the bytes32 fallback
 * used by older tokens such as MKR. Returns { value, encoding } or null.
 */
export function decodeAbiString(hex) {
  const buf = hexToBytes(hex);
  if (!buf || buf.length === 0) return null;
  if (buf.length === 32) {
    const value = cleanString(buf);
    return value ? { value, encoding: "bytes32" } : null;
  }
  if (buf.length >= 64) {
    const offset = buf.readBigUInt64BE(24);
    if (buf.subarray(0, 24).every((b) => b === 0) && offset <= BigInt(buf.length - 32)) {
      const off = Number(offset);
      if (buf.subarray(off, off + 24).every((b) => b === 0)) {
        const len = Number(buf.readBigUInt64BE(off + 24));
        if (len <= buf.length - off - 32 && len <= 4096) {
          const value = cleanString(buf.subarray(off + 32, off + 32 + len));
          if (value) return { value, encoding: "string" };
        }
      }
    }
  }
  return null;
}

/** Decode an ABI uint256 word. Returns BigInt or null. */
export function decodeUint(hex) {
  const buf = hexToBytes(hex);
  if (!buf || buf.length < 32) return null;
  return BigInt("0x" + buf.subarray(0, 32).toString("hex"));
}

/** Extract the implementation address from an EIP-1967 storage word. Returns null when empty. */
export function implementationFromSlot(hex) {
  const buf = hexToBytes(hex);
  if (!buf || buf.length < 32) return null;
  const addr = "0x" + buf.subarray(12, 32).toString("hex");
  return addr === ZERO_ADDRESS ? null : addr;
}

/** Format a raw token amount with the given decimals as a decimal string. */
export function formatUnits(raw, decimals) {
  const d = Number(decimals);
  const unit = 10n ** BigInt(d);
  const whole = raw / unit;
  if (d === 0) return whole.toString();
  return `${whole}.${(raw % unit).toString().padStart(d, "0")}`;
}

function parseNonNegative(value, flag) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a non-negative number`);
  return n;
}

function normalizeHttpUrl(value, flag) {
  let u;
  try {
    u = new URL(String(value));
  } catch {
    throw new UsageError(`${flag} "${value}" is not a valid URL`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError(`${flag} must use http or https`);
  return u.toString().replace(/\/$/, "");
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, label) {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const reason = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timed out after ${timeoutMs} ms` : e?.cause?.code || e?.message || String(e);
    throw new RpcError(`${label} request failed: ${reason}`);
  }
}

/** Read-only JSON-RPC client. */
function createRpcClient({ rpcUrl, timeoutMs, fetchImpl }) {
  let id = 0;
  return {
    async call(method, params) {
      if (!READ_ONLY_METHODS.includes(method)) throw new RpcError(`method ${method} is not in the read-only allowlist`);
      id += 1;
      const res = await fetchWithTimeout(
        fetchImpl,
        rpcUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        },
        timeoutMs,
        `RPC ${method}`,
      );
      const text = await res.text();
      if (!res.ok) throw new RpcError(`RPC ${method} returned HTTP ${res.status}`);
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new RpcError(`RPC ${method} returned a non-JSON response`);
      }
      if (body && body.error) {
        const err = new RpcError(`RPC ${method} error ${body.error.code ?? ""}: ${body.error.message ?? "unknown"}`.replace("  ", " "));
        err.rpcCode = body.error.code;
        err.revert = true;
        throw err;
      }
      if (!body || !("result" in body)) throw new RpcError(`RPC ${method} returned no result`);
      return body.result;
    },
  };
}

/** Call an ERC-20 view method. A contract revert returns null; transport failures throw. */
async function safeCall(rpc, to, selector) {
  try {
    return await rpc.call("eth_call", [{ to, data: selector }, "latest"]);
  } catch (e) {
    if (e instanceof RpcError && e.revert) return null;
    throw e;
  }
}

async function loadFixture(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    throw new UsageError(`cannot read fixture ${file}: ${e.code || e.message}`);
  }
  try {
    const fx = JSON.parse(text);
    if (!fx || typeof fx !== "object") throw new Error("not an object");
    return fx;
  } catch {
    throw new UsageError(`fixture ${file} is not valid JSON`);
  }
}

function fixtureRpc(fx) {
  const rpc = fx.rpc ?? {};
  return {
    async call(method, params) {
      if (method === "eth_getCode") return rpc.eth_getCode ?? "0x";
      if (method === "eth_getStorageAt") {
        const slot = String(params[0]).toLowerCase();
        const store = rpc.eth_getStorageAt ?? {};
        const hit = Object.entries(store).find(([k]) => k.toLowerCase() === slot);
        return hit ? hit[1] : "0x" + "0".repeat(64);
      }
      if (method === "eth_call") {
        const sel = String(params[0]?.data ?? "").slice(0, 10).toLowerCase();
        const calls = rpc.eth_call ?? {};
        const hit = Object.entries(calls).find(([k]) => k.toLowerCase() === sel);
        if (!hit || hit[1] === null) {
          const err = new RpcError(`RPC eth_call error 3: execution reverted`);
          err.revert = true;
          throw err;
        }
        return hit[1];
      }
      throw new RpcError(`method ${method} is not in the read-only allowlist`);
    },
  };
}

/**
 * Check an EVM token.
 * opts: { address, chain?, minLiquidity?, minVolume24h?, forbidProxy?, rpcUrl?, dexUrl?, fixture?, timeoutMs?, fetchImpl? }
 * Returns { report, exitCode }. Throws UsageError or RpcError (both exit 2).
 */
export async function checkToken(opts) {
  const chain = normalizeChain(opts.chain);
  const address = opts.address;
  if (address == null || address === "") throw new UsageError("missing <token-address>");
  if (typeof address !== "string" || !ADDRESS_RE.test(address)) {
    throw new UsageError(`token address "${address}" is not a valid 0x-prefixed 40-hex EVM address`);
  }
  if (address.toLowerCase() === ZERO_ADDRESS) throw new UsageError("token address is the zero address, which is not a token contract");

  const minLiquidity = opts.minLiquidity != null ? parseNonNegative(opts.minLiquidity, "--min-liquidity") : DEFAULT_MIN_LIQUIDITY;
  const minVolume24h = opts.minVolume24h != null ? parseNonNegative(opts.minVolume24h, "--min-volume-24h") : DEFAULT_MIN_VOLUME_24H;
  const timeoutMs = opts.timeoutMs != null ? Number(opts.timeoutMs) : 15000;
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new UsageError("--timeout must be a positive number of milliseconds");

  const fixture = opts.fixture ? await loadFixture(opts.fixture) : null;
  const rpcUrl = fixture ? null : normalizeHttpUrl(opts.rpcUrl || process.env.EVM_RPC_URL || DEFAULT_RPC[chain], "--rpc");
  const dexBase = normalizeHttpUrl(opts.dexUrl || process.env.DEXSCREENER_BASE_URL || DEFAULT_DEX_URL, "--dex-url");
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const rpc = fixture ? fixtureRpc(fixture) : createRpcClient({ rpcUrl, timeoutMs, fetchImpl });

  const checks = [];
  const warnings = [];
  const add = (id, ok, message, extra = {}) => checks.push({ id, ok, message, ...extra });
  add("EVM-ADDR", true, `${address} is a valid 0x-prefixed 40-hex EVM address`);

  // EVM-CODE
  const code = await rpc.call("eth_getCode", [address, "latest"]);
  const codeBytes = hexToBytes(code);
  const codeSize = codeBytes ? codeBytes.length : 0;
  const hasCode = codeSize > 0;
  add("EVM-CODE", hasCode, hasCode ? `Deployed contract with ${codeSize} bytes of bytecode` : "No bytecode at this address: it is an EOA or an undeployed address", { codeSize });

  const token = { name: null, nameEncoding: null, symbol: null, symbolEncoding: null, decimals: null, totalSupplyRaw: null, totalSupply: null };
  let proxy = { slot: EIP1967_IMPLEMENTATION_SLOT, implementation: null, isUpgradeableProxy: false };

  if (hasCode) {
    // EVM-ERC20
    const [nameHex, symbolHex, decimalsHex, supplyHex, implWord] = await Promise.all([
      safeCall(rpc, address, SELECTORS.name),
      safeCall(rpc, address, SELECTORS.symbol),
      safeCall(rpc, address, SELECTORS.decimals),
      safeCall(rpc, address, SELECTORS.totalSupply),
      rpc.call("eth_getStorageAt", [address, EIP1967_IMPLEMENTATION_SLOT, "latest"]),
    ]);
    const nameDec = decodeAbiString(nameHex);
    const symDec = decodeAbiString(symbolHex);
    if (nameDec) {
      token.name = nameDec.value;
      token.nameEncoding = nameDec.encoding;
    }
    if (symDec) {
      token.symbol = symDec.value;
      token.symbolEncoding = symDec.encoding;
    }
    const dec = decodeUint(decimalsHex);
    if (dec !== null && dec <= 255n) token.decimals = Number(dec);
    const supply = decodeUint(supplyHex);
    if (supply !== null) token.totalSupplyRaw = supply.toString();
    if (supply !== null && token.decimals !== null) token.totalSupply = formatUnits(supply, token.decimals);

    const problems = [];
    if (!symDec) problems.push("symbol() did not return a decodable string");
    if (token.decimals === null) problems.push("decimals() did not return a uint");
    else if (token.decimals > 18) problems.push(`decimals ${token.decimals} is outside 0..18`);
    if (supply === null) problems.push("totalSupply() did not return a uint");
    else if (supply === 0n) problems.push("totalSupply is zero");
    add(
      "EVM-ERC20",
      problems.length === 0,
      problems.length === 0
        ? `ERC-20 metadata decoded: ${token.symbol}, ${token.decimals} decimals, totalSupply ${token.totalSupply}`
        : problems.join("; "),
    );

    // EVM-PROXY
    const impl = implementationFromSlot(implWord);
    proxy = { slot: EIP1967_IMPLEMENTATION_SLOT, implementation: impl, isUpgradeableProxy: impl !== null };
    if (impl === null) {
      add("EVM-PROXY", true, "EIP-1967 implementation slot is empty: not an EIP-1967 upgradeable proxy", { isUpgradeableProxy: false });
    } else if (opts.forbidProxy) {
      add("EVM-PROXY", false, `EIP-1967 upgradeable proxy with implementation ${impl}, and --forbid-proxy is set`, { isUpgradeableProxy: true });
    } else {
      add("EVM-PROXY", true, `EIP-1967 upgradeable proxy with implementation ${impl}: the logic can change after upgrade`, { isUpgradeableProxy: true, warning: true });
      warnings.push(`Token is an EIP-1967 upgradeable proxy (implementation ${impl})`);
    }
  } else {
    add("EVM-ERC20", false, "Skipped: no contract bytecode to query");
    add("EVM-PROXY", true, "Skipped: no contract bytecode to query", { isUpgradeableProxy: false });
  }

  // DexScreener
  let dex;
  if (fixture) {
    dex = fixture.dexscreener ?? { pairs: [] };
  } else {
    const url = `${dexBase}/latest/dex/tokens/${address}`;
    const res = await fetchWithTimeout(fetchImpl, url, { method: "GET", headers: { accept: "application/json" } }, timeoutMs, "DexScreener");
    const text = await res.text();
    if (!res.ok) throw new RpcError(`DexScreener returned HTTP ${res.status}`);
    try {
      dex = JSON.parse(text);
    } catch {
      throw new RpcError("DexScreener returned a non-JSON response");
    }
  }
  const allPairs = Array.isArray(dex?.pairs) ? dex.pairs : [];
  const pairs = allPairs.filter((p) => p && String(p.chainId ?? "").toLowerCase() === chain);
  const liqOf = (p) => (Number.isFinite(Number(p?.liquidity?.usd)) ? Number(p.liquidity.usd) : 0);
  const volOf = (p) => (Number.isFinite(Number(p?.volume?.h24)) ? Number(p.volume.h24) : 0);
  const sorted = [...pairs].sort((a, b) => liqOf(b) - liqOf(a));
  const topLiquidity = sorted.length ? liqOf(sorted[0]) : 0;
  const totalLiquidity = pairs.reduce((s, p) => s + liqOf(p), 0);
  const volume24h = pairs.reduce((s, p) => s + volOf(p), 0);
  const round2 = (n) => Math.round(n * 100) / 100;

  add(
    "DEX-PAIRS",
    pairs.length > 0,
    pairs.length > 0 ? `${pairs.length} DexScreener pair(s) on ${chain}` : `No DexScreener pairs found on ${chain}`,
    { pairCount: pairs.length },
  );
  const liqProblems = [];
  if (totalLiquidity < minLiquidity) liqProblems.push(`total liquidity ${round2(totalLiquidity)} is below --min-liquidity ${minLiquidity}`);
  if (volume24h < minVolume24h) liqProblems.push(`24h volume ${round2(volume24h)} is below --min-volume-24h ${minVolume24h}`);
  add(
    "DEX-LIQ",
    pairs.length > 0 && liqProblems.length === 0,
    pairs.length === 0
      ? "No liquidity data: no pairs on the target chain"
      : liqProblems.length
        ? liqProblems.join("; ")
        : `Total liquidity ${round2(totalLiquidity)} (top pair ${round2(topLiquidity)}), 24h volume ${round2(volume24h)}`,
    { topLiquidity: round2(topLiquidity), totalLiquidity: round2(totalLiquidity), volume24h: round2(volume24h), minLiquidity, minVolume24h },
  );

  const ok = checks.every((c) => c.ok);
  const report = {
    ok,
    verdict: ok ? "PASS" : "SAFETY_FAIL",
    exitCode: ok ? 0 : 1,
    chain,
    token: address,
    sources: {
      rpc: fixture ? `fixture:${opts.fixture}` : rpcUrl,
      dexscreener: fixture ? `fixture:${opts.fixture}` : `${dexBase}/latest/dex/tokens/${address}`,
    },
    contract: { hasCode, codeSize, ...token },
    proxy,
    market: {
      pairCount: pairs.length,
      topLiquidity: round2(topLiquidity),
      totalLiquidity: round2(totalLiquidity),
      volume24h: round2(volume24h),
      minLiquidity,
      minVolume24h,
      pairs: sorted.slice(0, 10).map((p) => ({
        dexId: p.dexId ?? null,
        pairAddress: p.pairAddress ?? null,
        baseSymbol: p.baseToken?.symbol ?? null,
        quoteSymbol: p.quoteToken?.symbol ?? null,
        liquidity: round2(liqOf(p)),
        volume24h: round2(volOf(p)),
        priceNative: p.priceNative ?? null,
      })),
    },
    checks,
    warnings,
    readOnlyMethods: [...READ_ONLY_METHODS],
  };
  return { report, exitCode: report.exitCode };
}

/** Human-readable text report. */
export function formatText(r) {
  const lines = [];
  lines.push(`${r.verdict} ${r.token} on ${r.chain}`);
  if (r.contract.symbol) lines.push(`Token: ${r.contract.name ?? "?"} (${r.contract.symbol}), ${r.contract.decimals} decimals, totalSupply ${r.contract.totalSupply ?? "?"}`);
  lines.push(`Proxy: ${r.proxy.isUpgradeableProxy ? "EIP-1967 upgradeable, implementation " + r.proxy.implementation : "not an EIP-1967 proxy"}`);
  lines.push(`Market: ${r.market.pairCount} pair(s), total liquidity ${r.market.totalLiquidity}, top pair liquidity ${r.market.topLiquidity}, 24h volume ${r.market.volume24h}`);
  for (const c of r.checks) lines.push(`  [${c.ok ? (c.warning ? "WARN" : "PASS") : "FAIL"}] ${c.id}: ${c.message}`);
  return lines.join("\n");
}
