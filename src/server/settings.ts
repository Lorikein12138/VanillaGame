import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { limits } from '../shared/platform.ts';
import type { PlatformSettings, SmtpSettings } from '../shared/platform.ts';
import type { Config } from './config.ts';
import { transaction } from './database.ts';
import { decryptSecret, encryptSecret } from './security.ts';
import { emailAddress, empty, HttpError, parse } from './schemas.ts';
import type { Auth } from './auth.ts';

interface SettingsRow {
  guest_can_create: boolean;
  guest_can_join: boolean;
  guest_session_hours: number;
  account_session_days: number;
  paused_match_hours: number;
  smtp: SmtpSettings;
  smtp_secret: string | null;
}

function settingsView(row: SettingsRow): PlatformSettings {
  return {
    guestCanCreate: row.guest_can_create,
    guestCanJoin: row.guest_can_join,
    guestSessionHours: row.guest_session_hours,
    accountSessionDays: row.account_session_days,
    pausedMatchHours: row.paused_match_hours,
    smtp: { ...row.smtp, passwordConfigured: row.smtp_secret !== null },
  };
}

const smtpInput = z.strictObject({
  enabled: z.boolean(),
  host: z.string().trim().max(253).regex(/^[A-Za-z0-9.-]*$/),
  port: z.number().int().min(1).max(65535),
  tls: z.enum(['starttls', 'implicit']),
  username: z.string().trim().max(254).regex(/^[^\p{Cc}]*$/u),
  sender: z.union([emailAddress, z.literal('')]),
  password: z.string().max(1024).optional(),
  clearPassword: z.boolean().optional(),
});

const updateInput = z.strictObject({
  guestCanCreate: z.boolean().optional(),
  guestCanJoin: z.boolean().optional(),
  guestSessionHours: z.number().int().min(1).max(limits.guestSessionHours).optional(),
  accountSessionDays: z.number().int().min(1).max(limits.accountSessionDays).optional(),
  pausedMatchHours: z.number().int().min(1).max(limits.pausedMatchHours).optional(),
  smtp: smtpInput.optional(),
});

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
}

type Deliver = (settings: SmtpSettings, password: string | null, message: MailMessage) => Promise<void>;

async function smtpDeliver(settings: SmtpSettings, password: string | null, message: MailMessage) {
  const transporter = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.tls === 'implicit',
    requireTLS: settings.tls === 'starttls',
    auth: settings.username && password !== null ? { user: settings.username, pass: password } : undefined,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
    dnsTimeout: 5000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  await transporter.sendMail(message);
}

export function createMailer(pool: Pool, key: Buffer | null, deliver: Deliver = smtpDeliver) {
  async function availableSettings() {
    const { rows: [row] } = await pool.query<SettingsRow>('SELECT smtp, smtp_secret FROM settings WHERE id = 1');
    if (!row.smtp.enabled) throw new HttpError(503, 'SMTP_UNAVAILABLE', '邮件服务尚未启用。');
    return row;
  }

  async function requireAvailable() {
    await availableSettings();
  }

  async function send(message: Omit<MailMessage, 'from'>) {
    const row = await availableSettings();
    try {
      if (row.smtp_secret && !key) throw new Error('Missing SMTP encryption key');
      const password = row.smtp_secret && key ? decryptSecret(row.smtp_secret, key) : null;
      await deliver(row.smtp, password, { ...message, from: row.smtp.sender });
    } catch {
      throw new HttpError(503, 'MAIL_DELIVERY_FAILED', '邮件发送失败，请稍后重试。');
    }
  }

  return { requireAvailable, send };
}

export type Mailer = ReturnType<typeof createMailer>;
export type MailDelivery = Deliver;

export function settingsRoutes(app: FastifyInstance, pool: Pool, config: Config, auth: Auth, sendMail: Mailer) {
  app.get('/api/admin/settings', async (request) => {
    await auth.requireAdmin(request);
    const { rows: [row] } = await pool.query<SettingsRow>('SELECT * FROM settings WHERE id = 1');
    return settingsView(row);
  });

  app.patch('/api/admin/settings', async (request) => {
    await auth.requireAdmin(request);
    const patch = parse(updateInput, request.body);
    return transaction(pool, async (client) => {
      const { rows: [row] } = await client.query<SettingsRow>('SELECT * FROM settings WHERE id = 1 FOR UPDATE');
      let smtp = row.smtp;
      let storedSecret = row.smtp_secret;
      if (patch.smtp) {
        const { password, clearPassword, ...nextSmtp } = patch.smtp;
        if (clearPassword && password) throw new HttpError(400, 'SMTP_PASSWORD_CONFLICT', '请只选择一种密码变更方式。');
        if (clearPassword) storedSecret = null;
        if (password) {
          if (!config.encryptionKey) throw new HttpError(409, 'SMTP_KEY_REQUIRED', '请先配置服务端邮件加密密钥。');
          storedSecret = encryptSecret(password, config.encryptionKey);
        }
        if (nextSmtp.enabled && (!nextSmtp.host || !nextSmtp.sender || Boolean(nextSmtp.username) !== Boolean(storedSecret))) {
          throw new HttpError(400, 'INVALID_SMTP', '启用邮件服务需要服务器、发件邮箱，以及成对提供的用户名和密码。');
        }
        smtp = nextSmtp;
      }

      const { rows: [updated] } = await client.query<SettingsRow>(`UPDATE settings
        SET guest_can_create = $1, guest_can_join = $2, guest_session_hours = $3,
            account_session_days = $4, smtp = $5, smtp_secret = $6, paused_match_hours = $7
        WHERE id = 1 RETURNING *`, [
        patch.guestCanCreate ?? row.guest_can_create,
        patch.guestCanJoin ?? row.guest_can_join,
        patch.guestSessionHours ?? row.guest_session_hours,
        patch.accountSessionDays ?? row.account_session_days,
        smtp,
        storedSecret,
        patch.pausedMatchHours ?? row.paused_match_hours,
      ]);
      return settingsView(updated);
    });
  });

  app.post('/api/admin/smtp/test', { config: { rateLimit: { max: 4, timeWindow: '1 minute' } } }, async (request) => {
    const admin = await auth.requireAdmin(request);
    parse(empty, request.body);
    await sendMail.send({ to: admin.email!, subject: 'VanillaGame 邮件测试', text: 'VanillaGame 已通过当前 SMTP 设置发送此邮件。' });
    return { ok: true };
  });
}
