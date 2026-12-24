// x402-mpp-preflight core library. Node 22 built-ins only. Read-only: parses and
// evaluates HTTP 402 challenges. It never signs, never sends payment headers, and
// never executes a payment.

export const VERSION = "1.0.0";

export const CURRENCIES = Object.freeze(["USD", "USDC", "XNO", "sats"]);

export const EXIT = Object.freeze({ ALLOW: 0, BLOCK: 1, ERROR: 2 });

const USDC_CONTRACTS = new Set([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // Base
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // Ethereum
  "0x036cbd53842c5426634e7929541ec2318f3dcf7e", // Base Sepolia
  "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", // Ethereum Sepolia
]);

const EVM_NETWORKS = new Set([
  "base", "base-sepolia", "ethereum", "mainnet", "sepolia", "polygon", "arbitrum",
  "optimism", "avalanche", "eip155:1", "eip155:8453", "eip155:84532", "eip155:11155111",
  "eip155:137", "eip155:42161", "eip155:10", "eip155:43114",
]);

export class UsageError extends Error {}

// ---------- decimal helpers (exact, string based) ----------

const DEC_RE = /^\+?(\d+)(?:\.(\d+))?$/;

export function parseDecimal(input) {
  if (input === null || input === undefined) return null;
  const s = String(input).trim();
  const m = DEC_RE.exec(s);
  if (!m) return null;
  const int = m[1].replace(/^0+(?=\d)/, "");
  const frac = (m[2] || "").replace(/0+$/, "");
  return { int, frac, raw: s };
}

function toScaled(d, scale) {
  return BigInt(d.int + d.frac.padEnd(scale, "0"));
}

export function compareDecimal(a, b) {
  const scale = Math.max(a.frac.length, b.frac.length);
  const x = toScaled(a, scale);
  const y = toScaled(b, scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function formatDecimal(d) {
  return d.frac ? d.int + "." + d.frac : d.int;
}

// Shift a decimal point left by n places (atomic units to whole units).
export function shiftLeft(digits, n) {
  let s = String(digits).replace(/^0+(?=\d)/, "");
  if (n <= 0) return parseDecimal(s);
  s = s.padStart(n + 1, "0");
  const int = s.slice(0, s.length - n);
  const frac = s.slice(s.length - n);
  return parseDecimal(int + "." + frac);
}

// drift percent = (actual - expected) / expected * 100, returned as a number for display
// and compared exactly using integer math.
function driftExceeds(actual, expected, pct) {
  // actual > expected * (1 + pct/100)
  const scale = Math.max(actual.frac.length, expected.frac.length, pct.frac.length + 2) + 4;
  const a = toScaled(actual, scale);
  const e = toScaled(expected, scale);
  const p = toScaled(pct, pct.frac.length); // pct * 10^pf
  const pf = BigInt(pct.frac.length);
  // allowed = e * (10^pf * 100 + p) / (10^pf * 100)
  const denom = 10n ** pf * 100n;
  const numer = denom + p;
  return a * denom > e * numer;
}

function driftPercent(actual, expected) {
  if (compareDecimal(expected, parseDecimal("0")) === 0) return null;
  const scale = Math.max(actual.frac.length, expected.frac.length);
  const a = toScaled(actual, scale);
  const e = toScaled(expected, scale);
  const diff = Number(a - e) / Number(e);
  return Math.round(diff * 100 * 1e6) / 1e6;
}

// ---------- currency helpers ----------

export function normalizeCurrency(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === "usd") return "USD";
  if (lower === "usdc") return "USDC";
  if (lower === "xno" || lower === "nano") return "XNO";
  if (lower === "sats" || lower === "sat" || lower === "satoshi" || lower === "satoshis") return "sats";
  if (USDC_CONTRACTS.has(lower)) return "USDC";
  return "other:" + s;
}

function isEvmNetwork(network) {
  if (!network) return false;
  const n = String(network).toLowerCase();
  return EVM_NETWORKS.has(n) || n.startsWith("eip155:");
}

// ---------- challenge decoding ----------

function tryJson(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return null;
  try { return JSON.parse(t); } catch { return null; }
}

export function decodeMaybeBase64Json(value) {
  if (typeof value !== "string") return null;
  const direct = tryJson(value);
  if (direct) return direct;
  const compact = value.trim().replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return null;
  try {
    const b64 = compact.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    return tryJson(decoded);
  } catch { return null; }
}

function lowerHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const entries = typeof headers.entries === "function" ? [...headers.entries()] : Object.entries(headers);
  for (const [k, v] of entries) out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  return out;
}

// Parse a WWW-Authenticate header into [{ scheme, token68, params }].
// Parse a WWW-Authenticate header into [{ scheme, token68, params }].
// Handles several challenges in one header and commas inside quoted values.
export function parseAuthenticate(header) {
  const challenges = [];
  if (!header) return challenges;
  const s = String(header);
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c) || c === ",") { i++; continue; }
    if (c === "=") { tokens.push({ t: "eq" }); i++; continue; }
    if (c === '"') {
      let j = i + 1;
      let v = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length) { v += s[j + 1]; j += 2; } else { v += s[j]; j++; }
      }
      tokens.push({ t: "str", v });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < s.length && !/[\s,="]/.test(s[j])) j++;
    tokens.push({ t: "word", v: s.slice(i, j) });
    i = j;
  }
  let cur = null;
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    const isParam = tk.t === "word" && tokens[k + 1] && tokens[k + 1].t === "eq";
    if (isParam) {
      const val = tokens[k + 2];
      if (cur && val && (val.t === "word" || val.t === "str")) cur.params[tk.v.toLowerCase()] = val.v;
      k += 2;
      continue;
    }
    if (tk.t === "word") {
      cur = { scheme: tk.v, token68: null, params: {} };
      challenges.push(cur);
      const nx = tokens[k + 1];
      if (nx && nx.t !== "eq" && !(nx.t === "word" && tokens[k + 2] && tokens[k + 2].t === "eq")) {
        cur.token68 = nx.v;
        k++;
      }
    }
  }
  return challenges;
}

function firstDefined(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== "") return v;
  return null;
}

function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    const n = Number(value);
    return n > 1e12 ? n : n * 1000;
  }
  const t = Date.parse(String(value));
  return Number.isNaN(t) ? NaN : t;
}

// Normalize one x402 accepts[] entry.
function x402Offer(entry, top, source) {
  const extra = entry.extra && typeof entry.extra === "object" ? entry.extra : {};
  const asset = firstDefined(entry.asset, extra.asset);
  let currency = normalizeCurrency(firstDefined(entry.currency, extra.currency, asset));
  if (!currency && isEvmNetwork(entry.network) && typeof asset === "string" && /^0x[0-9a-fA-F]{40}$/.test(asset)) {
    currency = "other:" + asset;
  }
  const amountField = entry.maxAmountRequired !== undefined ? "maxAmountRequired" : "amount";
  const rawAmount = firstDefined(entry.maxAmountRequired, entry.amount);
  const decimalsRaw = firstDefined(extra.decimals, entry.decimals);
  const decimals = decimalsRaw === null ? null : Number(decimalsRaw);
  return {
    source,
    scheme: firstDefined(entry.scheme),
    network: firstDefined(entry.network),
    asset: asset === null ? null : String(asset),
    currency,
    amountRaw: rawAmount === null ? null : String(rawAmount),
    amountField,
    decimals: Number.isFinite(decimals) ? decimals : null,
    unit: firstDefined(entry.unit, extra.unit),
    payTo: firstDefined(entry.payTo, entry.pay_to),
    resource: firstDefined(typeof entry.resource === "object" && entry.resource ? entry.resource.url : entry.resource,
      typeof top.resource === "object" && top.resource ? top.resource.url : top.resource),
    buyUrl: firstDefined(entry.buy_url, entry.buyUrl, extra.buy_url, top.buy_url, top.buyUrl),
    maxTimeoutSeconds: firstDefined(entry.maxTimeoutSeconds, entry.max_timeout_seconds),
    expiresAt: firstDefined(entry.expires_at, entry.expiresAt, extra.expires_at, top.expires_at, top.expiresAt, top.expires),
    issuedAt: firstDefined(top.issued_at, top.issuedAt),
  };
}

function mppOffer(fields, source) {
  const currency = normalizeCurrency(firstDefined(fields.currency, fields.asset, fields.unit_currency));
  return {
    source,
    scheme: firstDefined(fields.method, fields.scheme),
    network: firstDefined(fields.network),
    asset: fields.asset === undefined || fields.asset === null ? null : String(fields.asset),
    currency,
    amountRaw: firstDefined(fields.amount, fields.price, fields.maxAmountRequired) === null ? null : String(firstDefined(fields.amount, fields.price, fields.maxAmountRequired)),
    amountField: "amount",
    decimals: fields.decimals === undefined || fields.decimals === null ? null : Number(fields.decimals),
    unit: firstDefined(fields.unit, fields.amount_unit),
    payTo: firstDefined(fields.payee, fields.pay_to, fields.payTo, fields.recipient, fields.address, fields.merchant),
    resource: firstDefined(fields.resource),
    buyUrl: firstDefined(fields.buy_url, fields.buyUrl, fields.checkout_url, fields.payment_url),
    maxTimeoutSeconds: firstDefined(fields.maxTimeoutSeconds),
    expiresAt: firstDefined(fields.expires_at, fields.expiresAt, fields.expires, fields.expiry),
    issuedAt: firstDefined(fields.issued_at),
    invoice: firstDefined(fields.invoice),
  };
}

// Decode a BOLT11 amount into sats. Returns null when the invoice carries no amount.
export function bolt11AmountSats(invoice) {
  const m = /^(lnbc|lntb|lnbcrt)(\d+)?([munp])?1/i.exec(String(invoice || ""));
  if (!m || !m[2]) return null;
  const n = BigInt(m[2]);
  // value in BTC = n * multiplier; sats = BTC * 1e8
  const mult = (m[3] || "").toLowerCase();
  if (mult === "") return { sats: (n * 100000000n).toString(), exact: true };
  if (mult === "m") return { sats: (n * 100000n).toString(), exact: true };
  if (mult === "u") return { sats: (n * 100n).toString(), exact: true };
  if (mult === "n") return n % 10n === 0n ? { sats: (n / 10n).toString(), exact: true } : { sats: null, exact: false };
  if (mult === "p") return n % 10000n === 0n ? { sats: (n / 10000n).toString(), exact: true } : { sats: null, exact: false };
  return null;
}

// input: { status, headers, body, url, observedAt }
export function parseChallenge(input) {
  const headers = lowerHeaders(input.headers);
  const bodyText = typeof input.body === "string" ? input.body : input.body == null ? "" : JSON.stringify(input.body);
  const body = typeof input.body === "object" && input.body !== null ? input.body : tryJson(bodyText);
  const offers = [];
  const sources = [];
  let protocol = null;
  let version = null;

  const prHeader = headers["payment-required"] ?? headers["x-payment-required"];
  if (prHeader !== undefined) {
    const decoded = decodeMaybeBase64Json(prHeader);
    if (decoded && Array.isArray(decoded.accepts)) {
      protocol = "x402";
      version = decoded.x402Version ?? null;
      sources.push(headers["payment-required"] !== undefined ? "header:payment-required" : "header:x-payment-required");
      for (const e of decoded.accepts) offers.push(x402Offer(e || {}, decoded, "header"));
    }
  }

  if (offers.length === 0 && body && Array.isArray(body.accepts)) {
    protocol = "x402";
    version = body.x402Version ?? null;
    sources.push("body");
    for (const e of body.accepts) offers.push(x402Offer(e || {}, body, "body"));
  }

  const auth = parseAuthenticate(headers["www-authenticate"]);
  for (const ch of auth) {
    const scheme = ch.scheme.toLowerCase();
    if (scheme === "l402" || scheme === "lsat") {
      protocol = "l402";
      sources.push("header:www-authenticate " + ch.scheme);
      const invoice = ch.params.invoice || null;
      const fields = { ...(body && typeof body === "object" ? body : {}), invoice };
      if (fields.amount === undefined && invoice) {
        const amt = bolt11AmountSats(invoice);
        if (amt && amt.sats !== null) fields.amount = amt.sats;
        if (fields.currency === undefined) fields.currency = "sats";
      }
      if (!fields.payee && invoice) fields.payee = invoice;
      const o = mppOffer(fields, "www-authenticate");
      o.scheme = ch.scheme;
      offers.push(o);
    } else if (scheme === "payment") {
      protocol = "mpp";
      sources.push("header:www-authenticate Payment");
      let fields = { ...ch.params };
      if (ch.params.request) {
        const decoded = decodeMaybeBase64Json(ch.params.request);
        if (decoded && typeof decoded === "object") fields = { ...decoded, ...fields };
      } else if (ch.token68) {
        const decoded = decodeMaybeBase64Json(ch.token68);
        if (decoded && typeof decoded === "object") fields = { ...decoded, ...fields };
      }
      if (body && typeof body === "object") {
        for (const k of ["buy_url", "buyUrl", "payee", "pay_to", "amount", "currency", "expires_at", "decimals", "unit", "resource", "network"]) {
          if (fields[k] === undefined && body[k] !== undefined) fields[k] = body[k];
        }
      }
      if (Array.isArray(fields.accepts)) {
        for (const e of fields.accepts) offers.push(mppOffer({ ...fields, ...e }, "www-authenticate"));
      } else {
        offers.push(mppOffer(fields, "www-authenticate"));
      }
    }
  }

  if (offers.length === 0 && body && typeof body === "object" &&
      ["buy_url", "buyUrl", "payee", "checkout_url", "payment_url"].some((k) => body[k] !== undefined)) {
    protocol = protocol || "mpp";
    sources.push("body");
    if (Array.isArray(body.offers)) for (const e of body.offers) offers.push(mppOffer({ ...body, ...e }, "body"));
    else offers.push(mppOffer(body, "body"));
  }

  return {
    protocol,
    version,
    status: input.status ?? null,
    url: input.url ?? null,
    sources,
    offers,
    observedAt: input.observedAt ?? Date.now(),
    dateHeader: headers["date"] ?? null,
  };
}

// ---------- evaluation ----------

function railOf(offer) {
  if (offer.currency === "USDC") return "evm";
  if (offer.currency === "XNO") return "nano";
  if (offer.currency === "sats") return "lightning";
  if (offer.currency === "USD") return "fiat";
  if (isEvmNetwork(offer.network)) return "evm";
  return "unknown";
}

export function validatePayee(payee, rail) {
  if (payee === null || payee === undefined || String(payee).trim() === "") return { ok: false, reason: "payee is missing" };
  const p = String(payee).trim();
  if (rail === "evm") return /^0x[0-9a-fA-F]{40}$/.test(p) ? { ok: true } : { ok: false, reason: "expected an EVM address 0x followed by 40 hex characters" };
  if (rail === "nano") return /^(nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/.test(p) ? { ok: true } : { ok: false, reason: "expected a nano_ or xrb_ address with 60 base32 characters" };
  if (rail === "lightning") {
    if (/^(lnbc|lntb|lnbcrt)(\d+[munp]?)?1[02-9ac-hj-np-z]{6,}$/i.test(p)) return { ok: true };
    if (/^lnurl1[02-9ac-hj-np-z]{20,}$/i.test(p)) return { ok: true };
    if (/^lightning:lnurl1[02-9ac-hj-np-z]{20,}$/i.test(p)) return { ok: true };
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(p)) return { ok: true, kind: "lightning-address" };
    return { ok: false, reason: "expected a BOLT11 invoice (lnbc, lntb), an LNURL, or a Lightning address" };
  }
  if (rail === "fiat") {
    if (/^https:\/\/[^\s]+$/i.test(p)) return { ok: true, kind: "https-checkout" };
    if (/^[A-Za-z0-9][A-Za-z0-9_.:-]{2,127}$/.test(p)) return { ok: true, kind: "merchant-id" };
    return { ok: false, reason: "expected an HTTPS checkout URL or a merchant identifier" };
  }
  return { ok: true, kind: "unknown-rail" };
}

function samePayee(a, b) {
  if (a == null || b == null) return false;
  const x = String(a).trim();
  const y = String(b).trim();
  if (/^0x/i.test(x) && /^0x/i.test(y)) return x.toLowerCase() === y.toLowerCase();
  if (/^(lnbc|lntb|lnurl)/i.test(x) && /^(lnbc|lntb|lnurl)/i.test(y)) return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

// Resolve the normalized amount for an offer in its own currency.
function normalizeAmount(offer, protocol) {
  const raw = offer.amountRaw;
  if (raw === null) return { error: "amount is missing" };
  const dec = parseDecimal(raw);
  if (!dec) return { error: "amount " + JSON.stringify(raw) + " is not a non-negative decimal" };
  const isInt = dec.frac === "";
  const unit = offer.unit ? String(offer.unit).toLowerCase() : null;
  if (offer.currency === "USDC") {
    if (offer.decimals !== null) {
      if (!isInt) return { error: "USDC atomic amount " + raw + " has a decimal point" };
      return { amount: shiftLeft(dec.int, offer.decimals), atomic: isInt && offer.decimals > 0, basis: "decimals:" + offer.decimals };
    }
    if (unit === "atomic" || unit === "micro" || unit === "micro-usdc") {
      if (!isInt) return { error: "USDC atomic amount " + raw + " has a decimal point" };
      return { amount: shiftLeft(dec.int, 6), atomic: true, basis: "unit:" + unit };
    }
    if (unit === "usdc" || unit === "whole") return { amount: dec, atomic: false, basis: "unit:" + unit };
    if (!isInt) return { amount: dec, atomic: false, basis: "decimal-amount" };
    const assetIsContract = offer.asset && USDC_CONTRACTS.has(offer.asset.toLowerCase());
    if (protocol === "x402" && offer.amountField === "maxAmountRequired" && assetIsContract) {
      return { amount: shiftLeft(dec.int, 6), atomic: true, basis: "x402-usdc-contract-6-decimals" };
    }
    if (protocol === "x402" && offer.amountField === "amount" && assetIsContract && offer.source !== "mpp") {
      return { amount: shiftLeft(dec.int, 6), atomic: true, basis: "x402-usdc-contract-6-decimals" };
    }
    return { ambiguous: true, error: "USDC amount " + raw + " is an integer with no decimals declared, so whole USDC and atomic micro-USDC cannot be told apart" };
  }
  if (offer.decimals !== null && offer.decimals > 0 && isInt && (offer.currency === "XNO" || offer.currency === "USD")) {
    return { amount: shiftLeft(dec.int, offer.decimals), atomic: true, basis: "decimals:" + offer.decimals };
  }
  if (offer.currency === "sats" && !isInt) return { error: "sats amount " + raw + " is fractional" };
  return { amount: dec, atomic: false, basis: "as-given" };
}

function baselineOffer(baseline) {
  if (!baseline || typeof baseline !== "object") return null;
  const c = baseline.challenge && typeof baseline.challenge === "object" ? baseline.challenge : baseline;
  const sel = c.selected && typeof c.selected === "object" ? c.selected : c;
  const offers = Array.isArray(sel.offers) ? sel.offers : null;
  const o = offers ? offers[0] : sel;
  return {
    amount: firstDefined(o.amount, o.expectedAmount, baseline.amount),
    amountRaw: firstDefined(o.amountRaw),
    currency: normalizeCurrency(firstDefined(o.currency, baseline.currency)),
    payTo: firstDefined(o.payTo, o.payee, baseline.payee, baseline.payTo),
  };
}

export function evaluateChallenge(parsed, options = {}) {
  const findings = [];
  const add = (id, severity, message, offerIndex) => findings.push(offerIndex === undefined ? { id, severity, message } : { id, severity, message, offer: offerIndex });
  const now = options.now ?? Date.now();
  const wantCurrency = options.currency ? normalizeCurrency(options.currency) : null;
  if (wantCurrency && !CURRENCIES.includes(wantCurrency)) throw new UsageError("--currency must be one of USD, USDC, XNO, sats");

  const num = (name, v) => {
    if (v === undefined || v === null || v === "") return null;
    const d = parseDecimal(v);
    if (!d) throw new UsageError(name + " must be a non-negative decimal number");
    return d;
  };
  const maxAmount = num("--max-amount", options.maxAmount);
  const expectedFlag = num("--expected-amount", options.expectedAmount);
  const maxDrift = num("--max-drift-pct", options.maxDriftPct) ?? parseDecimal("0");
  const allowPayees = (options.allowPayees || []).map(String);
  const allowBuyHosts = (options.allowBuyHosts || []).map((h) => String(h).toLowerCase());
  const base = baselineOffer(options.baseline);

  const result = (verdict, selected) => ({
    verdict,
    ok: verdict === "ALLOW",
    protocol: parsed.protocol,
    challenge: {
      status: parsed.status,
      url: parsed.url,
      version: parsed.version,
      sources: parsed.sources,
      offers: parsed.offers.map((o) => o.summary),
      selected: selected ? selected.summary : null,
    },
    findings,
  });

  if (parsed.status !== null && parsed.status !== 402) {
    add("PAY-CHALLENGE", "block", "response status " + parsed.status + " is not HTTP 402 Payment Required");
    return result("BLOCK", null);
  }
  if (!parsed.protocol || parsed.offers.length === 0) {
    add("PAY-CHALLENGE", "block", "no x402, MPP, or L402 payment challenge was found in headers or body");
    return result("BLOCK", null);
  }

  let origin = null;
  if (parsed.url) { try { origin = new URL(parsed.url); } catch { origin = null; } }

  const evaluated = parsed.offers.map((offer, i) => {
    const f = [];
    const block = (id, message) => f.push({ id, severity: "block", message, offer: i });
    const summary = {
      index: i,
      source: offer.source,
      scheme: offer.scheme,
      network: offer.network,
      asset: offer.asset,
      currency: offer.currency && offer.currency.startsWith("other:") ? offer.currency.slice(6) : offer.currency,
      amountRaw: offer.amountRaw,
      amount: null,
      amountAtomic: null,
      decimals: offer.decimals,
      payTo: offer.payTo,
      resource: offer.resource,
      buyUrl: offer.buyUrl,
      expiresAt: offer.expiresAt,
      maxTimeoutSeconds: offer.maxTimeoutSeconds,
    };
    offer.summary = summary;

    // PAY-CURR
    if (!offer.currency) block("PAY-CURR", "currency could not be determined from the challenge");
    else if (!CURRENCIES.includes(offer.currency)) block("PAY-CURR", "currency " + summary.currency + " is outside USD, USDC, XNO, sats");
    if (wantCurrency && offer.currency && offer.currency !== wantCurrency) {
      block("PAY-CURR", "challenge offers " + summary.currency + " but --currency " + wantCurrency + " was requested; currencies are never converted");
    }
    const norm = normalizeAmount(offer, parsed.protocol);
    if (norm.ambiguous) block("PAY-CURR", norm.error);
    else if (norm.error) block("PAY-AMOUNT", norm.error);
    if (norm.amount) {
      summary.amount = formatDecimal(norm.amount);
      if (norm.atomic) summary.amountAtomic = String(offer.amountRaw);
      summary.amountBasis = norm.basis;
    }

    const currencyMatches = !wantCurrency || offer.currency === wantCurrency;

    // PAY-CAP
    if (maxAmount && norm.amount && currencyMatches) {
      if (compareDecimal(norm.amount, maxAmount) > 0) {
        block("PAY-CAP", "amount " + summary.amount + " " + summary.currency + " exceeds --max-amount " + formatDecimal(maxAmount) + " " + summary.currency);
      }
    }

    // PAY-DRIFT
    let expected = expectedFlag;
    let expectedCurrency = wantCurrency;
    if (!expected && base && base.amount !== null) {
      expected = parseDecimal(base.amount);
      expectedCurrency = base.currency;
      if (!expected) block("PAY-DRIFT", "baseline amount " + JSON.stringify(base.amount) + " is not a decimal");
    }
    if (expected && norm.amount) {
      if (expectedCurrency && offer.currency && expectedCurrency !== offer.currency) {
        block("PAY-CURR", "expected amount is in " + expectedCurrency + " but the challenge offers " + summary.currency);
      } else if (driftExceeds(norm.amount, expected, maxDrift)) {
        const pct = driftPercent(norm.amount, expected);
        block("PAY-DRIFT", "amount " + summary.amount + " " + summary.currency + " is above expected " + formatDecimal(expected) + " " + summary.currency +
          (pct === null ? "" : " by " + pct + "%") + ", over --max-drift-pct " + formatDecimal(maxDrift));
      }
    }

    // PAY-ADDR
    const rail = railOf(offer);
    if (offer.payTo === null && offer.buyUrl && offer.currency === "USD") {
      // USD checkout via buy_url is checked under PAY-URL
    } else {
      const v = validatePayee(offer.payTo, rail);
      if (!v.ok) block("PAY-ADDR", "payee " + JSON.stringify(offer.payTo) + " for " + (summary.currency || "unknown currency") + ": " + v.reason);
    }

    // PAY-ALLOW
    const pinned = [...allowPayees];
    if (base && base.payTo) pinned.push(String(base.payTo));
    if (pinned.length && offer.payTo !== null) {
      const okAllow = !allowPayees.length || allowPayees.some((p) => samePayee(p, offer.payTo));
      const okBase = !(base && base.payTo) || samePayee(base.payTo, offer.payTo);
      if (!okAllow || !okBase) {
        block("PAY-ALLOW", "payee " + offer.payTo + " does not match the pinned payee " + pinned.join(", ") + " (possible payee swap)");
      }
    } else if (pinned.length && offer.payTo === null) {
      block("PAY-ALLOW", "challenge has no payee to compare with the pinned payee " + pinned.join(", "));
    }

    // PAY-URL
    const checkUrl = (label, value, crossOriginCheck) => {
      if (value === null || value === undefined) return;
      let u;
      try { u = new URL(String(value), origin ? origin.href : undefined); } catch { block("PAY-URL", label + " " + JSON.stringify(value) + " is not a valid URL"); return; }
      if (u.username || u.password) block("PAY-URL", label + " carries embedded credentials");
      const localOk = options.allowHttpLocalhost && u.protocol === "http:" && isLocalHost(u.hostname);
      if (u.protocol !== "https:" && !localOk) block("PAY-URL", label + " " + u.href + " does not use https");
      if (crossOriginCheck && origin && u.origin !== origin.origin && !allowBuyHosts.includes(u.host.toLowerCase()) && !allowBuyHosts.includes(u.hostname.toLowerCase())) {
        block("PAY-URL", label + " " + u.href + " points to a different origin than the resource " + origin.origin);
      }
    };
    if (origin) checkUrl("resource URL", origin.href, false);
    if (offer.resource) checkUrl("resource", offer.resource, false);
    if (offer.buyUrl) checkUrl("buy_url", offer.buyUrl, true);
    else if (parsed.protocol === "mpp" && offer.currency === "USD" && !offer.payTo) block("PAY-URL", "MPP challenge has neither buy_url nor payee");

    // PAY-EXP
    const exp = parseTime(offer.expiresAt);
    if (exp !== null) {
      if (Number.isNaN(exp)) block("PAY-EXP", "expires_at " + JSON.stringify(offer.expiresAt) + " is not a valid time");
      else if (exp <= now) block("PAY-EXP", "challenge expired at " + new Date(exp).toISOString());
    }
    if (offer.maxTimeoutSeconds !== null && offer.maxTimeoutSeconds !== undefined) {
      const t = Number(offer.maxTimeoutSeconds);
      if (!Number.isFinite(t) || t <= 0) block("PAY-EXP", "maxTimeoutSeconds " + offer.maxTimeoutSeconds + " leaves no time to pay");
    }

    const blocked = f.some((x) => x.severity === "block");
    return { offer, summary, findings: f, blocked };
  });

  // Pick the cheapest passing offer; if none pass, report the first offer's findings.
  const passing = evaluated.filter((e) => !e.blocked);
  let selected;
  if (passing.length) {
    selected = passing.slice().sort((a, b) => {
      const aa = a.summary.amount ? parseDecimal(a.summary.amount) : null;
      const bb = b.summary.amount ? parseDecimal(b.summary.amount) : null;
      if (!aa || !bb || a.summary.currency !== b.summary.currency) return 0;
      return compareDecimal(aa, bb);
    })[0];
    for (const e of evaluated) if (e !== selected) for (const x of e.findings) findings.push({ ...x, severity: x.severity === "block" ? "info" : x.severity });
    findings.push(...selected.findings);
    return result("ALLOW", selected);
  }
  for (const e of evaluated) findings.push(...e.findings);
  return result("BLOCK", evaluated[0]);
}
