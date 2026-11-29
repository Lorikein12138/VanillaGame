import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { paperPaths } from '../shared/paper-paths.ts';
import { limits } from '../shared/platform.ts';
import type { GameOptionValues, GameSummary, MatchContinuation, Player, ResumeAction, RoomView, RoomVisibility, Session } from '../shared/platform.ts';
import { AuthPage } from './account.tsx';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import { Dropdown, Feedback, Page, PauseDeadline, roomUrl } from './components.tsx';
import { GameOptionsEditor, SavedGameOptions } from './game-options.tsx';
import { MatchPanel, useMatchCommand } from './matches.tsx';
import paperHero from './assets/paper-hero.webp';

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
  return <Page title="创建房间" intro={game?.name}>
    <div className="panel form-panel">
      <Feedback error={directory.error || task.error} />
      {loading || (!directory.data && !directory.error) ? <p role="status">正在读取游戏…</p>
        : !player ? <p>请先登录或从大厅开启游客会话。</p>
        : game ? <RoomSettings game={game} busy={task.busy} onSave={(input) => void task.run(async () => {
          const room = await api<RoomView>('/rooms', 'POST', { gameId, ...input });
          location.replace(roomUrl(room.id));
        })} /> : directory.data && <Feedback error="此游戏目前未开放。" />}
    </div>
  </Page>;
}

function inviteCode(value: string) {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) return trimmed;
  try {
    return new URLSearchParams(new URL(trimmed).hash.slice(1)).get('code') ?? '';
  } catch {
    return '';
  }
}

function inviteFragment() {
  return new URLSearchParams(location.hash.slice(1)).get('code') || '';
}

export function InvitePage({ player, loading, onPlayer }: {
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
}) {
  const task = useTask();
  const [code, setCode] = useState(inviteFragment);
  const [loggingIn, setLoggingIn] = useState(false);
  const returning = new URLSearchParams(location.search).get('kind') === 'resume';
  useEffect(() => {
    const syncCode = () => setCode(inviteFragment());
    window.addEventListener('hashchange', syncCode);
    return () => window.removeEventListener('hashchange', syncCode);
  }, []);
  if (loggingIn) return <AuthPage view="login" onLogin={(next) => {
    onPlayer(next);
    setLoggingIn(false);
  }} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void task.run(async () => {
      const credential = inviteCode(code);
      if (!credential) throw new Error('请输入有效的邀请码或邀请链接。');
      if (returning && !player) throw new Error('请登录开局时使用的账号，或使用保留原游客会话的浏览器。');
      if (!player) onPlayer((await api<Session>('/auth/guest', 'POST', {})).player);
      const room = await api<RoomView>('/rooms/join-invite', 'POST', { code: credential });
      location.replace(roomUrl(room.id));
    });
  }

  return <Page title={returning ? '返回原座' : '加入邀请房间'}>
    <div className="panel form-panel">
      <Feedback error={task.error} />
      {returning && <p className="description">请登录开局时使用的账号，或使用保留原游客会话的浏览器。</p>}
      {loading ? <p role="status">正在读取会话…</p> : <form onSubmit={submit}>
        <fieldset disabled={task.busy}>
          <label className="field">邀请码或邀请链接
            <input required maxLength={512} autoComplete="off" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} />
          </label>
          <div className="room-actions">
            {(!returning || player) && <button className="primary" type="submit">
              {returning ? '返回原座' : player ? '接受邀请' : '以游客身份接受邀请'}
            </button>}
            {(returning || player?.kind !== 'account') && <button className="soft-button" type="button" onClick={() => setLoggingIn(true)}>
              {player?.kind === 'account' ? '切换账号' : '登录账号'}
            </button>}
          </div>
        </fieldset>
      </form>}
    </div>
  </Page>;
}

interface RoomEnd { code: string; message: string }

function RoomEnded({ end }: { end: RoomEnd }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog className="room-ended" ref={dialog} aria-labelledby="room-ended-title" aria-describedby="room-ended-message"
    onCancel={(event) => event.preventDefault()}>
    <h2 id="room-ended-title">{end.code === 'GAME_DISABLED' ? '游戏已停用' : '房间连接已结束'}</h2>
    <p id="room-ended-message">{end.message}</p>
    <a className="primary" href="/">返回大厅</a>
  </dialog>;
}

function useRoom(id: string, viewerId: string) {
  const [room, setRoom] = useState<RoomView>();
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
      setRoom(snapshot);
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
  const showWaiting = absence === 'wait-for-return' && (waiting
    || (phase === 'active' && room.pauseEpoch > 0 && continuation.returned.length < room.members.length));
  if (!waiting && !showWaiting && !canPause && !task.pending && !task.error) return null;
  return <div className="room-controls">
    {deadline && <PauseDeadline deadline={deadline} />}
    {showWaiting && <p className="description">轮到缺席玩家时，对局会等待该玩家回席。</p>}
    {!isHost && !viewerReturned && phase !== 'finished' && <p>
      {phase === 'paused' ? '请等待原房主重开房间。' : <>请向原房主索取本轮邀请，<a href="/?view=invite&kind=resume">返回原座</a>。</>}
    </p>}
    {viewerReturned && !isHost && phase === 'reopening' && <p>已回到原座，等待房主继续。</p>}
    <Feedback error={task.error} />
    <div className="room-actions">
      {canPause && <button className="soft-button" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'pause' })}>暂停并保存</button>}
      {isHost && phase === 'paused' && <button className="primary" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'reopen' })}>重开房间</button>}
      {isHost && phase === 'reopening' && <button className="primary" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'resume' })}>继续对局</button>}
      {canRotateInvite && <button className="soft-button" type="button" disabled={controlsDisabled}
        onClick={() => task.submit({ action: 'rotate-resume-invite' })}>更新续局邀请</button>}
      {task.pending && !task.busy && <button className="soft-button" type="button" onClick={task.retry}>重试续局操作</button>}
    </div>
    {code && <>
      <InviteLink link={new URL(`/?view=invite&kind=resume#code=${code}`, location.origin).href} label="续局邀请链接" />
      <InviteLink link={code} label="续局邀请码" copy="复制邀请码" />
    </>}
  </div>;
}

interface OptionDraft {
  revision: number;
  base: GameOptionValues;
  values: GameOptionValues;
}

export function RoomPage({ id, player, lobby }: { id: string; player: Player; lobby: ReactNode }) {
  const { room, update, end, reconnecting, error, retry } = useRoom(id, player.id);
  const task = useTask();
  const optionTask = useTask();
  const clearOptionStatus = optionTask.clear;
  const [optionDraft, setOptionDraft] = useState<OptionDraft | null>(null);
  const [invite, setInvite] = useState('');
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

  useEffect(() => {
    if (!canEditOptions) {
      setOptionDraft(null);
      clearOptionStatus();
    }
  }, [canEditOptions, clearOptionStatus]);

  async function roomAction<Result>(input: object) {
    try {
      return await api<Result>(`/rooms/${id}/actions`, 'POST', input);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'STALE_RULES') {
        await api<RoomView>(`/rooms/${id}`).then(update).catch(() => {});
      }
      throw failure;
    }
  }

  function run(action: string, input: object = {}) {
    void task.run(async () => {
      const result = await roomAction<RoomView | { code: string } | { left: true }>({ action, ...input });
      if ('left' in result) location.replace('/');
      else if ('code' in result) setInvite(new URL(`/?view=invite#code=${result.code}`, location.origin).href);
      else update(result);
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

  const title = room?.name ?? '房间';
  const intro = room && `${room.game.name} / ${room.visibility === 'public' ? '公开房间' : '私密房间'}`;
  if (end || !room) return <Page title={title} intro={intro}>
    {end ? <RoomEnded end={end} /> : <>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
      {!error && <p role="status">正在读取房间…</p>}
    </>}
  </Page>;

  return <div className="room-workspace" data-phase={waiting ? 'waiting' : room.match ? 'playing' : 'suspended'}>
    {waiting && <div className="room-background" inert>{lobby}</div>}
    {room.match && <div className="room-table">
      <MatchPanel key={`${room.match.id}:${room.viewerId}:${room.pauseEpoch}`} room={room} match={room.match} update={update} />
    </div>}
    <aside className="room-drawer" aria-labelledby="room-title">
      <header className="room-drawer-header">
        <h2>{waiting ? '等候房间' : '房间'}</h2>
        <a className="drawer-close" href="/" aria-label="返回大厅">×</a>
      </header>
      <div className="room-identity">
        {waiting && room.game.id === paperPaths.id && <img src={paperHero} alt="" />}
        <div><h1 id="room-title">{title}</h1>{intro && <p className="description">{intro}</p>}</div>
      </div>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
        <section className="panel listing room-roster" aria-labelledby="room-seats">
          <header className="section-heading">
            <h2 id="room-seats">座位</h2>
            <span aria-label="已入座和总座位数">{room.members.length} / {room.capacity}</span>
          </header>
          {reconnecting && <p role="status">连接中断，正在重连…</p>}
          <p className="room-status" role="status">{waiting ? '等候开局' : needsSetup ? '座位已锁定，等待房主初始化对局。'
            : room.pauseEpoch > 0 && continuation ? continuationStatus[continuation.phase] : '已开局，座位已锁定。'}</p>
          {room.pauseEpoch > 0 && continuation && <p>已回席 {continuation.returned.length} / {room.members.length} 人</p>}
          <ul className="seat-list">
            {room.members.map((member) => <li key={member.id}>
              <div className="seat-description">
                <span className="seat-number" aria-label={`${member.seat} 号座`}>{member.seat}</span>
                <div>
                  <strong>{member.name}{member.id === me?.id ? '（你）' : ''}</strong>
                  <p className="seat-badge" data-ready={member.id === room.hostId || member.ready}>{room.pauseEpoch > 0 && continuation
                    ? `${room.hostId === member.id ? '房主 · ' : ''}${continuation.returned.includes(member.id) ? '已回席' : '尚未回席'}`
                    : room.hostId === member.id ? '房主' : member.ready ? '已准备' : '未准备'}</p>
                </div>
              </div>
              {waiting && isHost && member.id !== me?.id && <div className="room-actions">
                <button className="soft-button" type="button" disabled={busy} onClick={() => run('transfer', { playerId: member.id })}>转让房主</button>
                <button className="text-button" type="button" disabled={busy} onClick={() => run('remove', { playerId: member.id })}>移出房间</button>
              </div>}
            </li>)}
            {waiting && Array.from({ length: room.capacity - room.members.length }, (_, index) => (
              <li className="seat-empty" key={`empty-${index}`}>
                <div className="seat-description"><span className="seat-number" aria-hidden="true">+</span><span>空位</span></div>
              </li>
            ))}
          </ul>
          {gameOptions && !canEditOptions && <SavedGameOptions options={gameOptions} />}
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
          {continuation && <ResumeControls room={room} continuation={continuation} update={update} isHost={isHost} />}
        </section>
        {waiting && isHost && <div className="room-side">
          <section className="panel form-panel room-settings" aria-labelledby="room-settings">
            <h2 id="room-settings">房间设置</h2>
            <RoomSettings key={JSON.stringify([room.name, room.visibility, room.capacity])} game={room.game} room={room}
              busy={busy} onSave={(input) => run('settings', input)} />
            <div className="room-controls">
              <button className="soft-button" type="button" disabled={busy} onClick={() => run('invite')}>
                {invite ? '更新邀请链接' : '生成邀请链接'}
              </button>
              {invite && <InviteLink link={invite} />}
            </div>
          </section>
          {gameOptions && <GameOptionsEditor definitions={gameOptions.definitions} values={optionDraft?.values ?? gameOptions.values}
            busy={busy} saving={optionTask.busy} dirty={optionsDirty} stale={optionsStale} error={optionTask.error} notice={optionTask.notice}
            onChange={changeOption} onSave={saveOptions} onReset={() => { setOptionDraft(null); clearOptionStatus(); }} />}
        </div>}
    </aside>
  </div>;
}
