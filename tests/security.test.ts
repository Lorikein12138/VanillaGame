import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/server/config.ts';
import { checkPassword, decryptSecret, digestToken, encryptSecret, hashPassword, newToken, secretKey } from '../src/server/security.ts';

test('password hashing uses distinct salts and constant-time verification', async () => {
  const password = 'test database password';
  const [first, second] = await Promise.all([hashPassword(password), hashPassword(password)]);
  assert.notEqual(first, second);
  assert.equal(await checkPassword(password, first), true);
  assert.equal(await checkPassword(password + '!', first), false);
  assert.equal(await checkPassword(password, 's1:abc:invalid'), false);
});

test('session and email token digests are independent of plaintext representation', () => {
  const first = newToken();
  const second = newToken();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  assert.match(digestToken(first), /^[0-9a-f]{64}$/);
  assert.notEqual(digestToken(first), digestToken(second));
});

test('SMTP secrets are encrypted with unique nonces and authenticated', () => {
  const key = secretKey('12'.repeat(32));
  const first = encryptSecret('smtp fixture', key);
  const second = encryptSecret('smtp fixture', key);
  assert.notEqual(first, second);
  assert.equal(decryptSecret(first, key), 'smtp fixture');
  assert.throws(() => decryptSecret(first, secretKey('34'.repeat(32))));
  const tampered = Buffer.from(first, 'base64url');
  tampered[10] ^= 0xff;
  assert.throws(() => decryptSecret(tampered.toString('base64url'), key));
  assert.throws(() => secretKey('short'));
});

test('production cookies follow the configured public URL and local HTTP remains available', () => {
  const config = { DATABASE_URL: 'postgres://fixture', NODE_ENV: 'production' };
  assert.equal(readConfig(config).secureCookie, false);
  assert.equal(readConfig({ ...config, PUBLIC_URL: 'https://games.example.com' }).secureCookie, true);
  assert.throws(() => readConfig({ ...config, PUBLIC_URL: 'http://games.example.com' }));
  assert.throws(() => readConfig({ ...config, PUBLIC_URL: 'https://games.example.com/path' }));
  assert.throws(() => readConfig({ ...config, ADMIN_EMAIL: 'admin@example.com' }));
});
