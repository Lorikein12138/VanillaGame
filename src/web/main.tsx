import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GameSummary, Player, PublicRoom, Session } from '../shared/platform.ts';
import { AdminPage } from './admin.tsx';
import { AccountPage, AuthPage, ResultsPage, authViews } from './account.tsx';
import type { AuthView } from './account.tsx';
import { api, useQuery, useTask } from './api.ts';
import { paperPaths } from '../shared/paper-paths.ts';
import { Feedback, Page, roomUrl } from './components.tsx';
import { CreateRoomPage, InvitePage, RoomPage } from './rooms.tsx';
import brandMark from './assets/VanillaClub.png';
import paperHero from './assets/paper-hero.webp';
import './styles.css';

function Lobby({ player, canStart, onPlayer }: { player: Player | null; canStart: boolean; onPlayer: (player: Player | null) => void }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const task = useTask();
  const joinTask = useTask();
  const matchTask = useTask();
  const defaults = games.data?.games.filter((game) => game.default) ?? [];
  const featured = defaults.find((game) => game.id === paperPaths.id);
  const otherGames = defaults.filter((game) => game.id !== featured?.id);
  async function joinRoom(path: string, input: object) {
    const room = await api<{ id: string }>(path, 'POST', input);
    location.assign(roomUrl(room.id));
  }
  function gameActions(game: GameSummary) {
    return <div className="room-actions lobby-actions">
      {player && <>
        <button className="primary" type="button" disabled={matchTask.busy} onClick={() => void matchTask.run(() => joinRoom('/match', { gameId: game.id }))}>快速匹配</button>
        <a className="soft-button" href={`/?view=create&game=${encodeURIComponent(game.id)}`}>创建房间</a>
      </>}
      {game.id === featured?.id && <a className="soft-button" href="/?view=invite">使用邀请码</a>}
    </div>;
  }
  return <div className="lobby">
    <header className="lobby-heading"><h1 id="lobby-heading">游戏大厅</h1>
      <p>{player ? <>欢迎回来，{player.displayName}。</> : '和朋友围桌开局，留下每场对局的战绩。'}</p>
    </header>
    <section className="hero" aria-labelledby="featured-heading">
      <div className="hero-copy">
        <h2 id="featured-heading">{paperPaths.name}</h2>
        <span className="hero-rule" aria-hidden="true" />
      </div>
      <img className="table-art" src={paperHero} alt="" />
    </section>
    {!player && canStart && <div className="hero-actions">
      <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
        const session = await api<Session>('/auth/guest', 'POST', {});
        onPlayer(session.player);
      })}>{task.busy ? '正在进入…' : '以游客身份进入'}</button>
      <a className="soft-button" href="/?view=login">登录</a>
    </div>}
    <Feedback error={task.error || games.error || matchTask.error} />
    {!games.data && !games.error && <p role="status">正在加载游戏目录…</p>}
    {games.data && defaults.length === 0 && <p className="description">还没有开放的游戏。</p>}
    {featured && gameActions(featured)}
    {!!otherGames.length && <section className="game-section" aria-labelledby="games-heading">
      <div className="section-heading game-heading"><h2 id="games-heading">游戏</h2>
        {!featured && <a href="/?view=invite">使用邀请码</a>}
      </div>
      <div className="panel listing">
        <ul className="game-list">
          {otherGames.map((game) => <li key={game.id}>
            <div><strong>{game.name}</strong><p className="description">{game.minPlayers}–{game.maxPlayers} 人</p></div>
            {player && gameActions(game)}
          </li>)}
        </ul>
      </div>
    </section>}
    <section className="room-section" aria-labelledby="rooms-heading">
      <h2 id="rooms-heading">公开房间</h2>
      <Feedback error={publicRooms.error || joinTask.error} />
      {!publicRooms.data && !publicRooms.error && <p role="status">正在读取公开房间…</p>}
      {publicRooms.data?.rooms.length === 0 && <p>当前没有等待加入的公开房间。</p>}
      {Boolean(publicRooms.data?.rooms.length) && <ul className="game-list lobby-rooms">
        {publicRooms.data?.rooms.map((room) => <li key={room.id}>
          <strong>{room.name}</strong><span className="lobby-room-game">{room.game.name}</span><span>{room.occupied} / {room.capacity} 人</span>
          {player && <button className="soft-button" type="button" disabled={joinTask.busy} onClick={() => void joinTask.run(() => joinRoom(`/rooms/${room.id}/join`, {}))}>加入</button>}
        </li>)}
      </ul>}
    </section>
  </div>;
}

const params = new URLSearchParams(location.search);
const view = params.get('view') || '';
const resultPlayer = params.get('player') || '';

function WorkspaceNav({ player }: { player: Player | null }) {
  const [section, setSection] = useState(() => location.hash.slice(1));
  useEffect(() => {
    const sync = () => setSection(location.hash.slice(1));
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  const account = view === 'account';
  const lobbyActive = view !== 'results' && view !== 'account' && view !== 'admin' && !authViews.includes(view as AuthView);
  return <nav className="workspace-nav" aria-label="主要导航">
    <a href="/" aria-current={lobbyActive ? 'page' : undefined}>游戏大厅</a>
    {player && <>
      <a href="/?view=account#my-rooms-heading" aria-current={account && section === 'my-rooms-heading' ? 'location' : undefined}>我的对局</a>
      <a href="/?view=account#results-heading" aria-current={view === 'results' || (account && section === 'results-heading') ? 'location' : undefined}>战绩</a>
    </>}
    <a href="/?view=account" aria-current={account && !section ? 'page' : undefined}>账户</a>
    {player?.role === 'admin' && <a href="/?view=admin" aria-current={view === 'admin' ? 'page' : undefined}>管理</a>}
  </nav>;
}

function App() {
  const session = useQuery<Session>('/session');
  const [updated, setUpdated] = useState<Session | null>(null);
  const player = updated?.player ?? (updated ? null : session.data?.player ?? null);
  const onPlayer = (next: Player | null) => setUpdated({ player: next });
  const loading = !session.data && !session.error && !updated;
  const lobby = <Lobby player={player} canStart={Boolean(session.data || updated)} onPlayer={onPlayer} />;

  let content;
  if (view === 'results') content = <ResultsPage playerId={resultPlayer} />;
  else if (view === 'admin') content = <AdminPage player={player} loading={loading} />;
  else if (view === 'create') content = <CreateRoomPage gameId={params.get('game') ?? ''} player={player} loading={loading} />;
  else if (view === 'invite') content = <InvitePage player={player} loading={loading} onPlayer={onPlayer} />;
  else if (view === 'room') {
    const id = params.get('id') ?? '';
    content = loading ? <p className="page" role="status">正在读取房间…</p>
      : player ? <RoomPage key={`${id}:${player.id}`} id={id} player={player} lobby={lobby} />
        : <Page title="房间"><div className="panel form-panel"><p>请用有座位的原身份进入房间。</p><a href="/?view=login">登录账号</a></div></Page>;
  }
  else if (view === 'account') content = loading
    ? <p className="page" role="status">正在读取账户…</p>
    : player ? <AccountPage player={player} onPlayer={onPlayer} /> : <AuthPage view="login" />;
  else if (authViews.includes(view as AuthView)) content = <AuthPage view={view as AuthView} player={player} />;
  else content = lobby;

  return <div className="workbench">
    <a href="#main" className="skip-link">跳到主要内容</a>
    <header className="site-header">
      <div className="header-inner">
        <a href="/" className="brand" aria-label="VanillaGame 大厅">
          <img className="brand-mark" src={brandMark} alt="" width={28} height={28} />VanillaGame
        </a>
      </div>
    </header>
    <WorkspaceNav player={player} />
    <main id="main" tabIndex={-1} className="shell">
      <Feedback error={session.error} />
      {content}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
