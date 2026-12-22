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
import { reportingAmounts, summarizeUnconverted } from '../lib/reporting-currency';

type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
};

type Variables = {
  userId: string;
};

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
  const db = c.env.DB;
  const ledgerExternalId = c.req.query('ledger_id');

  if (!ledgerExternalId) {
    return c.json({ error: 'ledger_id is required' }, 400);
  }

  const ledger = await db
    .prepare('SELECT id, external_id, currency FROM ledgers WHERE user_id = ? AND external_id = ?')
    .bind(userId, ledgerExternalId)
    .first<{ id: string; external_id: string; currency: string | null }>();

  if (!ledger) {
    return c.json({ error: 'Ledger not found' }, 404);
  }

  const rows = await db
    .prepare(
      `SELECT
         tx_type, amount, native_amount, currency_code, happened_at
       FROM read_tx_projection
       WHERE ledger_id = ?
       AND (exclude_from_stats IS NULL OR exclude_from_stats = 0 OR exclude_from_stats = false)`
    )
    .bind(ledger.id)
    .all<{ tx_type: string; amount: number; native_amount: number | null; currency_code: string | null; happened_at: string }>();

  const baseCurrency = (ledger.currency || 'CNY').toUpperCase();
  const reportingRows = rows.results.map((row) => ({ ...row, ledger_currency: baseCurrency }));
  const { amounts, missing } = await reportingAmounts(
    db,
    userId,
    reportingRows,
    baseCurrency,
  );
  const unconverted = summarizeUnconverted(reportingRows, amounts, baseCurrency);
  const missingCurrencies = new Set([...missing, ...unconverted.map((row) => row.currency)]);
  let incomeTotal = 0;
  let expenseTotal = 0;
  for (const [index, row] of rows.results.entries()) {
    const converted = amounts[index];
    if (converted == null) continue;
    if (row.tx_type === 'income') incomeTotal += converted;
    if (row.tx_type === 'expense') expenseTotal += converted;
  }
  const happenedAt = rows.results.map((row) => row.happened_at).sort();

  return c.json({
    ledger_id: ledger.external_id,
    transaction_count: rows.results.length,
    income_total: incomeTotal,
    expense_total: expenseTotal,
    balance: incomeTotal - expenseTotal,
    latest_happened_at: happenedAt.at(-1) ?? null,
    currency: baseCurrency,
    missing_currencies: [...missingCurrencies].sort(),
    unconverted,
  });
});


// GET /read/summary/workspace/ledger-counts - 获取账本统计
summaryRouter.get('/workspace/ledger-counts', async (c) => {
  const userId = c.get('userId');
  const db = c.env.DB;
  const ledgerExternalId = c.req.query('ledger_id') ?? null;

  let ledgerQuery = 'SELECT id FROM ledgers WHERE user_id = ?';
  const ledgerParams: string[] = [userId];
  if (ledgerExternalId) { ledgerQuery += ' AND external_id = ?'; ledgerParams.push(ledgerExternalId); }

  const ledgers = await db.prepare(ledgerQuery).bind(...ledgerParams).all<{ id: string }>();
  if (ledgers.results.length === 0) {
    return c.json({ tx_count: 0, days_since_first_tx: 0, distinct_days: 0, first_tx_at: null });
  }

  const ids = ledgers.results.map((l) => l.id);
  const row = await db.prepare(`SELECT COUNT(*) as cnt, MIN(happened_at) as first_at FROM read_tx_projection WHERE ledger_id IN (${ids.map(() => '?').join(',')})`).bind(...ids).first<{ cnt: number; first_at: string | null }>();

  const txCount = row?.cnt ?? 0;
  const firstAt = row?.first_at ?? null;
  let daysSinceFirstTx = 0;
  if (firstAt) {
    const diff = Date.now() - new Date(firstAt).getTime();
    daysSinceFirstTx = Math.floor(diff / (1000 * 60 * 60 * 24)) + 1;
  }

  return c.json({ tx_count: txCount, days_since_first_tx: daysSinceFirstTx, distinct_days: 0, first_tx_at: firstAt });
});

export default summaryRouter;
