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
  status: 'waiting' | 'started';
  revision: number;
  generation: number;
  members: RoomMember[];
}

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

export interface Result {
  matchId: string;
  gameId: string;
  gameName: string;
  finishedAt: string;
  outcome: 'win' | 'loss' | 'draw' | 'completed';
}

export interface Results {
  displayName: string;
  results: Result[];
}
