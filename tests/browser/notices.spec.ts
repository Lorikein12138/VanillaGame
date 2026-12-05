import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { riskGame } from '../../src/shared/risk-300.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

type Fixture = Awaited<ReturnType<typeof startRoomFixture>>;

async function createMatch(fixture: Fixture, host: Page, friend?: Page) {
  const { origin } = fixture;
  await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
  const players = friend ? [host, friend] : [host];
  await Promise.all(players.map(async (page) => {
    await page.goto(`${origin}/one-more-step/lobby`);
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
  }));
  async function post(page: Page, path: string, data: object) {
    const response = await page.request.post(origin + path, { headers: { origin }, data });
    expect(response.ok()).toBe(true);
    return await response.json() as RoomView;
  }
  const room = await post(host, '/api/rooms', { gameId: riskGame.id, name: '通知牌桌', capacity: 2, visibility: 'public' });
  const roomPath = `/api/rooms/${room.id}`;
  const actions = roomPath + '/actions';
  if (friend) {
    await post(friend, roomPath + '/join', {});
    await post(friend, actions, { action: 'ready', ready: true });
  } else await post(host, actions, { action: 'add-bot' });
  await post(host, actions, { action: 'start', expectedRulesRevision: room.rulesRevision });
  const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
  initial.state.current = 0;
  initial.state.deck = [9, 8, 'freeze', 6, 5];
  initial.state.players[0].numbers = [1];
  initial.state.players[1].numbers = [4];
  initial.state.players.forEach((seat: { opened: boolean }) => { seat.opened = true; });
  initial.state.notices = [{ id: 8, recipient: room.viewerId, kind: 'draw', value: 1 }];
  await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = clock_timestamp(),
    decision_deadline_at = clock_timestamp() + interval '30 seconds' WHERE room_id = $1`,
  [room.id, JSON.stringify(initial.state), room.viewerId]);
  await Promise.all(players.map((page) => page.goto(`${origin}/one-more-step/game/${room.number}`)));
  await expect(host.getByRole('button', { name: '抽一张' })).toBeVisible();
  return actions;
}

test('broadcasts public draws and targets to both players, and keeps only the newest three notices', async ({ page, browser }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const friend = await browser.newPage({ viewport: page.viewportSize()! });
  const ownToast = page.locator('.app-notice');
  const friendToast = friend.locator('.app-notice');
  try {
    await createMatch(fixture, page, friend);
    await expect(friend.getByRole('heading', { name: '通知牌桌' })).toBeVisible();
    await expect(ownToast).toHaveCount(0);
    await page.getByRole('button', { name: '抽一张' }).click();

    const firstMessage = /抽到 5 点。/;
    await expect(ownToast.filter({ hasText: firstMessage })).toHaveCount(1);
    await expect(friendToast.filter({ hasText: firstMessage })).toHaveCount(1);
    for (const member of [page, friend]) {
      const batch = member.locator('.table-notices');
      await expect(batch).toContainText(firstMessage);
      const panel = await member.locator('.room-workspace').boundingBox();
      const notice = await batch.boundingBox();
      expect(notice!.y).toBeGreaterThanOrEqual(panel!.y + panel!.height);
    }
    const lastDraw = (member: Page) => member.getByRole('group', { name: '最近抽到的牌' }).locator('.risk-last-drawer');
    const hostName = await lastDraw(page).textContent();
    expect(hostName).toMatch(/游客/);
    await expect(lastDraw(friend)).toHaveText(hostName!);
    await friend.getByRole('button', { name: '抽一张' }).click();
    await expect(ownToast.filter({ hasText: '抽到 6 点。' })).toHaveCount(1);
    await expect(lastDraw(page)).not.toHaveText(hostName!);
    const friendName = await lastDraw(page).textContent();
    await page.getByRole('button', { name: '抽一张' }).click();
    await expect(ownToast).toHaveCount(3);
    await expect(ownToast.filter({ hasText: '抽到冰冻卡。' })).toHaveCount(1);
    await page.getByRole('button', { name: /^选择 玩家|^选择 游客/ }).click();
    const frozen = `${hostName}对${friendName}使用冰冻卡。`;
    await expect(friendToast.filter({ hasText: frozen })).toHaveCount(1);
    await expect(ownToast).toHaveCount(3);
    await expect(ownToast.filter({ hasText: firstMessage })).toHaveCount(0);
    await expect(lastDraw(friend)).toHaveText(hostName!);
    const tableBounds = () => page.locator('.room-workspace').evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x: x + scrollX, y: y + scrollY, width, height };
    });
    const withNotices = await tableBounds();
    await expect(ownToast).toHaveCount(0, { timeout: 4800 });
    expect(await tableBounds()).toEqual(withNotices);
    await friend.reload();
    await expect(friend.getByRole('heading', { name: '通知牌桌' })).toBeVisible();
    await expect(friendToast).toHaveCount(0);

    await page.getByRole('button', { name: '退出游戏' }).click();
    const details = page.getByRole('dialog', { name: '确认退出游戏' });
    await expect(details).toBeVisible();
    await details.evaluate((element) => { element.style.marginBlockStart = '0'; });
    await page.route('**/exit-game', (route) => route.fulfill({ status: 400, json: { message: '退出请求失败。' } }), { times: 1 });
    await details.getByRole('button', { name: '确认退出' }).click();
    await expect(ownToast).toHaveText('退出请求失败。');
    await expect(details).toBeVisible();
    expect(await ownToast.evaluate((notice) => {
      const layer = notice.parentElement!;
      const box = notice.getBoundingClientRect();
      layer.style.pointerEvents = 'auto';
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      layer.style.pointerEvents = '';
      return hit === notice;
    })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(details).toBeHidden();
  } finally {
    await Promise.all([page.context().close(), friend.context().close()]);
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('reports repeated failed moves without shifting the canvas, and leaves unknown outcomes retryable', async ({ page }) => {
  const fixture = await startRoomFixture(true, 'registered');
  try {
    if (page.viewportSize()?.width === 320) await page.setViewportSize({ width: 320, height: 568 });
    const actions = await createMatch(fixture, page);
    const canvas = page.locator('.risk-table');
    const draw = page.getByRole('button', { name: '抽一张' });
    const toast = page.locator('.app-notice');
    await expect(page.getByRole('progressbar')).toBeVisible();
    await page.locator('.route-view').evaluate((view) => Promise.all(view.getAnimations().map(({ finished }) => finished)));
    const before = await canvas.boundingBox();
    const drawBefore = await draw.boundingBox();
    await page.route(`**${actions}`, (route) => route.fulfill({ status: 400, json: { message: '这一步无法提交。' } }), { times: 2 });
    for (let attempt = 0; attempt < 2; attempt++) {
      await draw.click();
      await expect(toast).toHaveText('这一步无法提交。');
      expect(await canvas.boundingBox()).toEqual(before);
      expect(await draw.boundingBox()).toEqual(drawBefore);
      const appeared = performance.now();
      await expect(toast).toHaveCount(0, { timeout: 4400 });
      expect(performance.now() - appeared).toBeGreaterThan(2600);
    }
    await page.route(`**${actions}`, (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
    await draw.click();
    const pendingError = canvas.getByRole('alert');
    await expect(pendingError).toContainText('未能确认操作结果');
    await expect(toast).toHaveCount(0);
    const retry = page.getByRole('button', { name: '重试操作' });
    await expect(retry).toBeVisible();
    expect(await canvas.boundingBox()).toEqual(before);
    expect(await draw.boundingBox()).toEqual(drawBefore);
    await page.clock.install();
    await page.clock.fastForward(3500);
    await expect(pendingError).toBeVisible();
    await expect(retry).toBeVisible();
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('native constraints preserve focused error fields when motion is reduced', async ({ page }) => {
  const fixture = await startRoomFixture(true, 'registered');
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(fixture.origin + '/login');
    const email = page.getByRole('textbox', { name: '邮箱' });
    const login = page.getByRole('button', { name: '登录', exact: true });
    const toast = page.locator('.app-notice');
    await login.click();
    await expect(email).toBeFocused();
    await expect(email).toHaveAttribute('aria-invalid', 'true');
    await expect(toast).toHaveText(await email.evaluate((input: HTMLInputElement) => input.validationMessage));
    await expect(toast).toHaveCSS('animation-name', 'none');
    await expect(page).toHaveURL(fixture.origin + '/login');
    await email.fill('player@example.com');
    await expect(email).not.toHaveAttribute('aria-invalid');
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});
