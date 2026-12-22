/**
 * Convert transaction amounts into one reporting currency.
 *
 * native_amount is a transaction-time snapshot in the ledger currency. Legacy
 * rows may not have that snapshot, so reports use the current effective rate
 * instead of silently treating (for example) USD 10 as CNY 10.
 */

export type ReportingAmountRow = {
  amount: number;
  currency_code?: string | null;
  native_amount?: number | null;
  ledger_currency?: string | null;
};

function positive(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function currency(value: string | null | undefined, fallback: string): string {
  return (value || fallback).trim().toUpperCase();
}

export async function loadRatesToBase(
  db: D1Database,
  userId: string,
  baseCurrency: string,
  quoteCurrencies: Iterable<string>,
): Promise<{ rates: Record<string, number>; missing: string[] }> {
  const base = currency(baseCurrency, 'CNY');
  const requested = new Set(
    [...quoteCurrencies]
      .map((quote) => currency(quote, base))
      .filter((quote) => quote !== base),
  );
  const rates: Record<string, number> = { [base]: 1 };
  if (requested.size === 0) return { rates, missing: [] };

  // Automatic source direction: 1 base = x quote, therefore quote -> base is 1/x.
  try {
    const cached = await db
      .prepare('SELECT payload_json FROM exchange_rate_cache WHERE base_currency = ?')
      .bind(base)
      .first<{ payload_json: string }>();
    if (cached?.payload_json) {
      const parsed = JSON.parse(cached.payload_json) as Record<string, unknown> & {
        rates?: Record<string, unknown>;
      };
      const auto = parsed.rates && typeof parsed.rates === 'object' ? parsed.rates : parsed;
      for (const [quote, raw] of Object.entries(auto)) {
        const value = positive(raw);
        if (value) rates[quote.toUpperCase()] = 1 / value;
      }
    }
  } catch {
    // A missing cache must never cause a 1:1 cross-currency fallback.
  }

  // Manual overrides are already expressed as 1 quote = x base and take priority.
  try {
    const overrides = await db
      .prepare(
        'SELECT quote_currency, rate FROM user_exchange_rate_projection WHERE user_id = ? AND base_currency = ?',
      )
      .bind(userId, base)
      .all<{ quote_currency: string; rate: string }>();
    for (const override of overrides.results) {
      const value = positive(override.rate);
      if (value) rates[currency(override.quote_currency, base)] = value;
    }
  } catch {
    // Keep automatic rates when the optional override table is unavailable.
  }

  // BeeCount's accounting convention treats stablecoins at USD par.
  const usdRate = rates.USD;
  if (usdRate) {
    if (!rates.USDT) rates.USDT = usdRate;
    if (!rates.USDC) rates.USDC = usdRate;
  }

  return {
    rates,
    missing: [...requested].filter((quote) => !positive(rates[quote])).sort(),
  };
}

export function reportingAmount(
  row: ReportingAmountRow,
  reportingBaseCurrency: string,
  ratesToBase: Record<string, number>,
): number | null {
  const base = currency(reportingBaseCurrency, 'CNY');
  const ledgerCurrency = currency(row.ledger_currency, base);
  const transactionCurrency = currency(row.currency_code, ledgerCurrency);
  const amount = Number(row.amount);
  if (!Number.isFinite(amount)) return null;

  const native = row.native_amount == null ? null : Number(row.native_amount);
  if (native != null && Number.isFinite(native)) {
    if (ledgerCurrency === base) return native;
    const ledgerRate = positive(ratesToBase[ledgerCurrency]);
    if (ledgerRate) return native * ledgerRate;
  }

  if (transactionCurrency === base) return amount;
  const rate = positive(ratesToBase[transactionCurrency]);
  return rate ? amount * rate : null;
}

export type UnconvertedAmount = {
  currency: string;
  amount: number;
};

export type ReportingAmountsResult = {
  amounts: Array<number | null>;
  missing: string[];
  unconverted: UnconvertedAmount[];
};

export type UnconvertedSubtotal = {
  currency: string;
  transaction_count: number;
  income_total: number;
  expense_total: number;
};

/**
 * Convert a batch without ever treating a missing foreign-currency snapshot or
 * rate as a same-number amount in the reporting currency. The returned
 * unconverted rows remain in their actual source currency for callers to
 * disclose an incomplete total.
 */
export async function reportingAmounts(
  db: D1Database,
  userId: string,
  rows: ReadonlyArray<ReportingAmountRow>,
  reportingBaseCurrency: string,
): Promise<ReportingAmountsResult> {
  const base = currency(reportingBaseCurrency, 'CNY');
  const quotes = new Set<string>();

  for (const row of rows) {
    const ledgerCurrency = currency(row.ledger_currency, base);
    const transactionCurrency = currency(row.currency_code, ledgerCurrency);
    const native = row.native_amount == null ? null : Number(row.native_amount);
    const sourceCurrency = native != null && Number.isFinite(native)
      ? ledgerCurrency
      : transactionCurrency;
    if (sourceCurrency !== base) quotes.add(sourceCurrency);
  }

  const { rates, missing } = await loadRatesToBase(db, userId, base, quotes);
  const amounts = rows.map((row) => reportingAmount(row, base, rates));
  const unconverted: UnconvertedAmount[] = [];

  for (const [index, row] of rows.entries()) {
    if (amounts[index] != null) continue;
    const ledgerCurrency = currency(row.ledger_currency, base);
    const transactionCurrency = currency(row.currency_code, ledgerCurrency);
    const native = row.native_amount == null ? null : Number(row.native_amount);
    const sourceAmount = native != null && Number.isFinite(native)
      ? native
      : Number(row.amount);
    if (!Number.isFinite(sourceAmount)) continue;
    unconverted.push({
      currency: native != null && Number.isFinite(native) ? ledgerCurrency : transactionCurrency,
      amount: sourceAmount,
    });
  }

  return { amounts, missing, unconverted };
}

/** Group unconverted source amounts for API disclosure without leaking a false base-currency total. */
export function summarizeUnconverted(
  rows: ReadonlyArray<ReportingAmountRow & { tx_type?: string }>,
  amounts: ReadonlyArray<number | null>,
  reportingBaseCurrency: string,
): UnconvertedSubtotal[] {
  const base = currency(reportingBaseCurrency, 'CNY');
  const subtotals = new Map<string, UnconvertedSubtotal>();

  for (const [index, row] of rows.entries()) {
    if (amounts[index] != null) continue;
    const ledgerCurrency = currency(row.ledger_currency, base);
    const transactionCurrency = currency(row.currency_code, ledgerCurrency);
    const native = row.native_amount == null ? null : Number(row.native_amount);
    const currencyCode = native != null && Number.isFinite(native) ? ledgerCurrency : transactionCurrency;
    const amount = native != null && Number.isFinite(native) ? native : Number(row.amount);
    if (!Number.isFinite(amount)) continue;

    const subtotal = subtotals.get(currencyCode) ?? {
      currency: currencyCode,
      transaction_count: 0,
      income_total: 0,
      expense_total: 0,
    };
    subtotal.transaction_count += 1;
    if (row.tx_type === 'income') subtotal.income_total += amount;
    if (row.tx_type === 'expense') subtotal.expense_total += amount;
    subtotals.set(currencyCode, subtotal);
  }

  return [...subtotals.values()].sort((left, right) => left.currency.localeCompare(right.currency));
}

/** Read-only reference conversion for list/detail display. Never persist it as a transaction snapshot. */
export async function estimateMissingNativeAmounts(
  db: D1Database,
  userId: string,
  rows: ReadonlyArray<Record<string, unknown>>,
): Promise<Array<number | null>> {
  const estimates: Array<number | null> = rows.map(() => null);
  const groups = new Map<string, { quotes: Set<string>; indices: number[] }>();

  for (const [index, row] of rows.entries()) {
    if (row.tx_type !== 'income' && row.tx_type !== 'expense') continue;
    if (row.native_amount != null) continue;
    const base = typeof row.ledger_currency === 'string' ? row.ledger_currency.trim().toUpperCase() : '';
    const quote = typeof row.currency_code === 'string' ? row.currency_code.trim().toUpperCase() : '';
    if (!base || !quote || base === quote || typeof row.amount !== 'number' || !Number.isFinite(row.amount)) continue;
    const group = groups.get(base) ?? { quotes: new Set<string>(), indices: [] };
    group.quotes.add(quote);
    group.indices.push(index);
    groups.set(base, group);
  }

  await Promise.all([...groups].map(async ([base, group]) => {
    const { rates } = await loadRatesToBase(db, userId, base, group.quotes);
    for (const index of group.indices) {
      const row = rows[index];
      const rate = positive(rates[String(row.currency_code).trim().toUpperCase()]);
      if (rate == null) continue;
      const value = (row.amount as number) * rate;
      if (Number.isFinite(value)) estimates[index] = value;
    }
  }));

  return estimates;
}
