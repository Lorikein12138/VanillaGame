export const limits = {
  name: 32,
  passwordMin: 12,
  passwordMax: 128,
  guestSessionHours: 720,
  accountSessionDays: 90,
};

export interface Player {
  id: string;
  kind: 'guest' | 'account';
  role: 'player' | 'admin';
  displayName: string;
  email: string | null;
  resultsPublic: boolean;
}

export interface Session {
  player: Player | null;
}

export interface GameSummary {
  id: string;
  version: string;
  default: boolean;
  name: string;
  minPlayers: number;
  maxPlayers: number;
}

export interface ManagedGame extends GameSummary {
  enabled: boolean;
}

export type RoomVisibility = 'public' | 'private';

export interface PublicRoom {
  id: string;
  name: string;
  game: GameSummary;
  capacity: number;
  occupied: number;
}

export interface RoomMember {
  id: string;
  name: string;
  seat: number;
  ready: boolean;
}

export interface RoomView {
  id: string;
  name: string;
  game: GameSummary;
  capacity: number;
  visibility: RoomVisibility;
  hostId: string;
  viewerId: string;
  status: 'waiting' | 'started';
  revision: number;
  generation: number;
  members: RoomMember[];
  match?: MatchView;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface MatchAction {
  id: string;
  label: string;
  move: JsonValue;
}

export interface GameView {
  summary: string;
  actions: MatchAction[];
  details?: JsonValue;
}

export type MatchView = { id: string; status: 'active'; view: GameView } | {
  id: string;
  status: 'finished';
  view: GameView;
  result: Result;
  recordLocally: boolean;
};

export interface SmtpSettings {
  enabled: boolean;
  host: string;
  port: number;
  tls: 'starttls' | 'implicit';
  username: string;
  sender: string;
}

export interface PlatformSettings {
  guestCanCreate: boolean;
  guestCanJoin: boolean;
  guestSessionHours: number;
  accountSessionDays: number;
  smtp: SmtpSettings & { passwordConfigured: boolean };
}

export const resultOutcomes = ['win', 'loss', 'draw', 'completed'] as const;

export interface Result {
  matchId: string;
  gameId: string;
  gameName: string;
  finishedAt: string;
  outcome: typeof resultOutcomes[number];
}

export interface Results {
  displayName: string;
  results: Result[];
}
