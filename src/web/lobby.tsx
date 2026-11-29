import { useEffect } from 'react';
import type { GameSummary, Player, PublicRoom, RoomView } from '../shared/platform.ts';
import { api, useQuery, useTask } from './api.ts';
import { Feedback, Page } from './components.tsx';
import { gameCover } from './game-art.ts';
import { GameRules } from './game-rules.tsx';
import { navigationForCurrentPage } from './navigation.ts';
import { createRoomUrl, gameUrl, roomUrl } from './routes.ts';

export function Lobby({ game, player }: { game: GameSummary; player: Player | null }) {
  const publicRooms = useQuery<{ rooms: PublicRoom[] }>('/rooms');
  const joinTask = useTask();
  const matchTask = useTask();
  const rooms = publicRooms.data?.rooms.filter((room) => room.game.id === game.id);
  const cover = gameCover(game);
  async function joinRoom(path: string, input: object) {
    const continueHere = navigationForCurrentPage();
    const room = await api<RoomView>(path, 'POST', input);
    continueHere(roomUrl(room.game.id, room.number, room.status === 'started'));
  }
  return <div className="lobby">
    <div className="lobby-overview">
      <section className="lobby-game" aria-labelledby="lobby-heading">
        <header className="lobby-heading">
          <h1 id="lobby-heading">{game.name}大厅</h1>
          <div className="lobby-meta">
            <p>{game.minPlayers}–{game.maxPlayers} 人</p>
            {player && <p>欢迎回来，{player.displayName}。</p>}
          </div>
        </header>
        {cover && <img className="lobby-cover" src={cover} alt="" />}
      </section>
      <section className="lobby-rules" aria-labelledby="lobby-rules-heading">
        <h2 id="lobby-rules-heading">游戏规则</h2>
        <GameRules gameId={game.id} />
      </section>
    </div>
    <section className="room-section" aria-labelledby="rooms-heading">
      <header className="lobby-room-heading">
        <h2 id="rooms-heading">公开房间</h2>
        <div className="room-actions lobby-actions" role="group" aria-label="公开房间操作">
          <a className="soft-button" href={`${gameUrl(game.id)}/invite`}>使用邀请码</a>
          {player && <>
            <a className="soft-button" href={createRoomUrl(game.id)}>创建房间</a>
            <button className="primary" type="button" disabled={matchTask.busy} onClick={() => void matchTask.run(() => joinRoom('/match', { gameId: game.id }))}>快速匹配</button>
          </>}
        </div>
      </header>
      <Feedback error={matchTask.error || publicRooms.error || joinTask.error} />
      {!publicRooms.data && !publicRooms.error && <p role="status">正在读取公开房间…</p>}
      {rooms?.length === 0 && <p>当前没有等待加入的公开房间。</p>}
      {!!rooms?.length && <ul className="game-list lobby-rooms">
        {rooms.map((room) => <li key={room.id}>
          <a href={roomUrl(room.game.id, room.number)}><strong>{room.name}</strong></a><span>{room.occupied} / {room.capacity} 人</span>
          {player && <button className="soft-button" type="button" disabled={joinTask.busy} onClick={() => void joinTask.run(() => joinRoom(`/rooms/${room.id}/join`, {}))}>加入</button>}
        </li>)}
      </ul>}
    </section>
  </div>;
}

export function GameLobby({ gameId, ...props }: Omit<Parameters<typeof Lobby>[0], 'game'> & { gameId: string }) {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const game = games.data?.games.find((entry) => entry.id === gameId && entry.default);
  useEffect(() => {
    if (game) document.title = `${game.name}大厅 · VanillaGame`;
  }, [game]);
  if (game) return <Lobby game={game} {...props} />;
  if (!games.data && !games.error) return <p role="status">正在加载游戏…</p>;
  return <Page title="游戏大厅"><Feedback error={games.error || '此游戏目前未开放。'} /></Page>;
}
