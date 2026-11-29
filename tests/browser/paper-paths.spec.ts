import { expect, test as base } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { paperPaths } from '../../src/shared/paper-paths.ts';
import type { RoomView } from '../../src/shared/platform.ts';
import { center, pointer } from '../fixtures/browser-pointer.ts';
import { paperPosition } from '../fixtures/paper-paths.ts';
import type { PaperState } from '../fixtures/paper-paths.ts';
import { fixtureAdmin, startRoomFixture } from '../fixtures/rooms.ts';

const board = (page: Page) => page.getByRole('region', { name: '对局', exact: true });
const hand = (page: Page) => board(page).getByRole('group', { name: '手牌' });
const card = (page: Page, name: string) => hand(page).getByRole('button', { name, exact: true });
const lane = (page: Page, side: 'left' | 'right') => board(page).locator(`[data-target="${side}"]`);
const chooser = (page: Page) => board(page).getByRole('group', { name: /选择路线$/ });

const test = base.extend<{ secondSeat: Page; startingHands: PaperState['hands'] }>({
  startingHands: [[
    ['clay-1-1', 'moss-4-1', 'clay-block', 'wheat-1-1', 'indigo-2-1', 'clay-3-2', 'wheat-5-1'],
    ['moss-1-1', 'clay-2-1', 'indigo-6-1'],
  ], { option: true }],
  secondSeat: async ({ page, browser, isMobile, startingHands }, use) => {
    const fixture = await startRoomFixture(true, 'registered');
    const friendContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
    const friend = await friendContext.newPage();
    const origin = fixture.origin;
    const post = (member: Page, path: string, data: object) =>
      member.request.post(`${origin}/api${path}`, { data, headers: { origin } });
    try {
      const admin = await post(page, '/auth/login', fixtureAdmin);
      expect(admin.ok()).toBe(true);
      const enabled = await page.request.patch(`${origin}/api/admin/games/${paperPaths.id}`, { headers: { origin }, data: { enabled: true } });
      expect(enabled.ok()).toBe(true);
      const logout = await post(page, '/auth/logout', {});
      expect(logout.ok()).toBe(true);
      for (const response of await Promise.all([page, friend].map((member) => post(member, '/auth/guest', {})))) {
        expect(response.ok()).toBe(true);
      }
      const create = await post(page, '/rooms', { name: '纸路双线验收桌', gameId: paperPaths.id, visibility: 'public', capacity: 2 });
      expect(create.status()).toBe(201);
      const { id } = await create.json() as RoomView;
      expect((await post(friend, `/rooms/${id}/join`, {})).ok()).toBe(true);
      expect((await post(friend, `/rooms/${id}/actions`, { action: 'ready', ready: true })).ok()).toBe(true);
      const start = await post(page, `/rooms/${id}/actions`, { action: 'start' });
      expect(start.ok()).toBe(true);
      const opened = await start.json() as RoomView;
      expect(opened.match?.view.cardPlay?.hand).toHaveLength(5);
      await fixture.pool.query('UPDATE matches SET state = $2::jsonb WHERE room_id = $1', [id, JSON.stringify(paperPosition({
        hands: startingHands,
      }))]);
      await Promise.all([page, friend].map((member) => member.goto(`${origin}/?view=room&id=${id}`)));
      await expect(hand(page).getByRole('button').first()).toBeVisible();
      await expect(lane(friend, 'right').getByRole('img', { name: '苔绿 1' })).toBeVisible();
      await use(friend);
    } finally {
      try {
        await Promise.all([friendContext.close(), page.context().close()]);
      } finally {
        await fixture.close();
      }
    }
  },
});

async function pickUp(page: Page, isMobile: boolean, source: Locator, target: Locator) {
  const input = await pointer(page, isMobile);
  await target.scrollIntoViewIfNeeded();
  const from = await center(source);
  const to = await center(target);
  await input.start(from);
  await input.move({ x: from.x, y: from.y - 24 });
  await input.move(to);
  return input;
}

function trackMoves(page: Page) {
  const moves: unknown[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/actions')) moves.push(request.postDataJSON().move);
  });
  return moves;
}

test('uses left and right drops, rejects invalid gestures and sends a forced draw through SSE', async ({ page, secondSeat, isMobile }) => {
  const sent = trackMoves(page);
  const friendSent = trackMoves(secondSeat);
  for (const member of [page, secondSeat]) {
    expect(await member.evaluate(() => document.documentElement.scrollWidth)).toBe(member.viewportSize()!.width);
    await expect(board(member).getByRole('list', { name: '各席余牌' })).toContainText('7 张');
    await expect.poll(() => board(member).locator('.paper-stock img')
      .evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  }
  await expect(hand(secondSeat).getByRole('button')).toHaveCount(0);
  await expect(hand(secondSeat).getByRole('img', { name: /麦黄/ })).toHaveCount(0);
  const invalid = await pickUp(page, isMobile, card(page, '苔绿 4'), lane(page, 'left'));
  await expect(page.locator('.card-preview')).toBeVisible();
  await expect(lane(page, 'left')).not.toHaveAttribute('data-over', 'true');
  await invalid.end();
  await expect(page.locator('.card-preview')).toHaveCount(0);
  expect(sent).toHaveLength(0);

  const left = await pickUp(page, isMobile, card(page, '陶红 1'), lane(page, 'left'));
  await expect(lane(page, 'left')).toHaveAttribute('data-over', 'true');
  await expect(lane(page, 'right')).not.toHaveAttribute('data-over', 'true');
  await left.end();
  await expect(card(secondSeat, '苔绿 1')).toBeEnabled();
  expect(sent).toEqual([{ type: 'play', cardId: 'clay-1-1', lane: 'left' }]);
  const right = await pickUp(secondSeat, isMobile, card(secondSeat, '苔绿 1'), lane(secondSeat, 'right'));
  await expect(lane(secondSeat, 'right')).toHaveAttribute('data-over', 'true');
  await right.end();
  await expect(card(page, '陶红 封路')).toBeEnabled();
  expect(friendSent).toEqual([{ type: 'play', cardId: 'moss-1-1', lane: 'right' }]);

  const seal = card(page, '陶红 封路');
  await expect(seal.locator('.paper-mark')).toHaveText('封');
  if (isMobile) await seal.tap(); else await seal.click();
  await expect(lane(secondSeat, 'left')).toContainText('本回合封锁');
  await expect(chooser(page)).toHaveCount(0);
  expect(sent).toEqual([{ type: 'play', cardId: 'clay-1-1', lane: 'left' }, { type: 'play', cardId: 'clay-block', lane: 'left' }]);
  await expect(hand(secondSeat).getByRole('button')).toHaveCount(0);
  await board(secondSeat).getByRole('button', { name: '摸一张并结束回合' }).click();
  await expect(lane(page, 'left')).not.toContainText('本回合封锁');
  await expect(board(page).getByRole('status')).toHaveText('轮到你');
  expect(friendSent.at(-1)).toEqual({ type: 'draw' });
  if (isMobile) {
    await hand(page).evaluate((element) => { element.scrollLeft = 0; });
    const input = await pointer(page, true);
    const from = await center(card(page, '苔绿 4'));
    await input.start(from);
    await input.move({ x: from.x - 62, y: from.y });
    await input.end();
    await expect.poll(() => hand(page).evaluate((element) => element.scrollLeft)).toBeGreaterThan(12);
    expect(sent).toHaveLength(2);
  }
  await board(page).getByText('玩法规则', { exact: true }).click();
  await expect(board(page).getByText(/数字牌可跟同色或同数字/)).toBeVisible();
});

test('dual-route taps and keyboard selection focus the first route and restore focus on cancel', async ({ page, secondSeat, isMobile }) => {
  const sent = trackMoves(page);
  const dual = card(page, '陶红 1');
  if (isMobile) await dual.tap(); else await dual.click();
  const left = chooser(page).getByRole('button', { name: '出到左路' });
  const right = chooser(page).getByRole('button', { name: '出到右路' });
  await expect(left).toBeFocused();
  await expect(lane(page, 'left')).toHaveAttribute('data-available', 'true');
  await expect(lane(page, 'right')).toHaveAttribute('data-available', 'true');
  await page.keyboard.press('Escape');
  await expect(chooser(page)).toHaveCount(0);
  await expect(dual).toBeFocused();
  await dual.press('Space');
  await chooser(page).getByRole('button', { name: '取消选牌' }).click();
  await expect(dual).toBeFocused();
  expect(sent).toHaveLength(0);
  await dual.press('Enter');
  const other = card(page, '麦黄 1');
  if (isMobile) await other.tap(); else await other.click();
  await expect(other).toHaveAttribute('aria-pressed', 'true');
  await expect(left).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(right).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(chooser(page)).toHaveCount(0);
  await expect(lane(secondSeat, 'right').getByRole('img', { name: '麦黄 1' })).toBeVisible();
  expect(sent).toEqual([{ type: 'play', cardId: 'wheat-1-1', lane: 'right' }]);
});

test.describe('new special cards', () => {
  test.use({ startingHands: [[
    ['clay-link', 'wheat-reroute', 'indigo-3-1'], ['wheat-link', 'moss-reroute', 'clay-4-1'],
  ], { scope: 'test' }] });

  test('restores a pending link on reload and limits reroute to its bonus lane', async ({ page, secondSeat, isMobile }) => {
    const sent = trackMoves(page);
    await card(page, '陶红 连行').press('Enter');
    await expect(board(page).getByRole('status')).toContainText('仅可打到右路');
    await expect(lane(secondSeat, 'right')).toContainText('连行目标');
    await page.reload();
    const reroute = card(page, '麦黄 改道');
    await expect(reroute).toBeEnabled();
    await expect(lane(page, 'right')).toContainText('连行目标');
    const invalid = await pickUp(page, isMobile, reroute, lane(page, 'left'));
    await expect(lane(page, 'left')).not.toHaveAttribute('data-available', 'true');
    await invalid.end();
    expect(sent).toEqual([{ type: 'play', cardId: 'clay-link', lane: 'left' }]);
    if (isMobile) await reroute.tap(); else await reroute.click();
    await expect(lane(secondSeat, 'right').getByRole('img', { name: '麦黄 改道' })).toBeVisible();
    await card(secondSeat, '麦黄 连行').press('Enter');
    await expect(lane(secondSeat, 'left')).toContainText('连行目标');
    await board(secondSeat).getByRole('button', { name: '结束连行' }).click();
    await expect(board(page).getByRole('status')).toHaveText('轮到你');
    await expect(lane(page, 'left')).not.toContainText('连行目标');
  });
});
