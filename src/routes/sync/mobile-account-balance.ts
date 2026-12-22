import { nowUtc } from './shared'
import { serverLogger } from '../../lib/logger'

const MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR = '__mobile_account_balance_compat_v1__'
const VALUATION_ONLY_ACCOUNT_TYPES = new Set([
  'real_estate', 'vehicle', 'investment', 'insurance', 'social_fund', 'loan',
])

type MobileAccountState = {
  sync_id: string
  name: string | null
  account_type: string | null
  currency: string | null
  initial_balance: number | null
  note: string | null
  credit_limit: number | null
  billing_day: number | null
  payment_due_day: number | null
  bank_name: string | null
  card_last_four: string | null
  hidden: number | null
  source_change_id: number | null
  billing_day_rule: string | null
  sort_order: number | null
  server_net: number
  app_net: number
}

function accountMobileOffset(state: MobileAccountState, accountType = state.account_type): number {
  const serverNet = state.server_net
  const appNet = VALUATION_ONLY_ACCOUNT_TYPES.has(accountType ?? '') ? 0 : state.app_net
  return serverNet - appNet
}

export function restoreCanonicalInitialBalance(state: MobileAccountState, value: unknown): number | null {
  const incoming = Number(value)
  if (!Number.isFinite(incoming)) return null
  return incoming - accountMobileOffset(state)
}

export function accountPayloadForMobile(state: MobileAccountState): Record<string, unknown> {
  const type = state.account_type ?? 'cash'
  const payload: Record<string, unknown> = {
    name: state.name ?? '',
    type,
    accountType: type,
    currency: state.currency ?? 'CNY',
    initialBalance: Number(state.initial_balance ?? 0) + accountMobileOffset(state, type),
    sortOrder: Number(state.sort_order ?? 0),
    creditLimit: state.credit_limit ?? null,
    billingDay: state.billing_day ?? null,
    paymentDueDay: state.payment_due_day ?? null,
    bankName: state.bank_name ?? null,
    cardLastFour: state.card_last_four ?? null,
    note: state.note ?? null,
    hidden: Boolean(state.hidden),
  }
  if (state.billing_day_rule) payload.billingDayRule = state.billing_day_rule
  return payload
}

export async function loadMobileAccountStates(db: D1Database, userId: string): Promise<Map<string, MobileAccountState>> {
  const accounts = await db.prepare(
    `SELECT sync_id, name, account_type, currency, initial_balance, note,
            credit_limit, billing_day, payment_due_day, billing_day_rule, bank_name, card_last_four,
            hidden, source_change_id
     FROM user_account_projection WHERE user_id = ?`,
  ).bind(userId).all<Omit<MobileAccountState, 'sort_order' | 'server_net' | 'app_net'>>()
  const accountEvents = await db.prepare(
    `SELECT entity_sync_id, payload_json
     FROM sync_changes
     WHERE user_id = ? AND entity_type = 'account' AND action = 'upsert'
     ORDER BY change_id ASC`,
  ).bind(userId).all<{ entity_sync_id: string; payload_json: string }>()
  const transactions = await db.prepare(
    `SELECT tx_type, amount, transfer_to_amount, account_sync_id,
            from_account_sync_id, to_account_sync_id
     FROM read_tx_projection WHERE user_id = ?`,
  ).bind(userId).all<{
    tx_type: string
    amount: number | null
    transfer_to_amount: number | null
    account_sync_id: string | null
    from_account_sync_id: string | null
    to_account_sync_id: string | null
  }>()

  const states = new Map<string, MobileAccountState>()
  for (const account of accounts.results) {
    states.set(account.sync_id, { ...account, sort_order: null, server_net: 0, app_net: 0 })
  }
  for (const event of accountEvents.results) {
    const state = states.get(event.entity_sync_id)
    if (!state) continue
    try {
      const payload = JSON.parse(event.payload_json) as Record<string, unknown>
      const sortOrder = payload.sortOrder ?? payload.sort_order
      if (sortOrder != null && Number.isFinite(Number(sortOrder))) state.sort_order = Number(sortOrder)
    } catch {
      // Invalid historical payloads are ignored; sync audit identifies those separately.
    }
  }
  for (const tx of transactions.results) {
    const amount = Number(tx.amount ?? 0)
    if (tx.tx_type === 'income' && tx.account_sync_id) {
      const account = states.get(tx.account_sync_id)
      if (account) { account.server_net += amount; account.app_net += amount }
    } else if (tx.tx_type === 'expense' && tx.account_sync_id) {
      const account = states.get(tx.account_sync_id)
      if (account) { account.server_net -= amount; account.app_net -= amount }
    } else if (tx.tx_type === 'transfer') {
      const from = tx.from_account_sync_id ? states.get(tx.from_account_sync_id) : null
      if (from) { from.server_net -= amount; from.app_net -= amount }
      const to = tx.to_account_sync_id ? states.get(tx.to_account_sync_id) : null
      if (to) {
        to.server_net += Number(tx.transfer_to_amount ?? amount)
        to.app_net += amount
      }
    }
  }
  return states
}

export async function hasMobileAccountBalanceCompat(db: D1Database, userId: string, deviceId: string): Promise<boolean> {
  try {
    const row = await db.prepare(
      'SELECT ledger_external_id FROM sync_cursors WHERE user_id = ? AND device_id = ? AND ledger_external_id = ? LIMIT 1',
    ).bind(userId, deviceId, MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR).first<{ ledger_external_id: string }>()
    return row?.ledger_external_id === MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR
  } catch (error) {
    if (/no such table: sync_cursors/i.test((error as Error).message)) {
      serverLogger.info('src.routers.sync', '[SYNC] mobile account compatibility marker unavailable:', (error as Error).message)
      return false
    }
    throw error
  }
}

export async function markMobileAccountBalanceCompat(db: D1Database, userId: string, deviceId: string): Promise<void> {
  try {
    const existing = await db.prepare(
      'SELECT id FROM sync_cursors WHERE user_id = ? AND device_id = ? AND ledger_external_id = ? LIMIT 1',
    ).bind(userId, deviceId, MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR).first<{ id: number }>()
    if (existing?.id != null) {
      await db.prepare('UPDATE sync_cursors SET last_cursor = 1, updated_at = ? WHERE id = ?')
        .bind(nowUtc(), existing.id)
        .run()
      return
    }
    try {
      await db.prepare(
        `INSERT INTO sync_cursors (user_id, device_id, ledger_external_id, last_cursor, updated_at)
         VALUES (?, ?, ?, 1, ?)`,
      ).bind(userId, deviceId, MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR, nowUtc()).run()
    } catch (error) {
      if (/no such table: sync_cursors/i.test((error as Error).message)) throw error
      await db.prepare(
        `UPDATE sync_cursors SET last_cursor = 1, updated_at = ?
         WHERE user_id = ? AND device_id = ? AND ledger_external_id = ?`,
      ).bind(nowUtc(), userId, deviceId, MOBILE_ACCOUNT_BALANCE_COMPAT_CURSOR).run()
    }
  } catch (error) {
    if (/no such table: sync_cursors/i.test((error as Error).message)) {
      serverLogger.info('src.routers.sync', '[SYNC] mobile account compatibility marker unavailable:', (error as Error).message)
      return
    }
    throw error
  }
}
