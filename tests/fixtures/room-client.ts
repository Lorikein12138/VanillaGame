import assert from 'node:assert/strict';
import type { MatchBinding, RoomView, Session } from '../../src/shared/platform.ts';

export function client(origin: string) {
  let cookie = '';
  async function request(path: string, method = 'GET', body?: object) {
    const response = await fetch(`${origin}/api${path}`, {
      method,
      headers: { origin, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0];
    return response;
  }
  async function guest() {
    const response = await request('/auth/guest', 'POST', {});
    assert.equal(response.status, 200);
    return (await response.json() as Session).player!;
  }
  async function* events(id: string, generation: number, signal: AbortSignal, binding?: MatchBinding) {
    const url = new URL(`/api/rooms/${id}/events?generation=${generation}`, origin);
    if (binding) {
      url.searchParams.set('matchId', binding.matchId);
      url.searchParams.set('presenceGeneration', String(binding.presenceGeneration));
    }
    const response = await fetch(url, {
      headers: { cookie }, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
    let received = '';
    for await (const text of response.body!.pipeThrough(new TextDecoderStream())) {
      received += text;
      let end: number;
      while ((end = received.indexOf('\n\n')) >= 0) {
        const message = received.slice(0, end);
        received = received.slice(end + 2);
        const match = /^event: ([^\n]+)\ndata: (.+)$/.exec(message);
        if (match) yield { event: match[1], data: JSON.parse(match[2]) };
      }
    }
  }
  return {
    request, guest, events,
    room: (room: RoomView) => request(`/rooms/${room.id}`),
    action: (room: RoomView, input: object) => request(`/rooms/${room.id}/actions`, 'POST', input),
  };
}

export async function expectError(awaited: Promise<Response>, status: number, code: string) {
  const response = await awaited;
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}
