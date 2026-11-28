import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GameSummary, Player, Session } from '../shared/platform.ts';
import { AdminPage } from './admin.tsx';
import { AccountPage, AuthPage, ResultsPage, authViews } from './account.tsx';
import type { AuthView } from './account.tsx';
import { api, useQuery, useTask } from './api.ts';
import { Feedback } from './components.tsx';
import lobbyTable from './assets/lobby-table.webp';
import './styles.css';

function Lobby({ player, canStart, onPlayer }: { player: Player | null; canStart: boolean; onPlayer: (player: Player | null) => void }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const task = useTask();
  return <div className="lobby">
    <section className="hero" aria-labelledby="lobby-heading">
      <div className="hero-copy">
        <h1 id="lobby-heading">游戏大厅</h1>
        <p>{player ? <>欢迎回来，{player.displayName}。</> : '和朋友围桌开局，留下每场对局的战绩。'}</p>
        {!player && canStart && <div className="hero-actions">
          <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
            const session = await api<Session>('/auth/guest', 'POST', {});
            onPlayer(session.player);
          })}>{task.busy ? '正在进入…' : '以游客身份进入'}</button>
          <a className="soft-button" href="/?view=login">登录</a>
        </div>}
        <Feedback error={task.error} />
      </div>
      <img className="table-art" src={lobbyTable} alt="" width={720} height={480} />
    </section>
    <section className="game-section" aria-labelledby="games-heading">
      <h2 id="games-heading">游戏</h2>
      <div className="panel listing">
        <Feedback error={games.error} />
        {!games.data && !games.error && <p role="status">正在加载游戏目录…</p>}
        {games.data?.games.length === 0 && <p>还没有开放的游戏。</p>}
        {games.data && games.data.games.length > 0 && <ul className="game-list">
          {games.data.games.map((game) => <li key={game.id}><strong>{game.name}</strong><span>{game.minPlayers}–{game.maxPlayers} 人</span></li>)}
        </ul>}
      </div>
    </section>
    <section className="room-section panel listing" aria-labelledby="rooms-heading">
      <h2 id="rooms-heading">公开房间</h2>
      <p>当前没有等待加入的公开房间。</p>
    </section>
  </div>;
}

const params = new URLSearchParams(location.search);
const view = params.get('view') || '';
const resultPlayer = params.get('player') || '';

function App() {
  const session = useQuery<Session>('/session');
  const [updated, setUpdated] = useState<Session | null>(null);
  const player = updated?.player ?? (updated ? null : session.data?.player ?? null);
  const onPlayer = (next: Player | null) => setUpdated({ player: next });
  const loading = !session.data && !session.error && !updated;

  let content;
  if (view === 'results') content = <ResultsPage playerId={resultPlayer} />;
  else if (view === 'admin') content = <AdminPage player={player} loading={loading} />;
  else if (view === 'account') content = loading
    ? <p className="page" role="status">正在读取账户…</p>
    : player ? <AccountPage player={player} onPlayer={onPlayer} /> : <AuthPage view="login" />;
  else if (authViews.includes(view as AuthView)) content = <AuthPage view={view as AuthView} player={player} />;
  else content = <Lobby player={player} canStart={Boolean(session.data || updated)} onPlayer={onPlayer} />;

  return <>
    <a href="#main" className="skip-link">跳到主要内容</a>
    <header className="site-header">
      <div className="header-inner">
        <a href="/" className="brand" aria-label="VanillaGame 大厅"><span className="brand-mark" aria-hidden="true" />VanillaGame</a>
        <nav aria-label="主要导航">
          <a className="account-link" aria-current={view === 'account' ? 'page' : undefined} href="/?view=account">
            <span className="account-icon" aria-hidden="true" /><span>账户</span>
          </a>
        </nav>
      </div>
    </header>
    <main id="main" tabIndex={-1} className="shell">
      <Feedback error={session.error} />
      {content}
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
