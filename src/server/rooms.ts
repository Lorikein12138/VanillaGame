import { randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { GameOptionValues, GameSummary, MatchBinding, MyRoomsPage, Player, PublicRoom, RoomDirectoryEntry, RoomMember, RoomView, RoomVisibility } from '../shared/platform.ts';
import { riskGame } from '../shared/risk-300.ts';
import { transaction } from './database.ts';
import type { GameModule } from './game-module.ts';
import { parseGameOptions } from './game-options.ts';
import { gameDisabled, gameSummary } from './games.ts';
import type { GameCatalog } from './games.ts';
import { automatedMove, matchJoin, matchSnapshot, matchView, moveMatch, requireMatch, startMatch } from './matches.ts';
import type { MatchState, MoveCommand } from './matches.ts';
import { HttpError } from './schemas.ts';
import { digestToken } from './security.ts';
import { issueRoomInvite, randomRoomCode, roomInviteDigest } from './room-invites.ts';
import { automationReason, waitingRoomGrace } from './room-automation.ts';
import type { AutomationCandidate } from './room-automation.ts';

interface RoomRow {
  id: string;
  number: string;
  game_id: string;
  game_version: string;
  name: string;
  visibility: RoomVisibility;
  capacity: number;
  host_id: string | null;
  invitation_digest: string | null;
  status: 'waiting' | 'started' | 'closed';
  revision: number;
  rules_revision: number;
  game_options: GameOptionValues | null;
}

interface RoomState extends RoomRow {
  members: (RoomMember & { presenceGeneration: number; exitedMatch?: boolean; aiTakeoverMatchId?: string | null })[];
  match: MatchState | null;
}

type LockedRoom = RoomState & { waitingExpired: boolean };

type Invite = { code: string; gameId: string; number: string } | { code: string };
type Access = { kind: 'direct' } | { kind: 'member'; allowClosedFinish?: boolean } | { kind: 'invite'; digest: string; scoped: boolean };
type RoomAction =
  | { action: 'settings'; name: string; visibility: RoomVisibility; capacity: number }
  | { action: 'game-options'; expectedRulesRevision: number; options: unknown }
  | { action: 'transfer' | 'remove'; playerId: string }
  | { action: 'ready'; ready: boolean; expectedRulesRevision?: number }
  | { action: 'start'; expectedRulesRevision?: number; waitingMatchId?: string }
  | { action: 'leave'; waitingMatchId?: string }
  | { action: 'invite' }
  | { action: 'add-bot'; seat?: number }
  | MoveCommand;

const noRoom = () => new HttpError(404, 'ROOM_NOT_FOUND', '没有可访问的房间。');
const invalidInvite = () => new HttpError(404, 'INVALID_INVITE', '此邀请无效或已失效。');
const noMatch = () => new HttpError(404, 'NO_MATCH', '当前没有可加入的公开房间。');
const roomFull = () => new HttpError(409, 'ROOM_FULL', '房间已满。');
const versionUnavailable = () => new HttpError(409, 'GAME_VERSION_UNAVAILABLE', '此房间所使用的游戏版本暂不可用。');
const matchChanged = () => new HttpError(409, 'MATCH_CHANGED', '这一局已结束。请返回房间查看当前状态。');
const seatExited = () => new HttpError(409, 'MATCH_SEAT_EXITED', '此标签页所属的连接已退出。请从房间重新进入游戏。');
const requireWaiting = (room: RoomRow) => {
  if (room.status !== 'waiting') throw new HttpError(409, 'ROOM_LOCKED', '对局已开始，座位已经锁定。');
};
const requireCurrentRules = (room: RoomRow, expected: number | undefined) => {
  if (expected !== room.rules_revision) throw new HttpError(409, 'STALE_RULES', '房间规则已更新，请查看当前设置后再操作。');
};

const memberList = `COALESCE((
  SELECT jsonb_agg(jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'seat', m.seat, 'ready', m.ready,
    'pendingReturn', m.pending_return, 'presenceGeneration', m.presence_generation, 'exitedMatch', m.exited_match,
    'aiTakeoverMatchId', m.ai_takeover_match_id,
    'isBot', p.bot_room_id IS NOT NULL, 'online', EXISTS (
      SELECT 1 FROM room_presence presence
      WHERE presence.room_id = r.id AND presence.principal_id = p.id AND presence.expires_at > statement_timestamp()
    )
  ) ORDER BY m.seat)
  FROM room_members m JOIN principals p ON p.id = m.principal_id WHERE m.room_id = r.id
), '[]'::jsonb) AS members`;

function roomView(room: RoomState, game: GameModule, generation: number, actorId: string, catalog: GameCatalog,
  binding?: MatchBinding, streaming = false,
): RoomView {
  const match = room.match;
  const viewer = room.members.find(({ id }) => id === actorId);
  const hostId = room.host_id ?? match?.hostId;
  if (!hostId || !viewer) throw noRoom();
  if (match?.closeAfterFinish && !match.finish && !match.cancelledAt && actorId === match.hostId) {
    throw new HttpError(409, 'MATCH_HOST_EXITED', '你已退出本局。其他玩家仍在继续游戏。');
  }
  if (binding) {
    if (!match || match.id !== binding.matchId || (match.finish && !match.finish.seats[actorId])) throw matchChanged();
    if (!match.finish && !match.cancelledAt && binding.presenceGeneration !== viewer.presenceGeneration) throw seatExited();
  } else if (streaming && viewer.exitedMatch && match && !match.finish && !match.cancelledAt) {
    // A reconnecting wait-room stream must not obtain the replacement match binding.
    throw seatExited();
  }
  const status = room.status === 'waiting' && !viewer.pendingReturn && !binding ? 'waiting' : 'started';
  const { definitions, values } = catalog.optionsFor(game);
  const activeAutomation = game.automation && room.status === 'started' && match && !match.finish && !match.cancelledAt;
  return {
    id: room.id, number: room.number, name: room.name, game: gameSummary(game), visibility: room.visibility, capacity: room.capacity,
    hostId, viewerId: actorId, status, revision: room.revision, generation, viewerPresenceGeneration: viewer.presenceGeneration,
    waitingMatchId: room.status === 'waiting' ? match?.id : undefined,
    rulesRevision: room.rules_revision,
    gameOptions: definitions.length ? { definitions, values: room.game_options ?? values } : undefined,
    supportsBots: game.automation ? true : undefined,
    members: room.members.map(({ id, name, seat, ready, isBot, online, pendingReturn, exitedMatch, aiTakeoverMatchId }) => ({
      id, name, seat, ready, isBot: isBot || undefined,
      online: game.automation && !isBot ? Boolean(online) : undefined,
      aiControlled: !!(activeAutomation && !isBot && !online && (exitedMatch || aiTakeoverMatchId === match.id)) || undefined,
      pendingReturn: pendingReturn || undefined,
    })),
    match: match && status === 'started' ? matchView(match, game, actorId, room.members, room.status === 'started') : undefined,
  };
}

function lockedSeats(room: RoomState) {
  return room.members.map(({ id, seat }) => ({ id, seat }));
}

function capacityWithin(game: GameSummary, capacity: number, occupied = 1) {
  if (capacity < Math.max(game.minPlayers, occupied) || capacity > game.maxPlayers) {
    throw new HttpError(400, 'INVALID_CAPACITY', '座位数需要符合游戏人数范围，并能容纳当前成员。');
  }
}

function discoverableCapacity(room: Pick<RoomRow, 'game_id' | 'capacity'>) {
  return room.game_id !== riskGame.id || room.capacity <= riskGame.maxPlayers;
}

async function guestPermissions(client: PoolClient, actor: Player) {
  if (actor.kind !== 'guest') return { create: true, join: true };
  const { rows: [settings] } = await client.query<{ guest_can_create: boolean; guest_can_join: boolean }>(
    'SELECT guest_can_create, guest_can_join FROM settings WHERE id = 1 FOR SHARE',
  );
  return { create: settings.guest_can_create, join: settings.guest_can_join };
}

function requireGuestJoin(allowed: boolean) {
  if (!allowed) throw new HttpError(403, 'GUEST_JOIN_DISABLED', '当前仅允许登录账号加入其他玩家的房间。');
}

const availableRooms = `SELECT r.id, r.number, r.game_id, r.game_version, r.name, r.capacity, seats.occupied
  FROM rooms r JOIN game_settings g ON g.game_id = r.game_id AND g.enabled
  CROSS JOIN LATERAL (SELECT count(*)::integer AS occupied FROM room_members WHERE room_id = r.id) seats
  WHERE r.status = 'waiting' AND r.waiting_idle_deadline_at > statement_timestamp()
    AND r.visibility = 'public' AND seats.occupied < r.capacity`;

const roomNotExpired = `(r.status <> 'waiting' OR r.waiting_idle_deadline_at > statement_timestamp())`;

export function createRoomService(pool: Pool, catalog: GameCatalog) {
  async function list() {
    const { rows } = await pool.query<Pick<RoomRow, 'id' | 'number' | 'game_id' | 'game_version' | 'name' | 'capacity'> & { occupied: number }>(
      `${availableRooms} ORDER BY r.created_at, r.id`,
    );
    const rooms: PublicRoom[] = [];
    for (const row of rows) {
      const game = catalog.get(row.game_id, row.game_version);
      if (game && discoverableCapacity(row)) rooms.push({ id: row.id, number: row.number, name: row.name, game: gameSummary(game), capacity: row.capacity, occupied: row.occupied });
    }
    return rooms;
  }

  async function locate(gameId: string, number: string, actorId: string | null): Promise<RoomDirectoryEntry> {
    const { rows: [room] } = await pool.query<RoomRow & { enabled: boolean; member: boolean; occupied: number }>(`SELECT r.*, g.enabled,
      EXISTS (SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $3) AS member,
      (SELECT count(*)::integer FROM room_members WHERE room_id = r.id) AS occupied
      FROM rooms r JOIN game_settings g ON g.game_id = r.game_id
      WHERE r.game_id = $1 AND r.number = $2 AND ${roomNotExpired} AND (r.status <> 'closed' OR EXISTS (
        SELECT 1 FROM matches m WHERE m.room_id = r.id AND (m.cancelled_at IS NOT NULL OR (m.close_after_finish AND m.finished_at IS NOT NULL))
      )) AND NOT EXISTS (
        SELECT 1 FROM matches m WHERE m.room_id = r.id AND m.host_id = $3 AND r.status = 'started' AND m.close_after_finish
      )`, [gameId, number, actorId]);
    if (!room) throw noRoom();
    if (room.member) return { kind: 'member', roomId: room.id };
    const game = catalog.get(room.game_id, room.game_version);
    if (!game || !room.enabled || room.visibility !== 'public' || room.status !== 'waiting') throw noRoom();
    return { kind: 'public', room: {
      id: room.id, number: room.number, name: room.name, game: gameSummary(game), capacity: room.capacity, occupied: room.occupied,
    } };
  }

  async function read(id: string, principalId: string, { priorGeneration, binding, streaming = false }: {
    priorGeneration?: number; binding?: MatchBinding; streaming?: boolean;
  } = {}) {
    const { rows: [room] } = await pool.query<RoomState & { enabled: boolean; disabled_generation: number }>(
      `SELECT r.*, g.enabled, g.disabled_generation, ${memberList}, ${matchSnapshot} FROM rooms r
        JOIN game_settings g ON g.game_id = r.game_id
        ${matchJoin}
        WHERE r.id = $1 AND ${roomNotExpired} AND (r.status <> 'closed' OR m.cancelled_at IS NOT NULL
          OR (m.close_after_finish AND m.finished_at IS NOT NULL)) AND EXISTS (
          SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $2
        )`, [id, principalId],
    );
    if (!room) throw noRoom();
    if (!room.enabled || (priorGeneration !== undefined && priorGeneration !== room.disabled_generation)) throw gameDisabled();
    const game = catalog.get(room.game_id, room.game_version);
    if (!game) throw versionUnavailable();
    return roomView(room, game, room.disabled_generation, principalId, catalog, binding, streaming);
  }

  async function create(actor: Player, input: { gameId: string; name: string; visibility: RoomVisibility; capacity: number }) {
    const game = catalog.getDefault(input.gameId);
    if (!game) throw new HttpError(404, 'GAME_NOT_FOUND', '未找到这个游戏。');
    const { id: gameId, version } = game.summary;
    capacityWithin(game.summary, input.capacity);
    return transaction(pool, async (client) => {
      const permissions = await guestPermissions(client, actor);
      if (!permissions.create) throw new HttpError(403, 'GUEST_CREATE_DISABLED', '当前仅允许登录账号创建房间。');
      const generation = await catalog.requireEnabled(client, gameId, true);
      const id = randomUUID();
      const options = JSON.stringify(catalog.optionsFor(game).values);
      let room: RoomRow | undefined;
      for (let attempt = 0; attempt < 8 && !room; attempt++) {
        const result = await client.query<RoomRow>(`INSERT INTO rooms
          (id, number, game_id, game_version, name, visibility, capacity, host_id, game_options)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) ON CONFLICT (number) DO NOTHING RETURNING *`,
        [id, randomRoomCode(16), gameId, version, input.name, input.visibility, input.capacity, actor.id, options]);
        room = result.rows[0];
      }
      if (!room) throw new HttpError(503, 'ROOM_NUMBER_UNAVAILABLE', '暂时无法分配房间号，请重试。');
      await client.query('INSERT INTO room_members (room_id, principal_id, seat) VALUES ($1, $2, 1)', [room.id, actor.id]);
      const host = { id: actor.id, name: actor.displayName, seat: 1, ready: false, presenceGeneration: 0 };
      return roomView({ ...room, members: [host], match: null }, game, generation, actor.id, catalog);
    });
  }

  async function lockRoom(client: PoolClient, id: string) {
    const { rows: [room] } = await client.query<RoomRow>('SELECT * FROM rooms WHERE id = $1 FOR UPDATE', [id]);
    if (!room) return null;
    // Read seats and check the deadline after the row lock.
    const { rows: [snapshot] } = await client.query<Pick<LockedRoom, 'members' | 'match' | 'waitingExpired'>>(
      `SELECT ${memberList}, ${matchSnapshot},
        (r.status = 'waiting' AND r.waiting_idle_deadline_at <= clock_timestamp()) AS "waitingExpired"
      FROM rooms r ${matchJoin} WHERE r.id = $1`, [id],
    );
    return { ...room, ...snapshot };
  }

  function verifyAccess(room: LockedRoom | null, actor: Player, access: Access): asserts room is LockedRoom {
    const member = room?.members.some((seat) => seat.id === actor.id);
    if (access.kind === 'invite') {
      if (room?.invitation_digest === access.digest && (!access.scoped || room.visibility === 'private')) {
        if (room.status === 'waiting' && !room.waitingExpired) return;
      }
      throw invalidInvite();
    }
    if (!room || room.waitingExpired) throw noRoom();
    if (room.status === 'closed' && !(access.kind === 'member' && access.allowClosedFinish
      && room.match?.closeAfterFinish && room.match.finish)) throw noRoom();
    if (access.kind === 'direct' && room.visibility === 'public') return;
    if (!member) throw noRoom();
  }

  async function withRoom<T>(
    actor: Player, id: string, access: Access, work: (
      client: PoolClient, room: RoomState, game: GameModule, generation: number, guestCanJoin: boolean,
    ) => Promise<T>,
  ) {
    return transaction(pool, async (client) => {
      const mayJoin = access.kind === 'member' ? true : (await guestPermissions(client, actor)).join;
      const { rows: [candidate] } = await client.query<Pick<RoomRow, 'game_id'>>('SELECT game_id FROM rooms WHERE id = $1', [id]);
      if (!candidate) throw access.kind === 'invite' ? invalidInvite() : noRoom();
      // A disabled game is observable only after access to the target room is established.
      const generation = await catalog.requireEnabled(client, candidate.game_id, true).catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'GAME_DISABLED') return null;
        throw error;
      });
      const room = await lockRoom(client, id);
      verifyAccess(room, actor, access);
      if (generation === null) throw gameDisabled();
      const game = catalog.get(room.game_id, room.game_version);
      if (!game) throw versionUnavailable();
      return work(client, room, game, generation, mayJoin);
    });
  }

  async function revise(client: PoolClient, room: RoomState, rulesChanged = false) {
    if (rulesChanged) {
      await client.query(`UPDATE room_members SET ready = false WHERE room_id = $1 AND ready
        AND principal_id NOT IN (SELECT id FROM principals WHERE bot_room_id = $1)`, [room.id]);
      for (const member of room.members) if (!member.isBot) member.ready = false;
      room.rules_revision++;
    }
    await client.query('UPDATE rooms SET revision = revision + 1, rules_revision = $2 WHERE id = $1', [room.id, room.rules_revision]);
    room.revision++;
  }

  async function reviseAfterMove(client: PoolClient, room: RoomState, match: MatchState) {
    if (match.finish) {
      if (match.closeAfterFinish) await closePlayedRoom(client, room);
      await client.query(`UPDATE room_members rm SET pending_return = true, ready = false FROM principals p
        WHERE rm.room_id = $1 AND p.id = rm.principal_id AND p.bot_room_id IS NULL
          AND (NOT $2::boolean OR NOT rm.exited_match)`, [room.id, match.closeAfterFinish]);
      for (const member of room.members) {
        if (member.isBot || (match.closeAfterFinish && member.exitedMatch)) continue;
        member.pendingReturn = true;
        member.ready = false;
      }
    }
    await revise(client, room);
  }

  async function takeSeat(client: PoolClient, room: RoomState, actor: Pick<Player, 'id' | 'displayName'>, isBot = false, requestedSeat?: number) {
    requireWaiting(room);
    const used = new Set(room.members.map((member) => member.seat));
    let seat = requestedSeat ?? 1;
    if (requestedSeat !== undefined) {
      if (requestedSeat > room.capacity) throw new HttpError(400, 'INVALID_SEAT', '请选择房间内的有效座位。');
      if (used.has(requestedSeat)) throw new HttpError(409, 'SEAT_OCCUPIED', '该座位已有人入座，请选择其他空位。');
    } else if (room.members.length >= room.capacity) throw roomFull();
    while (used.has(seat)) seat++;
    await client.query('INSERT INTO room_members (room_id, principal_id, seat, ready) VALUES ($1, $2, $3, $4)', [room.id, actor.id, seat, isBot]);
    if (!isBot) await client.query(`UPDATE rooms SET waiting_idle_deadline_at =
      GREATEST(waiting_idle_deadline_at, clock_timestamp() + ${waitingRoomGrace}) WHERE id = $1`, [room.id]);
    room.members.push({ id: actor.id, name: actor.displayName, seat, ready: isBot, isBot, presenceGeneration: 0 });
    room.members.sort((first, second) => first.seat - second.seat);
    await revise(client, room);
  }

  function addMember(actor: Player, id: string, access: Access) {
    return withRoom(actor, id, access, async (client, room, game, generation, mayJoin) => {
      const member = room.members.find((seat) => seat.id === actor.id);
      if (!member) {
        requireGuestJoin(mayJoin);
        await takeSeat(client, room, actor);
      }
      return roomView(room, game, generation, actor.id, catalog);
    });
  }

  async function joinInvite(actor: Player, invite: Invite) {
    if ('number' in invite) {
      const { rows: [room] } = await pool.query<{ id: string }>('SELECT id FROM rooms WHERE game_id = $1 AND number = $2',
        [invite.gameId, invite.number]);
      if (!room) throw invalidInvite();
      return addMember(actor, room.id, { kind: 'invite', digest: roomInviteDigest(room.id, invite.code), scoped: true });
    }
    const digest = digestToken(invite.code);
    const { rows: [room] } = await pool.query<{ id: string }>('SELECT id FROM rooms WHERE invitation_digest = $1', [digest]);
    if (!room) throw invalidInvite();
    return addMember(actor, room.id, { kind: 'invite', digest, scoped: false });
  }

  async function match(actor: Player, gameId: string) {
    if (!catalog.getDefault(gameId)) throw noMatch();
    return transaction(pool, async (client) => {
      requireGuestJoin((await guestPermissions(client, actor)).join);
      const generation = await catalog.requireEnabled(client, gameId, true);
      const { rows } = await client.query<Pick<RoomRow, 'id' | 'game_id' | 'game_version' | 'capacity'>>(
        `${availableRooms} AND r.game_id = $1 AND NOT EXISTS (
          SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $2
        ) ORDER BY r.created_at, r.id`, [gameId, actor.id],
      );
      for (const candidate of rows) {
        const game = catalog.get(gameId, candidate.game_version);
        if (!game || !discoverableCapacity(candidate)) continue;
        const room = await lockRoom(client, candidate.id);
        if (!room || !discoverableCapacity(room) || room.status !== 'waiting' || room.waitingExpired || room.visibility !== 'public'
          || room.members.length >= room.capacity || room.members.some((member) => member.id === actor.id)) continue;
        await takeSeat(client, room, actor);
        return roomView(room, game, generation, actor.id, catalog);
      }
      throw noMatch();
    });
  }

  async function removeMember(client: PoolClient, room: RoomState, playerId: string) {
    await client.query('DELETE FROM room_members WHERE room_id = $1 AND principal_id = $2', [room.id, playerId]);
    if (!room.match && room.members.some((member) => playerId === member.id && member.isBot)) {
      await client.query('DELETE FROM principals WHERE id = $1 AND bot_room_id = $2', [playerId, room.id]);
    }
    room.members = room.members.filter((member) => member.id !== playerId);
  }

  async function progress(candidate: AutomationCandidate) {
    return transaction(pool, async (client) => {
      const generation = await catalog.requireEnabled(client, candidate.game_id, true).catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'GAME_DISABLED') return null;
        throw error;
      });
      if (generation === null) return false;
      const room = await lockRoom(client, candidate.room_id);
      const match = room?.match;
      if (!room || room.status !== 'started' || room.revision !== candidate.revision || !match
        || match.id !== candidate.match_id || match.cancelledAt || match.finish || match.decisionActorId !== candidate.actor_id
        || !match.decisionOpenedAt || !match.decisionDeadline) return false;
      const game = catalog.get(room.game_id, room.game_version);
      const actor = room.members.find(({ id }) => id === candidate.actor_id);
      if (!game?.automation || !actor) return false;
      const { rows: [clock] } = await client.query<{ elapsed: number; expired: boolean; bot_ready: boolean }>(`
        SELECT EXTRACT(EPOCH FROM clock_timestamp() - $1::timestamptz)::float8 * 1000 AS elapsed,
          $2::timestamptz <= clock_timestamp() AS expired,
          COALESCE($3::timestamptz <= clock_timestamp(), false) AS bot_ready`,
      [match.decisionOpenedAt, match.decisionDeadline, match.botExecuteAt]);
      const reason = automationReason({
        bot: !!actor.isBot, botReady: clock.bot_ready, online: !!actor.online,
        elapsed: clock.elapsed, expired: clock.expired,
      });
      if (!reason) return false;
      const seats = lockedSeats(room);
      const move = automatedMove(game, match, actor, seats, reason);
      const changed = await moveMatch(client, match, game, seats, actor.id, room.revision, {
        action: 'move', commandId: randomUUID(), expectedRevision: room.revision, move,
      }, reason);
      if (changed) {
        // Commit confirmed control with the move while holding the room lock.
        if (reason === 'disconnected' && actor.aiTakeoverMatchId !== match.id) {
          await client.query('UPDATE room_members SET ai_takeover_match_id = $3 WHERE room_id = $1 AND principal_id = $2',
            [room.id, actor.id, match.id]);
        }
        await reviseAfterMove(client, room, match);
      }
      return changed;
    });
  }

  async function updateSeats(client: PoolClient, room: RoomState, game: GameSummary, input: Extract<RoomAction, { action: 'settings' }>) {
    capacityWithin(game, input.capacity, room.members.length);
    if (room.members.some(({ seat, pendingReturn }) => pendingReturn && seat > input.capacity)) {
      throw new HttpError(409, 'PLAYERS_RETURNING', '请等待上一局玩家返回后再调整其座位。');
    }
    if (room.members.some(({ seat }) => seat > input.capacity)) {
      throw new HttpError(400, 'INVALID_CAPACITY', '请先腾出超出新座位数的已占座位。');
    }
    if (room.name === input.name && room.visibility === input.visibility && room.capacity === input.capacity) return;
    const capacityChanged = room.capacity !== input.capacity;
    await client.query(`UPDATE rooms SET name = $2, visibility = $3, capacity = $4,
      invitation_digest = CASE WHEN visibility = $3 THEN invitation_digest END WHERE id = $1`,
      [room.id, input.name, input.visibility, input.capacity]);
    Object.assign(room, { name: input.name, visibility: input.visibility, capacity: input.capacity });
    await revise(client, room, capacityChanged);
  }

  async function command(actor: Player, id: string, input: RoomAction) {
    return withRoom(actor, id, { kind: 'member', allowClosedFinish: input.action === 'move' }, async (client, room, game, generation) => {
      const viewer = room.members.find(({ id }) => id === actor.id)!;
      if (input.action === 'move') {
        const match = room.match;
        requireMatch(match);
        if (input.matchId && input.matchId !== match.id) throw matchChanged();
        if ((input.presenceGeneration ?? 0) !== viewer.presenceGeneration) throw seatExited();
        if (!match.finish && match.closeAfterFinish && actor.id === match.hostId) throw seatExited();
        if (!match.finish && viewer.exitedMatch && input.matchId !== match.id) throw seatExited();
        const changed = await moveMatch(client, match, game, lockedSeats(room), actor.id, room.revision, input);
        if (changed) {
          if (viewer.exitedMatch || viewer.aiTakeoverMatchId) {
            await client.query('UPDATE room_members SET exited_match = false, ai_takeover_match_id = NULL WHERE room_id = $1 AND principal_id = $2',
              [id, actor.id]);
            viewer.exitedMatch = false;
            viewer.aiTakeoverMatchId = null;
          }
          await reviseAfterMove(client, room, match);
        }
        return roomView(room, game, generation, actor.id, catalog);
      }
      if (viewer.pendingReturn) throw new HttpError(409, 'MATCH_RETURN_REQUIRED', '请先从上一局返回房间。');
      const isHost = room.host_id === actor.id;
      if (!isHost && input.action !== 'ready' && input.action !== 'leave') {
        throw new HttpError(403, 'HOST_REQUIRED', '只有房主可执行此操作。');
      }
      const { definitions, values: defaults } = catalog.optionsFor(game);
      const options = room.game_options ?? defaults;
      if (room.status === 'waiting' && (input.action === 'start' || input.action === 'leave') && input.waitingMatchId !== room.match?.id) {
        throw new HttpError(409, 'WAITING_ROUND_CHANGED', '房间已完成一局游戏，请刷新房间后再操作。');
      }
      if (input.action === 'start') {
        if (!room.match || room.status === 'waiting') {
          // A legacy started room has frozen seats but no game state yet.
          if (room.status === 'waiting') {
            if (definitions.length) requireCurrentRules(room, input.expectedRulesRevision);
            if (room.members.length < game.summary.minPlayers) {
              throw new HttpError(409, 'NOT_ENOUGH_PLAYERS', '当前人数未达到开局要求。');
            }
            if (room.members.some(({ pendingReturn }) => pendingReturn)) {
              throw new HttpError(409, 'PLAYERS_RETURNING', '请等待上一局玩家返回房间。');
            }
            if (room.members.some((member) => member.id !== actor.id && !member.ready)) {
              throw new HttpError(409, 'PLAYERS_NOT_READY', '请等待其他成员准备就绪。');
            }
          }
          await discardFinishedMatch(client, room);
          await client.query(`UPDATE room_members SET exited_match = false, ai_takeover_match_id = NULL
            WHERE room_id = $1 AND (exited_match OR ai_takeover_match_id IS NOT NULL)`, [id]);
          room.match = await startMatch(client, room.id, actor.id, game, lockedSeats(room), options);
          await client.query(`UPDATE rooms SET status = 'started', invitation_digest = NULL,
            game_options = COALESCE(game_options, $2::jsonb) WHERE id = $1`, [id, JSON.stringify(options)]);
          room.game_options = options;
          room.status = 'started';
          await revise(client, room);
        }
        return roomView(room, game, generation, actor.id, catalog);
      }
      requireWaiting(room);
      switch (input.action) {
        case 'settings':
          await updateSeats(client, room, game.summary, input);
          break;
        case 'game-options': {
          const next = parseGameOptions(definitions, input.options);
          if (definitions.every(({ key }) => next[key] === options[key])) break;
          requireCurrentRules(room, input.expectedRulesRevision);
          await client.query('UPDATE rooms SET game_options = $2::jsonb WHERE id = $1', [id, JSON.stringify(next)]);
          room.game_options = next;
          await revise(client, room, true);
          break;
        }
        case 'transfer':
        case 'remove': {
          const member = room.members.find((seat) => seat.id === input.playerId);
          if (!member || member.id === actor.id) throw new HttpError(400, 'INVALID_MEMBER', '请选择其他房间成员。');
          if (input.action === 'transfer') {
            if (member.isBot) throw new HttpError(400, 'INVALID_MEMBER', '只能将房主转让给真人玩家。');
            await client.query('UPDATE rooms SET host_id = $2 WHERE id = $1', [id, member.id]);
            room.host_id = member.id;
          } else await removeMember(client, room, member.id);
          await revise(client, room);
          break;
        }
        case 'ready': {
          if (input.ready && definitions.length) requireCurrentRules(room, input.expectedRulesRevision);
          const member = room.members.find((seat) => seat.id === actor.id)!;
          if (member.ready !== input.ready) {
            await client.query('UPDATE room_members SET ready = $3 WHERE room_id = $1 AND principal_id = $2', [id, member.id, input.ready]);
            member.ready = input.ready;
            await revise(client, room);
          }
          break;
        }
        case 'leave': {
          await removeMember(client, room, actor.id);
          if (isHost) {
            const humans = room.members.filter(({ isBot }) => !isBot);
            const nextHost = humans.length ? humans[randomInt(humans.length)].id : null;
            if (!nextHost) {
              await discardFinishedMatch(client, room);
              for (const member of room.members.filter(({ isBot }) => isBot)) await removeMember(client, room, member.id);
            }
            await client.query(`UPDATE rooms SET host_id = $2, status = $3,
              invitation_digest = CASE WHEN $2::uuid IS NULL THEN NULL ELSE invitation_digest END WHERE id = $1`,
            [id, nextHost, nextHost ? 'waiting' : 'closed']);
          }
          await revise(client, room);
          return { left: true };
        }
        case 'add-bot': {
          if (!game.automation) throw new HttpError(409, 'BOTS_UNAVAILABLE', '此游戏暂不支持 AI 座位。');
          const botId = randomUUID();
          let index = 1;
          while (room.members.some(({ name }) => name === `AI ${index}`)) index++;
          const displayName = `AI ${index}`;
          await client.query(`INSERT INTO principals (id, kind, display_name, results_public, bot_room_id)
            VALUES ($1, 'guest', $2, false, $3)`, [botId, displayName, room.id]);
          await takeSeat(client, room, { id: botId, displayName }, true, input.seat);
          break;
        }
        case 'invite': {
          if (room.visibility === 'public') return roomView(room, game, generation, actor.id, catalog);
          const code = await issueRoomInvite(client, id);
          await revise(client, room);
          return { code };
        }
      }
      return roomView(room, game, generation, actor.id, catalog);
    });
  }

  async function discardFinishedMatch(client: PoolClient, room: RoomState) {
    if (!room.match?.finish) return;
    await client.query('DELETE FROM matches WHERE id = $1', [room.match.id]);
    room.match = null;
    await client.query(`DELETE FROM principals p WHERE p.bot_room_id = $1 AND NOT EXISTS (
      SELECT 1 FROM room_members rm WHERE rm.room_id = $1 AND rm.principal_id = p.id)`, [room.id]);
  }

  async function closePlayedRoom(client: PoolClient, room: RoomState) {
    await client.query("UPDATE rooms SET status = 'closed', host_id = NULL, invitation_digest = NULL WHERE id = $1", [room.id]);
    await client.query('DELETE FROM room_presence WHERE room_id = $1', [room.id]);
    room.status = 'closed';
    room.host_id = null;
    for (const member of room.members) member.online = false;
  }

  async function exitGame(actor: Player, id: string, matchId: string, presenceGeneration?: number) {
    return withRoom(actor, id, { kind: 'member', allowClosedFinish: true }, async (client, room, game, generation) => {
      const match = room.match;
      if (!match || match.id !== matchId) throw matchChanged();
      const viewer = room.members.find(({ id }) => id === actor.id)!;
      if (presenceGeneration !== undefined && presenceGeneration !== viewer.presenceGeneration) return { left: true as const };
      if (match.finish) {
        if (!match.finish.seats[actor.id]) throw matchChanged();
        if (viewer.pendingReturn) {
          await client.query(`UPDATE room_members SET pending_return = false, exited_match = false
            WHERE room_id = $1 AND principal_id = $2`, [id, actor.id]);
          viewer.pendingReturn = false;
          if (!match.closeAfterFinish && room.status !== 'waiting') {
            await client.query(`UPDATE rooms SET status = 'waiting', waiting_idle_deadline_at = GREATEST(clock_timestamp(), (
              SELECT max(expires_at) FROM room_presence WHERE room_id = $1
            )) + ${waitingRoomGrace} WHERE id = $1`, [id]);
            room.status = 'waiting';
          }
          await revise(client, room);
        }
        return match.closeAfterFinish ? { left: true as const } : roomView(room, game, generation, actor.id, catalog);
      }
      if (room.status !== 'started') throw matchChanged();
      if ((presenceGeneration ?? 0) !== viewer.presenceGeneration || viewer.exitedMatch) return { left: true as const };
      await client.query(`UPDATE room_members SET presence_generation = presence_generation + 1,
        exited_match = true, ai_takeover_match_id = NULL
        WHERE room_id = $1 AND principal_id = $2`, [id, actor.id]);
      await client.query('DELETE FROM room_presence WHERE room_id = $1 AND principal_id = $2', [id, actor.id]);
      viewer.exitedMatch = true;
      if (actor.id === match.hostId) {
        await client.query('UPDATE matches SET close_after_finish = true WHERE id = $1', [matchId]);
        match.closeAfterFinish = true;
      }
      if (match.closeAfterFinish && !room.members.some((member) => !member.isBot && !member.exitedMatch)) {
        await client.query(`UPDATE matches SET cancelled_at = clock_timestamp(),
          decision_actor_id = NULL, decision_opened_at = NULL, decision_deadline_at = NULL, bot_execute_at = NULL WHERE id = $1`, [matchId]);
        await closePlayedRoom(client, room);
      }
      await revise(client, room);
      return { left: true as const };
    });
  }

  async function myRooms(actorId: string, cursor: string | null): Promise<MyRoomsPage> {
    const pageSize = 20;
    const { rows } = await pool.query<Pick<RoomRow, 'id' | 'number' | 'name' | 'game_id' | 'game_version'> & {
      status: 'waiting' | 'started' | 'finished'; enabled: boolean;
    }>(`SELECT r.id, r.number, r.name, r.game_id, r.game_version,
        CASE WHEN rm.pending_return AND m.finished_at IS NOT NULL THEN 'finished' ELSE r.status END AS status, g.enabled
      FROM room_members rm
      JOIN rooms r ON r.id = rm.room_id
      JOIN game_settings g ON g.game_id = r.game_id
      LEFT JOIN matches m ON m.room_id = r.id
      WHERE rm.principal_id = $1 AND ($2::uuid IS NULL OR rm.room_id < $2::uuid)
        AND ${roomNotExpired} AND (
          (r.status = 'waiting' AND NOT rm.pending_return)
          OR (r.status = 'started' AND m.id IS NOT NULL AND m.finished_at IS NULL AND m.cancelled_at IS NULL
            AND NOT (m.close_after_finish AND m.host_id = rm.principal_id))
          OR (rm.pending_return AND m.finished_at IS NOT NULL AND m.seat_results ? rm.principal_id::text
            AND (r.status <> 'closed' OR m.close_after_finish))
        )
      ORDER BY rm.room_id DESC
      LIMIT $3`, [actorId, cursor, pageSize + 1]);
    return {
      viewerId: actorId,
      rooms: rows.slice(0, pageSize).map((row) => {
        const game = catalog.get(row.game_id, row.game_version);
        return {
          roomId: row.id, roomNumber: row.number, roomName: row.name, gameId: row.game_id, gameName: game?.summary.name ?? row.game_id,
          gameVersion: row.game_version, status: row.status === 'started' ? 'active' : row.status,
          availability: !row.enabled ? 'disabled' : game ? 'available' : 'version-unavailable',
        };
      }),
      nextCursor: rows.length > pageSize ? rows[pageSize - 1].id : null,
    };
  }

  function closeExpiredWaitingRooms() {
    return transaction(pool, async (client) => {
      const { rows: candidates } = await client.query<{ id: string }>(`SELECT id FROM rooms
        WHERE status = 'waiting' AND waiting_idle_deadline_at <= statement_timestamp()
        ORDER BY waiting_idle_deadline_at, id LIMIT 100 FOR UPDATE SKIP LOCKED`);
      if (!candidates.length) return [];
      // Use a fresh statement after locking so a committed renewal or start wins over the sweep.
      const { rows } = await client.query<{ id: string }>(`UPDATE rooms SET status = 'closed', host_id = NULL,
        invitation_digest = NULL, revision = revision + 1
        WHERE id = ANY($1::uuid[]) AND status = 'waiting' AND waiting_idle_deadline_at <= clock_timestamp()
        RETURNING id`, [candidates.map(({ id }) => id)]);
      const closed = rows.map(({ id }) => id);
      if (closed.length) {
        await client.query('DELETE FROM room_members WHERE room_id = ANY($1::uuid[])', [closed]);
        await client.query(`DELETE FROM principals p WHERE p.bot_room_id = ANY($1::uuid[])
          AND NOT EXISTS (SELECT 1 FROM matches m WHERE m.room_id = p.bot_room_id)`, [closed]);
      }
      return closed;
    });
  }

  return { list, locate, read, create, progress, join: (actor: Player, id: string) => addMember(actor, id, { kind: 'direct' }),
    joinInvite, match, command, exitGame, myRooms, closeExpiredWaitingRooms };
}
