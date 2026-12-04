import { useEffect, useState } from 'react';
import type { MyRoomsPage } from '../shared/platform.ts';
import { ApiError, api, errorText } from './api.ts';
import { Feedback, LoadingButton, LoadingIndicator, Page } from './components.tsx';
import { roomUrl } from './routes.ts';

function MyRoomsPanel({ viewerId }: { viewerId: string }) {
  const [request, setRequest] = useState<{ cursor: string | null; action?: '重试' | '加载更多' } | null>({ cursor: null });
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
    setRequest({ cursor: data?.nextCursor ?? null, action: error ? '重试' : '加载更多' });
  }

  return <section aria-labelledby="my-rooms-heading">
    <h2 id="my-rooms-heading">我的房间</h2>
    <div className="matches-list">
      <Feedback error={error} />
      {!data && request && !request.action && !sessionChanged && <LoadingIndicator message="正在读取我的房间…" />}
      {sessionChanged && <>
        <Feedback error="当前会话已变化或失效，请重新打开对局页面。" />
        <a className="soft-button" href="/">返回主页</a>
      </>}
      {data?.rooms.length === 0 && <p className="list-empty">当前没有可返回的房间或进行中的对局。</p>}
      {!!data?.rooms.length && <ul className="game-list my-rooms">
        {data.rooms.map((room) => <li key={room.roomId}>
          <div className="match-row-name">
            <strong>{room.roomName}</strong>
            <p className="match-row-meta"><span>{room.gameName}</span><span>版本 {room.gameVersion}</span><span>{room.status === 'waiting' ? '等候开局' : room.status === 'finished' ? '待查看结算' : '对局进行中'}</span></p>
          </div>
          {room.availability === 'available' ? <a className="soft-button" href={roomUrl(room.gameId, room.roomNumber, room.status !== 'waiting')}>
            {room.status === 'waiting' ? '打开房间' : room.status === 'finished' ? '查看结算' : '返回对局'}
          </a> : <p>{room.availability === 'disabled' ? '此游戏已停用' : '原游戏版本暂不可用'}</p>}
        </li>)}
      </ul>}
      {(error || data?.nextCursor || request?.action) && <LoadingButton type="button" className="soft-button"
        disabled={!!request} pending={!!request} progress="正在读取我的房间…" onClick={loadMore}>
        {request?.action ?? (error ? '重试' : '加载更多')}
      </LoadingButton>}
    </div>
  </section>;
}

export function MyMatchesPage({ player }: { player: { id: string } }) {
  return <Page className="records-page" title="对局" workbench>
    <div className="my-matches-layout">
      <MyRoomsPanel viewerId={player.id} />
    </div>
  </Page>;
}
