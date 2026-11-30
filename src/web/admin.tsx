import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { AdminAccount, AdminSession, ManagedGame, PlatformSettings, SmtpSettings } from '../shared/platform.ts';
import { ApiError, api, field, useQuery, useTask } from './api.ts';
import { Dropdown, Feedback, Page } from './components.tsx';
import { navigate } from './navigation.ts';

function PermissionForm({ settings, request }: { settings: PlatformSettings; request: typeof api }) {
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      await request('/admin/settings', 'PATCH', {
        guestCanCreate: data.has('guestCanCreate'),
        guestCanJoin: data.has('guestCanJoin'),
        guestSessionHours: Number(field(data, 'guestSessionHours')),
        accountSessionDays: Number(field(data, 'accountSessionDays')),
      });
      return '平台设置已保存。';
    });
  }

  return <section className="panel form-panel" aria-labelledby="platform-heading">
    <h2 id="platform-heading">游客权限和会话期限</h2>
    <p className="description">新建会话使用当前期限。已入座的游客可继续使用当前房间。</p>
    <Feedback error={task.error} notice={task.notice} />
    <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
        <label className="check-field"><input type="checkbox" name="guestCanCreate" defaultChecked={settings.guestCanCreate} />允许游客创建房间</label>
        <label className="check-field"><input type="checkbox" name="guestCanJoin" defaultChecked={settings.guestCanJoin} />允许游客加入其他玩家的房间</label>
        <div className="field-row">
          <label className="field">游客会话（小时）
            <input type="number" inputMode="numeric" name="guestSessionHours" min={1} max={limits.guestSessionHours} required defaultValue={settings.guestSessionHours} />
          </label>
          <label className="field">玩家账号会话（天）
            <input type="number" inputMode="numeric" name="accountSessionDays" min={1} max={limits.accountSessionDays} required defaultValue={settings.accountSessionDays} />
          </label>
        </div>
        <button className="primary" type="submit">保存平台设置</button>
      </fieldset>
    </form>
  </section>;
}

const tlsOptions: { value: SmtpSettings['tls']; label: string }[] = [
  { value: 'starttls', label: 'STARTTLS' },
  { value: 'implicit', label: '隐式 TLS' },
];

function MailForm({ settings, recipient, request }: { settings: PlatformSettings['smtp']; recipient: string; request: typeof api }) {
  const [tls, setTls] = useState(settings.tls);
  const [stored, setStored] = useState(settings);
  const task = useTask();
  const test = useTask();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void task.run(async () => {
      const result = await request<PlatformSettings>('/admin/settings', 'PATCH', { smtp: {
        enabled: data.has('enabled'),
        host: field(data, 'host'),
        port: Number(field(data, 'port')),
        tls,
        sender: field(data, 'sender'),
        username: field(data, 'username'),
        password: field(data, 'password'),
        clearPassword: data.has('clearPassword'),
      } });
      setStored(result.smtp);
      const passwordInput = form.elements.namedItem('password');
      const clearInput = form.elements.namedItem('clearPassword');
      if (passwordInput instanceof HTMLInputElement) passwordInput.value = '';
      if (clearInput instanceof HTMLInputElement) clearInput.checked = false;
      return '邮件设置已保存。';
    });
  }

  return <section className="panel form-panel" aria-labelledby="smtp-heading">
    <h2 id="smtp-heading">邮件服务</h2>
    <p className="description">用于发送邮箱验证和密码重设链接。</p>
    <Feedback error={task.error} notice={task.notice} />
    <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
        <label className="check-field"><input type="checkbox" name="enabled" defaultChecked={settings.enabled} />启用 SMTP</label>
        <div className="field-row">
          <label className="field">SMTP 主机<input name="host" maxLength={253} defaultValue={settings.host} /></label>
          <label className="field">端口<input type="number" inputMode="numeric" name="port" min={1} max={65535} defaultValue={settings.port} required /></label>
        </div>
        <Dropdown label="连接加密" value={tls} options={tlsOptions} onChange={setTls} />
        <label className="field">发件邮箱<input name="sender" type="email" maxLength={254} defaultValue={settings.sender} /></label>
        <label className="field">SMTP 用户名<input name="username" autoComplete="off" maxLength={254} defaultValue={settings.username} /></label>
        <label className="field">SMTP 密码<input name="password" type="password" autoComplete="new-password" maxLength={1024} aria-describedby="smtp-hint" />
          <span className="field-help" id="smtp-hint">{stored.passwordConfigured ? '已有密码。留空时保留当前密码。' : '未设置密码。'}</span>
        </label>
        {stored.passwordConfigured && <label className="check-field"><input type="checkbox" name="clearPassword" />清除已保存的密码</label>}
        <button className="primary" type="submit">保存邮件设置</button>
      </fieldset>
    </form>
    <div className="test-mail">
      <button className="soft-button" type="button" disabled={!stored.enabled || task.busy || test.busy} onClick={() => void test.run(async () => {
        await request('/admin/smtp/test', 'POST', {});
        return '测试邮件已发送。';
      })}>{test.busy ? '正在发送…' : '发送测试邮件'}</button>
      <p className="field-help">发送到管理员邮箱 {recipient}。</p>
      <Feedback error={test.error} notice={test.notice} />
    </div>
  </section>;
}

function GameSettings({ request }: { request: typeof api }) {
  const catalog = useQuery<{ games: ManagedGame[] }>('/admin/games', request);
  const [updated, setUpdated] = useState<ManagedGame[]>();
  const task = useTask();
  const games = updated ?? catalog.data?.games;
  return <section className="panel form-panel admin-games" aria-labelledby="admin-games">
    <h2 id="admin-games">游戏模块</h2>
    <Feedback error={catalog.error || task.error} notice={task.notice} />
    {!games && !catalog.error && <p role="status">正在读取游戏模块…</p>}
    {games?.length === 0 && <p className="description">当前没有安装游戏模块。</p>}
    {games && games.length > 0 && <ul className="game-list">
      {games.filter((game) => game.default).map((game) => <li key={game.id}>
        <div>
          <strong>{game.name}</strong>
          <p className="description">版本 {games.filter((item) => item.id === game.id).map((item) => item.version).join('、')}</p>
          <p>{game.enabled ? '已启用' : '已停用'}</p>
        </div>
        <button className={game.enabled ? 'soft-button' : 'primary'} type="button" disabled={task.busy} onClick={() => void task.run(async () => {
          const result = await request<{ games: ManagedGame[] }>(`/admin/games/${game.id}`, 'PATCH', { enabled: !game.enabled });
          setUpdated(result.games);
          return '游戏状态已保存。';
        })}>{game.enabled ? '停用' : '启用'}</button>
      </li>)}
    </ul>}
  </section>;
}

function Settings({ admin, onExpired, onLogout }: { admin: AdminAccount; onExpired: () => void; onLogout: () => void }) {
  const request = useCallback(async <T,>(path: string, method?: string, body?: object, signal?: AbortSignal): Promise<T> => {
    try {
      return await api<T>(path, method, body, signal);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ADMIN_SESSION_REQUIRED') onExpired();
      throw error;
    }
  }, [onExpired]);
  const settings = useQuery<PlatformSettings>('/admin/settings', request);
  const logout = useTask();
  return <>
    <div className="panel form-panel">
      <p>{admin.email}</p>
      <button className="soft-button" type="button" disabled={logout.busy} onClick={() => void logout.run(async () => {
        await api('/admin/auth/logout', 'POST', {});
        onLogout();
      })}>退出后台</button>
      <Feedback error={logout.error} />
    </div>
    <Feedback error={settings.error} />
    {!settings.data && !settings.error && <p role="status">正在读取平台设置…</p>}
    {settings.data && <div className="admin-layout">
      <PermissionForm settings={settings.data} request={request} />
      <MailForm settings={settings.data.smtp} recipient={admin.email} request={request} />
      <GameSettings request={request} />
    </div>}
  </>;
}

function AdminLogin({ expired, onLogin }: { expired: boolean; onLogin: () => void }) {
  const task = useTask();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      await api('/admin/auth/login', 'POST', { email: field(data, 'email'), password: field(data, 'password') });
      onLogin();
    });
  }

  return <Page title="管理后台登录">
    <div className="panel form-panel">
      <Feedback error={task.error || (expired ? '后台会话已过期，请重新登录。' : '')} />
      <form onSubmit={submit}>
        <fieldset disabled={task.busy}>
          <label className="field">邮箱<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
          <label className="field">密码<input name="password" type="password" autoComplete="current-password" maxLength={limits.passwordMax} required /></label>
          <button className="primary" type="submit">{task.busy ? '正在登录…' : '登录后台'}</button>
        </fieldset>
      </form>
    </div>
  </Page>;
}

export function AdminPage({ login }: { login: boolean }) {
  const { data, error, loading, reload } = useQuery<AdminSession>('/admin/session');
  const [expired, setExpired] = useState(false);
  const signedIn = Boolean(data?.admin);
  const onExpired = useCallback(() => {
    setExpired(true);
    reload();
  }, [reload]);

  function onSessionChange() {
    setExpired(false);
    reload();
  }

  useEffect(() => {
    if (!loading && !error && login === signedIn) navigate(signedIn ? '/console' : '/console/login', { replace: true });
  }, [error, loading, login, signedIn]);

  if (loading || error || login === signedIn) return <Page title="管理后台">
    {error ? <><Feedback error={error} /><button className="soft-button" type="button" onClick={reload}>重试</button></>
      : <p role="status">正在验证管理员身份…</p>}
  </Page>;
  if (data?.admin) return <Page title="管理后台">
    <Settings admin={data.admin} onExpired={onExpired} onLogout={onSessionChange} />
  </Page>;
  return <AdminLogin expired={expired} onLogin={onSessionChange} />;
}
