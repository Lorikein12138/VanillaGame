import { useEffect, useRef, useState } from 'react';
import type { Player } from '../shared/platform.ts';
import { ApiError, errorText } from './api.ts';
import { AuthPage } from './auth-page.tsx';
import { Feedback, LoadingIndicator, Page } from './components.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { checkEntrySession, resolveRoom } from './room-entry.ts';
import type { InviteTarget } from './room-entry.ts';
import { RoomPage } from './rooms.tsx';
import { gameUrl } from './routes.ts';

interface RoomAddressProps {
  gameId?: string;
  number?: string;
  code?: string;
  restoreOnly?: boolean;
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
}

interface Attempt {
  playerId: string;
  join: boolean;
}

interface Resolution {
  playerId: string;
  roomId?: string;
  failure?: unknown;
}

export function RoomAddressPage({ gameId, number, code, restoreOnly, player, loading, onPlayer }: RoomAddressProps) {
  const entryViewer = useRef<string | null | undefined>(undefined);
  const [attempt, setAttempt] = useState<Attempt>();
  const [resolution, setResolution] = useState<Resolution>();
  const [loggingIn, setLoggingIn] = useState(false);
  const playerId = player?.id;
  const current = resolution?.playerId === playerId ? resolution : undefined;
  const roomId = current?.roomId;

  useEffect(() => {
    if (loading || !playerId || roomId) return;
    if (entryViewer.current === undefined) entryViewer.current = playerId;
    else if (entryViewer.current !== playerId) entryViewer.current = null;
    const join = !restoreOnly && (attempt ? attempt.playerId === playerId && attempt.join : entryViewer.current === playerId);
    const target: InviteTarget = gameId && number ? { gameId, number, code } : { code: code ?? '' };
    const controller = new AbortController();
    const { signal } = controller;
    const origin = location.href;
    const continueHere = navigationForCurrentPage();
    setResolution(undefined);
    void checkEntrySession(playerId, signal, () => {
      if (origin !== location.href) throw new DOMException('Navigation changed', 'AbortError');
      return resolveRoom(target, playerId, signal, join);
    }).then((result) => {
      if (signal.aborted) return;
      if (code !== undefined) continueHere(result.href, { replace: true });
      else setResolution({ playerId, roomId: result.id });
    }).catch((failure: unknown) => {
      if (!signal.aborted) setResolution({ playerId, failure });
    });
    return () => controller.abort();
  }, [attempt, code, gameId, loading, number, playerId, restoreOnly, roomId]);

  if (roomId && player) return <RoomPage key={player.id} id={roomId} player={player} />;
  const failure = current?.failure;
  const gate = failure instanceof ApiError && failure.code === 'GUEST_JOIN_DISABLED';
  const canRetry = !!failure && (!(failure instanceof ApiError) || failure.status >= 500 || failure.status === 429 || failure.status === 401);
  const loginLabel = player?.kind === 'account' ? '切换账号' : '登录账号';
  const retryJoin = !restoreOnly && (attempt ? attempt.playerId === playerId && attempt.join : entryViewer.current === playerId);

  return <Page title="房间" backHref={gameId ? gameUrl(gameId) : '/'} backLabel={gameId ? '大厅' : '主页'}>
    <div className="panel form-panel">
      {!loggingIn && <Feedback error={failure ? errorText(failure) : undefined} />}
      {(loading || (player && !failure)) && <LoadingIndicator message="正在进入房间…" />}
      {!!failure && <div className="form-links">
        {canRetry && playerId && <button className="soft-button" type="button" onClick={() => setAttempt({ playerId, join: retryJoin })}>重试进入房间</button>}
        {(gameId || gate) && <button className="text-button" type="button" onClick={() => setLoggingIn(true)}>{loginLabel}</button>}
      </div>}
    </div>
    {loggingIn && <AuthPage view="login" modal={{ title: loginLabel, onCancel: () => setLoggingIn(false) }} onLogin={(next) => {
      setLoggingIn(false);
      if (!next) return;
      setAttempt({ playerId: next.id, join: gate });
      onPlayer(next);
    }} />}
  </Page>;
}
