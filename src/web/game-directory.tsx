import { useState } from 'react';
import type { GameSummary } from '../shared/platform.ts';
import { useQuery } from './api.ts';
import { LoadingIndicator, Page } from './components.tsx';
import { gameCover } from './game-art.ts';
import { gameUrl } from './routes.ts';

function GameCover({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  return src && !failed
    ? <img className="game-card-cover" src={src} alt="" width="120" height="90" onError={() => setFailed(true)} />
    : <span className="game-card-mark" aria-hidden="true">游戏</span>;
}

export function GameDirectory() {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const available = games.data?.games.filter((game) => game.default) ?? [];
  return <Page className="directory-page" title="选一款桌游" documentTitle="主页" intro="加入公开房间，或约好友开局。" workbench>
    <section className="directory-listing" aria-label="游戏目录">
      {games.error && <div className="panel directory-state">
        <p role="alert">{games.error}</p>
        <button className="soft-button" type="button" onClick={games.reload}>重试</button>
      </div>}
      {!games.data && !games.error && <LoadingIndicator className="directory-state" message="正在加载游戏目录…" />}
      {games.data && available.length === 0 && <p className="panel directory-state">还没有开放的游戏。</p>}
      {available.length > 0 && <ul className="game-directory" id="game-directory">
        {available.map((game) => <li key={game.id}>
          <a className="game-card" href={gameUrl(game.id)} aria-labelledby={'game-name-' + game.id} aria-describedby={'game-detail-' + game.id}>
            <GameCover src={gameCover(game)} />
            <div className="game-card-copy">
              <div className="game-card-name">
                <strong id={'game-name-' + game.id}>{game.name}</strong>
                <span id={'game-detail-' + game.id} className="game-card-players">{game.minPlayers === game.maxPlayers ? game.minPlayers : `${game.minPlayers}–${game.maxPlayers}`} 人</span>
              </div>
              <span className="game-card-description">{game.id === 'risk-300' ? '抽牌或见好就收。撞到相同点数就失去本轮得分。' : '在大厅查找公开房间或邀请好友。'}</span>
              <span className="game-card-enter" aria-hidden="true">进入大厅 →</span>
            </div>
          </a>
        </li>)}
      </ul>}
    </section>
  </Page>;
}
