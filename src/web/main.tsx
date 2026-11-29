import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GameSummary, Player, PublicRoom, Session } from '../shared/platform.ts';
import { AdminPage } from './admin.tsx';
import { AccountPage, AuthPage, ResultsPage, authViews } from './account.tsx';
import type { AuthView } from './account.tsx';
import { api, useQuery, useTask } from './api.ts';
import { Feedback, Page, roomUrl } from './components.tsx';
import { CreateRoomPage, InvitePage, RoomPage } from './rooms.tsx';
import brandMark from './assets/VanillaClub.png';
import lobbyTable from './assets/lobby-table.webp';
import './styles.css';

function Lobby({ player, canStart, onPlayer }: { player: Player | null; canStart: boolean; onPlayer: (player: Player | null) => void }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const task = useTask();
  const joinTask = useTask();
  const matchTask = useTask();
  const defaults = games.data?.games.filter((game) => game.default) ?? [];
  async function joinRoom(path: string, input: object) {
    const room = await api<{ id: string }>(path, 'POST', input);
    location.assign(roomUrl(room.id));
  }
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
      <div className="section-heading game-heading">
        <h2 id="games-heading">游戏</h2>
        {defaults.length > 0 && <a href="/?view=invite">使用邀请码</a>}
      </div>
      <div className="panel listing">
        <Feedback error={games.error} />
        <Feedback error={matchTask.error} />
        {!games.data && !games.error && <p role="status">正在加载游戏目录…</p>}
        {games.data && defaults.length === 0 && <p>还没有开放的游戏。</p>}
        {defaults.length > 0 && <ul className="game-list">
          {defaults.map((game) => <li key={game.id}>
            <div><strong>{game.name}</strong><p className="description">{game.minPlayers}–{game.maxPlayers} 人</p></div>
            {player && <div className="room-actions">
              <a className="primary" href={`/?view=create&game=${encodeURIComponent(game.id)}`}>创建房间</a>
              <button className="soft-button" type="button" disabled={matchTask.busy} onClick={() => void matchTask.run(() => joinRoom('/match', { gameId: game.id }))}>快速匹配</button>
            </div>}
          </li>)}
        </ul>}
      </div>
    </section>
    <section className="room-section panel listing" aria-labelledby="rooms-heading">
      <h2 id="rooms-heading">公开房间</h2>
      <Feedback error={publicRooms.error || joinTask.error} />
      {!publicRooms.data && !publicRooms.error && <p role="status">正在读取公开房间…</p>}
      {publicRooms.data?.rooms.length === 0 && <p>当前没有等待加入的公开房间。</p>}
      {Boolean(publicRooms.data?.rooms.length) && <ul className="game-list lobby-rooms">
        {publicRooms.data?.rooms.map((room) => <li key={room.id}>
          <div><strong>{room.name}</strong><p className="description">{room.game.name}（{room.occupied} / {room.capacity} 人）</p></div>
          {player && <button className="soft-button" type="button" disabled={joinTask.busy} onClick={() => void joinTask.run(() => joinRoom(`/rooms/${room.id}/join`, {}))}>加入</button>}
        </li>)}
      </ul>}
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
  else if (view === 'create') content = <CreateRoomPage gameId={params.get('game') ?? ''} player={player} loading={loading} />;
  else if (view === 'invite') content = <InvitePage player={player} loading={loading} onPlayer={onPlayer} />;
  else if (view === 'room') {
    const id = params.get('id') ?? '';
    content = loading ? <p className="page" role="status">正在读取房间…</p>
      : player ? <RoomPage key={`${id}:${player.id}`} id={id} player={player} />
        : <Page title="房间"><div className="panel form-panel"><p>请用有座位的原身份进入房间。</p><a href="/?view=login">登录账号</a></div></Page>;
  }
  else if (view === 'account') content = loading
    ? <p className="page" role="status">正在读取账户…</p>
    : player ? <AccountPage player={player} onPlayer={onPlayer} /> : <AuthPage view="login" />;
  else if (authViews.includes(view as AuthView)) content = <AuthPage view={view as AuthView} player={player} />;
  else content = <Lobby player={player} canStart={Boolean(session.data || updated)} onPlayer={onPlayer} />;

  return <>
    <a href="#main" className="skip-link">跳到主要内容</a>
    <header className="site-header">
      <div className="header-inner">
        <a href="/" className="brand" aria-label="VanillaGame 大厅">
          <img className="brand-mark" src={brandMark} alt="" width={28} height={28} />VanillaGame
        </a>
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
