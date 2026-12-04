import { useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { Player, Session } from '../shared/platform.ts';
import { api, field, useTask } from './api.ts';
import { Feedback, LoadingButton, Page } from './components.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { changeSession } from './session.ts';

export function AccountPage({ player, onPlayer }: { player: Player; onPlayer: (player: Player | null) => void }) {
  const task = useTask();
  const logout = useTask();
  const isAccount = player.kind === 'account';
  const [resultsPublic, setResultsPublic] = useState(player.resultsPublic);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const input = { displayName: field(data, 'displayName'), ...(isAccount ? { resultsPublic: data.has('resultsPublic') } : {}) };
      await changeSession(async () => {
        const session = await api<Session>('/me', 'PATCH', input);
        onPlayer(session.player);
      });
      return '资料已保存。';
    });
  }

  return <Page className="account-page" title="我的账户" intro="管理昵称、战绩可见性和当前登录状态。" workbench>
    <div className="account-layout">
      <div className="account-identity">
        <div>
          <strong>{player.displayName}</strong>
          <p>{player.email || '游客账号仅在当前浏览器可用。'}</p>
        </div>
        {!isAccount && <div className="account-actions">
          <a className="primary" href="/login">登录账号</a>
          <a className="soft-button" href="/register">注册账号</a>
        </div>}
      </div>
      <section className="account-profile" aria-labelledby="profile-heading">
        <h2 id="profile-heading">个人资料</h2>
        <Feedback error={task.error} notice={task.notice} />
        <form onSubmit={submit}>
          <fieldset disabled={task.busy}>
            <label className="field">昵称<input name="displayName" autoComplete="nickname" defaultValue={player.displayName} maxLength={limits.name} required /></label>
            {isAccount && <div className="account-privacy">
              <h3>战绩可见性</h3>
              <label className="switch-field">
                <input name="resultsPublic" type="checkbox" role="switch" checked={resultsPublic} onChange={(event) => setResultsPublic(event.currentTarget.checked)} aria-describedby="results-privacy-help" />
                <span>{resultsPublic ? '公开战绩' : '仅自己可见'}</span>
              </label>
              <p className="field-help" id="results-privacy-help">保存资料后生效。公开时，其他玩家可通过个人战绩页查看已完成对局。</p>
            </div>}
            <LoadingButton className="primary" type="submit" pending={task.busy} progress="正在保存资料…">保存资料</LoadingButton>
          </fieldset>
        </form>
      </section>
      <div className="account-session">
        <button className="text-button" type="button" disabled={logout.busy} onClick={() => void logout.run(async () => {
          const continueHere = navigationForCurrentPage();
          await changeSession(async () => {
            await api('/auth/logout', 'POST', {});
            onPlayer(null);
          });
          continueHere('/');
        })}>退出{isAccount ? '登录' : '游客会话'}</button>
        <Feedback error={logout.error} />
      </div>
    </div>
  </Page>;
}
