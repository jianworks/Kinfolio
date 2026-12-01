// Money uses integer hundredths; FX uses integer millionths of TWD per currency unit.
export const MONEY = 100;
export const FX = 1000000;
export class InputError extends Error {}
export function requireThat(condition, message) {
  if (!condition) throw new InputError(message);
}
export function text(value, label, max = 120) {
  requireThat(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value.trim().length <= max,
    `${label}為必填，最多 ${max} 字`,
  );
  return value.trim();
}
export function money(value, label = "金額", positive = false) {
  requireThat(
    value !== "" &&
      value !== null &&
      value !== undefined &&
      typeof value !== "boolean",
    `${label}格式錯誤`,
  );
  const n = Number(value);
  requireThat(
    Number.isFinite(n) && n >= 0 && (!positive || n > 0) && n <= 1e12,
    `${label}必須${positive ? "大於零" : "為非負數"}且不超過一兆`,
  );
  const result = Math.round(n * MONEY);
  requireThat(Math.abs(n * MONEY - result) < 0.0001, `${label}最多兩位小數`);
  return result;
}
export function rate(value, currency) {
  if (currency === "TWD") return FX;
  const n = Number(value);
  requireThat(
    Number.isFinite(n) && n > 0 && n <= 100000,
    "請輸入有效匯率（1 單位外幣等於多少台幣）",
  );
  const result = Math.round(n * FX);
  requireThat(
    result > 0 && Math.abs(n * FX - result) < 0.0001,
    "匯率最多六位小數",
  );
  return result;
}
export function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
export function date(value, allowFuture = false) {
  requireThat(
    typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      !isNaN(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value,
    "日期格式錯誤",
  );
  requireThat(allowFuture || value <= today(), "記錄日期不能晚於今天");
  return value;
}
export function toTwd(amount, fx) {
  requireThat(
    Number.isSafeInteger(amount) && Number.isSafeInteger(fx),
    "金額超出精確計算範圍",
  );
  const product = BigInt(amount) * BigInt(fx),
    divisor = BigInt(FX);
  const v = Number(
    product >= 0n
      ? (product + divisor / 2n) / divisor
      : -((-product + divisor / 2n) / divisor),
  );
  requireThat(Number.isSafeInteger(v), "金額超出精確計算範圍");
  return v;
}
export function accountState(account, events, asOf = "9999-12-31") {
  let value = 0,
    cost = 0,
    costTwd = 0,
    fx = FX,
    lastDate = null;
  for (const e of [...events]
    .filter((e) => e.account_id === account.id && e.date <= asOf)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
    value =
      e.kind === "valuation" || e.kind === "opening"
        ? e.amount
        : value + e.amount;
    cost += e.cost_delta;
    costTwd += e.cost_twd_delta;
    fx = e.rate;
    lastDate = e.date;
  }
  return {
    ...account,
    value,
    cost,
    costTwd,
    rate: fx,
    lastDate,
    valueTwd: toTwd(value, fx),
  };
}
export function validateTimeline(account, events) {
  let v = 0,
    c = 0,
    t = 0;
  for (const e of [...events]
    .filter((e) => e.account_id === account.id)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
    requireThat(e.date >= account.created_date, "記錄不能早於開戶日期");
    v = ["opening", "valuation"].includes(e.kind) ? e.amount : v + e.amount;
    c += e.cost_delta;
    t += e.cost_twd_delta;
    requireThat(
      [v, c, t].every(Number.isSafeInteger),
      "累計金額超出精確計算範圍",
    );
    requireThat(v >= 0, "此異動會使當日或後續的帳戶價值小於零");
  }
}
export function transferCosts(source, amount, requested) {
  const local =
    requested === undefined
      ? Math.min(amount, Math.max(0, source.cost))
      : money(requested, "提領本金");
  requireThat(amount > 0 && amount <= source.value, "轉出金額超過帳戶價值");
  requireThat(local <= Math.max(0, source.cost), "提領本金超過可提領本金");
  // Preserve historical TWD cost across currencies, independently of current FX.
  const twd =
    local === 0 || source.cost <= 0
      ? 0
      : Number(
          (BigInt(source.costTwd) * BigInt(local) + BigInt(source.cost) / 2n) /
            BigInt(source.cost),
        );
  return { local, twd };
}
export function transferPrincipal(source, amount, received, fromRate) {
  requireThat(
    Number.isSafeInteger(amount) &&
      Number.isSafeInteger(received) &&
      amount > 0 &&
      received > 0,
    "移轉金額必須大於零",
  );
  requireThat(amount <= source.value, "轉出金額超過帳戶價值");
  // Both sides share the same TWD principal adjustment; local principals equal actual cash flows.
  return { local: amount, target: received, twd: toTwd(amount, fromRate) };
}
export function simpleReturn(profit, principal) {
  return principal > 0 ? (profit / principal) * 100 : null;
}
export function previousYearAssets(accounts, events, asOf, holder = "all") {
  const year = Number(asOf.slice(0, 4)) - 1;
  const selected = accounts.filter((a) => holder === "all" || a.holder_id === holder);
  const ids = new Set(selected.map((a) => a.id));
  const lastDate = events
    .filter((e) => ids.has(e.account_id) && e.date >= `${year}-01-01` && e.date <= `${year}-12-31`)
    .map((e) => e.date)
    .sort()
    .at(-1);
  if (!lastDate) return null;
  return {
    date: lastDate,
    value: selected.reduce((sum, a) => sum + accountState(a, events, lastDate).valueTwd, 0),
  };
}
export function annualProfit(accounts, events, asOf, currentValue, holder = "all") {
  const baseline = previousYearAssets(accounts, events, asOf, holder);
  if (!baseline) return null;
  const netPrincipal = accounts
    .filter((a) => holder === "all" || a.holder_id === holder)
    .reduce((sum, a) => sum + accountState(a, events, asOf).costTwd -
      accountState(a, events, baseline.date).costTwd, 0);
  return { ...baseline, netPrincipal, profit: currentValue - baseline.value - netPrincipal };
}

function dayNumber(isoDate) {
  return Date.parse(`${isoDate}T00:00:00Z`) / 86400000;
}

/**
 * Compute annualized internal rate of return (XIRR, as percentage e.g. 12.5 for 12.5%)
 * from dated cashflows where negative = money invested and positive = money withdrawn/terminal value.
 */
export function xirrResult(cashflows, { minDays = 30 } = {}) {
  const byDate = new Map();
  for (const cf of cashflows) {
    if (!cf || !cf.date || !Number.isFinite(cf.amount) || cf.amount === 0) continue;
    byDate.set(cf.date, (byDate.get(cf.date) || 0) + cf.amount);
  }
  const flows = [...byDate.entries()]
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([d, amount]) => ({ day: dayNumber(d), amount }));

  if (flows.length < 2) return { rate: null, status: "no_data", days: 0 };
  const hasNeg = flows.some((f) => f.amount < 0);
  const hasPos = flows.some((f) => f.amount > 0);
  if (!hasNeg || !hasPos) return { rate: null, status: "no_data", days: 0 };

  const d0 = flows[0].day;
  const days = Math.round(flows[flows.length - 1].day - d0);
  if (days < minDays) return { rate: null, status: "insufficient_days", days };

  const terms = flows.map((f) => ({ t: (f.day - d0) / 365, amount: f.amount }));
  const scale = Math.max(1, ...terms.map((x) => Math.abs(x.amount)));
  const npv = (r) => {
    const base = 1 + r;
    if (base <= 0) return Number.NaN;
    let sum = 0;
    for (const { t, amount } of terms) sum += amount / Math.pow(base, t);
    return sum;
  };
  const dnpv = (r) => {
    const base = 1 + r;
    if (base <= 0) return Number.NaN;
    let sum = 0;
    for (const { t, amount } of terms) {
      if (t !== 0) sum += (-t * amount) / Math.pow(base, t + 1);
    }
    return sum;
  };

  for (const guess of [0.1, 0, 0.5, -0.2, -0.5, 1]) {
    let r = guess;
    for (let i = 0; i < 60; i++) {
      const f = npv(r);
      if (!Number.isFinite(f)) break;
      if (Math.abs(f) <= 1e-7 * scale) return { rate: r * 100, status: "ok", days };
      const df = dnpv(r);
      if (!Number.isFinite(df) || Math.abs(df) < 1e-12) break;
      const next = r - f / df;
      if (!Number.isFinite(next) || next <= -0.999999 || next > 1000) break;
      if (Math.abs(next - r) < 1e-9 && Math.abs(npv(next)) <= 1e-5 * scale)
        return { rate: next * 100, status: "ok", days };
      r = next;
    }
  }

  const grid = [-0.99, -0.95, -0.9, -0.8, -0.6, -0.4, -0.2, -0.1, 0, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 25, 100];
  for (let i = 0; i < grid.length - 1; i++) {
    let lo = grid[i], hi = grid[i + 1];
    let flo = npv(lo), fhi = npv(hi);
    if (!Number.isFinite(flo) || !Number.isFinite(fhi)) continue;
    if (Math.abs(flo) <= 1e-6 * scale) return { rate: lo * 100, status: "ok", days };
    if (flo * fhi > 0) continue;
    for (let iter = 0; iter < 80; iter++) {
      const mid = (lo + hi) / 2;
      const fmid = npv(mid);
      if (!Number.isFinite(fmid)) break;
      if (Math.abs(fmid) <= 1e-7 * scale || hi - lo < 1e-9) {
        if (Math.abs(fmid) <= 1e-3 * scale) return { rate: mid * 100, status: "ok", days };
        break;
      }
      if (flo * fmid <= 0) {
        hi = mid;
        fhi = fmid;
      } else {
        lo = mid;
        flo = fmid;
      }
    }
  }

  return { rate: null, status: "unconverged", days };
}

function eventCashflows(accountEvents, asOf, currency = "TWD") {
  const flows = [];
  for (const e of accountEvents) {
    if (e.date > asOf) continue;
    if (e.kind === "valuation") continue;
    // opening, deposit, transfer_in have amount >= 0 (cash into account => negative investor flow);
    // withdrawal, transfer_out have amount < 0 (cash out of account => positive investor flow).
    const amount = currency === "TWD" ? toTwd(e.amount, e.rate) : e.amount;
    if (amount !== 0) flows.push({ date: e.date, amount: -amount });
  }
  return flows;
}

/**
 * Compute XIRR for a single account up to `asOf` using either TWD or the account's native currency.
 */
export function accountXirr(account, events, asOf = "9999-12-31", currentState = null, { currency = "TWD", minDays = 30 } = {}) {
  const accountEvents = [...events]
    .filter((e) => e.account_id === account.id && e.date <= asOf)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  if (!accountEvents.length) return { rate: null, status: "no_data", days: 0 };

  const flows = eventCashflows(accountEvents, asOf, currency);
  const state = currentState ?? accountState(account, events, asOf);
  const terminal = currency === "TWD" ? state.valueTwd : state.value;
  if (terminal > 0) flows.push({ date: asOf, amount: terminal });
  return xirrResult(flows, { minDays });
}

/**
 * Compute TWD XIRR across all accounts for a holder (or specified accounts) up to `asOf`.
 */
export function holderXirr(accounts, events, asOf = "9999-12-31", holder = "all", liveStates = null, { minDays = 30 } = {}) {
  const selected = accounts.filter((a) => holder === "all" || a.holder_id === holder);
  if (!selected.length) return { rate: null, status: "no_data", days: 0 };

  const flows = [];
  let terminal = 0;
  for (const account of selected) {
    const accountEvents = events
      .filter((e) => e.account_id === account.id && e.date <= asOf)
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
    if (!accountEvents.length) continue;
    flows.push(...eventCashflows(accountEvents, asOf, "TWD"));
    const state = liveStates?.get(account.id) ?? accountState(account, events, asOf);
    terminal += state.valueTwd;
  }
  if (terminal > 0) flows.push({ date: asOf, amount: terminal });
  return xirrResult(flows, { minDays });
}
