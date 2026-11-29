import { randomUUID } from 'node:crypto';
import { expect, test as base } from '@playwright/test';
import type { Locator, Page, Request } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { cardGame, cardLabel, cardPlayModule, playCard, tidyTable } from '../fixtures/card-play.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

const board = (page: Page) => page.getByRole('region', { name: '对局', exact: true });
const hand = (page: Page) => board(page).getByRole('group', { name: '手牌' });
const card = (page: Page, seat: number, index: number) => hand(page).getByRole('button', { name: cardLabel(seat, index) });
const drop = (page: Page) => board(page).locator('.card-drop');
const preview = (page: Page) => page.locator('.card-preview');
const actionRoute = '**/api/rooms/*/actions';
const moveCommand = (expectedRevision: number, move: object) => ({ action: 'move', expectedRevision, move, commandId: randomUUID() });

type Point = { x: number; y: number };

async function center(locator: Locator): Promise<Point> {
  await locator.scrollIntoViewIfNeeded();
  const bounds = await locator.boundingBox();
  expect(bounds).not.toBeNull();
  return { x: Math.round(bounds!.x + bounds!.width / 2), y: Math.round(bounds!.y + bounds!.height / 2) };
}

async function pointer(page: Page, isMobile: boolean) {
  const cdp = isMobile ? await page.context().newCDPSession(page) : undefined;
  let position: Point;
  return {
    async start(point: Point) {
      position = point;
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      else {
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();
      }
    },
    async move(point: Point) {
      if (cdp) {
        for (const fraction of [.25, .5, .75, 1]) {
          const next = {
            x: Math.round(position.x + (point.x - position.x) * fraction),
            y: Math.round(position.y + (point.y - position.y) * fraction),
          };
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [next] });
        }
      } else await page.mouse.move(point.x, point.y, { steps: 4 });
      position = point;
    },
    async end() {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await page.mouse.up();
    },
    async addFinger(point: Point) {
      await cdp!.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
        { ...position, id: 0 }, { ...point, id: 1 },
      ] });
    },
    async cancel() {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      else {
        await page.keyboard.press('Escape');
        await page.mouse.up();
      }
    },
  };
}

interface CardRoom {
  friend: Page;
  room: RoomView;
  action(member: Page, data: object): ReturnType<Page['request']['post']>;
  snapshot(member: Page): Promise<RoomView>;
}

const test = base.extend<{ cardRoom: CardRoom }>({
  cardRoom: async ({ page, browser, isMobile }, use) => {
    const fixture = await startRoomFixture(true, [cardPlayModule]);
    const friendContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
    const friend = await friendContext.newPage();
    const { origin } = fixture;
    const post = (member: Page, path: string, data: object) => member.request.post(`${origin}/api${path}`, { data, headers: { origin } });
    try {
      await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [cardGame.id]);
      for (const response of await Promise.all([post(page, '/auth/guest', {}), post(friend, '/auth/guest', {})])) {
        expect(response.status()).toBe(200);
      }
      const created = await post(page, '/rooms', { name: '纸片试验房', gameId: cardGame.id, visibility: 'public', capacity: 2 });
      expect(created.status()).toBe(201);
      const { id } = await created.json() as RoomView;
      const action = (member: Page, data: object) => post(member, `/rooms/${id}/actions`, data);
      expect((await post(friend, `/rooms/${id}/join`, {})).status()).toBe(200);
      expect((await action(friend, { action: 'ready', ready: true })).status()).toBe(200);
      const started = await action(page, { action: 'start' });
      expect(started.status()).toBe(200);
      const room = await started.json() as RoomView;
      const snapshot = async (member: Page) => {
        const response = await member.request.get(`${origin}/api/rooms/${id}`);
        expect(response.status()).toBe(200);
        return await response.json() as RoomView;
      };
      await Promise.all([page, friend].map(async (member) => {
        await member.goto(`${origin}/?view=room&id=${id}`);
        await expect(board(member)).toContainText('已出牌 0 张');
      }));
      await use({ friend, room, action, snapshot });
    } finally {
      try {
        await Promise.all([friendContext.close(), page.context().close()]);
      } finally {
        await fixture.close();
      }
    }
  },
});

function submissions(page: Page) {
  const sent: Record<string, unknown>[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/actions')) sent.push(request.postDataJSON());
  });
  return sent;
}

function expectCommand(command: unknown, expectedRevision: number, move: object) {
  expect(command).toEqual({
    action: 'move', move, expectedRevision,
    commandId: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  });
}

async function pickUp(page: Page, input: Awaited<ReturnType<typeof pointer>>, index = 0) {
  const start = await center(card(page, 1, index));
  const target = await center(drop(page));
  await input.start(start);
  await input.move({ x: start.x, y: start.y - 24 });
  await input.move(target);
  await expect(drop(page)).toHaveText('松手出牌');
  await expect(preview(page)).toHaveAttribute('aria-hidden', 'true');
  return { start, target };
}

test('keeps hands private and commits only a valid drop', async ({ page, isMobile, cardRoom: { friend, room, action, snapshot } }) => {
  const sent = submissions(page);
  const friendSent = submissions(friend);
  const input = await pointer(page, isMobile);
  const friendInput = await pointer(friend, isMobile);
  const viewerRooms = await Promise.all([snapshot(page), snapshot(friend)]);
  for (const [index, member] of [page, friend].entries()) {
    const own = index + 1;
    const other = 2 - index;
    const match = viewerRooms[index].match!;
    expect(match.view.cardPlay?.hand).toHaveLength(9);
    expect(JSON.stringify(match)).toContain(cardLabel(own, 0));
    expect(JSON.stringify(match)).not.toContain(cardLabel(other, 0));
    await expect(hand(member)).toContainText(cardLabel(own, 0));
    await expect(board(member)).not.toContainText(cardLabel(other, 0));
    expect(await member.evaluate(() => document.documentElement.scrollWidth)).toBe(member.viewportSize()!.width);
  }
  await expect(board(page).getByRole('button', { name: '整理牌桌' })).toBeEnabled();
  await expect(board(page).getByRole('button', { name: /^出牌 / })).toHaveCount(0);
  await expect(card(page, 1, 0)).toHaveCSS('min-height', '60px');
  await expect(card(page, 1, 0)).toHaveCSS('border-top-width', '2px');
  await expect(hand(friend).getByRole('button')).toHaveCount(0);
  const foreign = await action(friend, moveCommand(room.revision, playCard(1, 0)));
  expect(foreign.status()).toBe(409);
  expect(await foreign.json()).toMatchObject({ code: 'INVALID_MOVE' });
  const wrongOwner = await action(page, moveCommand(room.revision, playCard(2, 0)));
  expect(wrongOwner.status()).toBe(409);
  expect(await wrongOwner.json()).toMatchObject({ code: 'INVALID_MOVE' });
  const emptyTarget = await center(hand(friend).getByText(cardLabel(2, 0)));
  await friendInput.start(emptyTarget);
  await friendInput.move({ x: emptyTarget.x, y: emptyTarget.y - 35 });
  await friendInput.end();
  await expect(preview(friend)).toHaveCount(0);
  expect(friendSent).toHaveLength(0);

  for (const index of [7, 8]) {
    const unavailable = hand(page).getByText(cardLabel(1, index), { exact: true });
    await expect(card(page, 1, index)).toHaveCount(0);
    const point = await center(unavailable);
    await input.start(point);
    await input.move({ x: point.x, y: point.y - 35 });
    await input.end();
    await expect(preview(page)).toHaveCount(0);
  }
  const { start, target } = await pickUp(page, input);
  expect(start.y).toBeLessThan(page.viewportSize()!.height);
  expect(target.y).toBeGreaterThan(0);
  await input.move({ x: target.x, y: target.y - 48 });
  await expect(drop(page)).toHaveText('拖到这里出牌');
  await input.end();
  await expect(preview(page)).toHaveCount(0);
  await pickUp(page, input);
  await input.cancel();
  await expect(preview(page)).toHaveCount(0);
  expect(sent).toHaveLength(0);

  if (isMobile) {
    const { target } = await pickUp(page, input);
    await input.addFinger({ x: target.x + 20, y: target.y + 4 });
    await expect(preview(page)).toHaveCount(0);
    await input.end();
    expect(sent).toHaveLength(0);

    const centerCard = await center(card(page, 1, 0));
    const before = await hand(page).evaluate((element) => element.scrollLeft);
    await input.start(centerCard);
    await input.move({ x: centerCard.x - 78, y: centerCard.y });
    await input.end();
    await expect.poll(() => hand(page).evaluate((element) => element.scrollLeft)).toBeGreaterThan(before + 20);
    await expect(preview(page)).toHaveCount(0);
    expect(sent).toHaveLength(0);
    await hand(page).evaluate((element) => { element.scrollLeft = 0; });
  }

  await pickUp(page, input);
  await input.end();
  await expect(board(page)).toContainText('已出牌 1 张');
  await expect(board(friend)).toContainText('已出牌 1 张');
  await expect(hand(page)).not.toContainText(cardLabel(1, 0));
  await expect(preview(page)).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expectCommand(sent[0], room.revision, playCard(1, 0));
});

test('supports tap and keyboard, locks pending moves and retries the same command', async ({ page, isMobile, cardRoom: { friend, room } }) => {
  const sent = submissions(page);
  const sentByFriend = submissions(friend);
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(actionRoute, async (route) => {
    requested.resolve();
    await release.promise;
    const committed = await route.fetch();
    try {
      expect(committed.status()).toBe(200);
      await route.abort();
    } finally {
      await committed.dispose();
    }
  }, { times: 1 });
  try {
    if (isMobile) await card(page, 1, 0).tap();
    else await card(page, 1, 0).click();
    await requested.promise;
    await expect(card(page, 1, 1)).toBeDisabled();
    await expect(board(page).getByRole('button', { name: '整理牌桌' })).toBeDisabled();
    const point = await center(card(page, 1, 1));
    const input = await pointer(page, isMobile);
    await input.start(point);
    await input.move({ x: point.x, y: point.y - 38 });
    await input.end();
    expect(sent).toHaveLength(1);
  } finally {
    release.resolve();
  }
  await expect(board(page).getByRole('alert')).toContainText('未能确认操作结果');
  await expect(board(friend)).toContainText('已出牌 1 张');
  await board(page).getByRole('button', { name: '重试操作' }).click();
  await expect(board(page).getByRole('alert')).toHaveCount(0);
  await expect(board(page)).toContainText('已出牌 1 张');
  expect(sent).toEqual([sent[0], sent[0]]);
  expectCommand(sent[0], room.revision, playCard(1, 0));

  const enter = card(friend, 2, 0);
  await enter.focus();
  await expect(enter).toBeFocused();
  await enter.press('Enter');
  await expect(board(page)).toContainText('已出牌 2 张');
  expect(sentByFriend).toHaveLength(1);
  expectCommand(sentByFriend[0], room.revision + 1, playCard(2, 0));
  const space = card(page, 1, 1);
  await space.focus();
  await expect(space).toBeFocused();
  await space.press('Space');
  await expect(board(friend)).toContainText('已出牌 3 张');
  expect(sent).toHaveLength(3);
  expectCommand(sent[2], room.revision + 2, playCard(1, 1));

  await card(friend, 2, 1).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(board(friend)).toContainText('胜利');
  await expect(board(page)).toContainText('落败');
  expect(sentByFriend).toHaveLength(2);
  await expect(hand(page).getByRole('button')).toHaveCount(0);
  await expect(hand(page)).toContainText(cardLabel(1, 2));
});

test('cancels on a newer revision or pause, and refreshes after a stale submission', async ({ page, isMobile, cardRoom: { room, action } }) => {
  const input = await pointer(page, isMobile);
  const sent = submissions(page);
  const refreshes: Request[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === `/api/rooms/${room.id}`) refreshes.push(request);
  });

  await pickUp(page, input);
  const revised = await action(page, moveCommand(room.revision, tidyTable));
  expect(revised.status()).toBe(200);
  const first = await revised.json() as RoomView;
  await expect(board(page)).toContainText('整理 1 次');
  await expect(preview(page)).toHaveCount(0);
  await input.end();
  expect(sent).toHaveLength(0);

  await page.route(actionRoute, async (route) => {
    expect((await action(page, moveCommand(first.revision, tidyTable))).status()).toBe(200);
    const stale = await route.fetch();
    try {
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({ code: 'STALE_REVISION' });
      await route.fulfill({ response: stale });
    } finally {
      await stale.dispose();
    }
  }, { times: 1 });
  await pickUp(page, input);
  await input.end();
  await expect(board(page).getByRole('alert')).toContainText('对局有更新');
  await expect(board(page)).toContainText('已出牌 0 张 · 整理 2 次');
  expect(refreshes).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expectCommand(sent[0], first.revision, playCard(1, 0));

  await pickUp(page, input);
  const paused = await action(page, { action: 'pause', commandId: randomUUID(), expectedRevision: first.revision + 1 });
  expect(paused.status()).toBe(200);
  await expect(board(page)).toHaveCount(0);
  await expect(preview(page)).toHaveCount(0);
  await input.end();
  expect(sent).toHaveLength(1);
});
