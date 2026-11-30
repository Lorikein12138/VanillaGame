import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { GameSummary, Player } from '../shared/platform.ts';
import type { AuthView } from './auth-page.tsx';
import { Feedback, Page } from './components.tsx';
import { NavIcon } from './nav-icon.tsx';
import { NoticeProvider } from './notices.tsx';
import { setupNavigation, useLocation } from './navigation.ts';
import { pathSegment } from './routes.ts';
import { useAppSession } from './session.ts';
import { FocusedGameContext } from './workbench-mode.ts';
import brandMark from './assets/VanillaClub.png';
import './styles.css';

const GameDirectory = lazy(() => import('./game-directory.tsx').then((page) => ({ default: page.GameDirectory })));
const GameLobby = lazy(() => import('./lobby.tsx').then((page) => ({ default: page.GameLobby })));
const Lobby = lazy(() => import('./lobby.tsx').then((page) => ({ default: page.Lobby })));
const AdminPage = lazy(() => import('./admin.tsx').then((page) => ({ default: page.AdminPage })));
const AccountPage = lazy(() => import('./account.tsx').then((page) => ({ default: page.AccountPage })));
const MyMatchesPage = lazy(() => import('./my-matches.tsx').then((page) => ({ default: page.MyMatchesPage })));
const OwnResultsPage = lazy(() => import('./results-page.tsx').then((page) => ({ default: page.OwnResultsPage })));
const ResultsPage = lazy(() => import('./results-page.tsx').then((page) => ({ default: page.ResultsPage })));
const AuthPage = lazy(() => import('./auth-page.tsx').then((page) => ({ default: page.AuthPage })));
const CreateRoomPage = lazy(() => import('./rooms.tsx').then((page) => ({ default: page.CreateRoomPage })));
const InvitePage = lazy(() => import('./rooms.tsx').then((page) => ({ default: page.InvitePage })));
const RoomAddressPage = lazy(() => import('./rooms.tsx').then((page) => ({ default: page.RoomAddressPage })));
const RoomPage = lazy(() => import('./rooms.tsx').then((page) => ({ default: page.RoomPage })));

const authViews: readonly AuthView[] = ['login', 'register', 'verify', 'forgot', 'reset'];
const navigationPreference = 'vanillagame.navigation-collapsed';
const compactViewport = '(max-width: 767px)';

function savedCollapse() {
  try {
    return localStorage.getItem(navigationPreference) === 'true';
  } catch {
    return false;
  }
}

function Workbench({ path, player, children }: { path: string; player: Player | null; children: ReactNode }) {
  const [desktopCollapsed, setDesktopCollapsed] = useState(savedCollapse);
  const [compact, setCompact] = useState(() => matchMedia(compactViewport).matches);
  const [compactOpen, setCompactOpen] = useState(false);
  const [focusedGame, setFocusedGame] = useState(false);
  const setGameMode = useCallback((active: boolean) => {
    setFocusedGame(active);
    if (active) setCompactOpen(false);
  }, []);
  const toggle = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const collapsed = compact ? !compactOpen : desktopCollapsed;
  const links = [
    { icon: 'games', label: '主页', href: '/' },
    { icon: 'rooms', label: '对局', href: '/matches' },
    { icon: 'results', label: '战绩', href: '/results' },
    { icon: 'account', label: '账户', href: '/account' },
    ...(player?.role === 'admin' ? [{ icon: 'admin', label: '管理', href: '/console' }] as const : []),
  ] as const;

  useEffect(() => {
    const query = matchMedia(compactViewport);
    function resize() {
      setCompact(query.matches);
      setCompactOpen(false);
    }
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (!compactOpen) return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        setCompactOpen(false);
        toggle.current?.focus();
      }
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [compactOpen]);

  function toggleSidebar() {
    if (compact) {
      setCompactOpen(!compactOpen);
      return;
    }
    const next = !desktopCollapsed;
    setDesktopCollapsed(next);
    try {
      localStorage.setItem(navigationPreference, String(next));
    } catch {
      // The active sidebar still responds when browser storage is unavailable.
    }
  }

  function closeOnLink(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) setCompactOpen(false);
  }

  function skipToContent(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setCompactOpen(false);
    requestAnimationFrame(() => {
      main.current?.focus({ preventScroll: true });
      main.current?.scrollIntoView();
    });
  }

  return <div className="workbench" data-nav-collapsed={collapsed} data-nav-overlay={!focusedGame && compactOpen} data-focused-game={focusedGame}>
    <a href="#main" className="skip-link" onClick={skipToContent}>跳到主要内容</a>
    {!focusedGame && <aside className="workspace-sidebar">
      <div className="sidebar-brand">
        <a href="/" className="brand" aria-label="VanillaGame" onClick={closeOnLink}>
          <img className="brand-mark" src={brandMark} alt="" width={26} height={26} /><span>VanillaGame</span>
        </a>
        <button ref={toggle} type="button" className="nav-toggle" aria-controls="workspace-nav-links" aria-expanded={!collapsed}
          aria-label={collapsed ? '展开导航' : '收起导航'} onClick={toggleSidebar}><NavIcon name={collapsed ? 'expand' : 'collapse'} /></button>
      </div>
      <nav id="workspace-nav-links" className="workspace-nav" aria-label="主要导航">
        {links.map(({ icon, label, href }) => <a key={href} href={href} aria-label={label} title={label} aria-current={path === href ? 'page' : undefined} onClick={closeOnLink}>
          <NavIcon name={icon} /><span>{label}</span>
        </a>)}
      </nav>
    </aside>}
    {!focusedGame && <button type="button" className="sidebar-scrim" aria-label="关闭侧栏" tabIndex={-1} onClick={() => {
      setCompactOpen(false);
      toggle.current?.focus();
    }} />}
    <main id="main" ref={main} tabIndex={-1} className="shell" inert={!focusedGame && compactOpen}>
      <FocusedGameContext.Provider value={setGameMode}>{children}</FocusedGameContext.Provider>
    </main>
  </div>;
}

function RouteView({ href, visited, children }: { href: string; visited: React.MutableRefObject<string>; children: ReactNode }) {
  useEffect(() => {
    if (visited.current === href) return;
    visited.current = href;
    const hash = new URL(href).hash.slice(1);
    const target = hash && !hash.includes('=') ? document.getElementById(hash) : null;
    document.getElementById('main')?.focus({ preventScroll: true });
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }, [href, visited]);
  return <div className="route-view">{children}</div>;
}

class RouteErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <div className="route-view">
      <Page title="页面加载失败" workbench>
        <Feedback error="此页面暂时无法加载。可以重新加载当前页面。" />
        <button className="soft-button" type="button" onClick={() => location.reload()}>重新加载当前页面</button>
      </Page>
    </div>;
  }
}

function App() {
  const url = useLocation();
  const path = url.pathname.replace(/\/$/, '') || '/';
  const [, routeRoot, routeKind, routeTarget, inviteCode, extra] = path.split('/');
  const gameId = pathSegment(routeRoot);
  const roomNumber = pathSegment(routeTarget);
  const legacyRoomId = routeRoot === 'rooms' && !routeTarget ? pathSegment(routeKind) : '';
  const roomRoute = gameId && roomNumber && (routeKind === 'room' || routeKind === 'game') && !inviteCode;
  const authView = authViews.find((view) => path === '/' + view);
  const { player, loading, error, onPlayer, retry } = useAppSession();
  const visited = useRef(url.href);
  const renderLobby = (game: GameSummary) => <Lobby game={game} player={player} />;
  const routeKey = roomRoute ? 'room:' + gameId + ':' + roomNumber : path + url.search;
  const credentialHash = authView === 'verify' || authView === 'reset' || routeRoot === 'invite' ? url.hash : '';
  const sessionWait = <p role="status" className="route-status">正在读取会话…</p>;
  const loadingRoute = <p role="status" className="route-status">正在加载页面…</p>;
  const sessionProblem = <div className="session-retry"><Feedback error={error} /><button className="soft-button" type="button" onClick={retry}>重试</button></div>;

  let content;
  if (path === '/') content = <GameDirectory />;
  else if (routeRoot === 'results' && routeKind && !routeTarget) content = loading ? sessionWait
    : <ResultsPage key={player?.id} playerId={pathSegment(routeKind)} />;
  else if (authView) content = loading ? sessionWait : <AuthPage view={authView} player={player} onLogin={onPlayer} />;
  else if (path === '/console') content = <AdminPage player={player} loading={loading} />;
  else if (gameId && routeKind === 'lobby' && routeTarget === 'create' && !inviteCode) content = <CreateRoomPage gameId={gameId} player={player} loading={loading} />;
  else if (gameId && routeKind === 'lobby' && routeTarget === 'invite' && !inviteCode) content = <InvitePage gameId={gameId} player={player} loading={loading} onPlayer={onPlayer} />;
  else if (gameId && routeKind === 'lobby' && !routeTarget) content = <GameLobby gameId={gameId} player={player} />;
  else if (path === '/invite' || path === '/invite/resume') content = <InvitePage returning={path === '/invite/resume'} player={player} loading={loading} onPlayer={onPlayer} />;
  else if (gameId && roomNumber && routeKind === 'room' && inviteCode && !extra) {
    content = <InvitePage gameId={gameId} roomNumber={roomNumber} inviteCode={pathSegment(inviteCode)} player={player} loading={loading} onPlayer={onPlayer} />;
  } else if (roomRoute) {
    content = <RoomAddressPage gameId={gameId} number={roomNumber} player={player} loading={loading} onPlayer={onPlayer} renderLobby={renderLobby} />;
  } else if (legacyRoomId) {
    content = loading ? sessionWait
      : player ? <RoomPage key={player.id} id={legacyRoomId} player={player} renderLobby={renderLobby} />
        : <Page title="房间"><div className="panel form-panel"><p>请用有座位的原身份进入房间。</p><a href="/login">登录账号</a></div></Page>;
  } else if (path === '/account' || path === '/matches' || path === '/results') {
    content = loading ? sessionWait : player && (path === '/account' ? <AccountPage key={player.id} player={player} onPlayer={onPlayer} />
      : path === '/matches' ? <MyMatchesPage key={player.id} player={player} /> : <OwnResultsPage key={player.id} player={player} />);
  } else content = <Page title="未找到页面"><p>请检查地址或从主页继续浏览。</p></Page>;

  return <NoticeProvider scope={routeKey + credentialHash}><Workbench path={path} player={player}>
    {error && sessionProblem}
    <RouteErrorBoundary key={routeKey + credentialHash}>
      <Suspense fallback={loadingRoute}>
        <RouteView href={url.href} visited={visited}>{content}</RouteView>
      </Suspense>
    </RouteErrorBoundary>
  </Workbench></NoticeProvider>;
}

setupNavigation();
createRoot(document.getElementById('root')!).render(<App />);
