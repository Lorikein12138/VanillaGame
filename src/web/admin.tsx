import { useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { ManagedGame, PlatformSettings, Player, SmtpSettings } from '../shared/platform.ts';
import { api, field, useQuery, useTask } from './api.ts';
import { Dropdown, Feedback, Page } from './components.tsx';

function PermissionForm({ settings }: { settings: PlatformSettings }) {
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      await api('/admin/settings', 'PATCH', {
        guestCanCreate: data.has('guestCanCreate'),
        guestCanJoin: data.has('guestCanJoin'),
        guestSessionHours: Number(field(data, 'guestSessionHours')),
        accountSessionDays: Number(field(data, 'accountSessionDays')),
        pausedMatchHours: Number(field(data, 'pausedMatchHours')),
      });
      return '平台设置已保存。';
    });
  }

  return <section className="panel form-panel" aria-labelledby="platform-heading">
    <h2 id="platform-heading">游客权限和会话期限</h2>
    <p className="description">新建会话和此后暂停的对局使用当前期限。已入座的游客可继续使用当前房间。</p>
    <Feedback error={task.error} notice={task.notice} />
    <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
        <label className="check-field"><input type="checkbox" name="guestCanCreate" defaultChecked={settings.guestCanCreate} />允许游客创建房间</label>
        <label className="check-field"><input type="checkbox" name="guestCanJoin" defaultChecked={settings.guestCanJoin} />允许游客加入其他玩家的房间</label>
        <div className="field-row">
          <label className="field">游客会话（小时）
            <input type="number" inputMode="numeric" name="guestSessionHours" min={1} max={limits.guestSessionHours} required defaultValue={settings.guestSessionHours} />
          </label>
          <label className="field">账号会话（天）
            <input type="number" inputMode="numeric" name="accountSessionDays" min={1} max={limits.accountSessionDays} required defaultValue={settings.accountSessionDays} />
          </label>
          <label className="field">暂停对局（小时）
            <input type="number" inputMode="numeric" name="pausedMatchHours" min={1} max={limits.pausedMatchHours} required defaultValue={settings.pausedMatchHours} />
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

function MailForm({ settings, recipient }: { settings: PlatformSettings['smtp']; recipient: string | null }) {
  const [tls, setTls] = useState(settings.tls);
  const [stored, setStored] = useState(settings);
  const task = useTask();
  const test = useTask();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void task.run(async () => {
      const result = await api<PlatformSettings>('/admin/settings', 'PATCH', { smtp: {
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
        await api('/admin/smtp/test', 'POST', {});
        return '测试邮件已发送。';
      })}>{test.busy ? '正在发送…' : '发送测试邮件'}</button>
      {recipient && <p className="field-help">发送到管理员邮箱 {recipient}。</p>}
      <Feedback error={test.error} notice={test.notice} />
    </div>
  </section>;
}

function GameSettings() {
  const catalog = useQuery<{ games: ManagedGame[] }>('/admin/games');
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
          const result = await api<{ games: ManagedGame[] }>(`/admin/games/${game.id}`, 'PATCH', { enabled: !game.enabled });
          setUpdated(result.games);
          return '游戏状态已保存。';
        })}>{game.enabled ? '停用' : '启用'}</button>
      </li>)}
    </ul>}
  </section>;
}

function Settings({ player }: { player: Player }) {
  const settings = useQuery<PlatformSettings>('/admin/settings');
  return <>
    <Feedback error={settings.error} />
    {!settings.data && !settings.error && <p role="status">正在读取平台设置…</p>}
    {settings.data && <div className="admin-layout">
      <PermissionForm settings={settings.data} />
      <MailForm settings={settings.data.smtp} recipient={player.email} />
      <GameSettings />
    </div>}
  </>;
}

export function AdminPage({ player, loading }: { player: Player | null; loading: boolean }) {
  return <Page title="管理后台">
    {loading ? <p role="status">正在验证管理员身份…</p> : player?.role === 'admin'
      ? <Settings player={player} />
      : <div className="panel form-panel"><Feedback error="此页面需要管理员权限。" />
        {!player && <a href="/?view=login">登录账号</a>}
      </div>}
  </Page>;
}
