import { createApp } from './app.ts';
import { bootstrapAdmin } from './admin-auth.ts';
import { readConfig } from './config.ts';
import { connect, migrate, waitForDatabase } from './database.ts';

async function main() {
  const config = readConfig(process.env);
  const pool = connect(config.databaseUrl);
  pool.on('error', () => console.error('PostgreSQL 连接中断。'));
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    await waitForDatabase(pool);
    await migrate(pool);
    await bootstrapAdmin(pool, config.admin);
    app = await createApp({ config, pool, logger: true });
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    await app?.close();
    await pool.end();
    throw error;
  }

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await app?.close();
    await pool.end();
  }
  const attemptShutdown = () => {
    void shutdown().catch(() => { process.exitCode = 1; });
  };
  process.once('SIGINT', attemptShutdown);
  process.once('SIGTERM', attemptShutdown);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && /^(请|初始管理员|公开站点|PUBLIC_URL|SETTINGS_ENCRYPTION_KEY)/.test(error.message)
    ? error.message
    : '请检查环境变量、PostgreSQL 连接和应用构建文件。';
  console.error(`VanillaGame 启动失败。${message}`);
  process.exitCode = 1;
});
