import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GameSummary, Player, PublicRoom, RoomView, Session } from '../shared/platform.ts';
import { AdminPage } from './admin.tsx';
import { AccountPage, AuthPage, ResultsPage, authViews } from './account.tsx';
import type { AuthView } from './account.tsx';
import { api, errorText, useQuery, useTask } from './api.ts';
import { Feedback, Page } from './components.tsx';
import { CreateRoomPage, InvitePage, RoomAddressPage, RoomPage } from './rooms.tsx';
import { createRoomUrl, gameUrl, pagePath, pathSegment, roomUrl } from './routes.ts';
import brandMark from './assets/VanillaClub.png';
import { gameCover } from './game-art.ts';
import './styles.css';

function GameDirectory() {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const available = games.data?.games.filter((game) => game.default) ?? [];
  return <div className="lobby">
    <header className="lobby-heading"><h1>主页</h1></header>
    <Feedback error={games.error} />
    {!games.data && !games.error && <p role="status">正在加载游戏目录…</p>}
    {games.data && available.length === 0 && <p>还没有开放的游戏。</p>}
    {available.length > 0 && <ul className="game-directory">
      {available.map((game) => {
        const cover = gameCover(game);
        return <li key={game.id}>
          <a className="game-card" href={gameUrl(game.id)}>
            {cover ? <img src={cover} alt="" /> : <span className="game-card-cover"><NavIcon name="games" /></span>}
            <strong>{game.name}</strong>
          </a>
        </li>;
      })}
    </ul>}
  </div>;
}

function Lobby({ game, player, canStart, onPlayer }: {
  game: GameSummary;
  player: Player | null;
  canStart: boolean;
  onPlayer: (player: Player | null) => void;
}) {
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const task = useTask();
  const joinTask = useTask();
  const matchTask = useTask();
  const rooms = publicRooms.data?.rooms.filter((room) => room.game.id === game.id);
  const cover = gameCover(game);
  async function joinRoom(path: string, input: object) {
    const room = await api<RoomView>(path, 'POST', input);
    location.assign(roomUrl(room.game.id, room.number, room.status === 'started'));
  }
  return <div className="lobby">
    <header className="lobby-heading"><h1 id="lobby-heading">{game.name}大厅</h1>
      {player && <p>欢迎回来，{player.displayName}。</p>}
    </header>
    {cover && <img className="lobby-cover" src={cover} alt="" />}
    <div className="room-actions lobby-actions">
      {!player && canStart && <>
        <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
          onPlayer((await api<Session>('/auth/guest', 'POST', {})).player);
        })}>{task.busy ? '正在进入…' : '以游客身份进入'}</button>
        <a className="soft-button" href="/login">登录</a>
      </>}
      {player && <>
        <button className="primary" type="button" disabled={matchTask.busy} onClick={() => void matchTask.run(() => joinRoom('/match', { gameId: game.id }))}>快速匹配</button>
        <a className="soft-button" href={createRoomUrl(game.id)}>创建房间</a>
      </>}
      <a className="soft-button" href={`${gameUrl(game.id)}/invite`}>使用邀请码</a>
    </div>
    <Feedback error={task.error || matchTask.error} />
    <section className="room-section" aria-labelledby="rooms-heading">
      <h2 id="rooms-heading">公开房间</h2>
      <Feedback error={publicRooms.error || joinTask.error} />
      {!publicRooms.data && !publicRooms.error && <p role="status">正在读取公开房间…</p>}
      {rooms?.length === 0 && <p>当前没有等待加入的公开房间。</p>}
      {!!rooms?.length && <ul className="game-list lobby-rooms">
        {rooms.map((room) => <li key={room.id}>
          <a href={roomUrl(room.game.id, room.number)}><strong>{room.name}</strong></a><span>{room.occupied} / {room.capacity} 人</span>
          {player && <button className="soft-button" type="button" disabled={joinTask.busy} onClick={() => void joinTask.run(() => joinRoom(`/rooms/${room.id}/join`, {}))}>加入</button>}
        </li>)}
      </ul>}
    </section>
  </div>;
}

function GameLobby({ gameId, ...props }: Omit<Parameters<typeof Lobby>[0], 'game'> & { gameId: string }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const game = games.data?.games.find((entry) => entry.id === gameId && entry.default);
  useEffect(() => {
    if (game) document.title = `${game.name}大厅 · VanillaGame`;
  }, [game]);
  if (game) return <Lobby game={game} {...props} />;
  if (!games.data && !games.error) return <p role="status">正在加载游戏…</p>;
  return <Page title="游戏大厅"><Feedback error={games.error || '此游戏目前未开放。'} /></Page>;
}

const path = pagePath();
const [, routeRoot, routeKind, routeTarget, inviteCode, extra] = path.split('/');
const gameId = pathSegment(routeRoot);
const roomNumber = pathSegment(routeTarget);
const legacyRoomId = routeRoot === 'rooms' && !routeTarget ? pathSegment(routeKind) : '';
const authView = authViews.find((view): view is AuthView => path === `/${view}`);
const navigationPreference = 'vanillagame.navigation-collapsed';

const iconPaths = {
  games: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  rooms: 'M4 6h16v14H4z M8 6V3h8v3 M4 11h16',
  results: 'M3 21h18 M6 17v-4 M12 17V9 M18 17V5',
  account: 'M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z',
  admin: 'M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z M9 12l2 2 4-4',
  sidebar: 'M3 4h18v16H3z M9 4v16',
};

function NavIcon({ name }: { name: keyof typeof iconPaths }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={iconPaths[name]} />
  </svg>;
}

function WorkspaceNav({ player, collapsed, onToggle }: { player: Player | null; collapsed: boolean; onToggle: () => void }) {
  const [anchor, setAnchor] = useState(() => location.hash.slice(1));
  useEffect(() => {
    const sync = () => setAnchor(location.hash.slice(1));
    addEventListener('hashchange', sync);
    return () => removeEventListener('hashchange', sync);
  }, []);
  const account = path === '/account';
  const links: { icon: keyof typeof iconPaths; label: string; href: string; current?: 'page' | 'location' }[] = [
    { icon: 'games', label: '主页', href: '/', current: path === '/' ? 'page' : undefined },
    ...(player ? [
      { icon: 'rooms', label: '我的对局', href: '/account#my-rooms-heading', current: account && anchor === 'my-rooms-heading' ? 'location' : undefined },
      { icon: 'results', label: '战绩', href: '/account#results-heading', current: routeRoot === 'results' || (account && anchor === 'results-heading') ? 'location' : undefined },
    ] as const : []),
    { icon: 'account', label: '账户', href: '/account', current: account && !anchor ? 'page' : undefined },
    ...(player?.role === 'admin' ? [{ icon: 'admin', label: '管理', href: '/console', current: path === '/console' ? 'page' : undefined }] as const : []),
  ];
  return <nav className="workspace-nav" aria-label="主要导航">
    <button type="button" className="nav-toggle" aria-controls="workspace-nav-links" aria-expanded={!collapsed}
      aria-label={collapsed ? '展开导航' : '收起导航'} onClick={onToggle}><NavIcon name="sidebar" /></button>
    <div id="workspace-nav-links" className="workspace-nav-links">
      {links.map(({ icon, label, href, current }) => <a key={href} href={href} aria-label={label} title={label} aria-current={current}>
        <NavIcon name={icon} /><span>{label}</span>
      </a>)}
    </div>
  </nav>;
}

function initialCollapse() {
  try {
    const saved = localStorage.getItem(navigationPreference);
    if (saved !== null) return saved === 'true';
  } catch {
    // The session can still toggle navigation when storage is unavailable.
  }
  return matchMedia('(max-width: 767px)').matches;
}

function GuestAccount({ onPlayer }: { onPlayer: (player: Player | null) => void }) {
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{ attempt: number; message: string }>();
  const onReady = useRef(onPlayer);

  useEffect(() => {
    let active = true;
    void api<Session>('/auth/guest', 'POST', {}).then(({ player }) => {
      if (active) onReady.current(player);
    }).catch((error: unknown) => {
      if (active) setFailure({ attempt, message: errorText(error) });
    });
    return () => { active = false; };
  }, [attempt]);

  return <Page title="我的账户"><div className="panel form-panel">
    {failure?.attempt === attempt ? <>
      <Feedback error={failure.message} />
      <button className="soft-button" type="button" onClick={() => setAttempt(attempt + 1)}>重试</button>
    </> : <p role="status">正在创建游客会话…</p>}
  </div></Page>;
}

function App() {
  const session = useQuery<Session>('/session');
  const [updated, setUpdated] = useState<Session | null>(null);
  const [collapsed, setCollapsed] = useState(initialCollapse);
  const player = updated ? updated.player : session.data?.player ?? null;
  const onPlayer = (next: Player | null) => setUpdated({ player: next });
  const loading = !session.data && !session.error && !updated;
  const canStart = Boolean(session.data || updated);

  function toggleNavigation() {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(navigationPreference, String(next));
    } catch {
      // The current toggle still applies if the browser restricts storage.
    }
  }

  let content;
  if (path === '/') content = <GameDirectory />;
  else if (routeRoot === 'results' && routeKind && !routeTarget) content = <ResultsPage playerId={pathSegment(routeKind)} />;
  else if (path === '/console') content = <AdminPage player={player} loading={loading} />;
  else if (gameId && routeKind === 'lobby' && routeTarget === 'create' && !inviteCode) content = <CreateRoomPage gameId={gameId} player={player} loading={loading} />;
  else if (gameId && routeKind === 'lobby' && routeTarget === 'invite' && !inviteCode) content = <InvitePage gameId={gameId} player={player} loading={loading} onPlayer={onPlayer} />;
  else if (gameId && routeKind === 'lobby' && !routeTarget) content = <GameLobby gameId={gameId} player={player} canStart={canStart} onPlayer={onPlayer} />;
  else if (path === '/invite' || path === '/invite/resume') content = <InvitePage returning={path === '/invite/resume'} player={player} loading={loading} onPlayer={onPlayer} />;
  else if (gameId && roomNumber && routeKind === 'room' && inviteCode && !extra) {
    content = <InvitePage gameId={gameId} roomNumber={roomNumber} inviteCode={pathSegment(inviteCode)} player={player} loading={loading} onPlayer={onPlayer} />;
  }
  else if (gameId && roomNumber && (routeKind === 'room' || routeKind === 'game') && !inviteCode) {
    content = <RoomAddressPage gameId={gameId} number={roomNumber} player={player} loading={loading} onPlayer={onPlayer}
      renderLobby={(game) => <Lobby game={game} player={player} canStart={canStart} onPlayer={onPlayer} />} />;
  }
  else if (legacyRoomId) {
    content = loading ? <p role="status">正在读取房间…</p>
      : player ? <RoomPage key={`${legacyRoomId}:${player.id}`} id={legacyRoomId} player={player} renderLobby={(game) => <Lobby game={game} player={player} canStart={canStart} onPlayer={onPlayer} />} />
        : <Page title="房间"><div className="panel form-panel"><p>请用有座位的原身份进入房间。</p><a href="/login">登录账号</a></div></Page>;
  }
  else if (path === '/account') content = loading
    ? <p role="status">正在读取账户…</p>
    : player ? <AccountPage player={player} onPlayer={onPlayer} />
      : session.data ? <GuestAccount onPlayer={onPlayer} />
        : <Page title="我的账户"><button className="soft-button" type="button" onClick={() => location.reload()}>重试</button></Page>;
  else if (authView) content = <AuthPage view={authView} player={player} />;
  else content = <Page title="未找到页面"><p>请检查地址或从主页继续浏览。</p></Page>;

  return <div className="workbench" data-nav-collapsed={collapsed}>
    <a href="#main" className="skip-link">跳到主要内容</a>
    <header className="site-header">
      <div className="header-inner">
        <a href="/" className="brand" aria-label="VanillaGame">
          <img className="brand-mark" src={brandMark} alt="" width={28} height={28} />VanillaGame
        </a>
      </div>
    </header>
    <WorkspaceNav player={player} collapsed={collapsed} onToggle={toggleNavigation} />
    <main id="main" tabIndex={-1} className="shell">
      <Feedback error={session.error} />
      {content}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
