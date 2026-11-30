import type { RoomDirectoryEntry, RoomView, Session } from '../shared/platform.ts';
import { ApiError, api } from './api.ts';
import { canonicalPage, gameIdFromPath, roomUrl } from './routes.ts';
import { changeSession } from './session.ts';

export type RoomAddress = { gameId: string; number: string; code?: string };
export type InviteTarget = RoomAddress | { code: string };
export type JoinedRoom = { id: string; href: string };

const legacyInvite = /^[A-Za-z0-9_-]{43}$/;
const roomNumber = /^[A-Z0-9]{16}$/;
const shortInvite = /^[A-Z0-9]{6}$/;

export function inviteFragment(hash: string) {
  return new URLSearchParams(hash.slice(1)).get('code') ?? '';
}

export function parseInvite(value: string, gameId?: string, number = ''): InviteTarget {
  const code = value.trim();
  if (legacyInvite.test(code)) return { code };
  if (gameId && (code === '' || shortInvite.test(code.toUpperCase()))) {
    if (!roomNumber.test(number)) throw new Error('请输入 16 位房间号。');
    return { gameId, number, code: code.toUpperCase() || undefined };
  }
  try {
    const url = canonicalPage(new URL(code, location.origin));
    if (url.origin === location.origin && (code.startsWith('/') || /^https?:\/\//i.test(code))) {
      const [, root, kind, target, shortCode, extra] = url.pathname.replace(/\/$/, '').split('/');
      const game = gameIdFromPath(root);
      if (game && kind === 'room' && extra === undefined && roomNumber.test(target) && (shortCode === undefined || shortInvite.test(shortCode))) {
        return { gameId: game, number: target, code: shortCode };
      }
      const older = url.pathname === '/invite' && inviteFragment(url.hash);
      if (older && legacyInvite.test(older)) return { code: older };
    }
  } catch {
    // Report invalid input below for both malformed and unsupported addresses.
  }
  throw new Error('请输入有效的邀请码或站内邀请链接。');
}

export function checkEntrySession<T>(playerId: string, signal: AbortSignal, work: () => Promise<T>) {
  return changeSession(async () => {
    signal.throwIfAborted();
    const session = await api<Session>('/session', 'GET', undefined, signal);
    if (session.player?.id !== playerId) throw new ApiError('会话已变化，请重试。', 'SESSION_REQUIRED', 401);
    signal.throwIfAborted();
    return work();
  });
}

export async function joinRoom(path: string, input: object, playerId: string, signal: AbortSignal): Promise<JoinedRoom> {
  const room = await api<RoomView>(path, 'POST', input, signal);
  if (room.viewerId !== playerId) throw new ApiError('会话已变化，请重试。', 'SESSION_REQUIRED', 401);
  return { id: room.id, href: roomUrl(room.game.id, room.number, room.status === 'started') };
}

const missingRoom = () => new ApiError('没有可访问的房间。', 'ROOM_NOT_FOUND', 404);
const invalidInvite = () => new ApiError('此邀请无效或已失效。', 'INVALID_INVITE', 404);

export async function resolveRoom(target: InviteTarget, playerId: string, signal: AbortSignal, join: boolean): Promise<JoinedRoom> {
  if ('gameId' in target) {
    const { gameId, number, code } = target;
    const entry = await api<RoomDirectoryEntry>(`/room-directory/${encodeURIComponent(gameId)}/${encodeURIComponent(number)}`, 'GET', undefined, signal)
      .catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'ROOM_NOT_FOUND') return undefined;
        throw error;
      });
    if (entry?.kind === 'member') return { id: entry.roomId, href: roomUrl(gameId, number) };
    if (!join) throw code === undefined ? missingRoom() : invalidInvite();
    signal.throwIfAborted();
    if (code === undefined) {
      if (!entry) throw missingRoom();
      return joinRoom(`/rooms/${entry.room.id}/join`, {}, playerId, signal);
    }
    if (!shortInvite.test(code) || !roomNumber.test(number)) throw invalidInvite();
  } else if (!join || !legacyInvite.test(target.code)) {
    throw invalidInvite();
  }
  return joinRoom('/rooms/join-invite', target, playerId, signal);
}
