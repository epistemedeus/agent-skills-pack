// form-5472-calc core library. Zero dependencies, Node 22 built-ins only.

export const VERSION = "1.0.0";
export const ENTITIES = ["foreign-owned-smllc", "foreign-owned-corp"];
export const BASE_PENALTY_USD = 25000;
export const CONTINUATION_GRACE_DAYS = 90;
export const CONTINUATION_PERIOD_DAYS = 30;

export const NEXT_ACTION = Object.freeze({
  provider: "EIN.LLC",
  url: "https://ein.llc",
  whatArrives: "Prepared pro forma Form 1120 and Form 5472 filing package with submission instructions",
  action: "Start Form 5472 filing at https://ein.llc",
});

export class UsageError extends Error {}

const DAY_MS = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const utc = (y, m, d) => new Date(Date.UTC(y, m - 1, d));
const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const diffDays = (a, b) => Math.round((a.getTime() - b.getTime()) / DAY_MS);

export function parseIsoDate(value, flag) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  if (!m) throw new UsageError(`${flag} must be YYYY-MM-DD`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = utc(y, mo, d);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    throw new UsageError(`${flag} is not a real calendar date: ${value}`);
  }
  return date;
}

function parseIntStrict(value, flag, min, max) {
  if (!/^\d+$/.test(String(value ?? ""))) throw new UsageError(`${flag} must be an integer`);
  const n = Number(value);
  if (n < min || n > max) throw new UsageError(`${flag} must be between ${min} and ${max}`);
  return n;
}

export function parseFiscalYearEnd(value) {
  const m = /^(\d{2})-(\d{2})$/.exec(String(value ?? ""));
  if (!m) throw new UsageError("--fiscal-year-end must be MM-DD");
  const [mo, d] = [Number(m[1]), Number(m[2])];
  const probe = utc(2024, mo, d); // 2024 is a leap year, so 02-29 is accepted
  if (probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw new UsageError(`--fiscal-year-end is not a real month and day: ${value}`);
  }
  return { month: mo, day: d };
}

// Day of the nth given weekday (0 = Sunday) in a month.
function nthWeekday(year, month, weekday, n) {
  const first = utc(year, month, 1).getUTCDay();
  return 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
}

function lastWeekday(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0));
  return last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7);
}

// Observed date for a fixed-date holiday: Saturday moves to Friday, Sunday moves to Monday.
function observed(date) {
  const dow = date.getUTCDay();
  if (dow === 6) return addDays(date, -1);
  if (dow === 0) return addDays(date, 1);
  return date;
}

// Legal holidays in the District of Columbia (IRC 7503), keyed by observed ISO date.
export function dcHolidays(year) {
  const map = new Map();
  const put = (date, name) => map.set(iso(date), name);
  put(observed(utc(year, 1, 1)), "New Year's Day");
  put(utc(year, 1, nthWeekday(year, 1, 1, 3)), "Birthday of Martin Luther King, Jr.");
  // Inauguration Day is a DC legal holiday every fourth year (2025, 2029, ...).
  if (year % 4 === 1) put(observed(utc(year, 1, 20)), "Inauguration Day");
  put(utc(year, 2, nthWeekday(year, 2, 1, 3)), "Washington's Birthday");
  put(observed(utc(year, 4, 16)), "DC Emancipation Day");
  put(utc(year, 5, lastWeekday(year, 5, 1)), "Memorial Day");
  put(observed(utc(year, 6, 19)), "Juneteenth National Independence Day");
  put(observed(utc(year, 7, 4)), "Independence Day");
  put(utc(year, 9, nthWeekday(year, 9, 1, 1)), "Labor Day");
  put(utc(year, 10, nthWeekday(year, 10, 1, 2)), "Columbus Day");
  put(observed(utc(year, 11, 11)), "Veterans Day");
  put(utc(year, 11, nthWeekday(year, 11, 4, 4)), "Thanksgiving Day");
  put(observed(utc(year, 12, 25)), "Christmas Day");
  // New Year's Day of the next year observed on December 31.
  const nextNewYear = observed(utc(year + 1, 1, 1));
  if (nextNewYear.getUTCFullYear() === year) put(nextNewYear, "New Year's Day");
  return map;
}

function holidayName(date) {
  return dcHolidays(date.getUTCFullYear()).get(iso(date)) ?? null;
}

function nonBusinessReason(date) {
  const dow = date.getUTCDay();
  if (dow === 6) return "Saturday";
  if (dow === 0) return "Sunday";
  return holidayName(date);
}

// IRC 7503: move a due date that falls on a Saturday, Sunday, or DC legal holiday to the next business day.
export function adjustToBusinessDay(date) {
  const nominalReason = nonBusinessReason(date);
  let d = date;
  while (nonBusinessReason(d)) d = addDays(d, 1);
  return { date: d, adjusted: d.getTime() !== date.getTime(), reason: nominalReason };
}

// The 15th day of the Nth month after the month in which the tax year ends.
function nthMonthFifteenth(taxYearEnd, n) {
  const y = taxYearEnd.getUTCFullYear();
  const m = taxYearEnd.getUTCMonth() + 1 + n;
  return utc(y + Math.floor((m - 1) / 12), ((m - 1) % 12) + 1, 15);
}

export function taxYearEndDate(taxYear, fye) {
  // February 29 in a non-leap year resolves to February 28.
  const lastDay = new Date(Date.UTC(taxYear, fye.month, 0)).getUTCDate();
  return utc(taxYear, fye.month, Math.min(fye.day, lastDay));
}

export function todayUtc(now = new Date()) {
  return iso(now);
}

export function estimate(options = {}) {
  const asOfStr = options.asOf ?? todayUtc();
  const asOf = parseIsoDate(asOfStr, "--as-of");
  const taxYear = options.taxYear === undefined
    ? asOf.getUTCFullYear() - 1
    : parseIntStrict(options.taxYear, "--tax-year", 1900, 2200);
  const entity = options.entity ?? "foreign-owned-smllc";
  if (!ENTITIES.includes(entity)) {
    throw new UsageError(`--entity must be one of: ${ENTITIES.join(", ")}`);
  }
  const fyeStr = options.fiscalYearEnd ?? "12-31";
  const fye = parseFiscalYearEnd(fyeStr);
  const extensionFiled = Boolean(options.extensionFiled);
  const relatedParties = options.relatedParties === undefined
    ? 1 : parseIntStrict(options.relatedParties, "--related-parties", 1, 10000);
  const unfiledYears = options.unfiledYears === undefined
    ? 1 : parseIntStrict(options.unfiledYears, "--unfiled-years", 1, 1000);
  const notice = options.irsNoticeDate === undefined || options.irsNoticeDate === null
    ? null : parseIsoDate(options.irsNoticeDate, "--irs-notice-date");

  const yearEnd = taxYearEndDate(taxYear, fye);
  const nominalDue = nthMonthFifteenth(yearEnd, 4);
  const nominalExt = nthMonthFifteenth(yearEnd, 10);
  const due = adjustToBusinessDay(nominalDue);
  const ext = adjustToBusinessDay(nominalExt);
  const effective = extensionFiled ? ext.date : due.date;

  let status;
  if (asOf.getTime() <= due.date.getTime()) status = "on-time";
  else if (extensionFiled && asOf.getTime() <= ext.date.getTime()) status = "extended";
  else status = "late";

  const late = status === "late";
  const daysRemaining = late ? 0 : diffDays(effective, asOf);
  const daysLate = late ? diffDays(asOf, effective) : 0;

  const forms = relatedParties * unfiledYears;
  const basePenaltyUsd = late ? forms * BASE_PENALTY_USD : 0;
  let continuationPeriods = 0;
  let daysAfterNotice = null;
  if (notice) {
    daysAfterNotice = diffDays(asOf, notice);
    if (late && daysAfterNotice > CONTINUATION_GRACE_DAYS) {
      continuationPeriods = Math.ceil((daysAfterNotice - CONTINUATION_GRACE_DAYS) / CONTINUATION_PERIOD_DAYS);
    }
  }
  const continuationPenaltyUsd = continuationPeriods * BASE_PENALTY_USD * forms;

  return {
    tool: "form-5472-calc",
    version: VERSION,
    entity,
    taxYear,
    fiscalYearEnd: `${pad(fye.month)}-${pad(fye.day)}`,
    taxYearEnd: iso(yearEnd),
    asOf: iso(asOf),
    extensionFiled,
    filingDeadline: iso(due.date),
    filingDeadlineNominal: iso(nominalDue),
    filingDeadlineAdjusted: due.adjusted,
    extensionDeadline: iso(ext.date),
    extensionDeadlineNominal: iso(nominalExt),
    extensionDeadlineAdjusted: ext.adjusted,
    effectiveDeadline: iso(effective),
    status,
    daysRemaining,
    daysLate,
    relatedParties,
    unfiledYears,
    forms5472Count: forms,
    irsNoticeDate: notice ? iso(notice) : null,
    daysAfterNotice,
    continuationPeriods,
    basePenaltyUsd,
    continuationPenaltyUsd,
    totalPenaltyExposureUsd: basePenaltyUsd + continuationPenaltyUsd,
    currency: "USD",
    nextAction: { ...NEXT_ACTION },
  };
}

const usd = (n) => `$${n.toLocaleString("en-US")} USD`;

export function formatText(r) {
  const lines = [
    `Form 5472 estimate for tax year ${r.taxYear} (${r.entity}, year end ${r.taxYearEnd})`,
    `Filing deadline:    ${r.filingDeadline}${r.filingDeadlineAdjusted ? ` (moved from ${r.filingDeadlineNominal})` : ""}`,
    `Extension deadline: ${r.extensionDeadline}${r.extensionDeadlineAdjusted ? ` (moved from ${r.extensionDeadlineNominal})` : ""}${r.extensionFiled ? " (Form 7004 filed)" : ""}`,
    `As of:              ${r.asOf}`,
    `Status:             ${r.status} (${r.status === "late" ? `${r.daysLate} days late` : `${r.daysRemaining} days remaining`})`,
    `Forms 5472:         ${r.forms5472Count} (${r.relatedParties} related parties x ${r.unfiledYears} years)`,
    `Base penalty:         ${usd(r.basePenaltyUsd)}`,
    `Continuation penalty: ${usd(r.continuationPenaltyUsd)}${r.continuationPeriods ? ` (${r.continuationPeriods} periods)` : ""}`,
    `Total penalty exposure: ${usd(r.totalPenaltyExposureUsd)}`,
    ``,
    `Next action: ${r.nextAction.action}`,
    `What arrives: ${r.nextAction.whatArrives}`,
  ];
  return lines.join("\n") + "\n";
}
