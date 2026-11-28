import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { limits } from '../shared/platform.ts';
import type { GameSummary, Player, RoomView, RoomVisibility, Session } from '../shared/platform.ts';
import { AuthPage } from './account.tsx';
import { ApiError, api, errorText, field, useQuery, useTask } from './api.ts';
import { Dropdown, Feedback, Page } from './components.tsx';
import { MatchPanel } from './matches.tsx';

export const roomUrl = (id: string) => `/?view=room&id=${encodeURIComponent(id)}`;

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

export function InvitePage({ player, loading, onPlayer }: {
  player: Player | null;
  loading: boolean;
  onPlayer: (player: Player | null) => void;
}) {
  const task = useTask();
  const [code, setCode] = useState(() => new URLSearchParams(location.hash.slice(1)).get('code') || '');
  const [loggingIn, setLoggingIn] = useState(false);
  if (loggingIn) return <AuthPage view="login" onLogin={(next) => {
    onPlayer(next);
    setLoggingIn(false);
  }} />;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void task.run(async () => {
      const credential = inviteCode(code);
      if (!credential) throw new Error('请输入有效的邀请码或邀请链接。');
      if (!player) onPlayer((await api<Session>('/auth/guest', 'POST', {})).player);
      const room = await api<RoomView>('/rooms/join-invite', 'POST', { code: credential });
      location.replace(roomUrl(room.id));
    });
  }

  return <Page title="加入邀请房间">
    <div className="panel form-panel">
      <Feedback error={task.error} />
      {loading ? <p role="status">正在读取会话…</p> : <form onSubmit={submit}>
        <fieldset disabled={task.busy}>
          <label className="field">邀请码或邀请链接
            <input required maxLength={512} autoComplete="off" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} />
          </label>
          <div className="room-actions">
            <button className="primary" type="submit">{player ? '接受邀请' : '以游客身份接受邀请'}</button>
            {player?.kind !== 'account' && <button className="soft-button" type="button" onClick={() => setLoggingIn(true)}>登录账号</button>}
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

function useRoom(id: string) {
  const [room, setRoom] = useState<RoomView>();
  const [end, setEnd] = useState<RoomEnd>();
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);

  function update(snapshot: RoomView, fromStream = false) {
    setRoom((current) => !current || snapshot.revision > current.revision
      || (fromStream && snapshot.revision === current.revision) ? snapshot : current);
  }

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

    api<RoomView>(`/rooms/${encodeURIComponent(id)}`, 'GET', undefined, request.signal).then((initial) => {
      if (request.signal.aborted) return;
      update(initial);
      const path = `/api/rooms/${encodeURIComponent(id)}/events?generation=${initial.generation}`;

      function connectEvents() {
        const source = new EventSource(path);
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
          setEnd(JSON.parse(event.data) as RoomEnd);
        });
      }

      connectEvents();
    }).catch((failure: unknown) => {
      if (request.signal.aborted) return;
      if (failure instanceof ApiError && ['GAME_DISABLED', 'GAME_VERSION_UNAVAILABLE', 'INVALID_INPUT', 'ROOM_NOT_FOUND', 'SESSION_REQUIRED'].includes(failure.code)) {
        setEnd({ code: failure.code, message: failure.message });
      } else setError(errorText(failure));
    });
    return () => {
      request.abort();
      closeEvents();
    };
  }, [id, attempt]);

  return { room, update, end, reconnecting, error, retry: () => { setError(''); retry((current) => current + 1); } };
}

function InviteLink({ link }: { link: string }) {
  const task = useTask();
  const input = useRef<HTMLInputElement>(null);
  return <div className="room-controls">
    <label className="field">邀请链接
      <input ref={input} readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
    </label>
    <button className="soft-button" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
      input.current?.select();
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        input.current?.focus();
        throw new Error('请手动复制已选中的邀请链接。');
      }
      return '邀请链接已复制。';
    })}>复制链接</button>
    <Feedback error={task.error} notice={task.notice} />
  </div>;
}

export function RoomPage({ id, player }: { id: string; player: Player | null }) {
  const { room, update, end, reconnecting, error, retry } = useRoom(id);
  const task = useTask();
  const [invite, setInvite] = useState('');
  const me = room?.members.find((member) => member.id === player?.id);
  const isHost = Boolean(me && room?.hostId === me.id);
  const waiting = room?.status === 'waiting';
  const needsSetup = room?.status === 'started' && !room.match;
  const allReady = Boolean(room && room.members.length >= room.game.minPlayers && room.members.every((member) => member.id === room.hostId || member.ready));

  function run(action: string, input: object = {}) {
    void task.run(async () => {
      const result = await api<RoomView | { code: string } | { left: true }>(`/rooms/${id}/actions`, 'POST', { action, ...input });
      if ('left' in result) location.replace('/');
      else if ('code' in result) setInvite(new URL(`/?view=invite#code=${result.code}`, location.origin).href);
      else update(result);
    });
  }

  const title = room?.name ?? '房间';
  const intro = room && `${room.game.name} / ${room.visibility === 'public' ? '公开房间' : '私密房间'}`;
  return <Page title={title} intro={intro}>
    {end ? <RoomEnded end={end} /> : <>
      <Feedback error={error || task.error} />
      {error && <button className="soft-button" type="button" onClick={retry}>重新连接</button>}
      {!room && !error && <p role="status">正在读取房间…</p>}
      {room && <div className="room-layout">
        <section className="panel listing room-roster" aria-labelledby="room-seats">
          <header className="section-heading">
            <h2 id="room-seats">座位</h2>
            <span aria-label="已入座和总座位数">{room.members.length} / {room.capacity}</span>
          </header>
          {reconnecting && <p role="status">连接中断，正在重连…</p>}
          <p className="room-status" role="status">{waiting ? '等候开局' : needsSetup ? '座位已锁定，等待房主初始化对局。' : '已开局，座位已锁定。'}</p>
          <ul className="seat-list">
            {room.members.map((member) => <li key={member.id}>
              <div className="seat-description">
                <span className="seat-number" aria-label={`${member.seat} 号座`}>{member.seat}</span>
                <div>
                  <strong>{member.name}{member.id === me?.id ? '（你）' : ''}</strong>
                  <p>{room.hostId === member.id ? '房主' : member.ready ? '已准备' : '未准备'}</p>
                </div>
              </div>
              {waiting && isHost && member.id !== me?.id && <div className="room-actions">
                <button className="soft-button" type="button" disabled={task.busy} onClick={() => run('transfer', { playerId: member.id })}>转让房主</button>
                <button className="text-button" type="button" disabled={task.busy} onClick={() => run('remove', { playerId: member.id })}>移出房间</button>
              </div>}
            </li>)}
          </ul>
          {waiting && me && <div className="room-controls">
            {isHost && !allReady && <p className="description">{room.members.length < room.game.minPlayers
              ? `至少需要 ${room.game.minPlayers} 人才能开局。` : '等待其他成员准备。'}</p>}
            <div className="room-actions">
              {isHost ? <button className="primary" type="button" disabled={task.busy || !allReady} onClick={() => run('start')}>开始游戏</button>
                : <button className="primary" type="button" disabled={task.busy} onClick={() => run('ready', { ready: !me.ready })}>{me.ready ? '取消准备' : '准备'}</button>}
              <button className="soft-button" type="button" disabled={task.busy} onClick={() => run('leave')}>离开房间</button>
            </div>
          </div>}
          {needsSetup && isHost && <button className="primary" type="button" disabled={task.busy} onClick={() => run('start')}>初始化对局</button>}
        </section>
        {room.match && room.viewerId === player?.id && <MatchPanel key={`${room.match.id}:${room.viewerId}`} room={room} match={room.match} update={update} />}
        {waiting && isHost && <section className="panel form-panel room-settings" aria-labelledby="room-settings">
          <h2 id="room-settings">房间设置</h2>
          <RoomSettings key={JSON.stringify([room.name, room.visibility, room.capacity])} game={room.game} room={room}
            busy={task.busy} onSave={(input) => run('settings', input)} />
          <div className="room-controls">
            <button className="soft-button" type="button" disabled={task.busy} onClick={() => run('invite')}>
              {invite ? '更新邀请链接' : '生成邀请链接'}
            </button>
            {invite && <InviteLink link={invite} />}
          </div>
        </section>}
      </div>}
    </>}
  </Page>;
}
