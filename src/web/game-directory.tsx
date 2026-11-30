import type { GameSummary } from '../shared/platform.ts';
import { useQuery } from './api.ts';
import { Feedback, LoadingIndicator, Page } from './components.tsx';
import { gameCover } from './game-art.ts';
import { gameUrl } from './routes.ts';
import { NavIcon } from './nav-icon.tsx';

export function GameDirectory() {
  const games = useQuery<{ games: GameSummary[] }>('/games');
  const available = games.data?.games.filter((game) => game.default) ?? [];
  return <Page title="主页" workbench>
    <Feedback error={games.error} />
    {!games.data && !games.error && <LoadingIndicator message="正在加载游戏目录…" />}
    {games.data && available.length === 0 && <p>还没有开放的游戏。</p>}
    {available.length > 0 && <ul className="game-directory">
      {available.map((game) => {
        const cover = gameCover(game);
        return <li key={game.id}>
          <a className="game-card" href={gameUrl(game.id)} aria-labelledby={'game-name-' + game.id} aria-describedby={'game-size-' + game.id}>
            {cover ? <img src={cover} alt="" /> : <span className="game-card-cover"><NavIcon name="games" /></span>}
            <div className="game-card-copy">
              <strong id={'game-name-' + game.id}>{game.name}</strong>
              <span id={'game-size-' + game.id}>{game.minPlayers === game.maxPlayers ? game.minPlayers : `${game.minPlayers}–${game.maxPlayers}`} 人</span>
            </div>
          </a>
        </li>;
      })}
    </ul>}
  </Page>;
}
