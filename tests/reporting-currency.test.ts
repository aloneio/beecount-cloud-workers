import { afterEach, describe, expect, it } from 'vitest';
import { createRealDb } from './helpers/realsql-db';
import { loadRatesToBase, reportingAmount } from '../src/lib/reporting-currency';

describe('reporting currency', () => {
  it('does not assume USDC is USD without an explicit applicable rate', async () => {
    const { sqlite, db } = createRealDb();
    try {
      sqlite.exec(`
        CREATE TABLE exchange_rate_cache (base_currency TEXT PRIMARY KEY, payload_json TEXT);
        CREATE TABLE user_exchange_rate_projection (
          user_id TEXT, base_currency TEXT, quote_currency TEXT, rate TEXT
        );
        INSERT INTO exchange_rate_cache VALUES ('CNY', '{"USD":0.125}');
      `);

      const initial = await loadRatesToBase(db, 'user-1', 'CNY', ['USD', 'USDC']);
      expect(initial.rates.USD).toBe(8);
      expect(initial.rates.USDC).toBeUndefined();
      expect(initial.missing).toEqual(['USDC']);
      expect(reportingAmount(
        { amount: 55, currency_code: 'USDC', native_amount: null, ledger_currency: 'CNY' },
        'CNY',
        initial.rates,
      )).toBeNull();

      sqlite.exec("INSERT INTO user_exchange_rate_projection VALUES ('user-1', 'CNY', 'USDC', '7.2')");
      const overridden = await loadRatesToBase(db, 'user-1', 'CNY', ['USDC']);
      expect(overridden.rates.USDC).toBe(7.2);
      expect(overridden.missing).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
