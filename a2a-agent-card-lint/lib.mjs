// a2a-agent-card-lint library. Zero dependencies, Node 22 built-ins only.
// Validates A2A v0.3 Agent Cards (/.well-known/agent-card.json or a local file).

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const TOOL = "a2a-agent-card-lint";
export const VERSION = "1.0.0";
export const WELL_KNOWN_PATH = "/.well-known/agent-card.json";
export const QA_HEADER = "x-pilot-qa";

export const RULES = [
  ["A2A-PROTO", "protocolVersion is present and is A2A 0.3.x."],
  ["A2A-REQ", "Required fields present: name, description, url, version, capabilities, defaultInputModes, defaultOutputModes, skills."],
  ["A2A-HTTPS", "url, provider.url, documentationUrl, iconUrl, and additionalInterfaces[].url use https:// on non-local hosts."],
  ["A2A-CAP", "capabilities is an object; streaming, pushNotifications, stateTransitionHistory are booleans when present."],
  ["A2A-MODES", "defaultInputModes and defaultOutputModes are non-empty arrays of MIME type strings."],
  ["A2A-SKILLS", "skills is a non-empty array; each skill has a unique non-empty id, name, description, and a non-empty tags array."],
  ["A2A-HYGIENE", "No em dash or en dash in name, description, or any skill name, description, or examples."],
];

export class UsageError extends Error {}
export class RuntimeError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v.trim().length > 0;
const DASH_RE = /[\u2013\u2014]/;
const MIME_RE = /^[A-Za-z0-9!#$&^_.+*-]+\/[A-Za-z0-9!#$&^_.+*-]+(?:\s*;.*)?$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

// Resolve a user target into { kind: "file" | "url", target }.
export async function resolveTarget(input) {
  if (!isStr(input)) throw new UsageError("missing target: pass a file path, URL, or origin");
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new UsageError("invalid URL: " + s); }
    const hasWellKnown = u.pathname.replace(/\/+$/, "").endsWith(WELL_KNOWN_PATH);
    if (hasWellKnown || u.pathname.toLowerCase().endsWith(".json")) return { kind: "url", target: u.href };
    return { kind: "url", target: u.origin + WELL_KNOWN_PATH };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^file:\/\//i.test(s)) throw new UsageError("target must be a file path or an http(s) URL: " + s);
  const p = s.replace(/^file:\/\//i, "");
  let st;
  try { st = await stat(p); } catch { throw new RuntimeError("cannot read file: " + p); }
  if (st.isDirectory()) {
    for (const cand of [join(p, "agent-card.json"), join(p, ".well-known", "agent-card.json")]) {
      try { if ((await stat(cand)).isFile()) return { kind: "file", target: cand }; } catch {}
    }
    throw new RuntimeError("directory has no agent-card.json: " + p);
  }
  return { kind: "file", target: p };
}

export async function loadCard(input, { timeoutMs = 15000, fetchImpl = fetch } = {}) {
  const r = await resolveTarget(input);
  let text;
  if (r.kind === "file") {
    try { text = await readFile(r.target, "utf8"); } catch (e) { throw new RuntimeError("cannot read file: " + r.target + " (" + e.code + ")"); }
  } else {
    let res;
    try {
      res = await fetchImpl(r.target, {
        headers: { accept: "application/json", [QA_HEADER]: "1", "user-agent": TOOL + "/" + VERSION },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const why = e && e.name === "TimeoutError" ? "timeout after " + timeoutMs + " ms" : (e && e.cause && e.cause.code) || (e && e.message) || "fetch failed";
      throw new RuntimeError("fetch failed for " + r.target + ": " + why);
    }
    if (!res.ok) throw new RuntimeError("HTTP " + res.status + " from " + r.target);
    text = await res.text();
    r.finalUrl = res.url || r.target;
  }
  let card;
  try { card = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw new RuntimeError("invalid JSON in " + r.target); }
  return { ...r, card };
}

function checkUrl(value, path, errors) {
  if (!isStr(value)) { errors.push(path + " must be a non-empty URL string"); return; }
  let u;
  try { u = new URL(value); } catch { errors.push(path + " is not an absolute URL: " + value); return; }
  const host = u.hostname.toLowerCase();
  const local = LOCAL_HOSTS.has(host) || host.endsWith(".localhost");
  if (u.protocol === "https:") return;
  if (u.protocol === "http:" && local) return;
  errors.push(path + " must use https:// (http:// is accepted only on localhost): " + value);
}

export function lintCard(card) {
  const out = Object.fromEntries(RULES.map(([id]) => [id, []]));
  if (!isObj(card)) {
    out["A2A-REQ"].push("agent card must be a JSON object");
    return finish(out);
  }

  // A2A-PROTO
  const pv = card.protocolVersion;
  if (pv === undefined) out["A2A-PROTO"].push("protocolVersion is missing; set it to \"0.3.0\"");
  else if (typeof pv !== "string") out["A2A-PROTO"].push("protocolVersion must be a string, got " + typeof pv);
  else if (!/^0\.3(\.\d+)?$/.test(pv.trim())) out["A2A-PROTO"].push("protocolVersion is \"" + pv + "\"; expected A2A 0.3.x such as \"0.3.0\"");

  // A2A-REQ
  for (const f of ["name", "description", "url", "version"]) {
    if (card[f] === undefined) out["A2A-REQ"].push(f + " is missing");
    else if (!isStr(card[f])) out["A2A-REQ"].push(f + " must be a non-empty string");
  }
  for (const f of ["capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) {
    if (card[f] === undefined || card[f] === null) out["A2A-REQ"].push(f + " is missing");
  }

  // A2A-HTTPS
  if (card.url !== undefined && isStr(card.url)) checkUrl(card.url, "url", out["A2A-HTTPS"]);
  for (const f of ["documentationUrl", "iconUrl"]) if (card[f] !== undefined) checkUrl(card[f], f, out["A2A-HTTPS"]);
  if (card.provider !== undefined) {
    if (!isObj(card.provider)) out["A2A-HTTPS"].push("provider must be an object with organization and url");
    else if (card.provider.url !== undefined) checkUrl(card.provider.url, "provider.url", out["A2A-HTTPS"]);
  }
  if (card.additionalInterfaces !== undefined) {
    if (!Array.isArray(card.additionalInterfaces)) out["A2A-HTTPS"].push("additionalInterfaces must be an array");
    else card.additionalInterfaces.forEach((it, i) => {
      if (!isObj(it)) out["A2A-HTTPS"].push("additionalInterfaces[" + i + "] must be an object");
      else checkUrl(it.url, "additionalInterfaces[" + i + "].url", out["A2A-HTTPS"]);
    });
  }

  // A2A-CAP
  if (card.capabilities !== undefined && card.capabilities !== null) {
    if (!isObj(card.capabilities)) out["A2A-CAP"].push("capabilities must be an object");
    else for (const f of ["streaming", "pushNotifications", "stateTransitionHistory"]) {
      const v = card.capabilities[f];
      if (v !== undefined && typeof v !== "boolean") out["A2A-CAP"].push("capabilities." + f + " must be a boolean, got " + JSON.stringify(v));
    }
  }

  // A2A-MODES
  for (const f of ["defaultInputModes", "defaultOutputModes"]) {
    const v = card[f];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v)) { out["A2A-MODES"].push(f + " must be an array of MIME type strings"); continue; }
    if (v.length === 0) { out["A2A-MODES"].push(f + " must not be empty"); continue; }
    v.forEach((m, i) => {
      if (!isStr(m) || !MIME_RE.test(m.trim())) out["A2A-MODES"].push(f + "[" + i + "] is not a valid MIME type: " + JSON.stringify(m));
    });
  }
  if (Array.isArray(card.skills)) card.skills.forEach((s, i) => {
    if (!isObj(s)) return;
    for (const f of ["inputModes", "outputModes"]) if (s[f] !== undefined) {
      if (!Array.isArray(s[f])) out["A2A-MODES"].push("skills[" + i + "]." + f + " must be an array of MIME type strings");
      else s[f].forEach((m, j) => { if (!isStr(m) || !MIME_RE.test(m.trim())) out["A2A-MODES"].push("skills[" + i + "]." + f + "[" + j + "] is not a valid MIME type: " + JSON.stringify(m)); });
    }
  });

  // A2A-SKILLS
  const sk = card.skills;
  if (sk !== undefined && sk !== null) {
    if (!Array.isArray(sk)) out["A2A-SKILLS"].push("skills must be an array");
    else if (sk.length === 0) out["A2A-SKILLS"].push("skills must list at least one skill");
    else {
      const seen = new Map();
      sk.forEach((s, i) => {
        const at = "skills[" + i + "]";
        if (!isObj(s)) { out["A2A-SKILLS"].push(at + " must be an object"); return; }
        for (const f of ["id", "name", "description"]) if (!isStr(s[f])) out["A2A-SKILLS"].push(at + "." + f + " must be a non-empty string");
        if (!Array.isArray(s.tags)) out["A2A-SKILLS"].push(at + ".tags must be an array of strings");
        else if (s.tags.length === 0) out["A2A-SKILLS"].push(at + ".tags must not be empty");
        else s.tags.forEach((t, j) => { if (!isStr(t)) out["A2A-SKILLS"].push(at + ".tags[" + j + "] must be a non-empty string"); });
        if (isStr(s.id)) {
          if (seen.has(s.id)) out["A2A-SKILLS"].push(at + ".id \"" + s.id + "\" duplicates skills[" + seen.get(s.id) + "].id");
          else seen.set(s.id, i);
        }
      });
    }
  }

  // A2A-HYGIENE
  const hyg = (v, path) => {
    if (typeof v === "string" && DASH_RE.test(v)) {
      const kinds = [];
      if (v.includes("\u2014")) kinds.push("em dash");
      if (v.includes("\u2013")) kinds.push("en dash");
      out["A2A-HYGIENE"].push(path + " contains an " + kinds.join(" and an ") + "; replace it with a comma, colon, or hyphen");
    }
  };
  hyg(card.name, "name");
  hyg(card.description, "description");
  if (Array.isArray(sk)) sk.forEach((s, i) => {
    if (!isObj(s)) return;
    hyg(s.name, "skills[" + i + "].name");
    hyg(s.description, "skills[" + i + "].description");
    if (typeof s.examples === "string") hyg(s.examples, "skills[" + i + "].examples");
    else if (Array.isArray(s.examples)) s.examples.forEach((e, j) => hyg(e, "skills[" + i + "].examples[" + j + "]"));
  });

  return finish(out);
}

function finish(out) {
  return RULES.map(([id, description]) => ({ id, description, status: out[id].length ? "fail" : "pass", details: out[id] }));
}

export function buildReport(loaded, rules) {
  const failed = rules.filter((r) => r.status === "fail").map((r) => r.id);
  const card = isObj(loaded.card) ? loaded.card : {};
  return {
    tool: TOOL,
    version: VERSION,
    source: { input: loaded.input, kind: loaded.kind, resolved: loaded.target, ...(loaded.finalUrl && loaded.finalUrl !== loaded.target ? { finalUrl: loaded.finalUrl } : {}) },
    card: {
      name: typeof card.name === "string" ? card.name : null,
      protocolVersion: card.protocolVersion ?? null,
      version: typeof card.version === "string" ? card.version : null,
      url: typeof card.url === "string" ? card.url : null,
      skillCount: Array.isArray(card.skills) ? card.skills.length : 0,
    },
    verdict: failed.length ? "FAIL" : "PASS",
    exitCode: failed.length ? 1 : 0,
    summary: { rulesPassed: rules.length - failed.length, rulesFailed: failed.length, findings: rules.reduce((n, r) => n + r.details.length, 0) },
    failedRules: failed,
    rules,
  };
}

export function formatText(rep) {
  const lines = [];
  lines.push(rep.verdict + " " + TOOL + " " + rep.version);
  lines.push("source: " + rep.source.resolved + (rep.source.kind === "url" ? " (http)" : " (file)"));
  if (rep.card.name) lines.push("agent: " + rep.card.name + "  protocolVersion: " + rep.card.protocolVersion + "  skills: " + rep.card.skillCount);
  for (const r of rep.rules) {
    lines.push("  " + (r.status === "pass" ? "PASS" : "FAIL") + "  " + r.id);
    for (const d of r.details) lines.push("        - " + d);
  }
  lines.push(rep.summary.rulesPassed + "/" + rep.rules.length + " rules passed, " + rep.summary.findings + " findings");
  return lines.join("\n") + "\n";
}
