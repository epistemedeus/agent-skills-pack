import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { estimate, dcHolidays, adjustToBusinessDay } from "../lib.mjs";

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

function addDaysIso(isoDate, n) {
  const d = new Date(isoDate + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

test("(1) calendar-year 2025 SMLLC before April 15, 2026 is on-time with 0 USD penalty", () => {
  const r = estimate({ taxYear: "2025", entity: "foreign-owned-smllc", asOf: "2026-03-01" });
  assert.equal(r.filingDeadline, "2026-04-15");
  assert.equal(r.extensionDeadline, "2026-10-15");
  assert.equal(r.status, "on-time");
  assert.equal(r.daysRemaining, 45);
  assert.equal(r.daysLate, 0);
  assert.equal(r.basePenaltyUsd, 0);
  assert.equal(r.continuationPenaltyUsd, 0);
  assert.equal(r.totalPenaltyExposureUsd, 0);
  assert.equal(r.currency, "USD");
});

test("(1b) due date itself is still on-time", () => {
  const r = estimate({ taxYear: "2025", asOf: "2026-04-15" });
  assert.equal(r.status, "on-time");
  assert.equal(r.daysRemaining, 0);
});

test("(2) calendar-year 2025 SMLLC after April 15, 2026 without extension is late with 25000 USD base penalty", () => {
  const r = estimate({ taxYear: "2025", entity: "foreign-owned-smllc", asOf: "2026-05-01" });
  assert.equal(r.status, "late");
  assert.equal(r.daysLate, 16);
  assert.equal(r.basePenaltyUsd, 25000);
  assert.equal(r.totalPenaltyExposureUsd, 25000);
  assert.equal(r.currency, "USD");
});

test("(3) extension filed, as of June 1, 2026: extended, due October 15, 2026, 0 USD penalty", () => {
  const r = estimate({ taxYear: "2025", asOf: "2026-06-01", extensionFiled: true });
  assert.equal(r.status, "extended");
  assert.equal(r.effectiveDeadline, "2026-10-15");
  assert.equal(r.daysRemaining, 136);
  assert.equal(r.totalPenaltyExposureUsd, 0);
});

test("(3b) extension filed but past October 15, 2026 is late", () => {
  const r = estimate({ taxYear: "2025", asOf: "2026-10-16", extensionFiled: true });
  assert.equal(r.status, "late");
  assert.equal(r.daysLate, 1);
  assert.equal(r.totalPenaltyExposureUsd, 25000);
});

test("(4) late with IRS notice 125 days prior: 25000 base + 2 continuation periods = 75000 USD", () => {
  const asOf = "2026-12-01";
  const r = estimate({ taxYear: "2025", asOf, irsNoticeDate: addDaysIso(asOf, -125) });
  assert.equal(r.status, "late");
  assert.equal(r.daysAfterNotice, 125);
  assert.equal(r.continuationPeriods, 2);
  assert.equal(r.basePenaltyUsd, 25000);
  assert.equal(r.continuationPenaltyUsd, 50000);
  assert.equal(r.totalPenaltyExposureUsd, 75000);
});

test("(4b) continuation window boundaries: 90 days none, 91 days one period, 120 days one, 121 days two", () => {
  const asOf = "2026-12-01";
  const periods = (n) => estimate({ taxYear: "2025", asOf, irsNoticeDate: addDaysIso(asOf, -n) }).continuationPeriods;
  assert.equal(periods(90), 0);
  assert.equal(periods(91), 1);
  assert.equal(periods(120), 1);
  assert.equal(periods(121), 2);
});

test("(4c) notice on a filing that is not late adds no penalty", () => {
  const r = estimate({ taxYear: "2025", asOf: "2026-03-01", irsNoticeDate: "2025-01-01" });
  assert.equal(r.totalPenaltyExposureUsd, 0);
});

test("(5) related parties and unfiled years scale the penalty", () => {
  const late = estimate({ taxYear: "2025", asOf: "2026-05-01", relatedParties: "2", unfiledYears: "2" });
  assert.equal(late.forms5472Count, 4);
  assert.equal(late.basePenaltyUsd, 100000);
  assert.equal(late.totalPenaltyExposureUsd, 100000);

  const asOf = "2026-12-01";
  const noticed = estimate({
    taxYear: "2025", asOf, irsNoticeDate: addDaysIso(asOf, -125), relatedParties: "2", unfiledYears: "2",
  });
  assert.equal(noticed.basePenaltyUsd, 100000);
  assert.equal(noticed.continuationPenaltyUsd, 200000);
  assert.equal(noticed.totalPenaltyExposureUsd, 300000);
});

test("(6) fiscal year end 06-30 is due October 15", () => {
  const r = estimate({ taxYear: "2025", fiscalYearEnd: "06-30", asOf: "2025-09-01" });
  assert.equal(r.taxYearEnd, "2025-06-30");
  assert.equal(r.filingDeadline, "2025-10-15");
  assert.equal(r.extensionDeadline, "2026-04-15");
  assert.equal(r.status, "on-time");
});

test("(6b) fiscal year end 05-31: extension March 15, 2026 is a Sunday, moved to March 16", () => {
  const r = estimate({ taxYear: "2025", fiscalYearEnd: "05-31", asOf: "2025-09-01" });
  assert.equal(r.filingDeadline, "2025-09-15");
  assert.equal(r.extensionDeadlineNominal, "2026-03-15");
  assert.equal(r.extensionDeadline, "2026-03-16");
  assert.equal(r.extensionDeadlineAdjusted, true);
});

test("(6c) tax year 2026: April 15, 2027 is a Thursday, unchanged", () => {
  const r = estimate({ taxYear: "2026", asOf: "2027-01-10" });
  assert.equal(new Date("2027-04-15T00:00:00Z").getUTCDay(), 4);
  assert.equal(r.filingDeadline, "2027-04-15");
  assert.equal(r.filingDeadlineAdjusted, false);
});

test("(6d) tax year 2027: April 15, 2028 is a Saturday, moved past Sunday and Emancipation Day to April 18", () => {
  const r = estimate({ taxYear: "2027", asOf: "2028-01-10" });
  assert.equal(new Date("2028-04-15T00:00:00Z").getUTCDay(), 6);
  assert.equal(dcHolidays(2028).get("2028-04-17"), "DC Emancipation Day");
  assert.equal(r.filingDeadlineNominal, "2028-04-15");
  assert.equal(r.filingDeadline, "2028-04-18");
  assert.equal(r.status, "on-time");
});

test("(6e) Emancipation Day on Saturday moves to Friday April 15", () => {
  // 2022-04-16 was a Saturday, so April 15, 2022 was the observed holiday; deadline moved to Monday April 18.
  const r = estimate({ taxYear: "2021", asOf: "2022-01-10" });
  assert.equal(dcHolidays(2022).get("2022-04-15"), "DC Emancipation Day");
  assert.equal(r.filingDeadline, "2022-04-18");
});

test("(6f) Columbus Day is a DC holiday and pushes a due date forward", () => {
  const hol = dcHolidays(2026);
  assert.equal(hol.get("2026-10-12"), "Columbus Day");
  const adj = adjustToBusinessDay(new Date("2026-10-12T00:00:00Z"));
  assert.equal(adj.date.toISOString().slice(0, 10), "2026-10-13");
  assert.equal(adj.reason, "Columbus Day");
});

test("(6g) foreign-owned-corp is accepted and invalid entity is rejected", () => {
  assert.equal(estimate({ taxYear: "2025", entity: "foreign-owned-corp", asOf: "2026-03-01" }).entity, "foreign-owned-corp");
  assert.throws(() => estimate({ entity: "partnership" }), /--entity/);
});

test("(7) CLI --json prints the schema and exits 0", () => {
  const p = run("estimate", "--tax-year", "2025", "--as-of", "2026-05-01", "--json");
  assert.equal(p.status, 0, p.stderr);
  const r = JSON.parse(p.stdout);
  assert.equal(r.status, "late");
  assert.equal(r.totalPenaltyExposureUsd, 25000);
  assert.equal(r.currency, "USD");
  assert.deepEqual(r.nextAction, {
    provider: "EIN.LLC",
    url: "https://ein.llc",
    whatArrives: "Prepared pro forma Form 1120 and Form 5472 filing package with submission instructions",
    action: "Start Form 5472 filing at https://ein.llc",
  });
});

test("(7b) CLI without subcommand and text output", () => {
  const p = run("--tax-year", "2025", "--as-of", "2026-06-01", "--extension-filed");
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /Status:\s+extended/);
  assert.match(p.stdout, /https:\/\/ein\.llc/);
});

test("(7c) CLI --help and --version exit 0", () => {
  const h = run("--help");
  assert.equal(h.status, 0);
  assert.match(h.stdout, /--irs-notice-date/);
  const v = run("--version");
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), "1.0.0");
});

test("(7d) invalid args exit 2", () => {
  for (const args of [
    ["--tax-year", "20x5"],
    ["--as-of", "2026-02-30"],
    ["--entity", "partnership"],
    ["--fiscal-year-end", "13-01"],
    ["--related-parties", "0"],
    ["--unfiled-years", "-1"],
    ["--irs-notice-date", "yesterday"],
    ["--bogus"],
    ["frobnicate"],
  ]) {
    const p = run(...args);
    assert.equal(p.status, 2, `expected exit 2 for ${args.join(" ")}: ${p.stdout}${p.stderr}`);
    assert.equal(p.stdout, "");
  }
});

test("(7e) CLI subprocess reproduces the notice scenario", () => {
  const p = run("estimate", "--tax-year", "2025", "--as-of", "2026-12-01", "--irs-notice-date", "2026-07-29", "--json");
  assert.equal(p.status, 0, p.stderr);
  const r = JSON.parse(p.stdout);
  assert.equal(r.daysAfterNotice, 125);
  assert.equal(r.totalPenaltyExposureUsd, 75000);
});
