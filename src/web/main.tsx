import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AuthView } from './auth-page.tsx';
import { Feedback, LoadingIndicator, Page } from './components.tsx';
import { ConsoleAccess } from './console-shell.tsx';
import { NoticeProvider } from './notices.tsx';
import { setupNavigation, useLocation } from './navigation.ts';
import { inviteFragment } from './room-entry.ts';
import { consoleRoute, gameIdFromPath, pathSegment } from './routes.ts';
import { useAppSession } from './session.ts';
import { FocusedGameContext } from './workbench-mode.ts';
import brandMark from './assets/VanillaClub.png';
import './styles.css';

const GameDirectory = lazy(() => import('./game-directory.tsx').then((page) => ({ default: page.GameDirectory })));
const GameLobby = lazy(() => import('./lobby.tsx').then((page) => ({ default: page.GameLobby })));
const AdminPage = lazy(() => import('./admin.tsx').then((page) => ({ default: page.AdminPage })));
const AccountPage = lazy(() => import('./account.tsx').then((page) => ({ default: page.AccountPage })));
const MyMatchesPage = lazy(() => import('./my-matches.tsx').then((page) => ({ default: page.MyMatchesPage })));
const OwnResultsPage = lazy(() => import('./results-page.tsx').then((page) => ({ default: page.OwnResultsPage })));
const ResultsPage = lazy(() => import('./results-page.tsx').then((page) => ({ default: page.ResultsPage })));
const AuthPage = lazy(() => import('./auth-page.tsx').then((page) => ({ default: page.AuthPage })));
const LegacyInviteDialog = lazy(() => import('./invite-dialog.tsx').then((page) => ({ default: page.LegacyInviteDialog })));
const RoomAddressPage = lazy(() => import('./room-address.tsx').then((page) => ({ default: page.RoomAddressPage })));
const RoomPage = lazy(() => import('./rooms.tsx').then((page) => ({ default: page.RoomPage })));

const authViews: readonly AuthView[] = ['login', 'register', 'verify', 'forgot', 'reset'];
function Workbench({ path, children }: { path: string; children: ReactNode }) {
  const [focusedGame, setFocusedGame] = useState(false);
  const setGameMode = useCallback((active: boolean) => setFocusedGame(active), []);
  const main = useRef<HTMLElement>(null);
  const links = [
    { icon: 'games', label: '主页', href: '/' },
    { icon: 'rooms', label: '对局', href: '/matches' },
    { icon: 'results', label: '战绩', href: '/results' },
    { icon: 'account', label: '账户', href: '/account' },
  ] as const;

  function skipToContent(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    requestAnimationFrame(() => {
      main.current?.focus({ preventScroll: true });
      main.current?.scrollIntoView();
    });
  }

  return <div className="workbench" data-focused-game={focusedGame}>
    <a href="#main" className="skip-link" onClick={skipToContent}>跳到主要内容</a>
    {!focusedGame && <header className="workspace-header">
      <div className="workspace-header-inner">
        <a href="/" className="brand" aria-label="VanillaGame 主页">
          <img className="brand-mark" src={brandMark} alt="" width={36} height={36} /><span>VanillaGame</span>
        </a>
        <nav className="workspace-nav" aria-label="主要导航">
          {links.map(({ label, href }) => {
            const current = path === href || (href === '/results' && path.startsWith('/results/'));
            return <a key={href} href={href} aria-current={current ? 'page' : undefined}>{label}</a>;
          })}
        </nav>
      </div>
    </header>}
    <main id="main" ref={main} tabIndex={-1} className="shell">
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

class RouteErrorBoundary extends Component<{ children: ReactNode; fallback?: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    return <div className="route-view">
      <Page title="页面加载失败" workbench>
        <div className="form-panel">
          <p className="inline-error" role="alert">此页面暂时无法加载。</p>
          <button className="soft-button" type="button" onClick={() => location.reload()}>重新加载当前页面</button>
        </div>
      </Page>
    </div>;
  }
}

function App() {
  const url = useLocation();
  const path = url.pathname.replace(/\/$/, '') || '/';
  const adminRoute = consoleRoute(path);
  if (adminRoute) return <ConsoleApp route={adminRoute} path={path} />;
  return <PlayerApp url={url} path={path} />;
}

function ConsoleApp({ route, path }: { route: NonNullable<ReturnType<typeof consoleRoute>>; path: string }) {
  return <NoticeProvider scope={path}>
    <RouteErrorBoundary fallback={<ConsoleAccess title="管理后台">
      <p className="console-help">管理后台暂时无法加载。</p>
      <button className="soft-button" type="button" onClick={() => location.reload()}>重新加载当前页面</button>
    </ConsoleAccess>}>
      <Suspense fallback={<ConsoleAccess title="管理后台"><LoadingIndicator message="正在加载后台…" /></ConsoleAccess>}>
        <AdminPage route={route} />
      </Suspense>
    </RouteErrorBoundary>
  </NoticeProvider>;
}

function PlayerApp({ url, path }: { url: URL; path: string }) {
  const [, routeRoot, routeKind, routeTarget, inviteCode, extra] = path.split('/');
  const gameId = gameIdFromPath(routeRoot);
  const roomNumber = pathSegment(routeTarget);
  const legacyRoomId = routeRoot === 'rooms' && !routeTarget ? pathSegment(routeKind) : '';
  const roomRoute = gameId && roomNumber && (routeKind === 'room' || routeKind === 'game') && !inviteCode;
  const inviteLobby = gameId && routeKind === 'lobby' && routeTarget === 'invite' && !inviteCode;
  const authView = authViews.find((view) => path === '/' + view);
  const { player, loading, error, onPlayer, retry } = useAppSession();
  const visited = useRef(url.href);
  const routeKey = roomRoute ? 'room:' + gameId + ':' + roomNumber
    : inviteLobby ? path.slice(0, -'/invite'.length) + url.search : path + url.search;
  const credentialHash = authView === 'verify' || authView === 'reset' || routeRoot === 'invite' ? url.hash : '';
  const sessionWait = <LoadingIndicator className="route-status" message="正在读取会话…" />;
  const loadingRoute = <LoadingIndicator className="route-status" message="正在加载页面…" />;
  const sessionProblem = <div className="session-retry"><Feedback error={error} /><button className="soft-button" type="button" onClick={retry}>重试</button></div>;

  let content;
  if (path === '/') content = <GameDirectory />;
  else if (routeRoot === 'results' && routeKind && !routeTarget) content = loading ? sessionWait
    : <ResultsPage key={player?.id} playerId={pathSegment(routeKind)} />;
  else if (authView) content = loading ? sessionWait : <AuthPage view={authView} player={player} onLogin={onPlayer} />;
  else if (gameId && routeKind === 'lobby' && (!routeTarget || inviteLobby)) content = <GameLobby gameId={gameId} player={player} onPlayer={onPlayer} legacyInvite={!!inviteLobby} />;
  else if (path === '/invite') {
    const code = inviteFragment(url.hash);
    content = code ? <RoomAddressPage code={code} player={player} loading={loading} onPlayer={onPlayer} />
      : <><GameDirectory /><LegacyInviteDialog player={player} onPlayer={onPlayer} /></>;
  }
  else if (gameId && roomNumber && routeKind === 'room' && inviteCode && !extra) {
    content = <RoomAddressPage gameId={gameId} number={roomNumber} code={pathSegment(inviteCode)} player={player} loading={loading} onPlayer={onPlayer} />;
  } else if (roomRoute) {
    content = <RoomAddressPage gameId={gameId} number={roomNumber} restoreOnly={routeKind === 'game'} player={player} loading={loading} onPlayer={onPlayer} />;
  } else if (legacyRoomId) {
    content = loading ? sessionWait
      : player ? <RoomPage key={player.id} id={legacyRoomId} player={player} />
        : <Page title="房间"><div className="panel form-panel"><p>请用有座位的原身份进入房间。</p><a href="/login">登录账号</a></div></Page>;
  } else if (path === '/account' || path === '/matches' || path === '/results') {
    content = loading ? sessionWait : player && (path === '/account' ? <AccountPage key={player.id} player={player} onPlayer={onPlayer} />
      : path === '/matches' ? <MyMatchesPage key={player.id} player={player} /> : <OwnResultsPage key={player.id} player={player} />);
  } else content = <Page title="未找到页面"><p>请检查地址或从主页继续浏览。</p></Page>;

  return <NoticeProvider scope={routeKey + credentialHash}><Workbench path={path}>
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
