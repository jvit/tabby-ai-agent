import assert from "node:assert/strict";
import {
  addUsage,
  emptySessionUsage,
  formatCost,
  formatTokens,
  summarizeUsage,
} from "../src/lib/pricing.ts";

// Empty session baseline.
assert.deepEqual(emptySessionUsage(), {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cachedTokens: 0,
  totalCost: 0,
  hasCost: false,
  currency: "",
});

// Accumulates token counters and a server-reported cost.
const first = addUsage(emptySessionUsage(), {
  promptTokens: 100,
  completionTokens: 50,
  totalTokens: 150,
  cachedTokens: 20,
  cost: 0.00612,
});
assert.equal(first.promptTokens, 100);
assert.equal(first.completionTokens, 50);
assert.equal(first.totalTokens, 150);
assert.equal(first.cachedTokens, 20);
assert.equal(first.hasCost, true);
assert.ok(Math.abs(first.totalCost - 0.00612) < 1e-12);

// Second request without a cost keeps the previous cost, sums tokens.
const second = addUsage(first, {
  promptTokens: 10,
  completionTokens: 5,
  totalTokens: 15,
});
assert.equal(second.totalTokens, 165);
assert.equal(second.hasCost, true);
assert.ok(Math.abs(second.totalCost - 0.00612) < 1e-12);

// No cost anywhere -> hasCost stays false.
const noCost = addUsage(emptySessionUsage(), {
  promptTokens: 5,
  completionTokens: 5,
  totalTokens: 10,
});
assert.equal(noCost.hasCost, false);
assert.equal(summarizeUsage(noCost), "10 tokens");

// Custom currency symbol is carried through.
const custom = addUsage(emptySessionUsage(), {
  promptTokens: 1,
  completionTokens: 1,
  totalTokens: 2,
  cost: 1.5,
  currency: "$",
});
assert.equal(custom.currency, "$");
assert.equal(formatCost(custom.totalCost, custom.currency), "$1.5");

// Token formatting boundaries.
assert.equal(formatTokens(0), "0");
assert.equal(formatTokens(950), "950");
assert.equal(formatTokens(1234), "1.2k");
assert.equal(formatTokens(12345), "12k");
assert.equal(formatTokens(1_500_000), "1.5M");

// Cost formatting: currency before the amount, "cost" after it when unknown.
assert.equal(formatCost(0.00612), "0.00612 cost");
assert.equal(formatCost(0.5), "0.5 cost");
assert.equal(formatCost(1), "1 cost");
assert.equal(formatCost(0), "0 cost");
assert.equal(formatCost(1, "RUB"), "RUB 1");
assert.equal(formatCost(1, "$"), "$1");

// Summary combines tokens and cost only when present.
assert.equal(summarizeUsage(first), `150 tokens · 0.00612 cost`);

console.log("pricing tests passed");
