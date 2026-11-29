import { paperPathsModule } from '../../src/server/paper-paths.ts';

export type PaperState = {
  lanes: { left: string; right: string };
  blocked: 'left' | 'right' | null;
  bonusLane?: 'left' | 'right' | null;
  hands: string[][];
  draw: string[];
  recycle: string[];
  turn: number;
  passes: number;
  finish: { seats: number[] } | null;
};

export const paperSeats = [{ id: 'one', seat: 1 }, { id: 'two', seat: 2 }];
export const paperContext = { seats: paperSeats, now: 0, random: () => .999, options: {} };

export function deckIds(state: PaperState) {
  return [...Object.values(state.lanes), ...state.hands.flat(), ...state.draw, ...state.recycle];
}

const fullDeck = deckIds(paperPathsModule.setup(paperContext) as PaperState);

export function paperPosition({
  hands = [['clay-1-1', 'moss-4-1', 'wheat-6-1', 'clay-block', 'indigo-2-1'], ['moss-1-1', 'clay-2-1', 'moss-block']],
  lanes = { left: 'clay-1-2', right: 'moss-1-2' },
  recycle = [],
  ...settings
}: Partial<PaperState> = {}): PaperState {
  const used = new Set([...Object.values(lanes), ...hands.flat(), ...recycle]);
  return {
    hands, lanes, recycle, draw: fullDeck.filter((id) => !used.has(id)),
    blocked: null, turn: 0, passes: 0, finish: null, ...settings,
  };
}
