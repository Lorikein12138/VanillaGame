import { resultOutcomes } from '../shared/platform.ts';
import type { Result } from '../shared/platform.ts';
import { riskGame } from '../shared/risk-300.ts';

export const outcomeLabels: Record<Result['outcome'], string> = {
  win: '胜利', loss: '落败', draw: '平局', completed: '已完成',
};
export const resultDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

const localResultLimit = 100;
const key = (playerId: string) => `vanillagame:results:${playerId}`;

function isResult(value: unknown): value is Result {
  return typeof value === 'object' && value !== null
    && 'matchId' in value && typeof value.matchId === 'string'
    && 'gameId' in value && typeof value.gameId === 'string'
    && 'gameName' in value && typeof value.gameName === 'string'
    && 'finishedAt' in value && typeof value.finishedAt === 'string' && Number.isFinite(Date.parse(value.finishedAt))
    && 'outcome' in value && resultOutcomes.some((outcome) => outcome === value.outcome);
}

export function localResults(playerId: string): Result[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key(playerId)) ?? 'null');
    return Array.isArray(stored) ? stored.slice(0, localResultLimit).filter(isResult).map((result) => result.gameId === riskGame.id
      ? { ...result, gameName: riskGame.name } : result) : [];
  } catch {
    return [];
  }
}

export function mergeResults(primary: readonly Result[], secondary: readonly Result[]) {
  const results = new Map([...secondary, ...primary].map((result) => [result.matchId, result]));
  return [...results.values()].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt) || a.matchId.localeCompare(b.matchId));
}

export function rememberResult(playerId: string, result: Result) {
  const stored = localResults(playerId);
  if (stored.some(({ matchId }) => matchId === result.matchId)) return;
  try {
    localStorage.setItem(key(playerId), JSON.stringify(mergeResults([result], stored).slice(0, localResultLimit)));
  } catch {
    // The authenticated result remains visible in the room if this browser cannot store it.
  }
}
