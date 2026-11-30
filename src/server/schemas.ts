import { z } from 'zod';
import { limits } from '../shared/platform.ts';

export const jsonBodyLimit = 8_192;
export const maxRulesRevision = 2_147_483_647;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const emailAddress = z.string().trim().max(254).toLowerCase().pipe(z.email());
export const displayName = z.string().trim().min(1).max(limits.name).regex(/^[^\p{Cc}]+$/u);
export const password = z.string().min(limits.passwordMin).max(limits.passwordMax);
export const credentials = z.strictObject({ email: emailAddress, password });
export const invalidCredentials = () => new HttpError(401, 'INVALID_CREDENTIALS', '邮箱或密码不正确。');
export const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const empty = z.strictObject({});

export function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new HttpError(400, 'INVALID_INPUT', '请检查输入内容和长度。');
  }
  return result.data;
}
