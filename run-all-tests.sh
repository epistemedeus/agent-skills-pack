#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SKILLS=(
  "mcp-store-gate"
  "oauth-prm-debugger"
  "http200-semantic-guard"
  "x402-mpp-preflight"
  "form-5472-calc"
  "mcp-badge-checker"
  "openapi-breaking-diff"
  "receipt-oracle-verify"
  "stripe-webhook-audit"
  "agent-metrics-reader"
)

PASSED_SKILLS=0
FAILED_SKILLS=0
TOTAL_TESTS=0
TOTAL_PASS=0
TOTAL_FAIL=0

echo "Plan 40 Agent Skills Pack: running ${#SKILLS[@]} standalone zero-dependency skill suites"
echo ""

for skill in "${SKILLS[@]}"; do
  dir="$ROOT_DIR/$skill"
  if [ ! -d "$dir" ]; then
    echo "[FAIL] $skill: directory missing"
    FAILED_SKILLS=$((FAILED_SKILLS + 1))
    continue
  fi

  for req in SKILL.md cli.mjs package.json clawhub.yaml README.md; do
    if [ ! -f "$dir/$req" ]; then
      echo "[FAIL] $skill: missing $req"
      FAILED_SKILLS=$((FAILED_SKILLS + 1))
      continue 2
    fi
  done

  if [ ! -x "$dir/cli.mjs" ]; then
    echo "[FAIL] $skill: cli.mjs is not executable"
    FAILED_SKILLS=$((FAILED_SKILLS + 1))
    continue
  fi

  if [ -d "$dir/node_modules" ]; then
    echo "[FAIL] $skill: unexpected node_modules directory"
    FAILED_SKILLS=$((FAILED_SKILLS + 1))
    continue
  fi

  output="$(cd "$dir" && npm test 2>&1)" || {
    echo "[FAIL] $skill: npm test failed"
    echo "$output"
    FAILED_SKILLS=$((FAILED_SKILLS + 1))
    continue
  }

  t_count="$(printf '%s\n' "$output" | awk '/^# tests / {print $3}' | tail -n 1)"
  p_count="$(printf '%s\n' "$output" | awk '/^# pass / {print $3}' | tail -n 1)"
  f_count="$(printf '%s\n' "$output" | awk '/^# fail / {print $3}' | tail -n 1)"
  t_count="${t_count:-0}"
  p_count="${p_count:-0}"
  f_count="${f_count:-0}"

  TOTAL_TESTS=$((TOTAL_TESTS + t_count))
  TOTAL_PASS=$((TOTAL_PASS + p_count))
  TOTAL_FAIL=$((TOTAL_FAIL + f_count))

  if [ "$f_count" -eq 0 ] && [ "$p_count" -gt 0 ]; then
    echo "[PASS] $skill ($p_count/$t_count tests)"
    PASSED_SKILLS=$((PASSED_SKILLS + 1))
  else
    echo "[FAIL] $skill ($p_count/$t_count tests, $f_count failed)"
    FAILED_SKILLS=$((FAILED_SKILLS + 1))
  fi
done

echo ""
node -e '
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
let dashHits = 0;
let depHits = 0;
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules") { depHits++; continue; }
      walk(p);
    } else {
      const txt = fs.readFileSync(p, "utf8");
      if (/[\u2013\u2014]/.test(txt)) {
        console.error("DASH_HIT:", p);
        dashHits++;
      }
      if (ent.name === "package.json") {
        const pkg = JSON.parse(txt);
        const deps = Object.keys(pkg.dependencies || {});
        const devDeps = Object.keys(pkg.devDependencies || {});
        if (deps.length || devDeps.length) {
          console.error("DEP_HIT:", p, deps, devDeps);
          depHits++;
        }
      }
    }
  }
}
walk(root);
console.log(`Static checks: em/en dash hits=${dashHits}, external dependency hits=${depHits}`);
if (dashHits > 0 || depHits > 0) process.exit(1);
' "$ROOT_DIR"

echo "Summary: ${PASSED_SKILLS}/${#SKILLS[@]} skills passed (${TOTAL_PASS}/${TOTAL_TESTS} tests passed, ${TOTAL_FAIL} failed)"
if [ "$FAILED_SKILLS" -ne 0 ] || [ "$TOTAL_FAIL" -ne 0 ]; then
  exit 1
fi
