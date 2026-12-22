import { Hono } from 'hono';
import { serverLogger } from '../lib/logger';
import { hashPassword } from '../auth';
import { DEFAULT_AI_CONFIG } from '../lib/defaults';
import { httpError } from '../lib/http-error';

type Bindings = {
  DB: D1Database;
};

const setupRouter = new Hono<{ Bindings: Bindings }>();

setupRouter.post('/', async (c) => {
  const db = c.env.DB;

  try {
    const existing = await db
      .prepare('SELECT setup_completed FROM system_settings WHERE id = ?')
      .bind('default')
      .first<{ setup_completed: number }>();

    if (existing?.setup_completed === 1) {
      return httpError(c, 403, 'Setup already completed');
    }

    const body = await c.req.json();
    const { timezone_offset, cloud_config, admin_mode, admin_email, admin_password } = body;
    const serverNow = new Date().toISOString();
    const cloudConfigJson = cloud_config ? JSON.stringify(cloud_config) : null;
    const timezoneOffset = timezone_offset || 0;
    const settingsStatement = existing
      ? db.prepare(
          `UPDATE system_settings SET
             timezone_offset = ?, cloud_config_json = ?, setup_completed = 1, updated_at = ?
           WHERE id = ?`,
        ).bind(timezoneOffset, cloudConfigJson, serverNow, 'default')
      : db.prepare(
          `INSERT INTO system_settings
           (id, timezone_offset, cloud_config_json, setup_completed, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind('default', timezoneOffset, cloudConfigJson, 1, serverNow, serverNow);

    if (admin_mode === 'manual' && admin_email && admin_password) {
      const existingAdmin = await db
        .prepare('SELECT COUNT(*) as count FROM users WHERE is_admin = 1')
        .first<{ count: number }>();

      if (existingAdmin?.count) {
        await settingsStatement.run();
        return c.json({
          success: true,
          message: '系统设置已保存，管理员账户已存在',
          timezone_offset: timezoneOffset,
        });
      }

      const userId = crypto.randomUUID();
      const passwordHash = await hashPassword(admin_password);
      const userEmail = admin_email.toLowerCase();
      await db.batch([
        settingsStatement,
        db.prepare(
          `INSERT INTO users (id, email, password_hash, is_admin, is_enabled)
           VALUES (?, ?, ?, 1, 1)`,
        ).bind(userId, userEmail, passwordHash),
        db.prepare(
          `INSERT INTO user_profiles (user_id, display_name, ai_config_json)
           VALUES (?, ?, ?)`,
        ).bind(userId, userEmail.split('@')[0], DEFAULT_AI_CONFIG),
      ]);

      return c.json({
        success: true,
        message: '系统设置已保存，管理员账户已创建',
        timezone_offset: timezoneOffset,
        user_email: userEmail,
      });
    }

    await settingsStatement.run();
    return c.json({
      success: true,
      message: '系统设置已保存',
      timezone_offset: timezoneOffset,
    });
  } catch (error) {
    serverLogger.error('app', '[Setup] Error saving settings:', error);
    return c.json({ success: false, error: '保存设置失败' }, 500);
  }
});

setupRouter.get('/', async (c) => {
  const db = c.env.DB;

  try {
    const settings = await db
      .prepare('SELECT * FROM system_settings WHERE id = ?')
      .bind('default')
      .first();

    let adminCount = 0;
    try {
      const row = await db
        .prepare('SELECT COUNT(*) as count FROM users WHERE is_admin = 1')
        .first<{ count: number }>();
      adminCount = row?.count ?? 0;
    } catch {
      // The schema may not yet contain users on a first boot.
    }

    const settingsAny = settings as Record<string, unknown> | null;
    const setupCompleted = settingsAny?.setup_completed === 1 || adminCount > 0;

    if (!settings) {
      return c.json({ setup_completed: setupCompleted, timezone_offset: 0, cloud_config: null });
    }

    let cloudConfig = null;
    if (settingsAny?.cloud_config_json) {
      try {
        cloudConfig = JSON.parse(settingsAny.cloud_config_json as string);
        if (cloudConfig?.config) {
          for (const key of ['access_key_id', 'secret_access_key', 'key', 'client_secret', 'pass', 'token']) {
            if (cloudConfig.config[key]) cloudConfig.config[key] = '***';
          }
        }
      } catch {
        cloudConfig = null;
      }
    }

    return c.json({
      setup_completed: setupCompleted,
      timezone_offset: settingsAny?.timezone_offset || 0,
      cloud_config: cloudConfig,
    });
  } catch {
    return c.json({ setup_completed: false, timezone_offset: 0, cloud_config: null });
  }
});

export default setupRouter;
