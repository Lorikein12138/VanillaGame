import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { Player } from '../shared/platform.ts';
import { ApiError, errorText, field } from './api.ts';
import { AuthPage } from './auth-page.tsx';
import { Feedback, LoadingButton } from './components.tsx';
import { currentPageGuard, navigate, useLocation } from './navigation.ts';
import { checkEntrySession, parseInvite, resolveRoom } from './room-entry.ts';
import type { JoinedRoom } from './room-entry.ts';

type JoinAction = 'room' | 'match' | 'invite';
type JoinWork = (playerId: string, signal: AbortSignal) => Promise<JoinedRoom>;
type EntryScope = { action: JoinAction; isCurrent: () => boolean; playerId: string };

export function useJoinAction(player: Player | null, onPlayer: (player: Player | null) => void, refreshRooms?: () => void) {
  const href = useLocation().href;
  const pending = useRef<(EntryScope & { controller: AbortController }) | null>(null);
  const active = useRef(true);
  const latestPlayer = useRef(player?.id);
  latestPlayer.current = player?.id;
  const [running, setRunning] = useState<EntryScope>();
  const [failed, setFailure] = useState<EntryScope & { message: { text: string; code?: string }; retry?: JoinWork }>();
  const [loggingIn, setLoggingIn] = useState<typeof failed>();
  const busy = running?.isCurrent() && running.playerId === player?.id ? running.action : undefined;
  const failure = failed?.isCurrent() && failed.playerId === player?.id ? failed : undefined;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      pending.current?.controller.abort();
    };
  }, []);
  useEffect(() => {
    const request = pending.current;
    if (request && (!request.isCurrent() || request.playerId !== player?.id)) request.controller.abort();
  }, [href, player?.id]);
  useEffect(() => {
    setFailure((current) => current?.playerId === player?.id ? current : undefined);
    setLoggingIn((current) => current?.playerId === player?.id ? current : undefined);
  }, [player?.id]);

  async function run(action: JoinAction, request: JoinWork, playerId = latestPlayer.current) {
    if (!active.current || !playerId || (pending.current?.isCurrent() && pending.current.playerId === playerId)) return;
    pending.current?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const isCurrent = currentPageGuard();
    const work = { action, isCurrent, controller, playerId };
    pending.current = work;
    setRunning(work);
    setFailure(undefined);
    try {
      const room = await checkEntrySession(playerId, signal, () => {
        if (!isCurrent()) controller.abort();
        signal.throwIfAborted();
        return request(playerId, signal);
      });
      if (!signal.aborted && isCurrent() && latestPlayer.current === playerId) navigate(room.href);
    } catch (error) {
      if (signal.aborted || !isCurrent() || latestPlayer.current !== playerId) return;
      const code = error instanceof ApiError ? error.code : undefined;
      const retry = code === 'GUEST_JOIN_DISABLED' ? request : undefined;
      setFailure({ action, isCurrent, playerId, message: { text: errorText(error), code }, retry });
      if (action !== 'invite' && error instanceof ApiError && (error.status === 404 || error.status === 409)) refreshRooms?.();
    } finally {
      if (pending.current === work) {
        pending.current = null;
        if (active.current) setRunning(undefined);
      }
    }
  }

  const showLogin = (action: JoinAction) => failure?.action === action && failure.retry &&
    <button className="text-button" type="button" onClick={() => setLoggingIn(failure)}>登录账号</button>;
  const login = loggingIn?.isCurrent() && loggingIn.playerId === player?.id && loggingIn.retry && <AuthPage view="login" modal={{ title: '登录账号', onCancel: () => setLoggingIn(undefined) }}
    onLogin={(next) => {
      setLoggingIn((current) => current === loggingIn ? undefined : current);
      if (!next) return;
      onPlayer(next);
      if (loggingIn.isCurrent() && loggingIn.retry) void run(loggingIn.action, loggingIn.retry, next.id);
    }} />;
  return {
    busy, run, login, showLogin,
    error: (action: JoinAction) => failure?.action === action ? failure.message : undefined,
    clear: (action: JoinAction) => setFailure((current) => current?.action === action ? undefined : current),
  };
}

export function InviteDialog({ gameId, player, entry, compatibilityHref }: {
  gameId?: string;
  player: Player | null;
  entry: ReturnType<typeof useJoinAction>;
  compatibilityHref?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const openedForCompatibility = useRef(false);
  const title = useId();
  const [inputError, setInputError] = useState<{ text: string }>();
  const submitError = entry.error('invite');

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (compatibilityHref) {
      openedForCompatibility.current = true;
      if (!element.open) {
        element.showModal();
        codeInput.current?.focus();
      }
    } else if (openedForCompatibility.current) {
      openedForCompatibility.current = false;
      element.close();
    }
  }, [compatibilityHref]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setInputError(undefined);
    entry.clear('invite');
    try {
      const target = parseInvite(field(fields, 'code'), gameId, field(fields, 'number').trim().toUpperCase());
      void entry.run('invite', (playerId, signal) => resolveRoom(target, playerId, signal, true));
    } catch (error) {
      setInputError({ text: errorText(error) });
    }
  }

  return <>
    <button className="soft-button" type="button" ref={trigger} aria-haspopup="dialog" disabled={!!entry.busy} onClick={() => {
      setInputError(undefined);
      entry.clear('invite');
      dialog.current?.showModal();
      codeInput.current?.focus();
    }}>使用邀请码</button>
    <dialog className="room-entry-dialog" ref={dialog} aria-labelledby={title}
      onCancel={(event) => { if (entry.busy) event.preventDefault(); }}
      onClose={() => {
        if (dialog.current?.open) return;
        setInputError(undefined);
        entry.clear('invite');
        if (compatibilityHref) {
          navigate(compatibilityHref, { replace: true });
          requestAnimationFrame(() => trigger.current?.focus());
        } else trigger.current?.focus();
      }}>
      <header><h2 id={title}>使用邀请码</h2>
        <button className="soft-button" type="button" disabled={!!entry.busy} onClick={() => dialog.current?.close()}>取消</button>
      </header>
      {!entry.login && <Feedback error={inputError || submitError} />}
      <form onSubmit={submit}>
        <fieldset disabled={!!entry.busy}>
          <label className="field">邀请码或邀请链接
            <input name="code" ref={codeInput} required={!gameId} maxLength={512} autoComplete="off" spellCheck={false} />
          </label>
          {gameId && <label className="field">房间号
            <input name="number" maxLength={16} autoComplete="off" spellCheck={false} />
            <span className="field-help">使用六位邀请码时填写房间号。</span>
          </label>}
          <LoadingButton className="primary" type="submit" disabled={!player} pending={entry.busy === 'invite'} progress="正在加入房间…">加入房间</LoadingButton>
        </fieldset>
      </form>
      {!entry.busy && entry.showLogin('invite')}
    </dialog>
  </>;
}

export function LegacyInviteDialog({ player, onPlayer }: { player: Player | null; onPlayer: (player: Player | null) => void }) {
  const entry = useJoinAction(player, onPlayer);
  return <><InviteDialog player={player} entry={entry} compatibilityHref="/" />{entry.login}</>;
}
