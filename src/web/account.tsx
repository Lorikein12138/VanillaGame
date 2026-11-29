import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { MyRoomsPage, PausedMatch, Player, Results, Session } from '../shared/platform.ts';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import { Feedback, Page, PauseDeadline } from './components.tsx';
import { localResults, mergeResults, outcomeLabels } from './results.ts';
import { resultsUrl, roomUrl } from './routes.ts';

export const authViews = ['login', 'register', 'verify', 'forgot', 'reset'] as const;
export type AuthView = typeof authViews[number];

const authCopy = {
  login: { heading: '登录账号', intro: '在这台设备上继续使用你的 VanillaGame 账号。', action: '登录' },
  register: { heading: '注册账号', intro: '验证邮箱后即可在其他设备上登录。', action: '发送验证邮件' },
  verify: { heading: '验证邮箱', intro: '输入注册时设置的密码，完成邮箱验证。', action: '验证并登录' },
  forgot: { heading: '找回密码', intro: '输入注册邮箱，接收重设密码的链接。', action: '发送重设链接' },
  reset: { heading: '重设密码', intro: '设置新的密码后，其他设备需重新登录。', action: '保存新密码' },
};

export function AuthPage({ view, player, onLogin, onCancel }: {
  view: AuthView; player?: Player | null; onLogin?: (player: Player | null) => void; onCancel?: () => void;
}) {
  const task = useTask();
  const copy = authCopy[view];
  const linkForm = view === 'verify' || view === 'reset';
  const newPassword = view === 'register' || view === 'reset';
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  const missingToken = linkForm && !token;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const email = field(data, 'email');
      const password = field(data, 'password');
      switch (view) {
        case 'register':
          await api('/auth/register', 'POST', { email, password, displayName: field(data, 'displayName') });
          return '验证邮件已发送。请打开邮箱中的链接完成注册。';
        case 'forgot':
          await api('/auth/request-password-reset', 'POST', { email });
          return '如果此邮箱已注册，你将收到一封重设密码的邮件。';
        case 'reset':
          await api('/auth/reset-password', 'POST', { token, password });
          location.replace('/login');
          return;
        case 'verify':
          await api('/auth/verify-email', 'POST', { token, password });
          location.replace('/account');
          return;
        case 'login': {
          const session = await api<Session>('/auth/login', 'POST', { email, password });
          if (onLogin) onLogin(session.player);
          else location.replace('/account');
          return;
        }
      }
    });
  }

  if (player?.kind === 'account' && (view === 'login' || view === 'register')) return <Page title={copy.heading}>
    <div className="panel form-panel"><p>当前已登录 {player.displayName}。</p><a href="/account">查看账户</a></div>
  </Page>;

  return <Page title={copy.heading} intro={copy.intro}>
    <div className="panel form-panel">
      <Feedback error={missingToken ? '链接缺少验证凭证，请重新申请。' : task.error} notice={task.notice} />
      {!missingToken && <form onSubmit={submit}>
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
          <button className="primary" type="submit">{task.busy ? '处理中…' : copy.action}</button>
        </fieldset>
      </form>}
      <div className="form-links">
        {onCancel && <button className="text-button" type="button" onClick={onCancel}>返回上一步</button>}
        {view !== 'login' && <a href="/login">返回登录</a>}
        {(view === 'login' || view === 'verify') && <a href="/register">注册账号</a>}
        {(view === 'login' || view === 'reset') && <a href="/forgot">找回密码</a>}
      </div>
    </div>
  </Page>;
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function ResultPanel({ data, error }: { data?: Results; error?: string }) {
  return <div className="panel listing">
    <Feedback error={error} />
    {!data && !error && <p role="status">正在读取战绩…</p>}
    {data?.results.length === 0 && <p>暂无对局记录。</p>}
    {data && data.results.length > 0 && <ul className="results-list">
      {data.results.map((result) => <li key={result.matchId}>
        <div><strong>{result.gameName}</strong><time dateTime={result.finishedAt}>{dateFormat.format(new Date(result.finishedAt))}</time></div>
        <span>{outcomeLabels[result.outcome]}</span>
      </li>)}
    </ul>}
  </div>;
}

export function ResultsPage({ playerId }: { playerId: string }) {
  const query = useQuery<Results>(`/users/${encodeURIComponent(playerId)}/results`);
  const title = query.data ? `${query.data.displayName}的战绩` : '战绩';
  return <Page title={title}><ResultPanel {...query} /></Page>;
}

function MyRoomsPanel({ viewerId }: { viewerId: string }) {
  const [request, setRequest] = useState<{ cursor: string | null } | null>({ cursor: null });
  const [data, setData] = useState<MyRoomsPage>();
  const [error, setError] = useState('');
  const [sessionChanged, setSessionChanged] = useState(false);

  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    const path = request.cursor ? `/me/rooms?cursor=${encodeURIComponent(request.cursor)}` : '/me/rooms';
    function invalidateSession() {
      setData(undefined);
      setError('');
      setSessionChanged(true);
    }
    void api<MyRoomsPage>(path, 'GET', undefined, abort.signal).then((page) => {
      if (abort.signal.aborted) return;
      if (page.viewerId !== viewerId) {
        invalidateSession();
        return;
      }
      setData((current) => ({ ...page, rooms: [...(current?.rooms ?? []), ...page.rooms] }));
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) invalidateSession();
      else setError(errorText(failure));
    }).finally(() => {
      if (!abort.signal.aborted) setRequest(null);
    });
    return () => abort.abort();
  }, [request, viewerId]);

  function loadMore() {
    if (request) return;
    setError('');
    setRequest({ cursor: data?.nextCursor ?? null });
  }

  return <section aria-labelledby="my-rooms-heading">
    <h2 id="my-rooms-heading">我的房间</h2>
    <div className="panel listing">
      <Feedback error={error} />
      {!data && request && !sessionChanged && <p role="status">正在读取我的房间…</p>}
      {sessionChanged && <>
        <Feedback error="当前会话已变化或失效，请重新加载账户。" />
        <a className="soft-button" href="/account">重新加载账户</a>
      </>}
      {data?.rooms.length === 0 && <p>当前没有可返回的房间或进行中的对局。</p>}
      {!!data?.rooms.length && <ul className="game-list my-rooms">
        {data.rooms.map((room) => <li key={room.roomId}>
          <div>
            <strong>{room.roomName}</strong>
            <p className="description">{room.gameName} · 版本 {room.gameVersion} · {room.status === 'waiting' ? '等候开局' : '对局进行中'}</p>
          </div>
          {room.availability === 'available' ? <a className="soft-button" href={roomUrl(room.gameId, room.roomNumber, room.status === 'active')}>
            {room.status === 'waiting' ? '打开房间' : '返回对局'}
          </a> : <p>{room.availability === 'disabled' ? '此游戏已停用' : '原游戏版本暂不可用'}</p>}
        </li>)}
      </ul>}
      {(error || data?.nextCursor) && <button type="button" className="soft-button" disabled={!!request} onClick={loadMore}>
        {request ? '正在加载…' : error ? '重试' : '加载更多'}
      </button>}
    </div>
  </section>;
}

function PausedMatchesPanel() {
  const { data, error } = useQuery<{ matches: PausedMatch[] }>('/me/paused-matches');
  return <section aria-labelledby="paused-matches-heading">
    <h2 id="paused-matches-heading">待续对局</h2>
    <div className="panel listing">
      <Feedback error={error} />
      {!data && !error && <p role="status">正在读取待续对局…</p>}
      {data?.matches.length === 0 && <p>暂无待续对局。</p>}
      {data && data.matches.length > 0 && <ul className="game-list">
        {data.matches.map((entry) => <li key={entry.roomId}>
          <div>
            <strong>{entry.roomName}</strong>
            <p className="description">{entry.gameName} · 版本 {entry.gameVersion} · {entry.phase === 'paused' ? '已暂停' : '正在召回原玩家'}</p>
            <PauseDeadline deadline={entry.deadline} />
          </div>
          {entry.available ? <a className="soft-button" href={roomUrl(entry.gameId, entry.roomNumber, true)}>打开对局</a>
            : <p>当前不可续局</p>}
        </li>)}
      </ul>}
    </div>
  </section>;
}

export function AccountPage({ player, onPlayer }: { player: Player; onPlayer: (player: Player | null) => void }) {
  const results = useQuery<Results>('/me/results');
  const local = localResults(player.id);
  const visibleResults = results.data || local.length
    ? { displayName: player.displayName, results: mergeResults(results.data?.results ?? [], local) }
    : undefined;
  const task = useTask();
  const logout = useTask();
  const isAccount = player.kind === 'account';

  useEffect(() => {
    const section = location.hash.slice(1);
    if (section === 'my-rooms-heading' || section === 'results-heading') {
      document.getElementById(section)?.scrollIntoView();
    }
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const input = { displayName: field(data, 'displayName'), ...(isAccount ? { resultsPublic: data.has('resultsPublic') } : {}) };
      const session = await api<Session>('/me', 'PATCH', input);
      onPlayer(session.player);
      return '资料已保存。';
    });
  }

  return <Page title="我的账户" intro={player.email || '游客会话仅在当前浏览器可用。'}>
    <div className="account-layout">
      <section aria-labelledby="profile-heading">
        <h2 id="profile-heading">个人资料</h2>
        <div className="panel form-panel">
          <Feedback error={task.error} notice={task.notice} />
          <form onSubmit={submit}>
            <fieldset disabled={task.busy}>
              <label className="field">昵称<input name="displayName" autoComplete="nickname" defaultValue={player.displayName} maxLength={limits.name} required /></label>
              {isAccount && <label className="check-field"><input name="resultsPublic" type="checkbox" defaultChecked={player.resultsPublic} />允许其他人查看我的战绩</label>}
              <button className="primary" type="submit">{task.busy ? '正在保存…' : '保存资料'}</button>
            </fieldset>
          </form>
          <div className="form-links">
            {!isAccount && <><a href="/login">登录账号</a><a href="/register">注册账号</a></>}
            {player.role === 'admin' && <a href="/console">管理后台</a>}
            <button className="text-button" type="button" disabled={logout.busy} onClick={() => void logout.run(async () => {
              await api('/auth/logout', 'POST', {});
              location.assign('/');
            })}>退出{isAccount ? '登录' : '游客会话'}</button>
          </div>
          <Feedback error={logout.error} />
        </div>
      </section>
      <section aria-labelledby="results-heading">
        <div className="section-heading">
          <h2 id="results-heading">我的战绩</h2>
          {isAccount && player.resultsPublic && <a href={resultsUrl(player.id)}>公开战绩页</a>}
        </div>
        <ResultPanel data={visibleResults} error={results.error} />
      </section>
      <MyRoomsPanel key={player.id} viewerId={player.id} />
      <PausedMatchesPanel key={player.id} />
    </div>
  </Page>;
}
