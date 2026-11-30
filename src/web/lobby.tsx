import { useEffect, useId, useRef, useState } from 'react';
import { limits } from '../shared/platform.ts';
import type { GameSummary, Player, PublicRoom, RoomView } from '../shared/platform.ts';
import { api, useQuery, useTask } from './api.ts';
import { Feedback, LoadingButton, LoadingIndicator, Page } from './components.tsx';
import { gameCover } from './game-art.ts';
import { RulesDialog } from './game-rules.tsx';
import { InviteDialog, useJoinAction } from './invite-dialog.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { joinRoom } from './room-entry.ts';
import { RoomSettings } from './room-settings.tsx';
import { gameUrl, roomUrl } from './routes.ts';

function CreateRoomDialog({ game, disabled }: { game: GameSummary; disabled: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const lastSuffix = useRef(-1);
  const [roomName, setRoomName] = useState('');
  const title = useId();
  const task = useTask();
  useEffect(() => { if (roomName) dialog.current?.showModal(); }, [roomName]);

  return <>
    <button className="soft-button" type="button" aria-haspopup="dialog" disabled={disabled} onClick={() => {
      task.clear();
      const suffixCount = 36 ** 4;
      const previous = lastSuffix.current;
      const candidate = Math.floor(Math.random() * (suffixCount - Number(previous >= 0)));
      lastSuffix.current = previous >= 0 && candidate >= previous ? candidate + 1 : candidate;
      const suffix = lastSuffix.current.toString(36).toUpperCase().padStart(4, '0');
      const prefix = [...game.name].slice(0, limits.roomName - 6).join('').trimEnd();
      setRoomName(`${prefix} #${suffix}`);
    }}>创建房间</button>
    <dialog className="create-room-dialog" ref={dialog} aria-labelledby={title}
      onCancel={(event) => { if (task.busy) event.preventDefault(); }}>
      <header>
        <h2 id={title}>创建房间</h2>
        <button className="soft-button" type="button" disabled={task.busy} onClick={() => dialog.current?.close()}>取消</button>
      </header>
      <Feedback error={task.error} />
      <RoomSettings key={roomName} game={game} defaultName={roomName} busy={task.busy} onSave={(input) => void task.run(async () => {
        const continueHere = navigationForCurrentPage();
        const room = await api<RoomView>('/rooms', 'POST', { gameId: game.id, ...input });
        dialog.current?.close();
        continueHere(roomUrl(room.game.id, room.number));
      })} />
    </dialog>
  </>;
}

function Lobby({ game, player, onPlayer, legacyInvite }: {
  game: GameSummary; player: Player | null; onPlayer: (player: Player | null) => void; legacyInvite?: boolean;
}) {
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const entry = useJoinAction(player, onPlayer, publicRooms.reload);
  const rooms = publicRooms.data?.rooms.filter((room) => room.game.id === game.id);
  const cover = gameCover(game);
  const joining = !!entry.busy;
  function joinPublicRoom(id: string) {
    void entry.run('room', (playerId, signal) => joinRoom(`/rooms/${id}/join`, {}, playerId, signal));
  }
  return <div className="lobby">
    <h1>{game.name} - 游戏大厅</h1>
    <section className="panel lobby-access" aria-label="进入游戏">
      {cover && <img className="lobby-cover lobby-hero" src={cover} alt="" />}
      <div className="lobby-tools">
        <div className="lobby-actions" role="group" aria-label="大厅操作">
          {player && <>
            <div className="lobby-action lobby-quick-match">
              <LoadingButton className="primary" type="button" disabled={joining} pending={entry.busy === 'match'} progress="正在匹配公开房间…"
                onClick={() => void entry.run('match', (playerId, signal) => joinRoom('/match', { gameId: game.id }, playerId, signal))}>快速匹配</LoadingButton>
              <p>自动加入有空位的公开房间</p>
            </div>
            <div className="lobby-action">
              <CreateRoomDialog game={game} disabled={joining} />
              <p>自定房名、座位和可见范围</p>
            </div>
          </>}
          <div className="lobby-action">
            <InviteDialog gameId={game.id} player={player} entry={entry} compatibilityHref={legacyInvite ? gameUrl(game.id) : undefined} />
            <p>凭好友给出的邀请码加入</p>
          </div>
        </div>
        <div className="lobby-meta">
          <p>{game.minPlayers}–{game.maxPlayers} 人</p>
          <RulesDialog game={game} />
        </div>
      </div>
    </section>
    <section className="panel lobby-public" aria-labelledby="rooms-heading">
      <header className="lobby-room-heading">
        <div className="section-heading">
          <h2 id="rooms-heading">公开房间</h2>
          {rooms && <span className="description">{rooms.length} 间可加入</span>}
        </div>
        <LoadingButton className="soft-button" type="button" disabled={publicRooms.loading} pending={publicRooms.loading && !!rooms}
          progress="正在刷新公开房间…" onClick={publicRooms.reload}>刷新</LoadingButton>
      </header>
      {!entry.login && <Feedback error={entry.error('match') || entry.error('room') || publicRooms.error} />}
      {entry.busy === 'room' && <LoadingIndicator className="lobby-list-state" message="正在加入房间…" />}
      {!joining && (entry.showLogin('match') || entry.showLogin('room'))}
      {publicRooms.loading && !rooms && <LoadingIndicator className="lobby-list-state" message="正在读取公开房间…" />}
      {!publicRooms.loading && rooms?.length === 0 && <p className="lobby-list-state">当前没有等待加入的公开房间。</p>}
      {!!rooms?.length && <ul className="game-list lobby-rooms">
        {rooms.map((room) => <li key={room.id}>
          <button className="text-button lobby-room-name" type="button" disabled={!player || joining} onClick={() => joinPublicRoom(room.id)}>
            <strong>{room.name}</strong>
          </button><span>{room.occupied} / {room.capacity} 人</span>
          <button className="soft-button" type="button" disabled={!player || joining} onClick={() => joinPublicRoom(room.id)}>加入</button>
        </li>)}
      </ul>}
    </section>
    {entry.login}
  </div>;
}

export function GameLobby({ gameId, ...props }: Omit<Parameters<typeof Lobby>[0], 'game'> & { gameId: string }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const game = games.data?.games.find((entry) => entry.id === gameId && entry.default);
  useEffect(() => {
    if (game) document.title = `${game.name} - 游戏大厅 · VanillaGame`;
  }, [game]);
  if (game) return <Lobby game={game} {...props} />;
  if (!games.data && !games.error) return <LoadingIndicator className="route-status" message="正在加载游戏…" />;
  return <Page title="游戏大厅"><Feedback error={games.error || '此游戏目前未开放。'} /></Page>;
}
