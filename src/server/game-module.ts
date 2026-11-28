import type { GameSummary, GameView, JsonValue, Result } from '../shared/platform.ts';

export interface GameSeat {
  readonly id: string;
  readonly seat: number;
}

export interface GameContext {
  readonly seats: readonly GameSeat[];
  readonly now: number;
  readonly random: () => number;
}

export interface GameOutcome {
  playerId: string;
  outcome: Result['outcome'];
}

type MoveResult<State> = { ok: true; state: State } | { ok: false };

export interface GameModule {
  readonly summary: GameSummary;
  setup(context: GameContext): JsonValue;
  move(state: JsonValue, move: JsonValue, actor: GameSeat, context: GameContext): MoveResult<JsonValue>;
  view(state: JsonValue, actor: GameSeat, seats: readonly GameSeat[]): GameView;
  result(state: JsonValue, seats: readonly GameSeat[]): readonly GameOutcome[] | null;
}

interface GameRules<State, Move> {
  parseState(state: JsonValue): State;
  parseMove(move: JsonValue): Move | undefined;
  setup(context: GameContext): State;
  applyMove(state: State, move: Move, actor: GameSeat, context: GameContext): MoveResult<State>;
  viewerState(state: State, actor: GameSeat, seats: readonly GameSeat[]): GameView;
  getResult(state: State, seats: readonly GameSeat[]): readonly GameOutcome[] | null;
}

export function defineGame<State extends JsonValue, Move>(summary: GameSummary, rules: GameRules<State, Move>): GameModule {
  return {
    summary,
    setup: (context) => rules.setup(context),
    move(state, move, actor, context) {
      const parsed = rules.parseMove(move);
      return parsed === undefined ? { ok: false } : rules.applyMove(rules.parseState(state), parsed, actor, context);
    },
    view: (state, actor, seats) => rules.viewerState(rules.parseState(state), actor, seats),
    result: (state, seats) => rules.getResult(rules.parseState(state), seats),
  };
}
