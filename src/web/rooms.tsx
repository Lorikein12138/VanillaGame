import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { GameOptionValues, MatchBinding, Player, RoomDirectoryEntry, RoomView } from '../shared/platform.ts';
import { AuthPage } from './auth-page.tsx';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import { Feedback, focusSection, Page } from './components.tsx';
import { GameOptionsEditor, SavedGameOptions } from './game-options.tsx';
import { RulesDialog } from './game-rules.tsx';
import { hasGameInformation, MatchPanel } from './matches.tsx';
import { RoomSettings } from './room-settings.tsx';
import { outcomeLabels, rememberResult } from './results.ts';
import { gameCover } from './game-art.ts';
import { navigate, navigationForCurrentPage } from './navigation.ts';
import { useRiskNotices } from './risk-300.tsx';
import { gameUrl, matchQuery, pathSegment, privateInviteUrl, roomUrl } from './routes.ts';
import { useFocusedGame } from './workbench-mode.ts';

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

export function InvitePage({ player, loading, onPlayer, gameId, roomNumber, inviteCode }: {
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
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

  return <Page title="加入邀请房间" backHref={gameId ? gameUrl(gameId) : '/'} backLabel={gameId ? '大厅' : '主页'}>
    <div className="panel form-panel">
      <Feedback error={task.error} />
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
              接受邀请
            </button>}
            {(roomNumber || player?.kind !== 'account') && <button className="soft-button" type="button" onClick={() => setLoggingIn(true)}>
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
}

export function RoomAddressPage({ loading, ...props }: RoomAddressProps) {
  if (loading) return <p role="status">正在读取房间…</p>;
  return <ResolvedRoomAddress key={props.player?.id ?? 'anonymous'} {...props} />;
}

function ResolvedRoomAddress({ gameId, number, player, onPlayer }: Omit<RoomAddressProps, 'loading'>) {
  const query = useQuery<RoomDirectoryEntry>(`/room-directory/${encodeURIComponent(gameId)}/${encodeURIComponent(number)}`);
  const task = useTask();
  const [loggingIn, setLoggingIn] = useState(false);
  const [joinedRoomId, setJoinedRoomId] = useState<string>();
  const entry = query.data;
  const roomId = joinedRoomId ?? (entry?.kind === 'member' ? entry.roomId : undefined);
  if (roomId && player) return <RoomPage id={roomId} player={player} />;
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
    <h2 id="room-ended-title">{end.code === 'GAME_DISABLED' ? '游戏已停用'
      : end.code === 'MATCH_CHANGED' ? '此局已结束' : end.code === 'MATCH_SEAT_EXITED' ? '此连接已退出游戏' : '房间连接已结束'}</h2>
    <Feedback error={end.message} />
    <a className="primary" href={backHref} data-document-navigation={end.code === 'MATCH_CHANGED' || end.code === 'MATCH_SEAT_EXITED' || undefined}>
      {end.code === 'MATCH_CHANGED' ? '退出游戏' : end.code === 'MATCH_SEAT_EXITED' ? '重新进入'
      : backHref === '/' ? '返回主页' : '返回大厅'}</a>
  </dialog>;
}

type PinnedMatch = MatchBinding & { roomId: string; viewerId: string };

function savedMatch(roomId: string, viewerId: string) {
  const saved = history.state?.vanillaGameMatch as PinnedMatch | undefined;
  if (location.pathname.split('/')[2] === 'game' && saved?.roomId === roomId && saved.viewerId === viewerId) return saved;
}

function atRoom(room: RoomView) {
  const [, scope, kind, number] = location.pathname.split('/');
  return scope === 'rooms' ? pathSegment(kind).toLowerCase() === room.id.toLowerCase()
    : (kind === 'room' || kind === 'game') && pathSegment(scope) === room.game.id && pathSegment(number) === room.number;
}

function useRoom(id: string, viewerId: string) {
  const [room, setRoom] = useState<RoomView & { receivedAt: number }>();
  const [end, setEnd] = useState<RoomEnd>();
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const current = useRef<RoomView>(undefined);
  const [binding, setBinding] = useState(() => savedMatch(id, viewerId));
  const currentBinding = useRef(binding);
  const bind = useCallback((next?: PinnedMatch) => {
    currentBinding.current = next;
    history.replaceState({ ...history.state, vanillaGameMatch: next }, '');
    setBinding(next);
  }, []);

  const update = useCallback((snapshot: RoomView) => {
    const last = current.current;
    if (snapshot.viewerId !== viewerId || snapshot.id.toLowerCase() !== id.toLowerCase() || !atRoom(snapshot)
      || (last && snapshot.revision < last.revision)) return;
    const existing = currentBinding.current;
    if (existing && (snapshot.match?.id !== existing.matchId || (snapshot.match.status === 'active'
      && snapshot.viewerPresenceGeneration !== existing.presenceGeneration))) return;
    if (!existing && snapshot.match) bind({
      roomId: id, viewerId, matchId: snapshot.match.id, presenceGeneration: snapshot.viewerPresenceGeneration,
    });
    current.current = snapshot;
    setRoom({ ...snapshot, receivedAt: performance.now() });
  }, [bind, id, viewerId]);

  const returnToRoom = useCallback((snapshot: RoomView) => {
    if (!atRoom(snapshot)) return;
    if (snapshot.status === 'waiting') bind();
    update(snapshot);
  }, [bind, update]);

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
    const query = binding ? matchQuery(binding) : '';
    async function load(previousGeneration?: number) {
      const initial = await api<RoomView>(query ? `${path}?${query}` : path, 'GET', undefined, request.signal);
      if (request.signal.aborted || binding !== currentBinding.current) return;
      if (previousGeneration !== undefined && previousGeneration !== initial.generation) {
        setEnd({ code: 'GAME_DISABLED', message: '管理员已停用此游戏，房间现已关闭访问。' });
        return;
      }
      if (initial.viewerId !== viewerId) {
        setEnd({ code: 'SESSION_REQUIRED', message: '会话已变化，请重新进入房间。' });
        return;
      }
      update(initial);
      if (binding !== currentBinding.current) return;
      const { generation } = current.current ?? initial;
      const eventPath = `/api${path}/events?generation=${generation}${query ? `&${query}` : ''}`;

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
          if (events === source && binding === currentBinding.current) update(JSON.parse(event.data) as RoomView);
        });
        source.addEventListener('terminal', (event: MessageEvent<string>) => {
          if (events !== source || binding !== currentBinding.current) return;
          closeEvents();
          setReconnecting(false);
          const terminal = JSON.parse(event.data) as RoomEnd;

          if (terminal.code !== 'ROOM_NOT_FOUND' || current.current?.match?.status !== 'finished') setEnd(terminal);
        });
      }

      connectEvents();
    }

    function failed(failure: unknown) {
      if (request.signal.aborted) return;
      if (failure instanceof ApiError && ['GAME_DISABLED', 'GAME_VERSION_UNAVAILABLE', 'INVALID_INPUT', 'ROOM_NOT_FOUND',
        'SESSION_REQUIRED', 'MATCH_CHANGED', 'MATCH_SEAT_EXITED'].includes(failure.code)) {
        setEnd({ code: failure.code, message: failure.message });
      } else setError(errorText(failure));
    }

    void load(current.current?.generation).catch(failed);
    return () => {
      request.abort();
      closeEvents();
    };
  }, [binding, id, viewerId, attempt, update]);

  return { room, update, returnToRoom, end, reconnecting, error, retry: () => { setError(''); retry((current) => current + 1); } };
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

interface OptionDraft {
  revision: number;
  base: GameOptionValues;
  values: GameOptionValues;
}

export function RoomPage({ id, player }: { id: string; player: Player }) {
  const { room, update, returnToRoom, end, reconnecting, error, retry } = useRoom(id, player.id);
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
  const needsSetup = room?.status === 'started' && !room.match;
  const allReady = Boolean(room && room.members.length >= room.game.minPlayers && room.members.every((member) => (!member.pendingReturn && (member.id === room.hostId || member.ready))));
  const gameOptions = room?.gameOptions;
  const canEditOptions = Boolean(waiting && isHost && gameOptions);
  const optionsDirty = canEditOptions && optionDraft !== null;
  const optionsStale = optionsDirty && optionDraft.revision !== room?.rulesRevision;
  const busy = task.busy || optionTask.busy;
  const title = room?.name ?? '房间';
  const oldMatch = end?.code === 'MATCH_CHANGED' || end?.code === 'MATCH_SEAT_EXITED';
  const backHref = oldMatch ? location.pathname.replace('/game/', '/room/')
    : room && end?.code !== 'GAME_DISABLED' ? gameUrl(room.game.id) : '/';
  const canonicalRoomPath = room && !end && roomUrl(room.game.id, room.number, room.status === 'started');
  const showGameInformation = !!room && hasGameInformation(room);
  const roomDetails = useRef<HTMLDivElement>(null);
  useFocusedGame(room?.match?.status === 'active' && !end);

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
  if (end || !room) return <Page title={title} intro={intro} backHref={backHref} backLabel={backHref === '/' ? '主页' : '大厅'}>
    {end ? <RoomEnded end={end} backHref={backHref} /> : <>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
      {!error && <p role="status">正在读取房间…</p>}
    </>}
  </Page>;


  if (room.match && room.match.status !== 'active') return <MatchEnded room={room} update={returnToRoom} />;

  if (waiting) return <Page title={title} intro={intro} backHref={backHref} backLabel="大厅"
    titleAction={<button className="soft-button room-leave" type="button" disabled={busy}
      onClick={() => run('leave', { waitingMatchId: room.waitingMatchId })}>退出房间</button>}>
    <p className="description room-address">房间号 {room.number}</p>
    <div className="waiting-layout">
      <section className="panel waiting-seats" aria-labelledby="room-seats">
        <header className="section-heading">
          <h2 id="room-seats">座位</h2>
          <span aria-label="已入座和总座位数">{room.members.length} / {room.capacity}</span>
        </header>
        {reconnecting && <p role="status">连接中断，正在重连…</p>}
        {me && <div className="room-controls">
          {isHost && !allReady && <p className="description">{room.members.length < room.game.minPlayers
            ? `至少需要 ${room.game.minPlayers} 人才能开局。` : room.members.some(({ pendingReturn }) => pendingReturn)
              ? '等待上一局玩家返回房间。' : '等待其他成员准备。'}</p>}
          {optionsDirty && <p className="description">请先保存或还原游戏设置，再开始游戏。</p>}
          <div className="room-actions">
            {isHost ? <button className="primary" type="button" disabled={busy || !allReady || optionsDirty}
              onClick={() => run('start', { expectedRulesRevision: room.rulesRevision, waitingMatchId: room.waitingMatchId })}>开始游戏</button>
              : <button className="primary" type="button" disabled={busy} onClick={() => run('ready', {
                ready: !me.ready, expectedRulesRevision: room.rulesRevision,
              })}>{me.ready ? '取消准备' : '准备'}</button>}
            {isHost && room.supportsBots && room.members.length < room.capacity &&
              <button className="soft-button" type="button" disabled={busy} onClick={() => run('add-bot')}>添加 AI</button>}
          </div>
        </div>}
        <ul className="seat-list">
          {Array.from({ length: room.capacity }, (_, index) => {
            const seat = index + 1;
            const member = room.members.find((entry) => entry.seat === seat);
            return <li key={seat} className={member ? undefined : 'seat-empty'}>
              <div className="seat-description">
                <span className="seat-number" aria-label={`${seat} 号座`}>{seat}</span>
                {member ? <div>
                  <strong>{member.name}{member.id === me?.id ? '（你）' : ''}</strong>
                  <p className="seat-badge" data-ready={!member.pendingReturn && (member.id === room.hostId || member.ready)}>
                    {member.id === room.hostId && '房主'}
                    {member.pendingReturn ? (member.id === room.hostId ? ' · 结算中' : '结算中')
                      : member.isBot ? 'AI' : member.id === room.hostId ? '' : member.ready ? '已准备' : '未准备'}
                  </p>
                </div> : <span>空位</span>}
              </div>
              {member && isHost && member.id !== me?.id && <div className="room-actions">
                {!member.isBot && <button className="soft-button" type="button" disabled={busy} onClick={() => run('transfer', { playerId: member.id })}>转让房主</button>}
                <button className="text-button" type="button" disabled={busy} onClick={() => run('remove', { playerId: member.id })}>{member.isBot ? '移除 AI' : '移出房间'}</button>
              </div>}
            </li>;
          })}
        </ul>
        <Feedback error={error || task.error} />
        {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}

      </section>
      <div className="waiting-side">
        <section className="panel form-panel room-settings" aria-labelledby="room-settings">
          <h2 id="room-settings">{isHost ? '房间设置' : '房间信息'}</h2>
          {isHost && <RoomSettings key={JSON.stringify([room.name, room.visibility, room.capacity])} game={room.game} room={room}
            busy={busy} onSave={(input) => run('settings', input)} />}
          <div className="room-controls">
            <div><RulesDialog game={room.game} /></div>
            {room.visibility === 'public' ? <InviteLink link={new URL(roomUrl(room.game.id, room.number), location.origin).href} />
              : isHost && <>
                <button className="soft-button" type="button" disabled={busy} onClick={() => run('invite')}>
                  {inviteCode ? '更新邀请链接' : '生成邀请链接'}
                </button>
                {inviteCode && <>
                  <InviteLink link={new URL(privateInviteUrl(room.game.id, room.number, inviteCode), location.origin).href} />
                  <InviteLink link={inviteCode} label="邀请码" copy="复制邀请码" />
                </>}
              </>}
          </div>
          {gameOptions && !canEditOptions && <SavedGameOptions options={gameOptions} />}
        </section>
        {canEditOptions && gameOptions && <GameOptionsEditor definitions={gameOptions.definitions} values={optionDraft?.values ?? gameOptions.values}
          busy={busy} saving={optionTask.busy} dirty={optionsDirty} stale={optionsStale} error={optionTask.error} notice={optionTask.notice}
          onChange={changeOption} onSave={saveOptions} onReset={() => { setOptionDraft(null); clearOptionStatus(); }} />}
      </div>
    </div>
  </Page>;

  return <div className="room-workspace" data-fixed-table={showGameInformation || undefined} data-phase="playing">
    {room.match && <MatchPanel key={room.match.id} room={room} match={room.match}
      receivedAt={room.receivedAt} update={update} roundTarget={roundTarget} scoresTarget={scoresTarget} />}
    <aside className="room-drawer" id="room-information" tabIndex={-1} aria-labelledby="room-title">
      <header className="room-drawer-header">
        <h1 id="room-title" title={title}>{title}</h1>
        <div className="room-actions">
          {showGameInformation
            ? <button className="text-button" type="button" popoverTarget="game-room-details">房间信息</button>
            : room.match && <button className="text-button match-information-link" type="button" onClick={() => focusSection('game-table')}>返回牌桌</button>}
          {room.match && <GameExit room={room} update={returnToRoom} />}
        </div>
      </header>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button room-retry" type="button" onClick={retry}>重新连接</button>}
      {showGameInformation && <div ref={setRoundTarget} />}
      <section className="panel listing room-roster" aria-labelledby="room-seats">
        <h2 className={showGameInformation ? 'risk-visually-hidden' : undefined} id="room-seats">座位</h2>
        {reconnecting && <p role="status">连接中断，正在重连…</p>}
        {showGameInformation ? <div ref={setScoresTarget} /> : <ul className="seat-list">
          {room.members.map((member) => <li key={member.id}>{member.seat} 号座 · {member.name}</li>)}
        </ul>}
        {!showGameInformation && gameOptions && <SavedGameOptions options={gameOptions} />}
        {needsSetup && <>
          <p className="room-status">座位已锁定，等待房主初始化对局。</p>
          {isHost && <button className="primary" type="button" disabled={task.busy} onClick={() => run('start')}>初始化对局</button>}
        </>}
        {showGameInformation && <div ref={roomDetails} className="risk-room-details" id="game-room-details" popover="auto" role="dialog" aria-label="房间信息">
          <header>
            <h2>房间信息</h2>
            <button className="soft-button" type="button" onClick={() => roomDetails.current?.hidePopover()}>关闭</button>
          </header>
          <p className="description">{intro}</p>
          <p className="description">房间号 {room.number}</p>
          <p>{room.members.length} / {room.capacity} 人</p>
          {gameOptions && <SavedGameOptions options={gameOptions} />}
          <RulesDialog game={room.game} />
        </div>}
      </section>
    </aside>
  </div>;
}

function GameExit({ room, update }: { room: RoomView; update(snapshot: RoomView): void }) {
  const confirmation = useRef<HTMLDialogElement>(null);
  const task = useTask();
  const isHost = room.hostId === room.viewerId;
  return <>
    <button className="soft-button" type="button" onClick={() => confirmation.current?.showModal()}>退出游戏</button>
    <dialog className="room-confirmation" ref={confirmation} aria-label="确认退出游戏">
      <h2>退出游戏？</h2>
      <p>{isHost ? '你是房主。退出会立即结束本局并关闭房间，本局不计入战绩。' : room.supportsBots ? '退出后，AI 会暂代你的座位。此局结束前，你可以从「对局」回到原座。' : '此局结束前，你可以从「对局」回到原座。'}</p>
      <Feedback error={task.error} />
      <div className="room-actions">
        <button className="soft-button" type="button" autoFocus disabled={task.busy} onClick={() => confirmation.current?.close()}>继续游戏</button>
        <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
          const continueHere = navigationForCurrentPage();
          const result = await api<RoomView | { left: true }>(`/rooms/${room.id}/exit-game`, 'POST', {
            matchId: room.match!.id, presenceGeneration: room.viewerPresenceGeneration,
          });
          if ('left' in result) continueHere(gameUrl(room.game.id), { replace: true });
          else {
            confirmation.current?.close();
            update(result);
          }
        })}>确认退出</button>
      </div>
    </dialog>
  </>;
}

function MatchEnded({ room, update }: { room: RoomView; update(snapshot: RoomView): void }) {
  const task = useTask();
  const match = room.match!;
  const result = match.status === 'finished' ? match.result : undefined;
  const recordLocally = match.status === 'finished' && match.recordLocally;
  useEffect(() => {
    if (result && recordLocally) rememberResult(room.viewerId, result);
  }, [result, recordLocally, room.viewerId]);
  const lobby = gameUrl(room.game.id);
  const cover = gameCover(room.game);
  return <div className="page match-ended-page">
    <section className="panel match-ended-panel" aria-labelledby="match-ended-heading">
      {cover && <img className="lobby-cover" src={cover} alt="" />}
      <div>
        <h1 id="match-ended-heading">{match.status === 'cancelled' ? '房主已退出，游戏结束' : '游戏结束'}</h1>
        {result && <p role="status">本局{outcomeLabels[result.outcome]}</p>}
        <Feedback error={task.error} />
        {match.status === 'cancelled' ? <a className="primary" href={lobby}>退出游戏</a>
          : <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
            const continueHere = navigationForCurrentPage();
            const priorPath = location.pathname;
            try {
              const result = await api<RoomView>(`/rooms/${room.id}/exit-game`, 'POST', { matchId: match.id });
              update(result);
            } catch (error) {
              if (error instanceof ApiError && error.code === 'MATCH_CHANGED') {
                if (location.pathname === priorPath) location.replace(roomUrl(room.game.id, room.number));
              } else if (error instanceof ApiError && error.code === 'ROOM_NOT_FOUND') {
                continueHere(lobby, { replace: true });
              } else throw error;
            }
          })}>退出游戏</button>}
      </div>
    </section>
  </div>;
}
