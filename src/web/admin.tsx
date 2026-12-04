import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { limits } from '../shared/platform.ts';
import type { AdminAccount, AdminSession, ManagedGame, PlatformSettings, SmtpSettings } from '../shared/platform.ts';
import { changeAdminSession } from './admin-session.ts';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import type { FeedbackContent } from './api.ts';
import { Dropdown, Feedback, LoadingButton, LoadingGlyph, LoadingIndicator } from './components.tsx';
import { ConsoleAccess, ConsoleBrand } from './console-shell.tsx';
import { currentPageGuard, navigate } from './navigation.ts';
import { consoleRoutes } from './routes.ts';
import type { ConsoleSection } from './routes.ts';

function SettingsSection({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  const titleId = useId();
  return <section className="console-section phase-enter" aria-labelledby={titleId}>
    <div className="console-section-copy"><h2 id={titleId}>{title}</h2><p>{description}</p></div>
    {children}
  </section>;
}

function ConsoleSwitch({ label, checked, status, pending, onToggle }: {
  label: string; checked: boolean; status: string; pending?: boolean; onToggle: () => void;
}) {
  const labelId = useId();
  const stateId = useId();
  return <>
    <button className="console-switch" type="button" role="switch" aria-checked={checked}
      aria-labelledby={labelId} aria-describedby={stateId} aria-disabled={pending || undefined}
      onClick={() => { if (!pending) onToggle(); }}>
      <span id={labelId} className="console-switch-label">{label}</span>
      <span id={stateId} className="console-switch-state" aria-live="polite">
        {pending !== undefined && <LoadingGlyph active={pending} />}{status}
      </span>
      <span className="console-switch-track" aria-hidden="true" />
    </button>
    {pending !== undefined && <span className="loading-text" aria-live="polite" aria-atomic="true">{pending ? '正在保存游客权限…' : ''}</span>}
  </>;
}

function GuestPermission({ label, name, initial, request }: {
  label: string; name: 'guestCanCreate' | 'guestCanJoin'; initial: boolean; request: typeof api;
}) {
  const task = useTask();
  const pending = useRef(false);
  const [saved, setSaved] = useState(initial);
  function toggle() {
    if (pending.current) return;
    pending.current = true;
    void task.run(async () => {
      try {
        const settings = await request<PlatformSettings>('/admin/settings', 'PATCH', { [name]: !saved });
        setSaved(settings[name]);
        return '游客权限已保存。';
      } finally {
        pending.current = false;
      }
    });
  }
  return <div className="console-permission">
    <ConsoleSwitch label={label} checked={saved} status={saved ? '允许' : '禁止'}
      pending={task.busy} onToggle={toggle} />
    <Feedback error={task.error} notice={task.notice} />
  </div>;
}

function SessionForm({ settings, request }: { settings: PlatformSettings; request: typeof api }) {
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      await request('/admin/settings', 'PATCH', {
        guestSessionHours: Number(field(data, 'guestSessionHours')),
        accountSessionDays: Number(field(data, 'accountSessionDays')),
      });
      return '平台设置已保存。';
    });
  }

  return <div className="panel console-panel">
    <Feedback error={task.error} notice={task.notice} />
    <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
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
  </div>;
}

function PlatformSettingsForm({ settings, request }: { settings: PlatformSettings; request: typeof api }) {
  return <>
    <SettingsSection title="游客权限" description="更改立即生效。已入座的游客可继续使用当前房间。">
      <div className="panel console-panel console-permissions">
        <GuestPermission name="guestCanCreate" label="允许游客创建房间" initial={settings.guestCanCreate} request={request} />
        <GuestPermission name="guestCanJoin" label="允许游客加入其他玩家的房间" initial={settings.guestCanJoin} request={request} />
      </div>
    </SettingsSection>
    <SettingsSection title="会话期限" description="新建游客会话和玩家账号会话使用这里设置的期限。">
      <SessionForm settings={settings} request={request} />
    </SettingsSection>
  </>;
}

const tlsOptions: { value: SmtpSettings['tls']; label: string }[] = [
  { value: 'starttls', label: 'STARTTLS' },
  { value: 'implicit', label: '隐式 TLS' },
];

function MailForm({ settings, recipient, request }: { settings: PlatformSettings['smtp']; recipient: string; request: typeof api }) {
  const [tls, setTls] = useState(settings.tls);
  const [enabled, setEnabled] = useState(settings.enabled);
  const [stored, setStored] = useState(settings);
  const [password, setPassword] = useState('');
  const [clearPassword, setClearPassword] = useState(false);
  const task = useTask();
  const test = useTask();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const result = await request<PlatformSettings>('/admin/settings', 'PATCH', { smtp: {
        enabled,
        host: field(data, 'host'),
        port: Number(field(data, 'port')),
        tls,
        sender: field(data, 'sender'),
        username: field(data, 'username'),
        password,
        clearPassword,
      } });
      setStored(result.smtp);
      setPassword('');
      setClearPassword(false);
      return '邮件设置已保存。';
    });
  }

  return <>
    <SettingsSection title="SMTP 配置" description="邮件设置保存后生效。">
      <div className="panel console-panel">
        <Feedback error={task.error} notice={task.notice} />
        <form className="console-mail-form" onSubmit={submit}>
          <fieldset disabled={task.busy}>
            <legend>连接设置</legend>
            <ConsoleSwitch label="启用 SMTP" checked={enabled}
              status={enabled === stored.enabled ? (enabled ? '已启用' : '已停用') : (enabled ? '保存后启用' : '保存后停用')}
              onToggle={() => setEnabled((value) => !value)} />
            <div className="field-row console-smtp-address">
              <label className="field">SMTP 主机<input name="host" maxLength={253} defaultValue={settings.host} /></label>
              <label className="field">端口<input type="number" inputMode="numeric" name="port" min={1} max={65535} defaultValue={settings.port} required /></label>
            </div>
            <Dropdown label="连接加密" value={tls} options={tlsOptions} onChange={setTls} />
          </fieldset>
          <fieldset disabled={task.busy}>
            <legend>发件身份</legend>
            <label className="field">发件邮箱<input name="sender" type="email" maxLength={254} defaultValue={settings.sender} /></label>
            <label className="field">SMTP 用户名<input name="username" autoComplete="off" maxLength={254} defaultValue={settings.username} /></label>
            <label className="field">SMTP 密码
              <input name="password" type="password" autoComplete="new-password" maxLength={1024} aria-describedby="smtp-hint"
                value={password} disabled={clearPassword} onChange={(event) => setPassword(event.target.value)} />
              <span className="field-help" id="smtp-hint">{clearPassword ? '保存后清除。' : stored.passwordConfigured ? '已有密码。留空时保留当前密码。' : '未设置密码。'}</span>
            </label>
            {stored.passwordConfigured && <button className="text-button" type="button" disabled={!!password}
              onClick={() => setClearPassword((current) => !current)}>{clearPassword ? '撤销清除' : '清除已保存的密码'}</button>}
          </fieldset>
          <button className="primary" type="submit" disabled={task.busy}>保存邮件设置</button>
        </form>
      </div>
    </SettingsSection>
    <SettingsSection title="测试邮件" description="使用已保存的配置发送。">
      <div className="panel console-panel console-mail-test">
        <p>收件邮箱 <span>{recipient}</span></p>
        <LoadingButton className="soft-button" type="button" disabled={!stored.enabled || task.busy || test.busy}
          pending={test.busy} progress="正在发送测试邮件…" onClick={() => void test.run(async () => {
          await request('/admin/smtp/test', 'POST', {});
          return '测试邮件已发送。';
        })}>发送测试邮件</LoadingButton>
        <Feedback error={test.error} notice={test.notice} />
      </div>
    </SettingsSection>
  </>;
}

function GameSettings({ request }: { request: typeof api }) {
  const catalog = useQuery<{ games: ManagedGame[] }>('/admin/games', request);
  const [updated, setUpdated] = useState<ManagedGame[]>();
  const [selected, setSelected] = useState<ManagedGame>();
  const confirmation = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const enableTask = useTask();
  const disableTask = useTask();
  const games = updated ?? catalog.data?.games;
  const busy = enableTask.busy || disableTask.busy;

  useLayoutEffect(() => {
    if (!selected) return;
    confirmation.current?.showModal();
    cancel.current?.focus();
  }, [selected]);

  async function setEnabled(game: ManagedGame, enabled: boolean) {
    const result = await request<{ games: ManagedGame[] }>(`/admin/games/${game.id}`, 'PATCH', { enabled });
    setUpdated(result.games);
    return '游戏状态已保存。';
  }

  return <div className="panel console-panel console-games phase-enter">
    <Feedback error={catalog.error || enableTask.error} notice={enableTask.notice} />
    <Feedback notice={disableTask.notice} />
    {!games && !catalog.error && <LoadingIndicator message="正在读取游戏模块…" />}
    {catalog.error && <button className="soft-button" type="button" onClick={catalog.reload}>重试读取游戏模块</button>}
    {games?.length === 0 && <p className="description">当前没有安装游戏模块。</p>}
    {games && games.length > 0 && <>
      <div className="console-game-row console-game-head" aria-hidden="true"><span>模块</span><span>版本</span><span>状态</span><span>操作</span></div>
      <ul className="console-game-list" role="list">
      {games.filter((game) => game.default).map((game) => <li key={game.id} className="console-game-row">
        <strong>{game.name}</strong>
        <p className="console-game-versions"><span className="console-game-label">版本 </span>{games.filter((item) => item.id === game.id).map((item) => item.version).join('、')}</p>
        <p><span className="console-game-label">状态 </span><span className="console-game-state" data-enabled={game.enabled}>{game.enabled ? '已启用' : '已停用'}</span></p>
        {game.enabled ? <button className="soft-button" type="button" disabled={busy} aria-haspopup="dialog" onClick={() => {
          disableTask.clear();
          setSelected(game);
        }}>停用</button> : <button className="primary" type="button" disabled={busy}
          onClick={() => void enableTask.run(() => setEnabled(game, true))}>启用</button>}
      </li>)}
      </ul>
    </>}
    <dialog className="console-game-confirmation" ref={confirmation} aria-labelledby="game-disable-title" aria-describedby="game-disable-description"
      onClose={() => setSelected(undefined)} onCancel={(event) => { if (disableTask.busy) event.preventDefault(); }}>
      <header><h2 id="game-disable-title">停用游戏模块</h2></header>
      <p id="game-disable-description">停用「{selected?.name}」会关闭该模块的在用房间。</p>
      {disableTask.error && <p className="console-game-error" role="alert">
        {typeof disableTask.error === 'string' ? disableTask.error : disableTask.error.text}
      </p>}
      <footer className="room-actions">
        <button className="soft-button" type="button" ref={cancel} disabled={disableTask.busy} onClick={() => confirmation.current?.close()}>取消</button>
        <LoadingButton className="primary" type="button" pending={disableTask.busy} progress="正在停用游戏模块…" disabled={!selected || disableTask.busy}
          onClick={() => selected && void disableTask.run(async () => {
            const notice = await setEnabled(selected, false);
            confirmation.current?.close();
            return notice;
          })}>确认停用</LoadingButton>
      </footer>
    </dialog>
  </div>;
}

function SettingsForm({ section, admin, request }: { section: 'platform' | 'mail'; admin: AdminAccount; request: typeof api }) {
  const settings = useQuery<PlatformSettings>('/admin/settings', request);
  return <>
    <Feedback error={settings.error} />
    {settings.loading && <LoadingIndicator message={`正在读取${sectionTitles[section]}…`} />}
    {settings.error && <button className="soft-button" type="button" onClick={settings.reload}>重试读取{sectionTitles[section]}</button>}
    {settings.data && (section === 'platform'
      ? <PlatformSettingsForm settings={settings.data} request={request} />
      : <MailForm settings={settings.data.smtp} recipient={admin.email} request={request} />)}
  </>;
}

const sectionTitles: Record<ConsoleSection, string> = { platform: '平台设置', games: '游戏模块', mail: '邮件服务' };
const sectionDescriptions: Record<ConsoleSection, string> = {
  platform: '管理游客准入和会话期限。',
  games: '启用后，玩家可在大厅选择这个游戏。停用会关闭该模块的在用房间。',
  mail: '配置邮箱验证和密码重设邮件的发送服务。',
};
const sections: ConsoleSection[] = ['platform', 'games', 'mail'];

function ConsoleManager({ section, admin, request, onLogout, logoutError }: {
  section: ConsoleSection; admin: AdminAccount; request: typeof api; onLogout: () => void; logoutError: FeedbackContent;
}) {
  const main = useRef<HTMLElement>(null);
  const title = sectionTitles[section];
  useEffect(() => {
    document.title = `${title} · 管理后台 · VanillaGame`;
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [title]);
  return <>
    <header className="console-header">
      <div className="console-width console-header-row">
        <div className="console-identity"><ConsoleBrand /><span className="console-identity-label">管理后台</span></div>
        <div className="console-session">
          <p>{admin.email}</p>
          <button className="soft-button" type="button" onClick={onLogout}>退出后台</button>
        </div>
      </div>
    </header>
    <div className="console-width console-workspace">
      <div className="console-page-heading">
        <h1 className="console-title">{title}</h1><p>{sectionDescriptions[section]}</p>
      </div>
      <nav className="console-menu" aria-label="后台分区">
        {sections.map((entry) => <a key={entry} href={consoleRoutes[entry]} aria-current={entry === section ? 'page' : undefined}>
          {sectionTitles[entry]}
        </a>)}
      </nav>
      <main className="console-content" ref={main} tabIndex={-1}>
      <Feedback error={logoutError} />
      {section === 'games' ? <GameSettings request={request} />
        : <SettingsForm key={section} section={section} admin={admin} request={request} />}
      </main>
    </div>
  </>;
}

function AdminLogin({ expired, onLogin }: { expired: boolean; onLogin: (admin: AdminAccount) => void }) {
  const task = useTask();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const isCurrent = currentPageGuard();
    void task.run(() => changeAdminSession(async () => {
      if (!isCurrent()) return;
      const { admin } = await api<AdminSession>('/admin/auth/login', 'POST', { email: field(data, 'email'), password: field(data, 'password') });
      if (admin) onLogin(admin);
    }));
  }

  return <ConsoleAccess title="管理后台登录">
    <Feedback error={task.error || (expired ? '后台会话已过期，请重新登录。' : '')} />
    <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
        <label className="field">邮箱<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
        <label className="field">密码<input name="password" type="password" autoComplete="current-password" maxLength={limits.passwordMax} required /></label>
        <LoadingButton className="primary" type="submit" pending={task.busy} progress="正在登录管理后台…">登录后台</LoadingButton>
      </fieldset>
    </form>
  </ConsoleAccess>;
}

function rememberConsoleSection(section?: ConsoleSection) {
  const state = { ...history.state };
  if (section === 'games' || section === 'mail') state.vanillaGameConsoleSection = section;
  else delete state.vanillaGameConsoleSection;
  history.replaceState(state, '');
}

function resumeConsoleSection(): ConsoleSection {
  const section: unknown = history.state?.vanillaGameConsoleSection;
  return section === 'games' || section === 'mail' ? section : 'platform';
}

type AdminStatus = { kind: 'loading' } | { kind: 'failed'; error: string } |
  { kind: 'signed-out'; expired?: boolean; loggedOut?: boolean } | { kind: 'signed-in'; admin: AdminAccount; version: number };

export function AdminPage({ route }: { route: ConsoleSection | 'login' }) {
  const [status, setStatus] = useState<AdminStatus>({ kind: 'loading' });
  const [refresh, setRefresh] = useState(0);
  const logout = useTask();
  const logoutPending = useRef(false);
  const generation = useRef(0);
  const activeSession = status.kind === 'signed-in' ? status.version : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const version = ++generation.current;
    void changeAdminSession(() => api<AdminSession>('/admin/session', 'GET', undefined, controller.signal), controller.signal).then(({ admin }) => {
      if (controller.signal.aborted || version !== generation.current) return;
      setStatus(admin ? { kind: 'signed-in', admin, version } : { kind: 'signed-out' });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && version === generation.current) setStatus({ kind: 'failed', error: errorText(error) });
    });
    return () => {
      controller.abort();
      generation.current++;
    };
  }, [refresh]);

  useEffect(() => {
    if (logoutPending.current) return;
    if (status.kind === 'signed-out' && route !== 'login') {
      rememberConsoleSection(status.loggedOut ? undefined : route);
      navigate('/console/login', { replace: true });
    } else if (status.kind === 'signed-in' && route === 'login') {
      const destination = consoleRoutes[resumeConsoleSection()];
      rememberConsoleSection();
      navigate(destination, { replace: true });
    }
  }, [route, status, logout.busy]);

  const request = useCallback(async <T,>(path: string, method?: string, body?: object, signal?: AbortSignal): Promise<T> => {
    try {
      return await api<T>(path, method, body, signal);
    } catch (error) {
      if (!logoutPending.current && activeSession === generation.current && error instanceof ApiError && error.code === 'ADMIN_SESSION_REQUIRED') {
        generation.current++;
        setStatus({ kind: 'signed-out', expired: true });
      }
      throw error;
    }
  }, [activeSession]);

  function submitLogout() {
    if (logoutPending.current) return;
    const version = activeSession;
    logoutPending.current = true;
    void logout.run(async () => {
      try {
        await changeAdminSession(async () => {
          if (version !== generation.current) return;
          await api('/admin/auth/logout', 'POST', {});
          if (version !== generation.current) return;
          generation.current++;
          setStatus({ kind: 'signed-out', loggedOut: true });
        });
      } finally {
        logoutPending.current = false;
      }
    });
  }

  if (logout.busy) return <ConsoleAccess title="管理后台"><LoadingIndicator message="正在退出后台…" /></ConsoleAccess>;
  if (status.kind === 'failed') return <ConsoleAccess title="管理后台">
    <Feedback error={status.error} />
    <p className="console-help">暂时无法验证管理员身份。</p>
    <button className="soft-button" type="button" onClick={() => {
      setStatus({ kind: 'loading' });
      setRefresh((attempt) => attempt + 1);
    }}>重试</button>
  </ConsoleAccess>;
  if (status.kind === 'signed-out' && route === 'login') return <AdminLogin expired={!!status.expired} onLogin={(admin) => {
    setStatus({ kind: 'signed-in', admin, version: ++generation.current });
  }} />;
  if (status.kind === 'signed-in' && route !== 'login') return <ConsoleManager section={route} admin={status.admin}
    request={request} onLogout={submitLogout} logoutError={logout.error} />;
  return <ConsoleAccess title="管理后台"><LoadingIndicator message="正在验证管理员身份…" /></ConsoleAccess>;
}
