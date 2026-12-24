// makefun-ev-scanner library: read-only board loading, normalization, EV model, ranking, formatting.
// Node 22 built-ins only.

import { readFile } from "node:fs/promises";

export const VERSION = "1.0.0";
export const DEFAULT_BOARD_URL = "https://make.fun/api/competitions";
export const GATE_MULTIPLIER = Object.freeze({ none: 1.0, basic: 0.85, strict: 0.65 });
export const MAX_PAGES = 50;

const OPEN_STATUSES = new Set(["open", "active", "live", "running", "accepting", "accepting_submissions"]);
const LIST_KEYS = ["items", "competitions", "data", "bounties", "results", "contests", "entries"];
const CURSOR_KEYS = ["next_cursor", "nextCursor", "cursor"];

export class ScanError extends Error {
  constructor(message) {
    super(message);
    this.name = "ScanError";
  }
}

const round = (x, d) => {
  const f = 10 ** d;
  const r = Math.round((x + Number.EPSILON * Math.abs(x)) * f) / f;
  return Object.is(r, -0) ? 0 : r;
};

function pick(obj, keys) {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  }
  return undefined;
}

function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") {
    const n = Number(v.replace(/[$,\s]/g, ""));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function looksLikeCompetition(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return false;
  const hasName = ["id", "slug", "title", "name"].some((k) => o[k] !== undefined);
  const hasSignal = ["pot", "potUsd", "rewardAmount", "prize", "prizePool", "submissionCount", "submissions", "deadline", "endsAt", "status"].some((k) => o[k] !== undefined);
  return hasName && hasSignal;
}

// Find the competition list inside any supported payload shape.
export function extractList(payload, depth = 0) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object" || depth > 6) return null;
  for (const k of LIST_KEYS) {
    const v = payload[k];
    if (Array.isArray(v) && (v.length === 0 || v.some(looksLikeCompetition))) return v;
  }
  for (const k of LIST_KEYS) {
    const v = payload[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const inner = extractList(v, depth + 1);
      if (inner) return inner;
    }
  }
  if (payload.props || payload.pageProps) {
    const inner = extractList(payload.props ?? payload.pageProps, depth + 1);
    if (inner) return inner;
  }
  // Deep search fallback: first array of competition-like objects.
  const stack = [payload];
  while (stack.length) {
    const cur = stack.shift();
    if (!cur || typeof cur !== "object") continue;
    for (const v of Object.values(cur)) {
      if (Array.isArray(v) && v.some(looksLikeCompetition)) return v;
      if (v && typeof v === "object") stack.push(v);
    }
  }
  return null;
}

function nextCursorOf(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  for (const k of CURSOR_KEYS) if (typeof payload[k] === "string" && payload[k]) return payload[k];
  if (payload.pagination && typeof payload.pagination === "object") return nextCursorOf(payload.pagination);
  return null;
}

function decodeEntities(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#x22;/gi, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Extract a competition list from an HTML board page: __NEXT_DATA__, JSON script blocks, or ld+json.
export function extractFromHtml(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) scripts.push({ attrs: m[1] || "", body: m[2] || "" });
  const ordered = [
    ...scripts.filter((s) => /id=["']__NEXT_DATA__["']/i.test(s.attrs)),
    ...scripts.filter((s) => /type=["']application\/(json|ld\+json)["']/i.test(s.attrs) && !/id=["']__NEXT_DATA__["']/i.test(s.attrs)),
  ];
  for (const s of ordered) {
    for (const text of [s.body, decodeEntities(s.body)]) {
      try {
        const list = extractList(JSON.parse(text.trim()));
        if (list) return list;
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

export function parseBoardBody(body, contentType = "") {
  const trimmed = String(body).trim();
  const isHtml = /html/i.test(contentType) || /^<!doctype html|^<html/i.test(trimmed);
  if (!isHtml) {
    try {
      const json = JSON.parse(trimmed);
      const list = extractList(json);
      if (list) return { list, nextCursor: nextCursorOf(json), kind: "json" };
      throw new ScanError("Board JSON has no competition list (expected an array or items/competitions/data)");
    } catch (e) {
      if (e instanceof ScanError) throw e;
      if (!trimmed.startsWith("<")) throw new ScanError("Board response is not valid JSON");
    }
  }
  const list = extractFromHtml(trimmed);
  if (!list) throw new ScanError("Board HTML has no embedded competition JSON");
  return { list, nextCursor: null, kind: "html" };
}

async function getText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: ctrl.signal,
      headers: { accept: "application/json, text/html;q=0.9", "user-agent": `makefun-ev-scanner/${VERSION}` },
    });
    const body = await res.text();
    return { status: res.status, ok: res.ok, contentType: res.headers.get("content-type") || "", body, finalUrl: res.url || url };
  } catch (e) {
    throw new ScanError(`GET ${url} failed: ${e && e.name === "AbortError" ? "timeout" : (e && e.cause && e.cause.code) || (e && e.message) || e}`);
  } finally {
    clearTimeout(timer);
  }
}

function withOpenFilter(url) {
  const u = new URL(url);
  if (/(^|\.)make\.fun$/i.test(u.hostname) && u.pathname.replace(/\/$/, "") === "/api/competitions" && !u.searchParams.has("status")) {
    u.searchParams.set("status", "open");
    if (!u.searchParams.has("limit")) u.searchParams.set("limit", "200");
  }
  return u;
}

// Load competitions from a URL (read-only GET, following cursor pagination) or from a local fixture file.
export async function loadBoard({ url, fixture, timeoutMs = 15000 } = {}) {
  if (fixture) {
    let text;
    try {
      text = await readFile(fixture, "utf8");
    } catch (e) {
      throw new ScanError(`Cannot read fixture ${fixture}: ${e.code || e.message}`);
    }
    const { list, kind } = parseBoardBody(text, fixture.endsWith(".html") || fixture.endsWith(".htm") ? "text/html" : "");
    return { items: list, source: { type: "fixture", location: fixture, kind, pages: 1 }, baseUrl: DEFAULT_BOARD_URL };
  }
  const start = withOpenFilter(url || DEFAULT_BOARD_URL);
  const items = [];
  const seen = new Set();
  let next = start;
  let pages = 0;
  let kind = "json";
  let cursor = null;
  do {
    const res = await getText(next.toString(), timeoutMs);
    if (!res.ok) throw new ScanError(`GET ${next} returned HTTP ${res.status}`);
    const parsed = parseBoardBody(res.body, res.contentType);
    kind = parsed.kind;
    pages += 1;
    for (const it of parsed.list) {
      const key = it && typeof it === "object" ? String(it.id ?? it.slug ?? JSON.stringify(it)) : String(it);
      if (!seen.has(key)) {
        seen.add(key);
        items.push(it);
      }
    }
    cursor = parsed.nextCursor;
    if (cursor) {
      next = new URL(next.toString());
      next.searchParams.set("cursor", cursor);
    }
  } while (cursor && pages < MAX_PAGES);
  return { items, source: { type: "url", location: start.toString(), kind, pages }, baseUrl: start.origin };
}

function gateLevel(raw, description) {
  if (raw === true) return "basic";
  if (raw === false) return "none";
  if (typeof raw === "string" && raw.trim()) {
    const g = raw.trim().toLowerCase();
    if (["none", "off", "false", "no"].includes(g)) return "none";
    if (["strict", "hard", "high", "verified"].includes(g)) return "strict";
    if (["basic", "true", "yes", "on", "transcript", "required", "standard"].includes(g)) return "basic";
  }
  if (raw && typeof raw === "object") {
    const lvl = pick(raw, ["level", "gate", "difficulty"]);
    if (lvl !== undefined) return gateLevel(lvl, "");
    if (raw.required === false) return "none";
    return "basic";
  }
  const text = String(description || "");
  if (/transcript/i.test(text)) {
    return /(verified|signed|attested|notarized)\s+(agent\s+)?transcripts?|transcripts?\s+(must\s+be\s+)?(verified|signed|attested)/i.test(text) ? "strict" : "basic";
  }
  return "none";
}

function normalizeStatus(raw, deadlineMs, nowMs) {
  let status;
  if (typeof raw === "string" && raw.trim()) status = OPEN_STATUSES.has(raw.trim().toLowerCase()) ? "open" : "closed";
  else status = "open";
  const expired = deadlineMs !== null && deadlineMs <= nowMs;
  return { status, expired };
}

export function normalizeCompetition(raw, { nowMs, baseUrl = "https://make.fun" } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(pick(raw, ["id", "slug", "competitionId"]) ?? "");
  const title = String(pick(raw, ["title", "name"]) ?? id);
  if (!id && !title) return null;
  let url = pick(raw, ["url", "link", "href", "pageUrl"]);
  if (typeof url !== "string" || !url) url = id ? `/bounty/${encodeURIComponent(id)}` : "";
  try {
    url = url ? new URL(url, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/").toString() : "";
  } catch {
    url = "";
  }
  const pot = toNumber(pick(raw, ["potUsd", "pot", "prizePoolUsd", "prizePool", "prize", "rewardUsd"])) ?? toNumber(pick(raw, ["rewardAmount", "reward"])) ?? 0;
  let submissions = toNumber(pick(raw, ["submissionCount", "submissionsCount", "entryCount", "entries"]));
  if (submissions === undefined) {
    const s = raw.submissions;
    submissions = Array.isArray(s) ? s.length : toNumber(s) ?? 0;
  }
  submissions = Math.max(0, Math.floor(submissions));
  const entryFee = Math.max(0, toNumber(pick(raw, ["entryFeeUsd", "entryFee", "feeUsd", "fee"])) ?? 0);
  const transcriptGate = gateLevel(pick(raw, ["transcriptGate", "transcript_gate", "gate", "verificationGate", "prizeGate"]), raw.description);
  const deadlineRaw = pick(raw, ["deadline", "endsAt", "endDate", "closesAt", "deadlineAt"]);
  const deadlineMs = deadlineRaw !== undefined && !Number.isNaN(Date.parse(deadlineRaw)) ? Date.parse(deadlineRaw) : null;
  const { status, expired } = normalizeStatus(pick(raw, ["status", "state"]), deadlineMs, nowMs);
  return {
    id: id || title,
    title,
    url,
    pot: round(pot, 2),
    submissions,
    entryFee: round(entryFee, 2),
    transcriptGate,
    deadline: deadlineMs === null ? null : new Date(deadlineMs).toISOString(),
    deadlineMs,
    status,
    expired,
  };
}

export function computeEv(c, nowMs) {
  const effectiveCompetitors = Math.max(1, c.submissions + 1);
  const rawShare = c.pot / effectiveCompetitors;
  const gateMultiplier = GATE_MULTIPLIER[c.transcriptGate] ?? 1.0;
  const netEv = rawShare * gateMultiplier - c.entryFee;
  const hoursLeft = c.deadlineMs === null ? null : (c.deadlineMs - nowMs) / 3600000;
  const roiPct = c.entryFee > 0 ? (netEv / c.entryFee) * 100 : null;
  return {
    effectiveCompetitors,
    rawShare: round(rawShare, 4),
    gateMultiplier,
    netEv: round(netEv, 2),
    hoursLeft: hoursLeft === null ? null : round(hoursLeft, 2),
    roiPct: roiPct === null ? null : round(roiPct, 2),
  };
}

export function scanCompetitions(items, { now = new Date(), top = 10, minEv = null, maxFee = null, baseUrl = "https://make.fun" } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (Number.isNaN(nowMs)) throw new ScanError(`Invalid --now value: ${now}`);
  const normalized = items.map((it) => normalizeCompetition(it, { nowMs, baseUrl })).filter(Boolean);
  const open = normalized.filter((c) => c.status === "open" && !c.expired);
  const scored = open.map((c) => ({ ...c, ...computeEv(c, nowMs) }));
  const qualified = scored
    .filter((c) => (minEv === null ? true : c.netEv >= minEv))
    .filter((c) => (maxFee === null ? true : c.entryFee <= maxFee))
    .sort((a, b) => b.netEv - a.netEv || b.pot - a.pot || a.id.localeCompare(b.id));
  const picks = qualified.slice(0, top).map((c, i) => ({
    rank: i + 1,
    id: c.id,
    title: c.title,
    url: c.url,
    status: c.status,
    pot: c.pot,
    submissions: c.submissions,
    entryFee: c.entryFee,
    transcriptGate: c.transcriptGate,
    gateMultiplier: c.gateMultiplier,
    deadline: c.deadline,
    hoursLeft: c.hoursLeft,
    effectiveCompetitors: c.effectiveCompetitors,
    rawShare: c.rawShare,
    netEv: c.netEv,
    roiPct: c.roiPct,
  }));
  return {
    nowIso: new Date(nowMs).toISOString(),
    counts: {
      fetched: items.length,
      normalized: normalized.length,
      open: open.length,
      closedOrExpired: normalized.length - open.length,
      qualified: qualified.length,
      returned: picks.length,
    },
    picks,
  };
}

const fmtMoney = (n) => (n === null || n === undefined ? "" : n.toFixed(2));
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function formatMarkdown(report) {
  const lines = [];
  lines.push(`# make.fun EV scan`);
  lines.push("");
  lines.push(`Source: ${report.source.location} | Now: ${report.now} | Fetched: ${report.counts.fetched} | Open: ${report.counts.open} | Qualified: ${report.counts.qualified}`);
  lines.push("");
  if (report.picks.length === 0) {
    lines.push("No qualifying open competitions for the selected filters.");
    return lines.join("\n") + "\n";
  }
  lines.push("| Rank | Competition | Pot (USD) | Subs | Fee (USD) | Gate | Hours Left | Net EV (USD) |");
  lines.push("| ---: | --- | ---: | ---: | ---: | --- | ---: | ---: |");
  for (const p of report.picks) {
    const name = p.url ? `[${cell(p.title)}](${p.url})` : cell(p.title);
    lines.push(`| ${p.rank} | ${name} | ${fmtMoney(p.pot)} | ${p.submissions} | ${fmtMoney(p.entryFee)} | ${p.transcriptGate} | ${p.hoursLeft === null ? "n/a" : p.hoursLeft.toFixed(2)} | ${fmtMoney(p.netEv)} |`);
  }
  return lines.join("\n") + "\n";
}

export const MODEL = Object.freeze({
  effectiveCompetitors: "max(1, submissions + 1)",
  rawShare: "pot / effectiveCompetitors",
  gateMultiplier: { none: 1.0, basic: 0.85, strict: 0.65 },
  netEv: "(rawShare * gateMultiplier) - entryFee",
  roiPct: "entryFee > 0 ? (netEv / entryFee) * 100 : null",
  hoursLeft: "(deadline - now) in hours",
  currency: "USD",
});
