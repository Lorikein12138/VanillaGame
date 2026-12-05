import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { GameOptionValues, MatchBinding, MatchView, Player, RoomView } from '../shared/platform.ts';
import { ApiError, api, errorText, useTask } from './api.ts';
import { Feedback, focusSection, LoadingIndicator, Page } from './components.tsx';
import { GameOptionsEditor, SavedGameOptions } from './game-options.tsx';
import { RulesDialog } from './game-rules.tsx';
import { hasGameInformation, MatchPanel } from './matches.tsx';
import { RoomSettings } from './room-settings.tsx';
import { outcomeLabels, rememberResult, resultDateFormat } from './results.ts';
import { currentPageGuard, navigate, navigationForCurrentPage } from './navigation.ts';
import { TableNotices } from './notices.tsx';
import { useRiskNotices } from './risk-notices.ts';
import { gameIdFromPath, gameUrl, matchQuery, pathSegment, privateInviteUrl, roomUrl } from './routes.ts';
import { useFocusedGame } from './workbench-mode.ts';

interface RoomEnd { code: string; message: string }

function RoomEnded({ end, backHref, onReopen }: { end: RoomEnd; backHref: string; onReopen?: (href: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog className="room-ended" ref={dialog} aria-labelledby="room-ended-title" aria-describedby="room-ended-details"
    onCancel={(event) => event.preventDefault()}>
    <h2 id="room-ended-title">{end.code === 'GAME_DISABLED' ? '游戏已停用'
      : end.code === 'MATCH_CHANGED' ? '此局已结束' : end.code === 'MATCH_SEAT_EXITED' ? '此连接已退出游戏'
        : end.code === 'MATCH_HOST_EXITED' ? '已退出游戏' : '房间连接已结束'}</h2>
    <p className="description" id="room-ended-details">{end.message}</p>
    <div className="room-actions"><a className="primary" href={backHref} onClick={onReopen && ((event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onReopen(backHref);
    })}>
      {end.code === 'MATCH_CHANGED' ? '退出游戏' : end.code === 'MATCH_SEAT_EXITED' ? '重新进入'
      : backHref === '/' ? '返回主页' : '返回大厅'}</a></div>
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
    : (kind === 'room' || kind === 'game') && gameIdFromPath(scope) === room.game.id && pathSegment(number) === room.number;
}

function useRoom(id: string, viewerId: string, isCurrent: () => boolean, reopen: (href: string) => void) {
  const [room, setRoom] = useState<RoomView & { receivedAt: number }>();
  const [end, setEnd] = useState<RoomEnd>();
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const current = useRef<RoomView>(undefined);
  const stopped = useRef(false);
  const [binding, setBinding] = useState(() => savedMatch(id, viewerId));
  const currentBinding = useRef(binding);
  const bind = useCallback((next?: PinnedMatch) => {
    currentBinding.current = next;
    history.replaceState({ ...history.state, vanillaGameMatch: next }, '');
    setBinding(next);
  }, []);

  const belongs = useCallback((snapshot: RoomView) => isCurrent() && !stopped.current && snapshot.viewerId === viewerId
    && snapshot.id.toLowerCase() === id.toLowerCase() && atRoom(snapshot), [id, isCurrent, viewerId]);

  const update = useCallback((snapshot: RoomView) => {
    if (!belongs(snapshot) || snapshot.revision < (current.current?.revision ?? 0)) return;
    const existing = currentBinding.current;
    if (existing && (snapshot.match?.id !== existing.matchId || (snapshot.match.status === 'active'
      && snapshot.viewerPresenceGeneration !== existing.presenceGeneration))) return;
    if (!existing && snapshot.match) bind({
      roomId: id, viewerId, matchId: snapshot.match.id, presenceGeneration: snapshot.viewerPresenceGeneration,
    });
    current.current = snapshot;
    setRoom({ ...snapshot, receivedAt: performance.now() });
  }, [belongs, bind, id, viewerId]);

  const returnToRoom = useCallback((snapshot: RoomView) => {
    if (!belongs(snapshot)) return;
    if (snapshot.status === 'waiting') {
      if (currentBinding.current && snapshot.waitingMatchId !== currentBinding.current.matchId) return;
      if (snapshot.revision < (current.current?.revision ?? 0)) {
        // The exit committed, but the pinned stream has already received newer room changes.
        reopen(roomUrl(snapshot.game.id, snapshot.number));
        return;
      }
      bind();
    }
    update(snapshot);
  }, [belongs, bind, reopen, update]);

  useEffect(() => {
    const request = new AbortController();
    let events: EventSource | undefined;
    let streamRetry: number | undefined;
    let streamRetryDelay = 1000;

    function stop(terminal: RoomEnd) {
      stopped.current = true;
      setEnd(terminal);
    }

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
      if (!isCurrent() || request.signal.aborted || binding !== currentBinding.current) return;
      if (previousGeneration !== undefined && previousGeneration !== initial.generation) {
        stop({ code: 'GAME_DISABLED', message: '管理员已停用此游戏，房间现已关闭访问。' });
        return;
      }
      if (initial.viewerId !== viewerId) {
        stop({ code: 'SESSION_REQUIRED', message: '会话已变化，请重新进入房间。' });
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
          if (!isCurrent() || events !== source || binding !== currentBinding.current) return;
          closeEvents();
          setReconnecting(false);
          const terminal = JSON.parse(event.data) as RoomEnd;

          if (terminal.code !== 'ROOM_NOT_FOUND' || current.current?.match?.status !== 'finished') stop(terminal);
        });
      }

      connectEvents();
    }

    function failed(failure: unknown) {
      if (!isCurrent() || request.signal.aborted) return;
      if (failure instanceof ApiError && ['GAME_DISABLED', 'GAME_VERSION_UNAVAILABLE', 'INVALID_INPUT', 'ROOM_NOT_FOUND',
        'SESSION_REQUIRED', 'MATCH_CHANGED', 'MATCH_SEAT_EXITED', 'MATCH_HOST_EXITED'].includes(failure.code)) {
        stop({ code: failure.code, message: failure.message });
      } else setError(errorText(failure));
    }

    void load(current.current?.generation).catch(failed);
    return () => {
      request.abort();
      closeEvents();
    };
  }, [binding, id, isCurrent, viewerId, attempt, update]);

  return { room, update, returnToRoom, end, reconnecting, error, retry: () => { setError(''); retry((current) => current + 1); } };
}

function InviteLink({ link, label = '邀请链接', copy = '复制链接', short = false }: {
  link: string; label?: string; copy?: string; short?: boolean;
}) {
  const task = useTask();
  const input = useRef<HTMLTextAreaElement>(null);
  return <div className="waiting-invite-link" data-short={short || undefined}>
    <label className="field">{label}
      <textarea ref={input} readOnly rows={2} value={link} onFocus={(event) => event.currentTarget.select()} />
    </label>
    <button className="soft-button" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        input.current?.focus();
        input.current?.select();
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
  const [connection, setConnection] = useState(0);
  const newest = useRef(connection);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const isCurrent = useCallback(() => mounted.current && newest.current === connection, [connection]);
  const reopen = useCallback((href: string) => {
    if (!isCurrent()) return;
    const next = ++newest.current;
    const state = { ...history.state };
    delete state.vanillaGameMatch;
    history.replaceState(state, '');
    navigate(href, { replace: true });
    setConnection(next);
  }, [isCurrent]);
  return <ConnectedRoom key={connection} id={id} player={player} reopen={reopen} isCurrent={isCurrent} />;
}

function ConnectedRoom({ id, player, reopen, isCurrent }: { id: string; player: Player; reopen: (href: string) => void; isCurrent: () => boolean }) {
  const { room, update, returnToRoom, end, reconnecting, error, retry } = useRoom(id, player.id, isCurrent, reopen);
  const motion = useRiskNotices(end ? undefined : room);
  const task = useTask();
  const optionTask = useTask();
  const clearOptionStatus = optionTask.clear;
  const [optionDraft, setOptionDraft] = useState<OptionDraft | null>(null);
  const [inviteCode, setInviteCode] = useState('');
  const [managedPlayerId, setManagedPlayerId] = useState('');
  const manageSeat = useRef<HTMLDialogElement>(null);
  const managedPlayer = room?.members.find(({ id }) => id === managedPlayerId);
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
  const [, scope, route] = location.pathname.split('/');
  const gameId = room?.game.id ?? ((route === 'room' || route === 'game') ? gameIdFromPath(scope) : undefined);
  const backHref = oldMatch ? location.pathname.replace('/game/', '/room/')
    : gameId && end?.code !== 'GAME_DISABLED' ? gameUrl(gameId) : '/';
  const canonicalRoomPath = room && !end && roomUrl(room.game.id, room.number, room.status === 'started');
  const showGameInformation = !!room && hasGameInformation(room);
  const match = room?.match;
  const ended = match && match.status !== 'active' ? match : undefined;
  const roomDetails = useRef<HTMLDivElement>(null);
  useFocusedGame(!!match && !end);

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
      if (failure instanceof ApiError && ['STALE_RULES', 'SEAT_OCCUPIED', 'INVALID_SEAT', 'INVALID_MEMBER'].includes(failure.code)) {
        await api<RoomView>(`/rooms/${encodeURIComponent(id)}`).then(update).catch(() => {});
      }
      throw failure;
    }
  }

  function run(action: string, input: object = {}) {
    void task.run(async () => {
      const continueHere = navigationForCurrentPage();
      const result = await roomAction<RoomView | { code: string } | { left: true }>({ action, ...input });
      if (!isCurrent()) return;
      if ('left' in result) continueHere(backHref, { replace: true });
      else if ('code' in result) setInviteCode(result.code);
      else {
        if (room && room.visibility !== result.visibility) setInviteCode('');
        if (action === 'transfer' || action === 'remove') manageSeat.current?.close();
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
    {end ? <RoomEnded end={end} backHref={backHref} onReopen={oldMatch ? reopen : undefined} /> : <>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
      {!error && <LoadingIndicator message="正在读取房间…" />}
    </>}
  </Page>;


  if (waiting) return <Page className="waiting-page" title={title} intro={`${intro} · 房间号 ${room.number}`} backHref={backHref} backLabel="大厅"
    titleAction={<button className="soft-button room-leave" type="button" disabled={busy}
      onClick={() => run('leave', { waitingMatchId: room.waitingMatchId })}>退出房间</button>}>
    <div className="waiting-layout phase-enter">
      <section className="panel waiting-seats" aria-labelledby="room-seats">
        <header className="section-heading">
          <h2 id="room-seats">座位</h2>
          <span aria-label="已入座和总座位数">{room.members.length} / {room.capacity}</span>
        </header>
        {me && <div className="waiting-start">
          <p className="description waiting-status" role="status">{reconnecting ? '连接中断，正在重连…'
            : optionsDirty ? '请先保存或还原游戏设置，再开始游戏。'
              : isHost && !allReady && (room.members.length < room.game.minPlayers
                ? `至少需要 ${room.game.minPlayers} 人才能开局。` : room.members.some(({ pendingReturn }) => pendingReturn)
                  ? '等待上一局玩家返回房间。' : '等待其他成员准备。')}</p>
          <div className="room-actions">
            {isHost ? <button className="primary" type="button" disabled={busy || !allReady || optionsDirty}
              onClick={() => run('start', { expectedRulesRevision: room.rulesRevision, waitingMatchId: room.waitingMatchId })}>开始游戏</button>
              : <button className="primary" type="button" disabled={busy} onClick={() => run('ready', {
                ready: !me.ready, expectedRulesRevision: room.rulesRevision,
              })}>{me.ready ? '取消准备' : '准备'}</button>}
          </div>
        </div>}
        <ul className="seat-list">
          {Array.from({ length: room.capacity }, (_, index) => {
            const seat = index + 1;
            const member = room.members.find((entry) => entry.seat === seat);
            const host = member?.id === room.hostId;
            const status = member?.pendingReturn ? (host ? '房主 · 结算中' : '结算中')
              : host ? '房主' : member?.isBot ? (/^AI(?:\s|$)/.test(member.name) ? '' : 'AI') : member?.ready ? '已准备' : '未准备';
            const botAction = isHost && room.supportsBots && (!member || member.isBot);
            return <li key={seat} className={member ? undefined : 'seat-empty'}>
              <span className="seat-number" aria-label={`${seat} 号座`}>{seat}</span>
              {member ? <strong className="seat-name" title={member.name}>{member.name}{member.id === me?.id && '（你）'}</strong>
                : <span className="seat-name">空位</span>}
              <span className="seat-state" data-ready={!!member && !member.pendingReturn && (host || member.ready)}>
                {member && [status, !member.isBot && member.id !== me?.id && member.online === false ? '离线' : ''].filter(Boolean).join(' · ')}
              </span>
              {botAction ? <button className="soft-button seat-control" type="button" disabled={busy}
                aria-label={member ? `移除 ${seat} 号座的 AI` : `在 ${seat} 号座添加 AI`}
                onClick={() => member ? run('remove', { playerId: member.id }) : run('add-bot', { seat })}>{member ? '−' : '+'}</button>
                : isHost && member && member.id !== me?.id && !member.isBot && <button className="text-button seat-control" type="button" disabled={busy}
                  aria-label={`管理 ${seat} 号座成员 ${member.name}`} aria-haspopup="dialog" onClick={() => {
                    setManagedPlayerId(member.id);
                    manageSeat.current?.showModal();
                  }}>管理</button>}
            </li>;
          })}
        </ul>
        {isHost && <dialog className="seat-management" ref={manageSeat} aria-labelledby="seat-management-title">
          <h2 id="seat-management-title">管理座位</h2>
          <p>{managedPlayer ? `${managedPlayer.seat} 号座 · ${managedPlayer.name}` : '该成员已离开房间。'}</p>
          <div className="room-actions">
            <button className="soft-button" type="button" autoFocus onClick={() => manageSeat.current?.close()}>关闭</button>
            {managedPlayer && <>
              <button className="soft-button" type="button" disabled={busy} onClick={() => run('transfer', { playerId: managedPlayer.id })}>转让房主</button>
              <button className="text-button" type="button" disabled={busy} onClick={() => run('remove', { playerId: managedPlayer.id })}>移出房间</button>
            </>}
          </div>
        </dialog>}
        <Feedback error={error || task.error} />
        {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}

      </section>
      <div className="panel waiting-side">
        <section className="waiting-share" aria-labelledby="waiting-invite">
          <h2 id="waiting-invite">邀请好友</h2>
          <div className="room-controls">
            {room.visibility === 'public' ? <InviteLink link={new URL(roomUrl(room.game.id, room.number), location.origin).href} />
              : isHost && <>
                <button className="soft-button" type="button" disabled={busy} onClick={() => run('invite')}>
                  {inviteCode ? '更新邀请链接' : '生成邀请链接'}
                </button>
                {inviteCode && <>
                  <InviteLink link={new URL(privateInviteUrl(room.game.id, room.number, inviteCode), location.origin).href} />
                  <InviteLink link={inviteCode} label="邀请码" copy="复制邀请码" short />
                </>}
              </>}
          </div>
          <div className="waiting-rules"><RulesDialog game={room.game} buttonClassName="text-button" /></div>
        </section>
        {isHost && <section className="room-settings" aria-labelledby="room-settings">
          <h2 id="room-settings">房间设置</h2>
          <RoomSettings key={JSON.stringify([room.name, room.visibility, room.capacity])} game={room.game} room={room}
            busy={busy} onSave={(input) => run('settings', input)} />
        </section>}
        {gameOptions && !canEditOptions && <section><SavedGameOptions options={gameOptions} /></section>}
        {canEditOptions && gameOptions && <GameOptionsEditor definitions={gameOptions.definitions} values={optionDraft?.values ?? gameOptions.values}
          busy={busy} saving={optionTask.busy} dirty={optionsDirty} stale={optionsStale} error={optionTask.error} notice={optionTask.notice}
          onChange={changeOption} onSave={saveOptions} onReset={() => { setOptionDraft(null); clearOptionStatus(); }} />}
      </div>
    </div>
  </Page>;

  const workspace = <div className="room-workspace phase-enter" data-fixed-table={showGameInformation || undefined} data-phase="playing">
    <header className="room-drawer-header">
      <h1 id="room-title" tabIndex={-1} title={showGameInformation ? title : undefined}>{title}</h1>
      {!ended && <div className="room-actions">
        {showGameInformation ? <>
          <button className="soft-button" type="button" aria-haspopup="dialog" popoverTarget="game-room-details">房间信息</button>
          <div className="room-header-rules"><RulesDialog game={room.game} /></div>
        </> : <button className="soft-button match-information-link" type="button" onClick={() => focusSection('room-information')}>房间信息</button>}
        {match?.status === 'active' && <GameExit room={room} update={returnToRoom} isCurrent={isCurrent} />}
      </div>}
    </header>
    {(reconnecting || error) && <div className="room-connection">
      {reconnecting && <p role="status">连接中断，正在重连…</p>}
      {error && <><p role="alert">{error}</p><button className="soft-button" type="button" onClick={retry}>重新连接</button></>}
    </div>}
    <Feedback error={task.error} />
    {match && <MatchPanel key={match.id} room={room} match={match}
      receivedAt={room.receivedAt} update={update} motion={motion} />}
    {showGameInformation && !ended && <div ref={roomDetails} className="risk-room-details" id="game-room-details" popover="auto" role="dialog" aria-label="房间信息">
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
    {!showGameInformation && <aside className="room-drawer panel" id="room-information" tabIndex={-1} aria-labelledby="room-seats">
      <h2 id="room-seats">座位</h2>
      <ul className="seat-list">
        {room.members.map((member) => <li key={member.id}>{member.seat} 号座 · {member.name}</li>)}
      </ul>
      {match && !ended && <button className="soft-button match-information-link" type="button" onClick={() => focusSection('game-table')}>返回牌桌</button>}
      {gameOptions && <SavedGameOptions options={gameOptions} />}
      {needsSetup && <>
        <p className="room-status">座位已锁定，等待房主初始化对局。</p>
        {isHost && <button className="primary" type="button" disabled={task.busy} onClick={() => run('start')}>初始化对局</button>}
      </>}
    </aside>}
    {ended && <MatchEnded key={`ending:${ended.id}`} room={room} match={ended} update={returnToRoom} reopen={reopen} isCurrent={isCurrent} />}
  </div>;
  return <>{workspace}{match && !showGameInformation && <TableNotices />}</>;
}

function GameExit({ room, update, isCurrent }: { room: RoomView; update(snapshot: RoomView): void; isCurrent(): boolean }) {
  const confirmation = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const keepPlaying = useRef<HTMLButtonElement>(null);
  const task = useTask();
  const isHost = room.hostId === room.viewerId;
  return <>
    <button className="soft-button" type="button" ref={trigger} aria-haspopup="dialog" onClick={() => {
      confirmation.current?.showModal();
      keepPlaying.current?.focus();
    }}>退出游戏</button>
    <dialog className="room-confirmation" ref={confirmation} aria-label="确认退出游戏"
      onCancel={(event) => { if (task.busy) event.preventDefault(); }} onClose={() => trigger.current?.focus()}>
      <h2>退出游戏？</h2>
      <p>{isHost ? `${room.supportsBots ? '其他真人留在对局时，AI 会接管你的座位，房间将在结算后关闭。' : '其他真人留在对局时，房间将在结算后关闭。'}如果所有真人都退出，本局将取消。`
        : room.supportsBots ? '退出后，AI 会暂代你的座位。此局结束前，你可以从「对局」回到原座。' : '此局结束前，你可以从「对局」回到原座。'}</p>
      <Feedback error={task.error} />
      <div className="room-actions">
        <button className="soft-button" type="button" ref={keepPlaying} disabled={task.busy} onClick={() => confirmation.current?.close()}>继续游戏</button>
        <button className="primary" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
          const continueHere = navigationForCurrentPage();
          const result = await api<RoomView | { left: true }>(`/rooms/${room.id}/exit-game`, 'POST', {
            matchId: room.match!.id, presenceGeneration: room.viewerPresenceGeneration,
          });
          if (!isCurrent()) return;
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

function durationLabel(start: string, end: string) {
  const elapsed = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(elapsed) || elapsed < 0) return undefined;
  const seconds = Math.floor(elapsed / 1000);
  if (!seconds) return '不足 1 秒';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours} 小时 ` : ''}${minutes ? `${minutes} 分 ` : ''}${seconds % 60} 秒`;
}

function MatchEnded({ room, match, update, reopen, isCurrent }: {
  room: RoomView;
  match: Exclude<MatchView, { status: 'active' }>;
  update(snapshot: RoomView): void;
  reopen(href: string): void;
  isCurrent(): boolean;
}) {
  const task = useTask();
  const dialog = useRef<HTMLDialogElement>(null);
  const result = match.status === 'finished' ? match.result : undefined;
  const recordLocally = match.status === 'finished' && match.recordLocally;
  useEffect(() => {
    if (result && recordLocally) rememberResult(room.viewerId, result);
  }, [result, recordLocally, room.viewerId]);
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    const workspace = panel.closest('.room-workspace');
    workspace?.querySelectorAll<HTMLElement>(':popover-open').forEach((popover) => popover.hidePopover());
    workspace?.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((open) => open.close());
    panel.showModal();
    panel.querySelector<HTMLElement>('footer > :is(button, a)')?.focus({ preventScroll: true });
    return () => panel.close();
  }, []);

  const lobby = gameUrl(room.game.id);
  const participants = match.ending?.participants ?? [];
  const winners = participants.filter(({ outcome }) => outcome === 'win').map(({ name }) => name ?? '未知玩家');
  const conclusion = winners.length ? winners.join('、') : result?.outcome === 'draw' || participants.some(({ outcome }) => outcome === 'draw')
    ? '平局' : '本局已完成';
  const endedAt = match.ending?.endedAt ?? result?.finishedAt;
  const elapsed = match.ending && durationLabel(match.ending.startedAt, match.ending.endedAt);
  return <dialog className="match-ended-panel" ref={dialog} aria-labelledby="match-ended-heading" onCancel={(event) => event.preventDefault()}>
    <header><h2 id="match-ended-heading">{match.status === 'cancelled' ? '房主已退出，游戏结束' : '游戏结束'}</h2></header>
    <div className="match-ended-details" tabIndex={0} role="region" aria-label="结算详情">
      {match.status === 'cancelled' && <p>本局不计入战绩。</p>}
      <dl className="match-ended-summary">
        {result && <>
          <dt>{winners.length ? '获胜者' : '对局结果'}</dt><dd>{conclusion}</dd>
          <dt>你的结果</dt><dd>{outcomeLabels[result.outcome]}</dd>
        </>}
        {endedAt && <><dt>结束时间</dt><dd><time dateTime={endedAt}>{resultDateFormat.format(new Date(endedAt))}</time></dd></>}
        {elapsed && <><dt>对局用时</dt><dd>{elapsed}</dd></>}
      </dl>
      {participants.length > 0 && <section className="match-ended-participants" aria-labelledby="match-ended-players">
        <h3 id="match-ended-players">参与者</h3>
        <ul>{participants.map(({ id, seat, name, isBot, outcome }) => <li key={id}>
          <span>{seat && <small>{seat} 号座</small>}{name ?? '未知玩家'}{isBot && !/^AI(?:\s|$)/.test(name ?? '') && <small>AI</small>}{id === room.viewerId && <small>你</small>}</span>
          {outcome && <strong>{outcomeLabels[outcome]}</strong>}
        </li>)}</ul>
      </section>}
    </div>
    <footer>
        <Feedback error={task.error} />
        <p className="field-help">{match.status === 'finished' && !match.returnToLobby ? '退出后返回原房间。' : '退出后返回游戏大厅。'}</p>
        {match.status === 'cancelled' ? <a className="primary" href={lobby} autoFocus>退出游戏</a>
          : <button className="primary" type="button" autoFocus disabled={task.busy} onClick={() => void task.run(async () => {
            const continueHere = navigationForCurrentPage();
            const isSamePage = currentPageGuard();
            const priorPath = location.pathname;
            try {
              const result = await api<RoomView | { left: true }>(`/rooms/${room.id}/exit-game`, 'POST', { matchId: match.id });
              if (!isCurrent()) return;
              if ('left' in result) continueHere(lobby, { replace: true });
              else update(result);
            } catch (error) {
              if (!isCurrent()) return;
              if (error instanceof ApiError && error.code === 'MATCH_CHANGED') {
                if (isSamePage() && location.pathname === priorPath) reopen(roomUrl(room.game.id, room.number));
              } else if (error instanceof ApiError && error.code === 'ROOM_NOT_FOUND') {
                continueHere(lobby, { replace: true });
              } else throw error;
            }
          })}>退出游戏</button>}
    </footer>
  </dialog>;
}
