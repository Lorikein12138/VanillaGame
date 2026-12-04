export const limits = {
  name: 32,
  roomName: 16,
  passwordMin: 12,
  passwordMax: 128,
  guestSessionHours: 720,
  accountSessionDays: 90,
};

export function validRoomName(value: string) {
  const name = value.trim();
  return name.length > 0 && name.isWellFormed() && !/\p{Cc}/u.test(name) && [...name].length <= limits.roomName;
}

export interface Player {
  id: string;
  kind: 'guest' | 'account';
  displayName: string;
  email: string | null;
  resultsPublic: boolean;
}

export interface Session {
  player: Player | null;
}

export interface AdminAccount {
  id: string;
  email: string;
}

export interface AdminSession {
  admin: AdminAccount | null;
}

export interface GameSummary {
  id: string;
  version: string;
  default: boolean;
  name: string;
  minPlayers: number;
  maxPlayers: number;
  cover?: string;
}

export interface ManagedGame extends GameSummary {
  enabled: boolean;
}

interface GameOptionLabel {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
}

export type GameOptionDefinition = GameOptionLabel & (
  | { readonly type: 'boolean'; readonly default: boolean }
  | { readonly type: 'enum'; readonly default: string; readonly choices: readonly { readonly value: string; readonly label: string }[] }
  | { readonly type: 'integer'; readonly default: number; readonly min: number; readonly max: number }
);

export type GameOptionValues = Readonly<Record<string, boolean | string | number>>;

export interface GameOptions {
  readonly definitions: readonly GameOptionDefinition[];
  readonly values: GameOptionValues;
}

export type RoomVisibility = 'public' | 'private';

export interface PublicRoom {
  id: string;
  number: string;
  name: string;
  game: GameSummary;
  capacity: number;
  occupied: number;
}

export type RoomDirectoryEntry = { kind: 'member'; roomId: string } | { kind: 'public'; room: PublicRoom };

export interface MyRoom {
  roomId: string;
  roomNumber: string;
  roomName: string;
  gameId: string;
  gameName: string;
  gameVersion: string;
  status: 'waiting' | 'active' | 'finished';
  availability: 'available' | 'disabled' | 'version-unavailable';
}

export interface MyRoomsPage {
  viewerId: string;
  rooms: MyRoom[];
  nextCursor: string | null;
}

export interface RoomMember {
  id: string;
  name: string;
  seat: number;
  ready: boolean;
  isBot?: boolean;
  online?: boolean;
  aiControlled?: boolean;
  pendingReturn?: boolean;
}

export interface MatchBinding {
  matchId: string;
  presenceGeneration: number;
}

export interface RoomView {
  id: string;
  number: string;
  name: string;
  game: GameSummary;
  capacity: number;
  visibility: RoomVisibility;
  hostId: string;
  viewerId: string;
  status: 'waiting' | 'started';
  revision: number;
  rulesRevision: number;
  gameOptions?: GameOptions;
  supportsBots?: boolean;
  generation: number;
  viewerPresenceGeneration: number;
  waitingMatchId?: string;
  members: RoomMember[];
  match?: MatchView;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface MatchAction {
  id: string;
  label: string;
  move: JsonValue;
}

export interface HandCard {
  id: string;
  label: string;
  actionId?: string;
  targetActions?: readonly { targetId: string; actionId: string }[];
}

export interface GameNotice {
  id: number;
  kind: string;
  value?: JsonValue;
  actorId?: string;
  targetId?: string;
}

export interface GameView {
  summary: string;
  actions: MatchAction[];
  details?: JsonValue;
  cardPlay?: { hand: readonly HandCard[] };
  notices?: readonly GameNotice[];
}

export interface MatchDecision {
  actorId: string;
  deadline: string;
  remainingMs?: number;
}

export interface MatchParticipant {
  id: string;
  name?: string;
  seat?: number;
  isBot?: boolean;
  outcome?: Result['outcome'];
}

export interface MatchEnding {
  startedAt: string;
  endedAt: string;
  participants: MatchParticipant[];
}

export type MatchView = { id: string; status: 'active'; view: GameView; decision?: MatchDecision } | {
  id: string;
  status: 'finished';
  view: GameView;
  ending: MatchEnding;
  result: Result;
  recordLocally: boolean;
  returnToLobby?: boolean;
} | { id: string; status: 'cancelled'; view: GameView; ending: MatchEnding };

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

export interface OwnResults extends Results {
  viewerId: string;
}
