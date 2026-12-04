import { useEffect, useId, useRef, useState } from 'react';
import { limits } from '../shared/platform.ts';
import type { GameSummary, Player, PublicRoom, RoomView } from '../shared/platform.ts';
import { api, useQuery, useTask } from './api.ts';
import { Feedback, LoadingButton, LoadingIndicator, Page } from './components.tsx';
import { RulesDialog } from './game-rules.tsx';
import { InviteDialog, useJoinAction } from './invite-dialog.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { joinRoom } from './room-entry.ts';
import { RoomSettings } from './room-settings.tsx';
import { gameUrl, roomUrl } from './routes.ts';

type RoomCreation = { trigger: HTMLButtonElement; playerId: string; name: string };

function CreateRoomDialog({ game, creation, onClose }: { game: GameSummary; creation: RoomCreation; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<AbortController>(null);
  const title = useId();
  const task = useTask();
  useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    request.current = controller;
    element?.showModal();
    element?.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  return <dialog className="create-room-dialog" ref={dialog} aria-labelledby={title}
    onCancel={(event) => { if (task.busy) event.preventDefault(); }}
    onClose={() => {
      if (dialog.current?.open) return;
      onClose();
      if (creation.trigger.isConnected) creation.trigger.focus({ preventScroll: true });
    }}>
      <header>
        <h2 id={title}>创建房间</h2>
        <button className="soft-button" type="button" disabled={task.busy} onClick={() => dialog.current?.close()}>取消</button>
      </header>
      <Feedback error={task.error} />
      <RoomSettings game={game} defaultName={creation.name} busy={task.busy} onSave={(input) => void task.run(async () => {
        const continueHere = navigationForCurrentPage();
        const signal = request.current?.signal;
        const room = await api<RoomView>('/rooms', 'POST', { gameId: game.id, ...input }, signal);
        if (signal?.aborted || room.viewerId !== creation.playerId) return;
        dialog.current?.close();
        continueHere(roomUrl(room.game.id, room.number));
      })} />
    </dialog>;
}

function NoMatchDialog({ onCancel, onCreate }: { onCancel: () => void; onCreate: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  const description = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    cancel.current?.focus();
    return () => element?.close();
  }, []);

  function dismiss(next: () => void) {
    dialog.current?.close();
    next();
  }
  return <dialog className="no-match-dialog" ref={dialog} aria-labelledby={title} aria-describedby={description}
    onCancel={(event) => { event.preventDefault(); dismiss(onCancel); }}>
    <header><h2 id={title}>没有可加入的房间</h2></header>
    <p id={description}>当前没有可加入的公开房间。可以创建房间邀请朋友。</p>
    <footer>
      <button ref={cancel} className="soft-button" type="button" onClick={() => dismiss(onCancel)}>取消</button>
      <button className="primary" type="button" onClick={() => dismiss(onCreate)}>创建房间</button>
    </footer>
  </dialog>;
}

function Lobby({ game, player, onPlayer, legacyInvite }: {
  game: GameSummary; player: Player | null; onPlayer: (player: Player | null) => void; legacyInvite?: boolean;
}) {
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const entry = useJoinAction(player, onPlayer, publicRooms.reload);
  const [creation, setCreation] = useState<RoomCreation>();
  const lastSuffix = useRef(-1);
  const matchTrigger = useRef<HTMLButtonElement | null>(null);
  const rooms = publicRooms.data?.rooms.filter((room) => room.game.id === game.id);
  const joining = !!entry.busy;
  const matchError = entry.error('match');
  const noMatch = matchError?.code === 'NO_MATCH';
  const createFirst = rooms?.length === 0;
  useEffect(() => {
    setCreation((current) => current?.playerId === player?.id ? current : undefined);
  }, [player?.id]);

  function openCreation(trigger: HTMLButtonElement) {
    if (!player) return;
    const suffixCount = 36 ** 4;
    const previous = lastSuffix.current;
    const candidate = Math.floor(Math.random() * (suffixCount - Number(previous >= 0)));
    lastSuffix.current = previous >= 0 && candidate >= previous ? candidate + 1 : candidate;
    const suffix = lastSuffix.current.toString(36).toUpperCase().padStart(4, '0');
    const prefix = [...game.name].slice(0, limits.roomName - 6).join('').trimEnd();
    setCreation({ trigger, playerId: player.id, name: `${prefix} #${suffix}` });
  }

  function joinPublicRoom(id: string) {
    void entry.run('room', (playerId, signal) => joinRoom(`/rooms/${id}/join`, {}, playerId, signal));
  }

  const createAction = <div key="create" className={createFirst ? 'lobby-primary-action' : 'lobby-secondary-action'}>
    <button className={createFirst ? 'primary' : 'soft-button'} type="button" disabled={joining} aria-haspopup="dialog"
      onClick={({ currentTarget }) => openCreation(currentTarget)}>创建房间</button>
  </div>;
  const matchAction = <div key="match" className={createFirst ? 'lobby-secondary-action' : 'lobby-primary-action'}>
    <LoadingButton className={createFirst ? 'soft-button' : 'primary'} type="button" disabled={joining}
      aria-haspopup="dialog" pending={entry.busy === 'match'} progress="正在匹配公开房间…" onClick={({ currentTarget }) => {
        matchTrigger.current = currentTarget;
        void entry.run('match', (playerId, signal) => joinRoom('/match', { gameId: game.id }, playerId, signal));
      }}>快速匹配</LoadingButton>
  </div>;

  return <Page className="lobby-page" title={`${game.name} 游戏大厅`} documentTitle={`${game.name} - 游戏大厅`} intro="从公开房间加入，或创建房间邀请朋友。" backHref="/" backLabel="游戏目录">
    <div className="lobby">
    <section className="lobby-access" aria-label="进入游戏">
      <div className="lobby-tools">
        <div className="lobby-actions" role="group" aria-label="大厅操作">
          {player && (createFirst ? [createAction, matchAction] : [matchAction, createAction])}
          <div className="lobby-secondary-action">
            <InviteDialog gameId={game.id} player={player} entry={entry} compatibilityHref={legacyInvite ? gameUrl(game.id) : undefined} />
          </div>
        </div>
        <div className="lobby-meta">
          <p>支持 {game.minPlayers}–{game.maxPlayers} 人</p>
          <RulesDialog game={game} disabled={joining} buttonClassName="text-button" />
        </div>
      </div>
    </section>
    <section className="lobby-public" aria-labelledby="rooms-heading">
      <header className="lobby-room-heading">
        <div className="section-heading">
          <h2 id="rooms-heading">公开房间</h2>
          {rooms && <span className="description">{rooms.length} 间可加入</span>}
        </div>
        <LoadingButton className="soft-button" type="button" disabled={publicRooms.loading} pending={publicRooms.loading && !!rooms}
          progress="正在刷新公开房间…" onClick={publicRooms.reload}>刷新</LoadingButton>
      </header>
      {!entry.login && <Feedback error={(noMatch ? undefined : matchError) || entry.error('room') || publicRooms.error} />}
      {entry.busy === 'room' && <LoadingIndicator className="lobby-list-state" message="正在加入房间…" />}
      {!joining && (entry.showLogin('match') || entry.showLogin('room'))}
      {publicRooms.loading && !rooms && <LoadingIndicator className="lobby-list-state" message="正在读取公开房间…" />}
      {!publicRooms.loading && rooms?.length === 0 && <p className="lobby-list-state">当前没有等待加入的公开房间。</p>}
      {!!rooms?.length && <ul className="game-list lobby-rooms">
        {rooms.map((room) => <li key={room.id}>
          <div className="lobby-room-info">
            <button className="text-button lobby-room-name" type="button" disabled={!player || joining} onClick={() => joinPublicRoom(room.id)}>
              <strong>{room.name}</strong>
            </button>
            <span>{room.occupied} / {room.capacity} 人</span>
          </div>
          <button className="soft-button" type="button" disabled={!player || joining} onClick={() => joinPublicRoom(room.id)}>加入</button>
        </li>)}
      </ul>}
    </section>
    {entry.login}
    {noMatch && <NoMatchDialog onCancel={() => {
      entry.clear('match');
      matchTrigger.current?.focus({ preventScroll: true });
    }} onCreate={() => {
      entry.clear('match');
      if (matchTrigger.current?.isConnected) openCreation(matchTrigger.current);
    }} />}
    {creation && creation.playerId === player?.id && <CreateRoomDialog game={game} creation={creation} onClose={() => setCreation(undefined)} />}
    </div>
  </Page>;
}

export function GameLobby({ gameId, ...props }: Omit<Parameters<typeof Lobby>[0], 'game'> & { gameId: string }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const game = games.data?.games.find((entry) => entry.id === gameId && entry.default);
  useEffect(() => {
    if (game) document.title = `${game.name} - 游戏大厅 · VanillaGame`;
  }, [game]);
  if (game) return <Lobby key={game.id} game={game} {...props} />;
  if (!games.data && !games.error) return <LoadingIndicator className="route-status" message="正在加载游戏…" />;
  return <Page title="游戏大厅"><section className="form-panel">
    <p className="inline-error" role="alert">{games.error || '此游戏目前未开放。'}</p>
  </section></Page>;
}
