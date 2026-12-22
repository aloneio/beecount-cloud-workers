/**
 * 账本摘要路由模块 - 实现单账本快速统计接口
 *
 * 参考原版 BeeCount-Cloud (Python/FastAPI) 的 /read/summary 端点：
 * - GET /read/summary - 单账本快速统计
 *
 * 功能说明：
 * - 用于 mobile 的首页/概览页
 * - 快速返回 tx_count / income / expense / balance
 * - 比完整 ledger 查询更轻量
 *
 * @module routes/summary
 */

import { Hono } from 'hono';
import { httpError, validationError } from '../lib/http-error';
import { roundCurrencyAmount } from '../lib/money';
import { reportingAmounts, summarizeUnconverted } from '../lib/reporting-currency';


function nowUtc(): string {
  return new Date().toISOString();
}

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
};

type Variables = {
  userId: string;
};

export function buildSummaryRouter(injectedDb?: D1Database) {
  const summaryRouter = new Hono<{ Bindings: Bindings; Variables: Variables }>();

/**
 * GET /read/summary - 单账本快速统计
 *
 * 查询参数：
 * - ledger_id: 账本外部 ID（必填）
 *
 * 响应字段：
 * - tx_count: 交易总数
 * - income_total: 收入总额
 * - expense_total: 支出总额
 * - balance: 余额（income - expense）
 * - first_tx_at: 首笔交易时间
 * - last_tx_at: 最后一笔交易时间
 */
summaryRouter.get('/', async (c) => {
  const userId = c.get('userId');
  const db = injectedDb ?? c.env.DB;
  const ledgerExternalId = c.req.query('ledger_id');

  if (!ledgerExternalId) {
    // 对齐原版 Query(..., min_length=1)：缺失 ledger_id 是 422 验证 envelope
    return validationError(c, [{
      type: 'missing',
      loc: ['query', 'ledger_id'],
      msg: 'Field required',
      input: null,
    }]);
  }

  let ledger = await db
    .prepare('SELECT id, external_id, currency FROM ledgers WHERE user_id = ? AND external_id = ?')
    .bind(userId, ledgerExternalId)
    .first<{ id: string; external_id: string; currency: string | null }>();

  if (!ledger) {
    // 支持共享账本成员(对齐上游 _require_ledger)
    ledger = await db
      .prepare('SELECT l.id, l.external_id, l.currency FROM ledgers l JOIN ledger_members lm ON l.id = lm.ledger_id WHERE lm.user_id = ? AND l.external_id = ?')
      .bind(userId, ledgerExternalId)
      .first<{ id: string; external_id: string; currency: string | null }>();
  }

  if (!ledger) {
    return httpError(c, 404, 'Ledger not found');
  }

  // 缺失外币快照时，仅按可追溯汇率做只读折算；无汇率时不以 1:1 计入本位币。
  const rows = await db
    .prepare(
      `SELECT tx_type, amount, native_amount, currency_code, happened_at, exclude_from_stats
       FROM read_tx_projection WHERE ledger_id = ?`
    )
    .bind(ledger.id)
    .all<{
      tx_type: string;
      amount: number;
      native_amount: number | null;
      currency_code: string | null;
      happened_at: string;
      exclude_from_stats: number | boolean | null;
    }>();
  const baseCurrency = (ledger.currency || 'CNY').toUpperCase();
  const reportingRows = rows.results
    .filter((row) => row.tx_type === 'income' || row.tx_type === 'expense')
    .map((row) => ({ ...row, ledger_currency: baseCurrency }));
  const { amounts, missing } = await reportingAmounts(db, userId, reportingRows, baseCurrency);
  const unconverted = summarizeUnconverted(reportingRows, amounts, baseCurrency);
  let incomeTotal = 0;
  let expenseTotal = 0;
  let balanceAll = 0;
  for (const [index, row] of reportingRows.entries()) {
    const amount = amounts[index];
    if (amount == null) continue;
    if (row.tx_type === 'income') {
      balanceAll += amount;
      if (!row.exclude_from_stats) incomeTotal += amount;
    }
    if (row.tx_type === 'expense') {
      balanceAll -= amount;
      if (!row.exclude_from_stats) expenseTotal += amount;
    }
  }

  return c.json({
    ledger_id: ledger.external_id,
    transaction_count: rows.results.length,
    income_total: roundCurrencyAmount(incomeTotal, ledger.currency),
    expense_total: roundCurrencyAmount(expenseTotal, ledger.currency),
    balance: roundCurrencyAmount(balanceAll, ledger.currency),
    latest_happened_at: rows.results.map((row) => row.happened_at).sort().at(-1) ?? null,
    currency: baseCurrency,
    missing_currencies: [...new Set([...missing, ...unconverted.map((row) => row.currency)])].sort(),
    unconverted,
  });
});

  return summaryRouter;
}

export default buildSummaryRouter();
