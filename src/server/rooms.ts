import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { GameOptionValues, GameSummary, MyRoomsPage, PausedMatch, Player, PublicRoom, RoomDirectoryEntry, RoomMember, RoomView, RoomVisibility } from '../shared/platform.ts';
import { transaction } from './database.ts';
import type { GameModule } from './game-module.ts';
import { parseGameOptions } from './game-options.ts';
import { gameDisabled, gameSummary } from './games.ts';
import type { GameCatalog } from './games.ts';
import { continueMatch, resumeExpired } from './match-resume.ts';
import { automatedMove, matchForPlayer, matchSnapshot, matchView, moveMatch, requireMatch, startMatch } from './matches.ts';
import type { MatchState, MoveCommand, ResumeCommand } from './matches.ts';
import { HttpError } from './schemas.ts';
import { digestToken } from './security.ts';
import { issueRoomInvite, randomRoomCode, roomInviteDigest } from './room-invites.ts';
import { automationReason } from './room-automation.ts';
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
  members: (RoomMember & { returnedEpoch: number })[];
  match: MatchState | null;
}

type Invite = { code: string; gameId: string; number: string } | { code: string };
type Access = { kind: 'direct' | 'public-return' } | { kind: 'invite'; digest: string; scoped: boolean } | { kind: 'member'; pause?: boolean };
type RoomAction =
  | { action: 'settings'; name: string; visibility: RoomVisibility; capacity: number }
  | { action: 'game-options'; expectedRulesRevision: number; options: unknown }
  | { action: 'transfer' | 'remove'; playerId: string }
  | { action: 'ready'; ready: boolean; expectedRulesRevision?: number }
  | { action: 'start'; expectedRulesRevision?: number }
  | { action: 'leave' | 'invite' | 'add-bot' }
  | MoveCommand | ResumeCommand;

const noRoom = () => new HttpError(404, 'ROOM_NOT_FOUND', '没有可访问的房间。');
const invalidInvite = () => new HttpError(404, 'INVALID_INVITE', '此邀请无效或已失效。');
const noMatch = () => new HttpError(404, 'NO_MATCH', '当前没有可加入的公开房间。');
const roomFull = () => new HttpError(409, 'ROOM_FULL', '房间已满。');
const versionUnavailable = () => new HttpError(409, 'GAME_VERSION_UNAVAILABLE', '此房间所使用的游戏版本暂不可用。');
const requireWaiting = (room: RoomRow) => {
  if (room.status !== 'waiting') throw new HttpError(409, 'ROOM_LOCKED', '对局已开始，座位已经锁定。');
};
const requireCurrentRules = (room: RoomRow, expected: number | undefined) => {
  if (expected !== room.rules_revision) throw new HttpError(409, 'STALE_RULES', '房间规则已更新，请查看当前设置后再操作。');
};

const memberList = `COALESCE((
  SELECT jsonb_agg(jsonb_build_object(
    'id', p.id, 'name', p.display_name, 'seat', m.seat, 'ready', m.ready, 'returnedEpoch', m.returned_epoch,
    'isBot', p.bot_room_id IS NOT NULL, 'online', EXISTS (
      SELECT 1 FROM room_presence presence
      WHERE presence.room_id = r.id AND presence.principal_id = p.id AND presence.expires_at > statement_timestamp()
    )
  ) ORDER BY m.seat)
  FROM room_members m JOIN principals p ON p.id = m.principal_id WHERE m.room_id = r.id
), '[]'::jsonb) AS members`;

function roomView(room: RoomState, game: GameModule, generation: number, actorId: string, catalog: GameCatalog): RoomView {
  if (!room.host_id || room.status === 'closed') throw noRoom();
  const match = room.match;
  const pauseEpoch = match?.pauseEpoch ?? 0;
  const returned = room.members.filter((member) => member.returnedEpoch === pauseEpoch).map(({ id }) => id);
  const viewerReturned = returned.includes(actorId);
  const absence = game.crossSession?.absence;
  const { definitions, values } = catalog.optionsFor(game);
  return {
    id: room.id, number: room.number, name: room.name, game: gameSummary(game), visibility: room.visibility, capacity: room.capacity,
    hostId: room.host_id, viewerId: actorId, status: room.status, revision: room.revision, generation, pauseEpoch,
    rulesRevision: room.rules_revision,
    gameOptions: definitions.length ? { definitions, values: room.game_options ?? values } : undefined,
    supportsBots: game.automation ? true : undefined,
    members: room.members.map(({ id, name, seat, ready, isBot, online }) => ({
      id, name, seat, ready, isBot: isBot || undefined,
      online: game.automation && !isBot ? Boolean(online) : undefined,
    })),
    match: match?.phase === 'active' && (viewerReturned || (game.automation && match.finish))
      ? matchView(match, game, actorId, lockedSeats(room)) : undefined,
    continuation: match && (absence || pauseEpoch > 0) ? {
      phase: match.finish ? 'finished' : match.phase, deadline: match.deadline ? new Date(match.deadline).toISOString() : null,
      viewerReturned, returned, absence,
      inviteRevision: match.hostId === actorId ? match.inviteRevision ?? undefined : undefined,
      canPause: !!absence && !match.finish && match.phase === 'active' && match.hostId === actorId,
      canRotateInvite: room.visibility === 'private' && !!absence && !match.finish && match.hostId === actorId && (
        match.phase === 'reopening' || (pauseEpoch > 0 && match.phase === 'active' && returned.length < room.members.length)
      ),
    } : undefined,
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
  WHERE r.status = 'waiting' AND r.visibility = 'public' AND seats.occupied < r.capacity`;

export function createRoomService(pool: Pool, catalog: GameCatalog) {
  async function list() {
    const { rows } = await pool.query<Pick<RoomRow, 'id' | 'number' | 'game_id' | 'game_version' | 'name' | 'capacity'> & { occupied: number }>(
      `${availableRooms} ORDER BY r.created_at, r.id`,
    );
    const rooms: PublicRoom[] = [];
    for (const row of rows) {
      const game = catalog.get(row.game_id, row.game_version);
      if (game) rooms.push({ id: row.id, number: row.number, name: row.name, game: gameSummary(game), capacity: row.capacity, occupied: row.occupied });
    }
    return rooms;
  }

  async function locate(gameId: string, number: string, actorId: string | null): Promise<RoomDirectoryEntry> {
    const { rows: [room] } = await pool.query<RoomRow & { enabled: boolean; member: boolean; occupied: number }>(`SELECT r.*, g.enabled,
      EXISTS (SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $3) AS member,
      (SELECT count(*)::integer FROM room_members WHERE room_id = r.id) AS occupied
      FROM rooms r JOIN game_settings g ON g.game_id = r.game_id
      WHERE r.game_id = $1 AND r.number = $2 AND r.status <> 'closed'`, [gameId, number, actorId]);
    if (!room) throw noRoom();
    if (room.member) return { kind: 'member', roomId: room.id };
    const game = catalog.get(room.game_id, room.game_version);
    if (!game || !room.enabled || room.visibility !== 'public' || room.status !== 'waiting') throw noRoom();
    return { kind: 'public', room: {
      id: room.id, number: room.number, name: room.name, game: gameSummary(game), capacity: room.capacity, occupied: room.occupied,
    } };
  }

  async function read(id: string, principalId: string, priorGeneration?: number, priorEpoch?: number) {
    const { rows: [room] } = await pool.query<RoomState & { enabled: boolean; disabled_generation: number }>(
      `SELECT r.*, g.enabled, g.disabled_generation, ${memberList}, ${matchSnapshot} FROM rooms r
        JOIN game_settings g ON g.game_id = r.game_id
        ${matchForPlayer}
        WHERE r.id = $1 AND r.status <> 'closed' AND EXISTS (
          SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $2
        )`, [id, principalId],
    );
    if (!room) throw noRoom();
    if (!room.enabled || (priorGeneration !== undefined && priorGeneration !== room.disabled_generation)) throw gameDisabled();
    if (priorEpoch !== undefined && priorEpoch !== (room.match?.pauseEpoch ?? 0)) {
      throw new HttpError(409, 'MATCH_EPOCH_CHANGED', '对局已进入新的续局轮次。');
    }
    if (room.match?.expired) throw resumeExpired();
    const game = catalog.get(room.game_id, room.game_version);
    if (!game) throw versionUnavailable();
    return roomView(room, game, room.disabled_generation, principalId, catalog);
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
      const host = { id: actor.id, name: actor.displayName, seat: 1, ready: false, returnedEpoch: 0 };
      return roomView({ ...room, members: [host], match: null }, game, generation, actor.id, catalog);
    });
  }

  async function lockRoom(client: PoolClient, id: string, actorId: string) {
    const { rows: [room] } = await client.query<RoomRow>('SELECT * FROM rooms WHERE id = $1 FOR UPDATE', [id]);
    if (!room) return null;
    // Read seats after the row lock, against the latest committed membership.
    const { rows: [snapshot] } = await client.query<Pick<RoomState, 'members' | 'match'>>(
      `SELECT ${memberList}, ${matchSnapshot} FROM rooms r ${matchForPlayer} WHERE r.id = $1`, [id, actorId],
    );
    return { ...room, ...snapshot };
  }

  function verifyAccess(room: RoomState | null, actor: Player, access: Access): asserts room is RoomState {
    const member = room?.members.some((seat) => seat.id === actor.id);
    const canReturn = room?.status === 'started' && room.match && room.match.pauseEpoch > 0 && !room.match.finish
      && !room.match.expired && room.match.phase !== 'paused' && member;
    if (access.kind === 'invite') {
      if (room?.invitation_digest === access.digest && (!access.scoped || room.visibility === 'private')) {
        if (room.status === 'waiting' || canReturn) return;
      }
      throw invalidInvite();
    }
    if (!room || room.status === 'closed') throw noRoom();
    if (access.kind === 'public-return') {
      if (room.visibility === 'public' && canReturn) return;
      throw noRoom();
    }
    if (access.kind === 'direct' && room.visibility === 'public') return;
    if (!member) throw noRoom();
  }

  async function withRoom<T>(
    actor: Player, id: string, access: Access, work: (
      client: PoolClient, room: RoomState, game: GameModule, generation: number, guestCanJoin: boolean, pauseHours?: number,
    ) => Promise<T>,
  ) {
    return transaction(pool, async (client) => {
      const mayJoin = access.kind === 'member' ? true : (await guestPermissions(client, actor)).join;
      const pauseHours = access.kind === 'member' && access.pause ? (await client.query<{ paused_match_hours: number }>(
        'SELECT paused_match_hours FROM settings WHERE id = 1 FOR SHARE',
      )).rows[0].paused_match_hours : undefined;
      const { rows: [candidate] } = await client.query<Pick<RoomRow, 'game_id'>>('SELECT game_id FROM rooms WHERE id = $1', [id]);
      if (!candidate) throw access.kind === 'invite' ? invalidInvite() : noRoom();
      // A disabled game is observable only after access to the target room is established.
      const generation = await catalog.requireEnabled(client, candidate.game_id, true).catch((error: unknown) => {
        if (error instanceof HttpError && error.code === 'GAME_DISABLED') return null;
        throw error;
      });
      const room = await lockRoom(client, id, actor.id);
      verifyAccess(room, actor, access);
      if (generation === null) throw gameDisabled();
      if (room.match?.expired) throw resumeExpired();
      const game = catalog.get(room.game_id, room.game_version);
      if (!game) throw versionUnavailable();
      return work(client, room, game, generation, mayJoin, pauseHours);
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
    if (match.finish) await client.query('UPDATE rooms SET invitation_digest = NULL WHERE id = $1', [room.id]);
    await revise(client, room);
  }

  async function takeSeat(client: PoolClient, room: RoomState, actor: Pick<Player, 'id' | 'displayName'>, isBot = false) {
    requireWaiting(room);
    if (room.members.length >= room.capacity) throw roomFull();
    const used = new Set(room.members.map((member) => member.seat));
    let seat = 1;
    while (used.has(seat)) seat++;
    await client.query('INSERT INTO room_members (room_id, principal_id, seat, ready) VALUES ($1, $2, $3, $4)', [room.id, actor.id, seat, isBot]);
    room.members.push({ id: actor.id, name: actor.displayName, seat, ready: isBot, isBot, returnedEpoch: 0 });
    room.members.sort((first, second) => first.seat - second.seat);
    await revise(client, room);
  }

  function addMember(actor: Player, id: string, access: Access) {
    return withRoom(actor, id, access, async (client, room, game, generation, mayJoin) => {
      const member = room.members.find((seat) => seat.id === actor.id);
      if ((access.kind === 'invite' || access.kind === 'public-return') && room.status === 'started') {
        const epoch = room.match!.pauseEpoch;
        if (member!.returnedEpoch !== epoch) {
          await client.query('UPDATE room_members SET returned_epoch = $3 WHERE room_id = $1 AND principal_id = $2', [id, actor.id, epoch]);
          member!.returnedEpoch = epoch;
          await revise(client, room);
        }
      } else if (!member) {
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
      const { rows } = await client.query<{ id: string; game_version: string }>(
        `${availableRooms} AND r.game_id = $1 AND NOT EXISTS (
          SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $2
        ) ORDER BY r.created_at, r.id`, [gameId, actor.id],
      );
      for (const candidate of rows) {
        const game = catalog.get(gameId, candidate.game_version);
        if (!game) continue;
        const room = await lockRoom(client, candidate.id, actor.id);
        if (!room || room.status !== 'waiting' || room.visibility !== 'public'
          || room.members.length >= room.capacity || room.members.some((member) => member.id === actor.id)) continue;
        await takeSeat(client, room, actor);
        return roomView(room, game, generation, actor.id, catalog);
      }
      throw noMatch();
    });
  }

  async function removeMember(client: PoolClient, room: RoomState, playerId: string) {
    await client.query('DELETE FROM room_members WHERE room_id = $1 AND principal_id = $2', [room.id, playerId]);
    if (room.members.some((member) => playerId === member.id && member.isBot)) {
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
      const room = await lockRoom(client, candidate.room_id, candidate.actor_id);
      const match = room?.match;
      if (!room || room.status !== 'started' || room.revision !== candidate.revision || !match
        || match.phase !== 'active' || match.finish || match.decisionActorId !== candidate.actor_id
        || !match.decisionOpenedAt || !match.decisionDeadline) return false;
      const game = catalog.get(room.game_id, room.game_version);
      const actor = room.members.find(({ id }) => id === candidate.actor_id);
      if (!game?.automation || !actor) return false;
      const { rows: [clock] } = await client.query<{ elapsed: number; expired: boolean }>(`
        SELECT EXTRACT(EPOCH FROM clock_timestamp() - $1::timestamptz)::float8 * 1000 AS elapsed,
          $2::timestamptz <= clock_timestamp() AS expired`, [match.decisionOpenedAt, match.decisionDeadline]);
      const reason = automationReason({
        bot: !!actor.isBot, online: !!actor.online && actor.returnedEpoch === match.pauseEpoch,
        elapsed: clock.elapsed, expired: clock.expired,
      });
      if (!reason) return false;
      const seats = lockedSeats(room);
      const move = automatedMove(game, match, actor, seats, reason);
      const changed = await moveMatch(client, match, game, seats, actor.id, room.revision, {
        action: 'move', commandId: randomUUID(), expectedRevision: room.revision, move,
      }, reason);
      if (changed) await reviseAfterMove(client, room, match);
      return changed;
    });
  }

  async function updateSeats(client: PoolClient, room: RoomState, game: GameSummary, input: Extract<RoomAction, { action: 'settings' }>) {
    capacityWithin(game, input.capacity, room.members.length);
    if (room.name === input.name && room.visibility === input.visibility && room.capacity === input.capacity) return;
    const capacityChanged = room.capacity !== input.capacity;
    const used = new Set(room.members.map((member) => member.seat));
    let seat = 1;
    for (const member of room.members) {
      if (member.seat <= input.capacity) continue;
      while (used.has(seat)) seat++;
      await client.query('UPDATE room_members SET seat = $3 WHERE room_id = $1 AND principal_id = $2', [room.id, member.id, seat]);
      member.seat = seat;
      used.add(seat);
    }
    room.members.sort((first, second) => first.seat - second.seat);
    await client.query(`UPDATE rooms SET name = $2, visibility = $3, capacity = $4,
      invitation_digest = CASE WHEN visibility = $3 THEN invitation_digest END WHERE id = $1`,
      [room.id, input.name, input.visibility, input.capacity]);
    Object.assign(room, { name: input.name, visibility: input.visibility, capacity: input.capacity });
    await revise(client, room, capacityChanged);
  }

  async function command(actor: Player, id: string, input: RoomAction) {
    return withRoom(actor, id, { kind: 'member', pause: input.action === 'pause' }, async (client, room, game, generation, _mayJoin, pauseHours) => {
      if (input.action === 'move') {
        const match = room.match;
        requireMatch(match);
        if (match.phase !== 'active') throw new HttpError(409, 'MATCH_NOT_ACTIVE', '对局已暂停，等待原房主继续。');
        if (!room.members.some((member) => member.id === actor.id && member.returnedEpoch === match.pauseEpoch)) {
          throw new HttpError(409, 'MATCH_RETURN_REQUIRED', '请使用本轮续局邀请返回原座。');
        }
        const changed = await moveMatch(client, match, game, lockedSeats(room), actor.id, room.revision, input);
        if (changed) await reviseAfterMove(client, room, match);
        return roomView(room, game, generation, actor.id, catalog);
      }
      if (input.action === 'pause' || input.action === 'reopen' || input.action === 'resume' || input.action === 'rotate-resume-invite') {
        const { changed, code } = await continueMatch(client, room, room.match, game, room.members, actor.id, room.revision, input, pauseHours);
        if (changed) await revise(client, room);
        const view = roomView(room, game, generation, actor.id, catalog);
        return code ? { room: view, code } : view;
      }
      const isHost = room.host_id === actor.id;
      if (!isHost && input.action !== 'ready' && input.action !== 'leave') {
        throw new HttpError(403, 'HOST_REQUIRED', '只有房主可执行此操作。');
      }
      const { definitions, values: defaults } = catalog.optionsFor(game);
      const options = room.game_options ?? defaults;
      if (input.action === 'start') {
        if (!room.match) {
          // A legacy started room has frozen seats but no game state yet.
          if (room.status === 'waiting') {
            if (definitions.length) requireCurrentRules(room, input.expectedRulesRevision);
            if (room.members.length < game.summary.minPlayers) {
              throw new HttpError(409, 'NOT_ENOUGH_PLAYERS', '当前人数未达到开局要求。');
            }
            if (room.members.some((member) => member.id !== actor.id && !member.ready)) {
              throw new HttpError(409, 'PLAYERS_NOT_READY', '请等待其他成员准备就绪。');
            }
          }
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
            const nextHost = room.members.find((member) => !member.isBot)?.id ?? null;
            if (!nextHost) {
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
          if (room.members.length >= room.capacity) throw roomFull();
          const botId = randomUUID();
          let index = 1;
          while (room.members.some(({ name }) => name === `AI ${index}`)) index++;
          const displayName = `AI ${index}`;
          await client.query(`INSERT INTO principals (id, kind, display_name, results_public, bot_room_id)
            VALUES ($1, 'guest', $2, false, $3)`, [botId, displayName, room.id]);
          await takeSeat(client, room, { id: botId, displayName }, true);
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

  async function myRooms(actorId: string, cursor: string | null): Promise<MyRoomsPage> {
    const pageSize = 20;
    const { rows } = await pool.query<Pick<RoomRow, 'id' | 'number' | 'name' | 'game_id' | 'game_version'> & {
      status: 'waiting' | 'started'; enabled: boolean;
    }>(`SELECT r.id, r.number, r.name, r.game_id, r.game_version, r.status, g.enabled
      FROM room_members rm
      JOIN rooms r ON r.id = rm.room_id
      JOIN game_settings g ON g.game_id = r.game_id
      LEFT JOIN matches m ON m.room_id = r.id
      WHERE rm.principal_id = $1 AND ($2::uuid IS NULL OR rm.room_id < $2::uuid)
        AND (r.status = 'waiting' OR (r.status = 'started'
          AND m.phase = 'active' AND m.finished_at IS NULL AND rm.returned_epoch = m.pause_epoch))
      ORDER BY rm.room_id DESC
      LIMIT $3`, [actorId, cursor, pageSize + 1]);
    return {
      viewerId: actorId,
      rooms: rows.slice(0, pageSize).map((row) => {
        const game = catalog.get(row.game_id, row.game_version);
        return {
          roomId: row.id, roomNumber: row.number, roomName: row.name, gameId: row.game_id, gameName: game?.summary.name ?? row.game_id,
          gameVersion: row.game_version, status: row.status === 'waiting' ? 'waiting' : 'active',
          availability: !row.enabled ? 'disabled' : game ? 'available' : 'version-unavailable',
        };
      }),
      nextCursor: rows.length > pageSize ? rows[pageSize - 1].id : null,
    };
  }

  async function pausedMatches(actorId: string): Promise<PausedMatch[]> {
    const { rows } = await pool.query<{
      room_id: string; number: string; name: string; game_id: string; game_version: string; enabled: boolean;
      phase: PausedMatch['phase']; pause_expires_at: Date;
    }>(`SELECT r.id AS room_id, r.number, r.name, r.game_id, r.game_version, g.enabled, m.phase, m.pause_expires_at
      FROM matches m JOIN rooms r ON r.id = m.room_id JOIN game_settings g ON g.game_id = r.game_id
      WHERE m.host_id = $1 AND m.pause_expires_at > statement_timestamp() AND r.status = 'started'
        AND EXISTS (SELECT 1 FROM room_members WHERE room_id = r.id AND principal_id = $1)
      ORDER BY m.pause_expires_at, r.id`, [actorId]);
    return rows.map((row) => {
      const game = catalog.get(row.game_id, row.game_version);
      return {
        roomId: row.room_id, roomNumber: row.number, roomName: row.name, gameId: row.game_id, gameName: game?.summary.name ?? row.game_id,
        gameVersion: row.game_version, phase: row.phase, deadline: row.pause_expires_at.toISOString(),
        available: row.enabled && !!game?.crossSession,
      };
    });
  }

  return { list, locate, read, create, progress, join: (actor: Player, id: string) => addMember(actor, id, { kind: 'direct' }),
    returnPublic: (actor: Player, id: string) => addMember(actor, id, { kind: 'public-return' }),
    joinInvite, match, command, myRooms, pausedMatches };
}
