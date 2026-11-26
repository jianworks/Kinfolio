import { validatePlan, rollPlan } from "../public/cash-plan-domain.js";
import { authRoute, currentUser } from "./auth.js";
import { syncFutures, futuresSnapshot } from "./futures.js";
import { familyDataUser, familyAccess, scopeFamilyData } from "./family-data.js";
import {
  portfolioStatements,
  estimates,
  snapshotEvent,
  cashFlowStatements,
} from "./portfolios.js";
import {
  InputError,
  requireThat,
  text,
  money,
  rate,
  date,
  today,
  FX,
  toTwd,
  accountState,
  validateTimeline,
  transferCosts,
  transferPrincipal,
} from "./domain.js";
const uid = () => crypto.randomUUID();
const json = (body, status = 200, headers = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
async function data(db, u) {
  const tables = [
    "holders",
    "cash_plans",
    "accounts",
    "events",
    "loans",
    "loan_balances",
    "goals",
    "revisions",
    "portfolios",
    "holdings",
    "portfolio_snapshots",
    "portfolio_current",
    "futures_current",
  ];
  const results = await db.batch(
    tables.map((t) =>
      db.prepare(`SELECT * FROM ${t} WHERE user_id=?`).bind(u.id),
    ),
  );
  return Object.fromEntries(tables.map((t, i) => [t, results[i].results]));
}
function own(items, id, label) {
  const v = items.find((v) => v.id === id);
  requireThat(v, `${label}不存在或無權存取`);
  return v;
}
function choice(v, allowed, label) {
  requireThat(allowed.includes(v), `${label}無效`);
  return v;
}
async function mutate(db, u, b, statements) {
  requireThat(
    Number.isSafeInteger(b.version) && b.version >= 0,
    "請重新整理資料後再試",
  );
  const guard = db
    .prepare("INSERT INTO mutations(id,user_id,expected_version) VALUES(?,?,?)")
    .bind(uid(), u.id, b.version);
  await db.batch([guard, ...statements]);
}
function eventStatement(db, u, e) {
  return db
    .prepare(
      "INSERT INTO events(user_id,account_id,date,kind,amount,cost_delta,cost_twd_delta,rate,note,transfer_id,portfolio_estimate_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      u.id,
      e.account_id,
      e.date,
      e.kind,
      e.amount,
      e.cost_delta || 0,
      e.cost_twd_delta || 0,
      e.rate,
      e.note || "",
      e.transfer_id || null,
      e.estimateId || null,
    );
}
async function api(request, env, responseHeaders) {
  const url = new URL(request.url),
    path = url.pathname,
    db = env.DB;
  if (!["GET", "POST"].includes(request.method))
    return json({ error: "不支援的操作" }, 405);
  if (request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin)
      return json({ error: "請從本站送出操作" }, 403);
    if (!request.headers.get("Content-Type")?.startsWith("application/json"))
      return json({ error: "需要 JSON 格式" }, 415);
    if (Number(request.headers.get("Content-Length")) > 65536)
      return json({ error: "資料太大" }, 413);
  }
  const actor = await currentUser(request, env, responseHeaders);
  if (!actor) return json({ error: "請先登入" }, 401);
  const u = await familyDataUser(request, env, actor);
  const fullData = await data(db, u);
  const access = familyAccess(request, env, actor, fullData);
  const visibleData = scopeFamilyData(fullData, access);
  if (path === "/api/state" && request.method === "GET")
    return json({ user: actor, access, ...visibleData });
  if (path === "/api/futures-current" && request.method === "GET")
    return json({ futures_current: visibleData.futures_current });
  if (path === "/api/export" && request.method === "GET") {
    const transfers = await db
      .prepare("SELECT * FROM transfers WHERE user_id=?")
      .bind(u.id)
      .all();
    return json({
      schemaVersion: 3,
      exportedAt: new Date().toISOString(),
      user: actor,
      units: {
        money: "hundredths of the account currency",
        fx: "millionths of TWD per currency unit",
        quantity: "millionths of one share",
        price: "millionths of the account currency",
      },
      ...visibleData,
      transfers: transfers.results.filter(t => access.allHolders || visibleData.events.some(e => e.transfer_id === t.id)),
    });
  }
  if (request.method !== "POST") return json({ error: "找不到頁面" }, 404);
  const bodyText = await request.text();
  requireThat(bodyText.length <= 65536, "資料太大");
  let b;
  try {
    b = JSON.parse(bodyText);
  } catch {
    throw new InputError("JSON 格式錯誤");
  }
  requireThat(b && typeof b === "object" && !Array.isArray(b), "資料格式錯誤");
  const d = visibleData,
    stmts = [];
  if (path === "/api/portfolio-estimates")
    return json({ estimates: await estimates(env, u, b, d) });
  if (path === "/api/futures-snapshot") {
    stmts.push(futuresSnapshot(db, u, b, d));
  } else if (path === "/api/cash-plan") {
    const checked = validatePlan(b.plan);
    const plan = checked.start < today().slice(0,7) ? rollPlan(checked,today().slice(0,7)) : checked;
    stmts.push(
      db
        .prepare(
          "INSERT INTO cash_plans(user_id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
        )
        .bind(u.id, JSON.stringify(plan), new Date().toISOString()),
    );
  } else if (path === "/api/portfolio") {
    stmts.push(...portfolioStatements(db, u, b, d));
  } else if (path === "/api/portfolio-snapshot") {
    stmts.push(eventStatement(db, u, await snapshotEvent(db, u, b, d)));
  } else if (path === "/api/holders") {
    if (!access.allHolders) return json({ error: "無權新增持有人" }, 403);
    stmts.push(
      db
        .prepare("INSERT INTO holders(id,user_id,name) VALUES(?,?,?)")
        .bind(uid(), u.id, text(b.name, "持有人姓名")),
    );
  } else if (path === "/api/accounts") {
    const holder = own(d.holders, b.holderId, "持有人"),
      id = uid(),
      day = date(b.date),
      currency = choice(b.currency, ["TWD", "USD", "JPY"], "幣別");
    const principal = money(b.principal, "投入本金"),
      amount = money(b.value, "帳戶價值"),
      fx = rate(b.rate, currency);
    stmts.push(
      db
        .prepare(
          "INSERT INTO accounts(id,user_id,holder_id,name,type,currency,created_date) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          id,
          u.id,
          holder.id,
          text(b.name, "帳戶名稱"),
          choice(b.type, ["股票", "期貨", "美股", "未上市公司"], "帳戶類型"),
          currency,
          day,
        ),
    );
    stmts.push(
      eventStatement(db, u, {
        account_id: id,
        date: day,
        kind: "opening",
        amount,
        cost_delta: principal,
        cost_twd_delta: toTwd(principal, fx),
        rate: fx,
        note: b.note ? text(b.note, "備註", 500) : "",
      }),
    );
  } else if (path === "/api/events") {
    const a = own(d.accounts, b.accountId, "帳戶"),
      kind = choice(b.kind, ["valuation", "deposit", "withdrawal"], "記錄類型"),
      day = date(b.date),
      amount = money(b.amount, "金額", kind !== "valuation"),
      fx = rate(b.rate, a.currency);
    const s = accountState(a, d.events, day);
    let delta = 0,
      twd = 0;
    if (kind === "deposit") {
      delta = amount;
      twd = toTwd(delta, fx);
    }
    if (kind === "withdrawal") {
      const c = transferCosts(s, amount, b.principal);
      delta = -c.local;
      twd = -c.twd;
    }
    const e = {
      id: Number.MAX_SAFE_INTEGER,
      account_id: a.id,
      date: day,
      kind,
      amount: kind === "withdrawal" ? -amount : amount,
      cost_delta: delta,
      cost_twd_delta: twd,
      rate: fx,
      note: b.note ? text(b.note, "備註", 500) : "",
    };
    validateTimeline(a, [...d.events, e]);
    stmts.push(eventStatement(db, u, e));
    if (kind !== "valuation")
      stmts.push(
        ...cashFlowStatements(db, u, d, a.id, e.amount, e.rate, e.date),
      );
  } else if (path === "/api/transfers") {
    const from = own(d.accounts, b.fromId, "轉出帳戶"),
      to = own(d.accounts, b.toId, "轉入帳戶");
    requireThat(from.id !== to.id, "請選擇不同的轉出與轉入帳戶");
    const day = date(b.date),
      amount = money(b.amount, "轉出金額", true),
      received =
        from.currency === to.currency
          ? amount
          : money(b.received, "轉入金額", true);
    const fromRate = rate(b.fromRate, from.currency),
      toRate = rate(b.toRate, to.currency),
      s = accountState(from, d.events, day),
      cost = transferPrincipal(s, amount, received, fromRate),
      id = uid();
    const targetCost = cost.target;
    requireThat(
      (b.principal === undefined ||
        money(b.principal, "轉出本金") === amount) &&
        (b.targetPrincipal === undefined ||
          money(b.targetPrincipal, "轉入本金") === received),
      "移轉本金已改為與實際金額相同，請重新整理後再操作",
    );
    const note = b.note ? text(b.note, "備註", 500) : "";
    const out = {
      id: Number.MAX_SAFE_INTEGER - 1,
      account_id: from.id,
      date: day,
      kind: "transfer_out",
      amount: -amount,
      cost_delta: -cost.local,
      cost_twd_delta: -cost.twd,
      rate: fromRate,
      transfer_id: id,
      note,
    };
    const into = {
      id: Number.MAX_SAFE_INTEGER,
      account_id: to.id,
      date: day,
      kind: "transfer_in",
      amount: received,
      cost_delta: targetCost,
      cost_twd_delta: cost.twd,
      rate: toRate,
      transfer_id: id,
      note,
    };
    validateTimeline(from, [...d.events, out]);
    validateTimeline(to, [...d.events, into]);
    stmts.push(
      db
        .prepare(
          "INSERT INTO transfers(id,user_id,date,request_key) VALUES(?,?,?,?)",
        )
        .bind(id, u.id, day, text(b.requestKey, "操作識別碼")),
      eventStatement(db, u, out),
      eventStatement(db, u, into),
      ...cashFlowStatements(db, u, d, from.id, -amount, fromRate, day),
      ...cashFlowStatements(db, u, d, to.id, received, toRate, day),
    );
  } else if (path === "/api/loans") {
    const h = own(d.holders, b.holderId, "持有人"),
      id = uid(),
      currency = choice(b.currency, ["TWD", "USD", "JPY"], "幣別");
    stmts.push(
      db
        .prepare(
          "INSERT INTO loans(id,user_id,holder_id,name,currency,annual_rate) VALUES(?,?,?,?,?,?)",
        )
        .bind(id, u.id, h.id, text(b.name, "貸款名稱"), currency, 0),
    );
    stmts.push(
      db
        .prepare(
          "INSERT INTO loan_balances(user_id,loan_id,date,balance,rate,note) VALUES(?,?,?,?,?,?)",
        )
        .bind(
          u.id,
          id,
          date(b.date),
          money(b.balance, "剩餘本金"),
          rate(b.rate, currency),
          "",
        ),
    );
  } else if (path === "/api/loan-balances") {
    const l = own(d.loans, b.loanId, "貸款");
    stmts.push(
      db
        .prepare(
          "INSERT INTO loan_balances(user_id,loan_id,date,balance,rate,note) VALUES(?,?,?,?,?,?)",
        )
        .bind(
          u.id,
          l.id,
          date(b.date),
          money(b.balance, "剩餘本金"),
          rate(b.rate, l.currency),
          b.note ? text(b.note, "備註", 500) : "",
        ),
    );
  } else if (path === "/api/goals") {
    own(d.holders, b.holderId, "持有人");
    stmts.push(
      db
        .prepare(
          "INSERT INTO goals(id,user_id,holder_id,name,target,date,basis) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          uid(),
          u.id,
          b.holderId,
          text(b.name, "目標名稱"),
          money(b.target, "目標金額", true),
          date(b.date, true),
          choice(b.basis, ["assets", "net"], "目標基準"),
        ),
    );
  } else if (path === "/api/delete") {
    const table = choice(
      b.table,
      ["goals", "events", "loan_balances"],
      "記錄類型",
    );
    const row = own(d[table], b.id, "記錄");
    if (table === "events") {
      requireThat(
        !d.portfolios.some(
          (p) => p.account_id === row.account_id && p.mode === "holdings",
        ) || row.kind === "valuation",
        "持股模式下請以反向資金異動更正投入／提領，避免現金餘額失準",
      );
      requireThat(
        !["opening", "transfer_in", "transfer_out"].includes(row.kind),
        "開戶與移轉記錄不可單獨刪除",
      );
      validateTimeline(
        own(d.accounts, row.account_id, "帳戶"),
        d.events.filter((e) => e.id !== row.id),
      );
    }
    if (table === "loan_balances")
      requireThat(
        d.loan_balances.filter((r) => r.loan_id === row.loan_id).length > 1,
        "請保留至少一筆貸款餘額",
      );
    stmts.push(
      db
        .prepare(`DELETE FROM ${table} WHERE id=? AND user_id=?`)
        .bind(b.id, u.id),
    );
  } else return json({ error: "找不到操作" }, 404);
  await mutate(db, u, b, stmts);
  return json({ ok: true });
}
export default {
  async fetch(request, env) {
    let response;
    const sessionHeaders = new Headers();
    try {
      const path = new URL(request.url).pathname;
      if (path === "/api/integrations/futures-equity")
        response = await syncFutures(request, env);
      else if (
        path === "/api/config" ||
        path === "/api/auth/logout" ||
        path.startsWith("/auth/")
      )
        response = await authRoute(request, env);
      else
        response = path.startsWith("/api/")
          ? await api(request, env, sessionHeaders)
          : await env.ASSETS.fetch(request);
    } catch (e) {
      if (e.message === "FAMILY_DATA_OWNER_UNAVAILABLE")
        response = json({ error: "家庭共用資料來源尚未就緒，請聯絡管理者確認設定" }, 503);
      else if (String(e.message).includes("events.account_id, events.date, events.futures_sync_id"))
        response = json({ error: "這筆權益數今天已儲存快照" }, 409);
      else if (
        String(e.message).includes("STALE_VERSION") ||
        String(e.message).includes("transfers.user_id, transfers.request_key")
      )
        response = json(
          { error: "資料已更新或此移轉已完成，請重新整理後確認" },
          409,
        );
      else if (e instanceof InputError)
        response = json({ error: e.message }, 400);
      else {
        console.error(e.message);
        response = json(
          { error: "服務暫時無法完成操作，請檢查伺服器設定" },
          500,
        );
      }
    }
    const h = new Headers(response.headers);
    for (const value of sessionHeaders.getSetCookie()) h.append("Set-Cookie", value);
    h.set("X-Content-Type-Options", "nosniff");
    if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "same-origin");
    h.set("X-Frame-Options", "DENY");
    h.set(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https://*.googleusercontent.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
    );
    return new Response(response.body, { status: response.status, headers: h });
  },
};
