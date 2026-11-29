import { useEffect, useState } from 'react';
import type { MyRoomsPage, PausedMatchesPage } from '../shared/platform.ts';
import { ApiError, api, errorText, useQuery } from './api.ts';
import { Feedback, Page, PauseDeadline } from './components.tsx';
import { roomUrl } from './routes.ts';

function MyRoomsPanel({ viewerId }: { viewerId: string }) {
  const [request, setRequest] = useState<{ cursor: string | null } | null>({ cursor: null });
  const [data, setData] = useState<MyRoomsPage>();
  const [error, setError] = useState('');
  const [sessionChanged, setSessionChanged] = useState(false);

  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    const path = request.cursor ? `/me/rooms?cursor=${encodeURIComponent(request.cursor)}` : '/me/rooms';
    function invalidateSession() {
      setData(undefined);
      setError('');
      setSessionChanged(true);
    }
    void api<MyRoomsPage>(path, 'GET', undefined, abort.signal).then((page) => {
      if (abort.signal.aborted) return;
      if (page.viewerId !== viewerId) {
        invalidateSession();
        return;
      }
      setData((current) => ({ ...page, rooms: [...(current?.rooms ?? []), ...page.rooms] }));
    }).catch((failure: unknown) => {
      if (abort.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) invalidateSession();
      else setError(errorText(failure));
    }).finally(() => {
      if (!abort.signal.aborted) setRequest(null);
    });
    return () => abort.abort();
  }, [request, viewerId]);

  function loadMore() {
    if (request) return;
    setError('');
    setRequest({ cursor: data?.nextCursor ?? null });
  }

  return <section aria-labelledby="my-rooms-heading">
    <h2 id="my-rooms-heading">我的房间</h2>
    <div className="matches-list">
      <Feedback error={error} />
      {!data && request && !sessionChanged && <p role="status">正在读取我的房间…</p>}
      {sessionChanged && <>
        <Feedback error="当前会话已变化或失效，请重新进入我的对局。" />
        <a className="soft-button" href="/">返回主页</a>
      </>}
      {data?.rooms.length === 0 && <p className="list-empty">当前没有可返回的房间或进行中的对局。</p>}
      {!!data?.rooms.length && <ul className="game-list my-rooms">
        {data.rooms.map((room) => <li key={room.roomId}>
          <div className="match-row-name">
            <strong>{room.roomName}</strong>
            <p className="description">{room.gameName} · 版本 {room.gameVersion} · {room.status === 'waiting' ? '等候开局' : '对局进行中'}</p>
          </div>
          {room.availability === 'available' ? <a className="soft-button" href={roomUrl(room.gameId, room.roomNumber, room.status === 'active')}>
            {room.status === 'waiting' ? '打开房间' : '返回对局'}
          </a> : <p>{room.availability === 'disabled' ? '此游戏已停用' : '原游戏版本暂不可用'}</p>}
        </li>)}
      </ul>}
      {(error || data?.nextCursor) && <button type="button" className="soft-button" disabled={!!request} onClick={loadMore}>
        {request ? '正在加载…' : error ? '重试' : '加载更多'}
      </button>}
    </div>
  </section>;
}

export function MyMatchesPage({ player }: { player: { id: string } }) {
  return <Page title="我的对局" workbench>
    <div className="my-matches-layout">
      <MyRoomsPanel viewerId={player.id} />
      <PausedMatchesPanel viewerId={player.id} />
    </div>
  </Page>;
}

function PausedMatchesPanel({ viewerId }: { viewerId: string }) {
  const query = useQuery<PausedMatchesPage>('/me/paused-matches');
  const changed = query.data && query.data.viewerId !== viewerId;
  const data = changed ? undefined : query.data;
  const error = changed ? '当前会话已变化，请重新进入我的对局。' : query.error;
  return <section aria-labelledby="paused-matches-heading">
    <h2 id="paused-matches-heading">待续对局</h2>
    <div className="matches-list">
      <Feedback error={error} />
      {!data && !error && <p role="status">正在读取待续对局…</p>}
      {data?.matches.length === 0 && <p className="list-empty">暂无待续对局。</p>}
      {data && data.matches.length > 0 && <ul className="game-list">
        {data.matches.map((entry) => <li key={entry.roomId}>
          <div className="match-row-name">
            <strong>{entry.roomName}</strong>
            <p className="description">{entry.gameName} · 版本 {entry.gameVersion} · {entry.phase === 'paused' ? '已暂停' : '正在召回原玩家'}</p>
          </div>
          <div className="match-row-action">
            <PauseDeadline deadline={entry.deadline} />
            {entry.available ? <a className="soft-button" href={roomUrl(entry.gameId, entry.roomNumber, true)}>打开对局</a>
              : <p>当前不可续局</p>}
          </div>
        </li>)}
      </ul>}
    </div>
  </section>;
}
