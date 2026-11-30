import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { limits } from '../shared/platform.ts';
import type { GameOptionValues, GameSummary, MatchContinuation, Player, ResumeAction, RoomDirectoryEntry, RoomView, RoomVisibility } from '../shared/platform.ts';
import { AuthPage } from './auth-page.tsx';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import { Dropdown, Feedback, focusSection, Page, PauseDeadline } from './components.tsx';
import { GameOptionsEditor, SavedGameOptions } from './game-options.tsx';
import { GameRules } from './game-rules.tsx';
import { hasGameInformation, MatchPanel, useMatchCommand } from './matches.tsx';
import { gameCover } from './game-art.ts';
import { navigate, navigationForCurrentPage } from './navigation.ts';
import { useRiskNotices } from './risk-300.tsx';
import { gameUrl, pathSegment, privateInviteUrl, roomUrl } from './routes.ts';
import { useFocusedGame } from './workbench-mode.ts';

const visibilityOptions = [
  { value: 'public', label: '公开' },
  { value: 'private', label: '私密' },
] as const;

function RoomSettings({ game, room, busy, onSave }: {
  game: GameSummary;
  room?: RoomView;
  busy: boolean;
  onSave: (value: { name: string; visibility: RoomVisibility; capacity: number }) => void;
}) {
  const [visibility, setVisibility] = useState<RoomVisibility>(room?.visibility ?? 'public');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSave({ name: field(data, 'name'), visibility, capacity: Number(field(data, 'capacity')) });
  }

  return <form onSubmit={submit}>
    <fieldset disabled={busy}>
      <label className="field">房间名称
        <input name="name" required maxLength={limits.name} defaultValue={room?.name ?? game.name} />
      </label>
      <div className="field-row">
        <Dropdown label="可见范围" value={visibility} options={visibilityOptions} onChange={setVisibility} />
        <label className="field">座位数
          <input type="number" name="capacity" inputMode="numeric" min={Math.max(game.minPlayers, room?.members.length ?? 1)}
            max={game.maxPlayers} required defaultValue={room?.capacity ?? game.maxPlayers} />
        </label>
      </div>
      <button className="primary" type="submit">{room ? '保存房间设置' : '创建房间'}</button>
    </fieldset>
  </form>;
}

export function CreateRoomPage({ gameId, player, loading }: { gameId: string; player: Player | null; loading: boolean }) {
  const directory = useQuery<{ games: GameSummary[] }>('/games');
  const task = useTask();
  const game = directory.data?.games.find((item) => item.id === gameId && item.default);
  return <Page title="创建房间" intro={game?.name} backHref={game ? gameUrl(game.id) : '/'} backLabel={game ? '大厅' : '主页'}>
    <div className="panel form-panel">
      <Feedback error={directory.error || task.error} />
      {loading || (!directory.data && !directory.error) ? <p role="status">正在读取游戏…</p>
        : !player ? <p>正在等待可用的会话。</p>
        : game ? <RoomSettings game={game} busy={task.busy} onSave={(input) => void task.run(async () => {
          const continueHere = navigationForCurrentPage();
          const room = await api<RoomView>('/rooms', 'POST', { gameId, ...input });
          continueHere(roomUrl(room.game.id, room.number), { replace: true });
        })} /> : directory.data && <Feedback error="此游戏目前未开放。" />}
    </div>
  </Page>;
}

const legacyInvite = /^[A-Za-z0-9_-]{43}$/;
const roomNumberPattern = /^[A-Z0-9]{16}$/;
const shortInvite = /^[A-Z0-9]{6}$/;

function inviteTarget(value: string, gameId?: string, number?: string) {
  const code = value.trim();
  if (legacyInvite.test(code)) return { code };
  if (gameId && number && roomNumberPattern.test(number) && (code === '' || shortInvite.test(code))) {
    return { gameId, number, code };
  }
  try {
    const url = new URL(code);
    const [, root, kind, target, shortCode = '', extra] = url.pathname.split('/');
    if (kind === 'room' && !extra && roomNumberPattern.test(target) && (shortCode === '' || shortInvite.test(shortCode))) {
      return { gameId: pathSegment(root), number: target, code: shortCode };
    }
    const older = new URLSearchParams(url.hash.slice(1)).get('code');
    if (older && legacyInvite.test(older)) return { code: older };
  } catch {
    return undefined;
  }
}

function inviteFragment() {
  return new URLSearchParams(location.hash.slice(1)).get('code') || '';
}

export function InvitePage({ player, loading, onPlayer, returning = false, gameId, roomNumber, inviteCode }: {
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
  returning?: boolean;
  gameId?: string;
  roomNumber?: string;
  inviteCode?: string;
}) {
  const task = useTask();
  const [code, setCode] = useState(() => inviteCode ?? inviteFragment());
  const [loggingIn, setLoggingIn] = useState(false);
  useEffect(() => {
    if (inviteCode !== undefined) return;
    const syncCode = () => setCode(inviteFragment());
    window.addEventListener('hashchange', syncCode);
    return () => window.removeEventListener('hashchange', syncCode);
  }, [inviteCode]);
  if (loggingIn) return <AuthPage view="login" onCancel={() => setLoggingIn(false)} onLogin={(next) => {
    onPlayer(next);
    setLoggingIn(false);
  }} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const continueHere = navigationForCurrentPage();
    void task.run(async () => {
      const target = inviteCode === undefined ? inviteTarget(code, gameId, field(fields, 'number').trim())
        : gameId && roomNumber && roomNumberPattern.test(roomNumber) && shortInvite.test(inviteCode)
          ? { gameId, number: roomNumber, code: inviteCode } : undefined;
      if (!target) throw new Error('请输入有效的房间号、邀请码或邀请链接。');
      if (target.gameId && target.number && !target.code) {
        continueHere(roomUrl(target.gameId, target.number), { replace: true });
        return;
      }
      if (!player) throw new Error('请在会话可用后再接受邀请。');
      const room = await api<RoomView>('/rooms/join-invite', 'POST', target);
      continueHere(roomUrl(room.game.id, room.number, room.status === 'started'), { replace: true });
    });
  }

  return <Page title={returning ? '返回原座' : '加入邀请房间'} backHref={gameId ? gameUrl(gameId) : '/'} backLabel={gameId ? '大厅' : '主页'}>
    <div className="panel form-panel">
      <Feedback error={task.error} />
      {returning && <p className="description">请登录开局时使用的账号，或使用保留原游客会话的浏览器。</p>}
      {loading ? <p role="status">正在读取会话…</p> : <form onSubmit={submit}>
        <fieldset disabled={task.busy}>
          {gameId && !roomNumber && <label className="field">房间号
            <input name="number" maxLength={16} autoComplete="off" spellCheck={false} />
          </label>}
          <label className="field">邀请码或邀请链接
            <input required={!gameId || !!roomNumber} readOnly={inviteCode !== undefined} maxLength={512} autoComplete="off" spellCheck={false}
              value={code} onChange={(event) => setCode(event.target.value)} />
          </label>
          <div className="room-actions">
            {player && <button className="primary" type="submit">
              {returning ? '返回原座' : '接受邀请'}
            </button>}
            {(returning || roomNumber || player?.kind !== 'account') && <button className="soft-button" type="button" onClick={() => setLoggingIn(true)}>
              {player?.kind === 'account' ? '切换账号' : '登录账号'}
            </button>}
          </div>
        </fieldset>
      </form>}
    </div>
  </Page>;
}

interface RoomAddressProps {
  gameId: string;
  number: string;
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
  renderLobby: (game: GameSummary) => ReactNode;
}

export function RoomAddressPage({ loading, ...props }: RoomAddressProps) {
  if (loading) return <p role="status">正在读取房间…</p>;
  return <ResolvedRoomAddress key={props.player?.id ?? 'anonymous'} {...props} />;
}

function ResolvedRoomAddress({ gameId, number, player, onPlayer, renderLobby }: Omit<RoomAddressProps, 'loading'>) {
  const query = useQuery<RoomDirectoryEntry>(`/room-directory/${encodeURIComponent(gameId)}/${encodeURIComponent(number)}`);
  const task = useTask();
  const [loggingIn, setLoggingIn] = useState(false);
  const [joinedRoomId, setJoinedRoomId] = useState<string>();
  const entry = query.data;
  const roomId = joinedRoomId ?? (entry?.kind === 'member' ? entry.roomId : undefined);
  if (roomId && player) return <RoomPage id={roomId} player={player} renderLobby={renderLobby} />;
  if (loggingIn) return <AuthPage view="login" onCancel={() => setLoggingIn(false)} onLogin={(next) => {
    setLoggingIn(false);
    onPlayer(next);
  }} />;

  const room = entry?.kind === 'public' ? entry.room : undefined;
  return <Page title={room?.name ?? '房间'} intro={room?.game.name} backHref={gameUrl(gameId)} backLabel="大厅">
    <div className="panel form-panel">
      <Feedback error={query.error || task.error} />
      {!entry && !query.error && <p role="status">正在读取房间…</p>}
      {room && <>
        <p className="description">公开房间 · {room.occupied} / {room.capacity} 人</p>
        <button className="primary" type="button" disabled={!player || task.busy || room.occupied >= room.capacity}
          onClick={() => void task.run(async () => {
            const joined = await api<RoomView>(`/rooms/${room.id}/join`, 'POST', {});
            setJoinedRoomId(joined.id);
          })}>{room.occupied >= room.capacity ? '房间已满' : '加入房间'}</button>
      </>}
      {(room || query.error) && <div className="form-links">
        <button className="text-button" type="button" onClick={() => setLoggingIn(true)}>{player?.kind === 'account' ? '切换账号' : '登录账号'}</button>
      </div>}
    </div>
  </Page>;
}

interface RoomEnd { code: string; message: string }

function RoomEnded({ end, backHref }: { end: RoomEnd; backHref: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog className="room-ended" ref={dialog} aria-labelledby="room-ended-title"
    onCancel={(event) => event.preventDefault()}>
    <h2 id="room-ended-title">{end.code === 'GAME_DISABLED' ? '游戏已停用' : '房间连接已结束'}</h2>
    <Feedback error={end.message} />
    <a className="primary" href={backHref}>{backHref === '/' ? '返回主页' : '返回大厅'}</a>
  </dialog>;
}

function useRoom(id: string, viewerId: string) {
  const [room, setRoom] = useState<RoomView & { receivedAt: number }>();
  const [end, setEnd] = useState<RoomEnd>();
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const current = useRef<RoomView>(undefined);
  const minimumEpoch = useRef(0);

  const update = useCallback((snapshot: RoomView, allowEqual = false) => {
    const last = current.current;
    if (snapshot.viewerId !== viewerId || snapshot.id.toLowerCase() !== id.toLowerCase() || snapshot.pauseEpoch < minimumEpoch.current
      || (last && (snapshot.pauseEpoch < last.pauseEpoch || snapshot.revision < last.revision))) return;
    if (!last || allowEqual || snapshot.revision > last.revision) {
      current.current = snapshot;
      setRoom({ ...snapshot, receivedAt: performance.now() });
    }
  }, [id, viewerId]);

  useEffect(() => {
    const request = new AbortController();
    let events: EventSource | undefined;
    let streamRetry: number | undefined;
    let streamRetryDelay = 1000;

    function closeEvents() {
      window.clearTimeout(streamRetry);
      streamRetry = undefined;
      events?.close();
      events = undefined;
    }

    const path = `/rooms/${encodeURIComponent(id)}`;
    async function load(previousGeneration?: number) {
      const initial = await api<RoomView>(path, 'GET', undefined, request.signal);
      if (request.signal.aborted) return;
      if (previousGeneration !== undefined && previousGeneration !== initial.generation) {
        setEnd({ code: 'GAME_DISABLED', message: '管理员已停用此游戏，房间现已关闭访问。' });
        return;
      }
      if (initial.viewerId !== viewerId) {
        setEnd({ code: 'SESSION_REQUIRED', message: '会话已变化，请重新进入房间。' });
        return;
      }
      update(initial, true);
      const { generation, pauseEpoch } = current.current ?? initial;
      const eventPath = `/api${path}/events?generation=${generation}&epoch=${pauseEpoch}`;

      function connectEvents() {
        const source = new EventSource(eventPath);
        events = source;
        source.onopen = () => {
          if (events !== source) return;
          streamRetryDelay = 1000;
          setReconnecting(false);
        };
        source.onerror = () => {
          if (events !== source) return;
          setReconnecting(true);
          // EventSource retries CONNECTING itself, but an HTTP handshake failure can leave it CLOSED.
          if (source.readyState !== EventSource.CLOSED || streamRetry !== undefined) return;
          streamRetry = window.setTimeout(() => {
            if (events !== source) return;
            closeEvents();
            connectEvents();
          }, streamRetryDelay);
          streamRetryDelay = Math.min(streamRetryDelay * 2, 8000);
        };
        source.addEventListener('room', (event: MessageEvent<string>) => {
          if (events === source) update(JSON.parse(event.data) as RoomView, true);
        });
        source.addEventListener('terminal', (event: MessageEvent<string>) => {
          if (events !== source) return;
          closeEvents();
          setReconnecting(false);
          const terminal = JSON.parse(event.data) as RoomEnd;
          if (terminal.code === 'MATCH_EPOCH_CHANGED') {
            minimumEpoch.current = Math.max(minimumEpoch.current, pauseEpoch + 1);
            if ((current.current?.pauseEpoch ?? -1) < minimumEpoch.current) setRoom(undefined);
            void load(generation).catch(failed);
          } else {
            setEnd(terminal);
          }
        });
      }

      connectEvents();
    }

    function failed(failure: unknown) {
      if (request.signal.aborted) return;
      if (failure instanceof ApiError && ['GAME_DISABLED', 'GAME_VERSION_UNAVAILABLE', 'INVALID_INPUT', 'ROOM_NOT_FOUND',
        'SESSION_REQUIRED', 'MATCH_RESUME_EXPIRED'].includes(failure.code)) {
        setEnd({ code: failure.code, message: failure.message });
      } else setError(errorText(failure));
    }

    void load(current.current?.generation).catch(failed);
    return () => {
      request.abort();
      closeEvents();
    };
  }, [id, viewerId, attempt, update]);

  return { room, update, end, reconnecting, error, retry: () => { setError(''); retry((current) => current + 1); } };
}

function InviteLink({ link, label = '邀请链接', copy = '复制链接' }: { link: string; label?: string; copy?: string }) {
  const task = useTask();
  const input = useRef<HTMLInputElement>(null);
  return <div className="room-controls">
    <label className="field">{label}
      <input ref={input} readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
    </label>
    <button className="soft-button" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
      input.current?.select();
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        input.current?.focus();
        throw new Error('请手动复制已选中的内容。');
      }
      return `${label}已复制。`;
    })}>{copy}</button>
    <Feedback error={task.error} notice={task.notice} />
  </div>;
}

const continuationStatus: Record<MatchContinuation['phase'], string> = {
  active: '已继续对局，座位已锁定。',
  paused: '对局已暂停。',
  reopening: '房间已重开，原玩家正在回席。',
  finished: '对局已结束。',
};

function ResumeControls({ room, continuation, update, isHost }: {
  room: RoomView;
  continuation: MatchContinuation;
  update: (snapshot: RoomView) => void;
  isHost: boolean;
}) {
  const [invite, setInvite] = useState<{ epoch: number; revision: number; code: string }>();
  const returnTask = useTask();
  const task = useMatchCommand<
    { action: ResumeAction; expectedRevision: number; commandId: string },
    RoomView | { room: RoomView; code: string }
  >(room, update, (result) => {
    if ('code' in result) {
      update(result.room);
      const revision = result.room.continuation?.inviteRevision;
      const epoch = result.room.pauseEpoch;
      if (revision !== undefined && result.room.id === room.id && result.room.viewerId === room.viewerId) {
        setInvite((previous) => previous && previous.revision > revision ? previous : { epoch, revision, code: result.code });
      }
    } else update(result);
  });
  const code = invite && invite.epoch === room.pauseEpoch && invite.revision === continuation.inviteRevision
    && task.pending?.action !== 'rotate-resume-invite' ? invite.code : undefined;
  const controlsDisabled = task.busy || !!task.pending;
  const { phase, canPause, canRotateInvite, viewerReturned, deadline, absence } = continuation;
  const waiting = phase === 'paused' || phase === 'reopening';
  const publicRoom = room.visibility === 'public';
  const canReturn = !isHost && !viewerReturned && (phase === 'reopening' || phase === 'active');
  const sharePublic = publicRoom && isHost && (phase === 'reopening' || (phase === 'active' && room.pauseEpoch > 0
    && continuation.returned.length < room.members.length));
  const showWaiting = absence === 'wait-for-return' && (waiting
    || (phase === 'active' && room.pauseEpoch > 0 && continuation.returned.length < room.members.length));
  if (!waiting && !showWaiting && !canPause && !canReturn && !sharePublic && !task.pending && !task.error) return null;
  return <div className="room-controls">
    {deadline && <PauseDeadline deadline={deadline} />}
    {showWaiting && <p className="description">{room.supportsBots
      ? '继续对局后，AI 会暂代尚未回席的玩家。'
      : '轮到缺席玩家时，对局会等待该玩家回席。'}</p>}
    {!isHost && !viewerReturned && phase === 'paused' && <p>请等待原房主重开房间。</p>}
    {canReturn && !publicRoom && <p>请向原房主索取本轮续局邀请。</p>}
    {viewerReturned && !isHost && phase === 'reopening' && <p>已回到原座，等待房主继续。</p>}
    <Feedback error={task.error || returnTask.error} />
    <div className="room-actions">
      {canPause && <button className="soft-button" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'pause' })}>暂停并保存</button>}
      {isHost && phase === 'paused' && <button className="primary" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'reopen' })}>重开房间</button>}
      {isHost && phase === 'reopening' && <button className="primary" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'resume' })}>继续对局</button>}
      {canRotateInvite && <button className="soft-button" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'rotate-resume-invite' })}>更新续局邀请</button>}
      {canReturn && publicRoom && <button className="primary" type="button" disabled={returnTask.busy}
        onClick={() => void returnTask.run(async () => update(await api<RoomView>(`/rooms/${room.id}/return`, 'POST', {})))}>返回原座</button>}
      {task.pending && !task.busy && <button className="soft-button" type="button" onClick={task.retry}>重试续局操作</button>}
    </div>
    {sharePublic && <InviteLink link={new URL(roomUrl(room.game.id, room.number), location.origin).href} label="续局邀请链接" />}
    {code && <>
      <InviteLink link={new URL(privateInviteUrl(room.game.id, room.number, code), location.origin).href} label="续局邀请链接" />
      <InviteLink link={code} label="续局邀请码" copy="复制邀请码" />
    </>}
  </div>;
}

interface OptionDraft {
  revision: number;
  base: GameOptionValues;
  values: GameOptionValues;
}

export function RoomPage({ id, player, renderLobby }: { id: string; player: Player; renderLobby: (game: GameSummary) => ReactNode }) {
  const { room, update, end, reconnecting, error, retry } = useRoom(id, player.id);
  useRiskNotices(room);
  const [roundTarget, setRoundTarget] = useState<HTMLDivElement | null>(null);
  const [scoresTarget, setScoresTarget] = useState<HTMLDivElement | null>(null);
  const task = useTask();
  const optionTask = useTask();
  const clearOptionStatus = optionTask.clear;
  const [optionDraft, setOptionDraft] = useState<OptionDraft | null>(null);
  const [inviteCode, setInviteCode] = useState('');
  const me = room?.members.find((member) => member.id === player?.id);
  const isHost = Boolean(me && room?.hostId === me.id);
  const waiting = room?.status === 'waiting';
  const continuation = room?.continuation;
  const needsSetup = room?.status === 'started' && !room.match && !continuation;
  const allReady = Boolean(room && room.members.length >= room.game.minPlayers && room.members.every((member) => member.id === room.hostId || member.ready));
  const gameOptions = room?.gameOptions;
  const canEditOptions = Boolean(waiting && isHost && gameOptions);
  const optionsDirty = canEditOptions && optionDraft !== null;
  const optionsStale = optionsDirty && optionDraft.revision !== room?.rulesRevision;
  const busy = task.busy || optionTask.busy;
  const title = room?.name ?? '房间';
  const backHref = room && end?.code !== 'GAME_DISABLED' ? gameUrl(room.game.id) : '/';
  const canonicalRoomPath = room && roomUrl(room.game.id, room.number, room.status === 'started');
  const showGameInformation = !!room && hasGameInformation(room);
  const roomDetails = useRef<HTMLDivElement>(null);
  useFocusedGame(room?.status === 'started' && !end);

  useEffect(() => { document.title = `${title} · VanillaGame`; }, [title]);
  useEffect(() => {
    if (canonicalRoomPath && location.pathname !== canonicalRoomPath) {
      navigate(`${canonicalRoomPath}${location.search}${location.hash}`, { replace: true, preserveView: true });
    }
  }, [canonicalRoomPath]);

  useEffect(() => {
    if (!canEditOptions) {
      setOptionDraft(null);
      clearOptionStatus();
    }
  }, [canEditOptions, clearOptionStatus]);

  async function roomAction<Result>(input: object) {
    try {
      return await api<Result>(`/rooms/${encodeURIComponent(id)}/actions`, 'POST', input);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'STALE_RULES') {
        await api<RoomView>(`/rooms/${encodeURIComponent(id)}`).then(update).catch(() => {});
      }
      throw failure;
    }
  }

  function run(action: string, input: object = {}) {
    void task.run(async () => {
      const continueHere = navigationForCurrentPage();
      const result = await roomAction<RoomView | { code: string } | { left: true }>({ action, ...input });
      if ('left' in result) continueHere(backHref, { replace: true });
      else if ('code' in result) setInviteCode(result.code);
      else {
        if (room && room.visibility !== result.visibility) setInviteCode('');
        update(result);
      }
    });
  }

  function changeOption(key: string, value: GameOptionValues[string]) {
    if (!room || !gameOptions) return;
    clearOptionStatus();
    setOptionDraft((current) => {
      const draft = current ?? { revision: room.rulesRevision, base: gameOptions.values, values: gameOptions.values };
      const values = { ...draft.values, [key]: value };
      return gameOptions.definitions.every((definition) => String(values[definition.key]) === String(draft.base[definition.key]))
        ? null : { ...draft, values };
    });
  }

  function saveOptions() {
    if (!optionDraft || !gameOptions || optionsStale || busy) return;
    void optionTask.run(async () => {
      const options = Object.fromEntries(gameOptions.definitions.map((definition) => {
        const value = optionDraft.values[definition.key];
        if (definition.type !== 'integer') return [definition.key, value];
        const integer = Number(value);
        if (value === '' || !Number.isSafeInteger(integer) || integer < definition.min || integer > definition.max) {
          throw new Error(`「${definition.label}」请输入 ${definition.min} 到 ${definition.max} 之间的整数。`);
        }
        return [definition.key, integer];
      }));
      update(await roomAction<RoomView>({ action: 'game-options', options, expectedRulesRevision: optionDraft.revision }));
      setOptionDraft(null);
      return '游戏设置已保存。';
    });
  }

  const intro = room && `${room.game.name} / ${room.visibility === 'public' ? '公开房间' : '私密房间'}`;
  const cover = room && gameCover(room.game);
  if (end || !room) return <Page title={title} intro={intro} backHref={backHref} backLabel={backHref === '/' ? '主页' : '大厅'}>
    {end ? <RoomEnded end={end} backHref={backHref} /> : <>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
      {!error && <p role="status">正在读取房间…</p>}
    </>}
  </Page>;

  return <div className="room-workspace" data-fixed-table={showGameInformation || undefined}
    data-phase={waiting ? 'waiting' : room.match ? 'playing' : 'suspended'}>
    {waiting && <div className="room-background" inert>{renderLobby(room.game)}</div>}
    {room.match && <MatchPanel key={`${room.match.id}:${room.viewerId}:${room.pauseEpoch}`} room={room} match={room.match}
      receivedAt={room.receivedAt} update={update} roundTarget={roundTarget} scoresTarget={scoresTarget} />}
    <aside className="room-drawer" id="room-information" tabIndex={-1} aria-labelledby="room-title">
      <header className="room-drawer-header">
        {showGameInformation ? <h1 id="room-title" title={title}>{title}</h1> : <h2>{waiting ? '等候房间' : '房间信息'}</h2>}
        {waiting ? <a className="drawer-close" href={backHref} aria-label="返回大厅">×</a> : <div className="room-actions">
          {showGameInformation
            ? <button className="text-button" type="button" popoverTarget="game-room-details">房间信息</button>
            : room.match && <button className="text-button match-information-link" type="button" onClick={() => focusSection('game-table')}>返回牌桌</button>}
          <a className="soft-button" href={backHref}>退出房间</a>
        </div>}
      </header>
      {!showGameInformation && <div className="room-identity">
        {waiting && cover && <img src={cover} alt="" />}
        <div><h1 id="room-title">{title}</h1>{intro && <p className="description">{intro}</p>}
          <p className="description">房间号 {room.number}</p></div>
      </div>}
      <Feedback error={error || task.error} />
      {error && <button className="soft-button room-retry" type="button" onClick={retry}>重新连接</button>}
      {showGameInformation && <div ref={setRoundTarget} />}
        <section className="panel listing room-roster" aria-labelledby="room-seats">
          {!showGameInformation && <header className="section-heading">
            <h2 id="room-seats">座位</h2>
            <span aria-label="已入座和总座位数">{room.members.length} / {room.capacity}</span>
          </header>}
          {showGameInformation && <h2 className="risk-visually-hidden" id="room-seats">座位</h2>}
          {reconnecting && <p role="status">连接中断，正在重连…</p>}
          {!showGameInformation && <p className="room-status" role="status">{waiting ? '等候开局' : needsSetup ? '座位已锁定，等待房主初始化对局。'
            : room.pauseEpoch > 0 && continuation ? continuationStatus[continuation.phase] : '已开局，座位已锁定。'}</p>}
          {!showGameInformation && room.pauseEpoch > 0 && continuation && <p>已回席 {continuation.returned.length} / {room.members.length} 人</p>}
          {showGameInformation ? <div ref={setScoresTarget} /> : <ul className="seat-list">
            {room.members.map((member) => <li key={member.id}>
              <div className="seat-description">
                <span className="seat-number" aria-label={`${member.seat} 号座`}>{member.seat}</span>
                <div>
                  <strong>{member.name}{member.id === me?.id ? '（你）' : ''}</strong>
                  {!member.isBot && <p className="seat-badge" data-ready={member.id === room.hostId || member.ready}>{room.pauseEpoch > 0 && continuation
                    ? `${room.hostId === member.id ? '房主 · ' : ''}${continuation.returned.includes(member.id) ? '已回席' : '尚未回席'}`
                    : room.hostId === member.id ? '房主' : member.ready ? '已准备' : '未准备'}</p>}
                </div>
              </div>
              {waiting && isHost && member.id !== me?.id && <div className="room-actions">
                {!member.isBot && <button className="soft-button" type="button" disabled={busy} onClick={() => run('transfer', { playerId: member.id })}>转让房主</button>}
                <button className="text-button" type="button" disabled={busy} onClick={() => run('remove', { playerId: member.id })}>{member.isBot ? '移除 AI' : '移出房间'}</button>
              </div>}
            </li>)}
            {waiting && Array.from({ length: room.capacity - room.members.length }, (_, index) => (
              <li className="seat-empty" key={`empty-${index}`}>
                <div className="seat-description"><span className="seat-number" aria-hidden="true">+</span><span>空位</span></div>
              </li>
            ))}
          </ul>}
          {waiting && isHost && room.supportsBots && room.members.length < room.capacity &&
            <button className="soft-button add-bot" type="button" disabled={busy} onClick={() => run('add-bot')}>添加 AI</button>}
          {gameOptions && !canEditOptions && !showGameInformation && <SavedGameOptions options={gameOptions} />}
          {waiting && me && <div className="room-controls">
            {isHost && !allReady && <p className="description">{room.members.length < room.game.minPlayers
              ? `至少需要 ${room.game.minPlayers} 人才能开局。` : '等待其他成员准备。'}</p>}
            {optionsDirty && <p className="description">请先保存或还原游戏设置，再开始游戏。</p>}
            <div className="room-actions">
              {isHost ? <button className="primary" type="button" disabled={busy || !allReady || optionsDirty}
                onClick={() => run('start', { expectedRulesRevision: room.rulesRevision })}>开始游戏</button>
                : <button className="primary" type="button" disabled={busy} onClick={() => run('ready', {
                  ready: !me.ready, expectedRulesRevision: room.rulesRevision,
                })}>{me.ready ? '取消准备' : '准备'}</button>}
              <button className="soft-button" type="button" disabled={busy} onClick={() => run('leave')}>离开房间</button>
            </div>
          </div>}
          {needsSetup && isHost && <button className="primary" type="button" disabled={task.busy} onClick={() => run('start')}>初始化对局</button>}
          <div ref={roomDetails} className="risk-room-details" id="game-room-details"
            popover={showGameInformation ? 'auto' : undefined}
            role={showGameInformation ? 'dialog' : undefined} aria-label={showGameInformation ? '房间信息' : undefined}>
            {showGameInformation && <>
              <header>
                <h2>房间信息</h2>
                <button className="soft-button" type="button" onClick={() => roomDetails.current?.hidePopover()}>关闭</button>
              </header>
              {intro && <p className="description">{intro}</p>}
              <p className="description">房间号 {room.number}</p>
              <p>{room.members.length} / {room.capacity} 人</p>
              <p>{continuation ? continuationStatus[continuation.phase] : '已开局，座位已锁定。'}</p>
              {room.pauseEpoch > 0 && continuation && <p>已回席 {continuation.returned.length} / {room.members.length} 人</p>}
              {gameOptions && <SavedGameOptions options={gameOptions} />}
            </>}
            {continuation && <ResumeControls room={room} continuation={continuation} update={update} isHost={isHost} />}
            {showGameInformation && <details className="room-game-rules">
              <summary>游戏规则</summary>
              <GameRules gameId={room.game.id} />
            </details>}
          </div>
        </section>
        {waiting && isHost && <div className="room-side">
          <section className="panel form-panel room-settings" aria-labelledby="room-settings">
            <h2 id="room-settings">房间设置</h2>
            <RoomSettings key={JSON.stringify([room.name, room.visibility, room.capacity])} game={room.game} room={room}
              busy={busy} onSave={(input) => run('settings', input)} />
            {room.visibility === 'public' ? <InviteLink link={new URL(roomUrl(room.game.id, room.number), location.origin).href} />
              : <div className="room-controls">
                <button className="soft-button" type="button" disabled={busy} onClick={() => run('invite')}>
                  {inviteCode ? '更新邀请链接' : '生成邀请链接'}
                </button>
                {inviteCode && <>
                  <InviteLink link={new URL(privateInviteUrl(room.game.id, room.number, inviteCode), location.origin).href} />
                  <InviteLink link={inviteCode} label="邀请码" copy="复制邀请码" />
                </>}
              </div>}
          </section>
          {gameOptions && <GameOptionsEditor definitions={gameOptions.definitions} values={optionDraft?.values ?? gameOptions.values}
            busy={busy} saving={optionTask.busy} dirty={optionsDirty} stale={optionsStale} error={optionTask.error} notice={optionTask.notice}
            onChange={changeOption} onSave={saveOptions} onReset={() => { setOptionDraft(null); clearOptionStatus(); }} />}
        </div>}
    </aside>
  </div>;
}
