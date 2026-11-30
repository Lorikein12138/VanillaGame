import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const keyLength = 64;
const scryptOptions = { N: 32_768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const secretScope = Buffer.from('vanillagame:smtp:v1');
export const dummyPasswordHash = `s1:${Buffer.alloc(16).toString('base64url')}:${Buffer.alloc(keyLength).toString('base64url')}`;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, scryptOptions, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `s1:${salt.toString('base64url')}:${key.toString('base64url')}`;
}

export async function checkPassword(password: string, stored: string) {
  const [version, salt, key] = stored.split(':');
  if (version !== 's1' || !salt || !key) return false;
  const actualSalt = Buffer.from(salt, 'base64url');
  const expectedKey = Buffer.from(key, 'base64url');
  if (actualSalt.length !== 16 || expectedKey.length !== keyLength) return false;
  return timingSafeEqual(await derive(password, actualSalt), expectedKey);
}

export function newToken() {
  return randomBytes(32).toString('base64url');
}

export function digestToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function secretKey(value: string) {
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error('SETTINGS_ENCRYPTION_KEY 必须是 64 个十六进制字符。');
  }
  return Buffer.from(value, 'hex');
}

export function encryptSecret(value: string, key: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(secretScope);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url');
}

export function decryptSecret(value: string, key: Buffer) {
  const data = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)).setAAD(secretScope);
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}
