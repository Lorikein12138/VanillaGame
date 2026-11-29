import type { GameSummary } from '../shared/platform.ts';
import { riskGame } from '../shared/risk-300.ts';
import riskCover from './assets/risk-300/cover.webp';

export function gameCover(game: GameSummary) {
  return game.cover ?? (game.id === riskGame.id ? riskCover : undefined);
}
