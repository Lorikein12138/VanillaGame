import { randomInt } from 'node:crypto';
import type { PoolClient } from 'pg';
import { HttpError } from './schemas.ts';
import { digestToken } from './security.ts';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function randomRoomCode(length: number) {
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
}

export const roomInviteDigest = (roomId: string, code: string) => digestToken(`${roomId}:${code}`);

export async function issueRoomInvite(client: PoolClient, roomId: string) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = randomRoomCode(6);
    const digest = roomInviteDigest(roomId, code);
    const result = await client.query(`INSERT INTO room_invite_codes (room_id, digest) VALUES ($1, $2)
      ON CONFLICT DO NOTHING`, [roomId, digest]);
    if (result.rowCount === 0) continue;
    await client.query('UPDATE rooms SET invitation_digest = $2 WHERE id = $1', [roomId, digest]);
    return code;
  }
  throw new HttpError(503, 'INVITE_UNAVAILABLE', '暂时无法生成邀请码，请重试。');
}
