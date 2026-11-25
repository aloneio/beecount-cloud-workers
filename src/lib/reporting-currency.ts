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
