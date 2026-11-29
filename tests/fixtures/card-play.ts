import { z } from 'zod';
import { defineGame } from '../../src/server/game-module.ts';
import type { GameSummary, MatchAction } from '../../src/shared/platform.ts';

export const cardGame: GameSummary = {
  id: 'card-play-fixture', version: '1', default: true, name: '纸片试验台', minPlayers: 2, maxPlayers: 2,
};

const names = ['引光', '合页', '净线', '双点', '长描', '折痕', '短格', '封签', '空签'];
export const cardLabel = (seat: number, index: number) => `${seat === 1 ? '铜叶' : '砾纹'} · ${names[index]}`;
export const playCard = (seat: number, index: number) => ({ operation: 'play-card', card: `${seat}-${index}` });
export const tidyTable = { operation: 'tidy-table' };
const stateShape = z.strictObject({ played: z.array(z.string()), tidied: z.number().int().nonnegative() });
const moveShape = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('play-card'), card: z.string() }),
  z.strictObject({ operation: z.literal('tidy-table') }),
]);

export const cardPlayModule = defineGame(cardGame, {
  crossSession: { absence: 'wait-for-return' },
  parseState: (state) => stateShape.parse(state),
  parseMove: (move) => moveShape.safeParse(move).data,
  setup: () => ({ played: [], tidied: 0 }),
  applyMove(state, move, actor, { seats }) {
    if (seats[state.played.length % seats.length]?.id !== actor.id) return { ok: false };
    if (move.operation === 'tidy-table') return { ok: true, state: { ...state, tidied: state.tidied + 1 } };
    if (!names.slice(0, -2).some((_, index) => playCard(actor.seat, index).card === move.card) || state.played.includes(move.card)) {
      return { ok: false };
    }
    return { ok: true, state: { ...state, played: [...state.played, move.card] } };
  },
  viewerState(state, actor, seats) {
    const canPlay = seats[state.played.length % seats.length]?.id === actor.id;
    const cards = names.map((_, index) => {
      const move = playCard(actor.seat, index);
      return { id: move.card, label: cardLabel(actor.seat, index), move, index };
    }).filter(({ id }) => !state.played.includes(id));
    const actions: MatchAction[] = canPlay ? cards.filter(({ index }) => index < names.length - 2)
      .map(({ id, label, move }) => ({ id, label: `出牌 ${label}`, move })) : [];
    if (canPlay) actions.push({ id: 'tidy', label: '整理牌桌', move: tidyTable });
    return {
      summary: `已出牌 ${state.played.length} 张 · 整理 ${state.tidied} 次 · ${canPlay ? '轮到你' : '等待其他玩家'}`,
      actions,
      cardPlay: { hand: cards.map(({ id, label, index }) => ({
        id, label, actionId: canPlay && index !== names.length - 2 ? id : undefined,
      })) },
    };
  },
  getResult: (state, seats) => state.played.length === 4 ? seats.map(({ id }, index) => ({
    playerId: id, outcome: index === 1 ? 'win' : 'loss',
  })) : null,
});
