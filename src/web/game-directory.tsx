import tabletop from './assets/tabletop/tabletop.webp';
import tabletopSmall from './assets/tabletop/tabletop-small.webp';
import type { GameSummary } from '../shared/platform.ts';
import { useQuery } from './api.ts';
import { Feedback, LoadingIndicator, Page } from './components.tsx';
import { gameCover } from './game-art.ts';
import { gameUrl } from './routes.ts';

export function GameDirectory() {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const available = games.data?.games.filter((game) => game.default) ?? [];
  return <Page title="选一款桌游" documentTitle="主页" intro="选好游戏，再找一张公开桌，或约好友开局。" workbench>
    <div className="directory-entry">
      {available.length === 1 && <a className="primary directory-primary" href={gameUrl(available[0].id)}>进入《{available[0].name}》大厅</a>}
      {available.length > 1 && <a className="primary directory-primary" href="#directory-heading" onClick={(event) => {
        event.preventDefault();
        const heading = document.getElementById('directory-heading');
        heading?.focus({ preventScroll: true });
        heading?.scrollIntoView();
      }}>浏览游戏目录</a>}
      {games.error && <div className="directory-status"><Feedback error={games.error} />
        <button className="soft-button" type="button" onClick={games.reload}>重试</button>
      </div>}
      {!games.data && !games.error && <LoadingIndicator className="directory-status" message="正在加载游戏目录…" />}
      {games.data && available.length === 0 && <p className="directory-status">还没有开放的游戏。</p>}
    </div>
    <picture className="directory-picture">
      <source media="(max-width: 767px)" srcSet={tabletopSmall} width="768" height="480" />
      <img src={tabletop} alt="" width="1440" height="480" fetchPriority="high" />
    </picture>
    <section className="directory-listing" aria-labelledby="directory-heading">
      <h2 id="directory-heading" tabIndex={-1}>游戏目录</h2>
      {available.length > 0 && <ul className="game-directory" id="game-directory">
      {available.map((game) => {
        const cover = gameCover(game);
        return <li key={game.id}>
          <a className="game-card" href={gameUrl(game.id)} aria-labelledby={'game-name-' + game.id} aria-describedby={'game-detail-' + game.id}>
            {cover ? <img className="game-card-cover" src={cover} alt="" width="144" height="108" />
              : <span className="game-card-mark" aria-hidden="true">游戏</span>}
            <div className="game-card-copy">
              <strong id={'game-name-' + game.id}>{game.name}</strong>
              <span className="game-card-description">{game.id === 'risk-300' ? '抽牌或见好就收；撞到相同点数就失去本轮得分。' : '选择此游戏，进入大厅查看公开房间。'}</span>
              <span id={'game-detail-' + game.id} className="game-card-players">{game.minPlayers === game.maxPlayers ? game.minPlayers : `${game.minPlayers}–${game.maxPlayers}`} 人</span>
            </div>
            <span className="game-card-enter" aria-hidden="true">进入大厅</span>
          </a>
        </li>;
      })}
      </ul>}
    </section>
  </Page>;
}
