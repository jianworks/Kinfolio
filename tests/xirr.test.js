import { test } from "node:test";
import assert from "node:assert/strict";
import { xirrResult, accountXirr, holderXirr, FX } from "../public/domain.js";

test("xirrResult solves exact annualized returns and rejects short periods", () => {
  const oneYear = xirrResult([
    { date: "2025-01-01", amount: -100000 },
    { date: "2026-01-01", amount: 110000 },
  ]);
  assert.equal(oneYear.status, "ok");
  assert.ok(Math.abs(oneYear.rate - 10) < 1e-4, `expected ~10%, got ${oneYear.rate}`);

  const loss = xirrResult([
    { date: "2025-01-01", amount: -100000 },
    { date: "2026-01-01", amount: 80000 },
  ]);
  assert.equal(loss.status, "ok");
  assert.ok(Math.abs(loss.rate - -20) < 1e-4, `expected ~-20%, got ${loss.rate}`);

  const shortSpan = xirrResult([
    { date: "2026-01-01", amount: -100000 },
    { date: "2026-01-20", amount: 102000 },
  ]);
  assert.equal(shortSpan.status, "insufficient_days");
  assert.equal(shortSpan.rate, null);
  assert.equal(shortSpan.days, 19);

  assert.equal(xirrResult([{ date: "2026-01-01", amount: -100000 }]).status, "no_data");
});

test("accountXirr ignores valuations, uses actual withdrawal amounts, and supports live state", () => {
  const account = { id: "tw", holder_id: "alice", currency: "TWD" };
  const events = [
    { id: 1, account_id: "tw", date: "2025-01-01", kind: "opening", amount: 100000, rate: FX },
    { id: 2, account_id: "tw", date: "2025-07-01", kind: "valuation", amount: 120000, rate: FX },
    // Profit-only withdrawal (cost_delta would be 0, amount is actual cash out)
    { id: 3, account_id: "tw", date: "2025-07-02", kind: "withdrawal", amount: -10000, rate: FX },
    { id: 4, account_id: "tw", date: "2025-10-01", kind: "deposit", amount: 50000, rate: FX },
  ];
  const saved = accountXirr(account, events, "2026-01-01");
  assert.equal(saved.status, "ok");
  // Terminal saved value = 120000 - 10000 + 50000 = 160000 on net 140000 invested
  assert.ok(saved.rate > 15 && saved.rate < 25, `unexpected saved XIRR: ${saved.rate}`);

  const withLive = accountXirr(account, events, "2026-01-01", { value: 180000, valueTwd: 180000 });
  assert.equal(withLive.status, "ok");
  assert.ok(withLive.rate > saved.rate);
});

test("accountXirr separates native currency return from TWD return with FX changes", () => {
  const account = { id: "us", holder_id: "alice", currency: "USD" };
  const events = [
    { id: 1, account_id: "us", date: "2025-01-01", kind: "opening", amount: 100000, rate: 30 * FX },
    { id: 2, account_id: "us", date: "2026-01-01", kind: "valuation", amount: 110000, rate: 33 * FX },
  ];
  const usd = accountXirr(account, events, "2026-01-01", null, { currency: "USD" });
  const twd = accountXirr(account, events, "2026-01-01", null, { currency: "TWD" });
  assert.ok(Math.abs(usd.rate - 10) < 1e-4, `expected USD 10%, got ${usd.rate}`);
  // 1.1 * (33/30) - 1 = 21%
  assert.ok(Math.abs(twd.rate - 21) < 1e-4, `expected TWD 21%, got ${twd.rate}`);
});

test("holderXirr cancels same-holder transfers while accountXirr includes them", () => {
  const accounts = [
    { id: "a", holder_id: "alice", currency: "TWD" },
    { id: "b", holder_id: "alice", currency: "TWD" },
  ];
  const events = [
    { id: 1, account_id: "a", date: "2025-01-01", kind: "opening", amount: 100000, rate: FX },
    { id: 2, account_id: "a", date: "2025-07-01", kind: "transfer_out", amount: -50000, rate: FX },
    { id: 3, account_id: "b", date: "2025-07-01", kind: "transfer_in", amount: 50000, rate: FX },
    { id: 4, account_id: "a", date: "2026-01-01", kind: "valuation", amount: 55000, rate: FX },
    { id: 5, account_id: "b", date: "2026-01-01", kind: "valuation", amount: 55000, rate: FX },
  ];
  const holder = holderXirr(accounts, events, "2026-01-01", "alice");
  assert.equal(holder.status, "ok");
  assert.ok(Math.abs(holder.rate - 10) < 1e-4, `expected 10%, got ${holder.rate}`);

  const accB = accountXirr(accounts[1], events, "2026-01-01");
  assert.equal(accB.status, "ok");
  assert.ok(accB.rate > 20, `expected >20% annualized on half-year 10% gain, got ${accB.rate}`);
});
