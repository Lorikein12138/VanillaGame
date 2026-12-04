export const riskGame = { id: 'risk-300', name: '再探一步', version: '2', default: true, minPlayers: 2, maxPlayers: 4 } as const;
export const legacyRiskGame = { ...riskGame, version: '1', default: false, maxPlayers: 8 } as const;
export const riskGameSlug = 'one-more-step';
export const riskSpecials = { bomb: '炸弹', freeze: '冰冻', settle: '结算', shield: '保护' } as const;
export type RiskSpecial = keyof typeof riskSpecials;
export type RiskCard = number | RiskSpecial;
export const riskGoal = 300;
export const riskDecisionSeconds = 30;

export interface RiskSeat {
  id: string;
  numbers: number[];
  shield: boolean;
  frozen: boolean;
  opened?: boolean;
  score: number;
  roundPoints: number;
  potential: number;
  bonus: number;
  status: 'active' | 'banked' | 'busted';
}

export interface RiskTable {
  round: number;
  opening: boolean;
  remaining: number;
  actorId: string;
  roundStarterId?: string;
  revealed?: number[];
  winnerId: string | null;
  pending: Exclude<RiskSpecial, 'shield'> | null;
  lastCard: RiskCard | null;
  lastDrawActorId?: string;
  event: string;
  seats: RiskSeat[];
}
