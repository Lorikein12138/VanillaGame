import { useEffect, useId, useRef } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { Player, Session } from '../shared/platform.ts';
import { api, field, useTask } from './api.ts';
import { Feedback, LoadingButton, Page } from './components.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { changeSession } from './session.ts';

export type AuthView = 'login' | 'register' | 'verify' | 'forgot' | 'reset';

const authCopy = {
  login: { heading: '登录账号', intro: '在这台设备上继续使用你的 VanillaGame 账号。', action: '登录' },
  register: { heading: '注册账号', intro: '验证邮箱后即可在其他设备上登录。', action: '发送验证邮件' },
  verify: { heading: '验证邮箱', intro: '输入注册时设置的密码，完成邮箱验证。', action: '验证并登录' },
  forgot: { heading: '找回密码', intro: '输入注册邮箱，接收重设密码的链接。', action: '发送重设链接' },
  reset: { heading: '重设密码', intro: '修改后，其他设备须重新登录。', action: '保存新密码' },
};

export function AuthPage({ view, player, onLogin, modal }: {
  view: AuthView; player?: Player | null; onLogin: (player: Player | null) => void;
  modal?: { title: string; onCancel: () => void };
}) {
  const task = useTask();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const copy = authCopy[view];
  const linkForm = view === 'verify' || view === 'reset';
  const newPassword = view === 'register' || view === 'reset';
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  const missingToken = linkForm && !token;
  const formError = typeof task.error === 'string' ? task.error : task.error.text;
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    element.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
  }, []);
  function closeModal() {
    dialog.current?.close();
    modal?.onCancel();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const continueHere = navigationForCurrentPage();
    void task.run(async () => {
      const email = field(data, 'email');
      const password = field(data, 'password');
      switch (view) {
        case 'register':
          await changeSession(() => api('/auth/register', 'POST', { email, password, displayName: field(data, 'displayName') }));
          return '验证邮件已发送。请打开邮箱中的链接完成注册。';
        case 'forgot':
          await api('/auth/request-password-reset', 'POST', { email });
          return '如果此邮箱已注册，你将收到一封重设密码的邮件。';
        case 'reset':
          return changeSession(async () => {
            const session = await api<Session>('/auth/reset-password', 'POST', { token, password });
            onLogin(session.player);
            continueHere('/login', { replace: true });
          });
        case 'verify':
        case 'login':
          return changeSession(async () => {
            const session = view === 'verify'
              ? await api<Session>('/auth/verify-email', 'POST', { token, password })
              : await api<Session>('/auth/login', 'POST', { email, password });
            dialog.current?.close();
            onLogin(session.player);
            if (!modal) continueHere('/account', { replace: true });
          });
      }
    });
  }

  if (player?.kind === 'account' && (view === 'login' || view === 'register')) return <Page className="auth-page" title={copy.heading}>
    <div className="panel form-panel"><p>当前已登录 {player.displayName}。</p><a href="/account">查看账户</a></div>
  </Page>;

  const form = <>
    <Feedback notice={task.notice} />
    {missingToken ? <p className="auth-error" role="alert">链接缺少验证凭证，请重新申请。</p> : <form onSubmit={submit}>
      <fieldset disabled={task.busy}>
        {view === 'register' && <label className="field">昵称
          <input name="displayName" autoComplete="nickname" maxLength={limits.name} required defaultValue={player?.displayName} />
        </label>}
        {!linkForm && <label className="field">邮箱
          <input name="email" type="email" autoComplete="email" maxLength={254} required />
        </label>}
        {view !== 'forgot' && <label className="field">{view === 'reset' ? '新密码' : '密码'}
          <input name="password" type="password" autoComplete={newPassword ? 'new-password' : 'current-password'}
            minLength={newPassword ? limits.passwordMin : undefined} maxLength={limits.passwordMax} aria-describedby={newPassword ? 'password-hint' : undefined} required />
          {newPassword && <span className="field-help" id="password-hint">至少 {limits.passwordMin} 个字符。</span>}
        </label>}
        {formError && <p className="auth-error" role="alert">{formError}</p>}
        <LoadingButton className="primary" type="submit" pending={task.busy} progress="正在处理账号请求…">{copy.action}</LoadingButton>
      </fieldset>
    </form>}
    <div className="form-links">
      {view !== 'login' && <a href="/login">返回登录</a>}
      {(view === 'login' || view === 'verify') && <a href="/register">注册账号</a>}
      {(view === 'login' || view === 'reset') && <a href="/forgot">找回密码</a>}
    </div>
  </>;
  if (modal) return <dialog className="room-entry-dialog" ref={dialog} aria-labelledby={title} onCancel={(event) => {
    event.preventDefault();
    if (!task.busy) closeModal();
  }}>
    <header><h2 id={title}>{modal.title}</h2><button className="soft-button" type="button" disabled={task.busy}
      onClick={closeModal}>取消</button></header>
    {form}
  </dialog>;
  return <Page title={copy.heading} intro={missingToken ? undefined : copy.intro} className={view === 'reset' ? 'auth-page reset-page' : 'auth-page'}>
    <section className="form-panel auth-panel" data-auth-view={view} aria-label={copy.heading}>{form}</section>
  </Page>;
}
