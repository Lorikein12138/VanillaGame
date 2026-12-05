import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { riskGame } from '../../src/shared/risk-300.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

type Fixture = Awaited<ReturnType<typeof startRoomFixture>>;

async function createMatch(fixture: Fixture, host: Page, friend?: Page, fullHand = false) {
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
  initial.state.players[0].numbers = fullHand ? [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12] : [1];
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

async function tableLayout(page: Page) {
  return page.locator('.room-workspace').evaluate((workspace) => {
    function position(element: Element) {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }
    return {
      workspace: position(workspace),
      canvas: position(workspace.querySelector('.risk-table')!),
      hand: position(workspace.querySelector('.risk-table > .risk-hand-seat')!),
      action: position(workspace.querySelector('.risk-action-slot')!),
      deck: position(workspace.querySelector('.risk-deck')!),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
    };
  });
}

async function expectTouchControl(control: Locator) {
  await expect(control).toBeInViewport({ ratio: 1 });
  const { width, height } = (await control.boundingBox())!;
  expect(width).toBeGreaterThanOrEqual(44);
  expect(height).toBeGreaterThanOrEqual(44);
}

test('broadcasts public draws and targets to both players, and keeps only the newest three notices', async ({ page, browser }) => {
  const fixture = await startRoomFixture(true, 'registered');
  if (page.viewportSize()?.width === 320) await page.setViewportSize({ width: 320, height: 568 });
  const friend = await browser.newPage({ viewport: page.viewportSize()! });
  const ownToast = page.locator('.app-notice');
  const friendToast = friend.locator('.app-notice');
  try {
    await page.route(/\/risk-300-[^/]+\.css$/, async (route) => {
      // Keep the room header visible before the separate game stylesheet arrives.
      await new Promise((resolve) => setTimeout(resolve, 250));
      await route.continue();
    }, { times: 1 });
    await page.addInitScript(() => {
      const audit = { frames: 0, shifted: [] as DOMRectInit[], headerPositions: new Set<string>() };
      Reflect.set(window, 'tableFrameAudit', audit);
      function inspect() {
        const table = document.querySelector('.room-workspace[data-fixed-table="true"]');
        if (table) {
          const { x, y, width, height } = table.getBoundingClientRect();
          audit.frames++;
          if (x || y || width !== innerWidth || height !== innerHeight) audit.shifted.push({ x, y, width, height });
          const header = table.querySelector('.room-drawer-header')!.getBoundingClientRect();
          audit.headerPositions.add([header.x, header.y, header.width, header.height].join(','));
        }
        requestAnimationFrame(inspect);
      }
      requestAnimationFrame(inspect);
    });
    await createMatch(fixture, page, friend, true);
    const firstFrames = await page.evaluate(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const { frames, shifted, headerPositions } = Reflect.get(window, 'tableFrameAudit') as {
        frames: number; shifted: DOMRectInit[]; headerPositions: Set<string>;
      };
      return { frames, shifted, headerPositions: [...headerPositions] };
    });
    expect(firstFrames.frames).toBeGreaterThan(0);
    expect(firstFrames.shifted).toEqual([]);
    expect(firstFrames.headerPositions).toHaveLength(1);
    await expect(friend.getByRole('heading', { name: '通知牌桌' })).toBeVisible();
    await expect(ownToast).toHaveCount(0);
    const draw = page.getByRole('button', { name: '抽一张' });
    const settle = page.getByRole('button', { name: '结算' });
    await expectTouchControl(draw);
    await expectTouchControl(settle);
    const actionPair = await Promise.all([draw.boundingBox(), settle.boundingBox()]);
    expect(actionPair[0]!.width).toBeLessThanOrEqual(120);
    expect(actionPair[1]!.width).toBeLessThanOrEqual(120);
    expect(actionPair[0]!.x + actionPair[0]!.width).toBeLessThan(actionPair[1]!.x);
    await expectTouchControl(page.getByRole('button', { name: '退出游戏' }));
    const initial = await tableLayout(page);
    expect(initial.document).toEqual(initial.viewport);
    expect(initial.workspace).toEqual({ x: 0, y: 0, ...initial.viewport });
    await draw.click();

    const firstMessage = /抽到 5 点。/;
    await expect(ownToast.filter({ hasText: firstMessage })).toHaveCount(1);
    await expect(friendToast.filter({ hasText: firstMessage })).toHaveCount(1);
    for (const member of [page, friend]) {
      const batch = member.locator('.table-notices');
      await expect(batch).toContainText(firstMessage);
      const panel = await member.locator('.risk-table').boundingBox();
      const notice = await batch.boundingBox();
      expect(notice!.y).toBeGreaterThanOrEqual(panel!.y);
      const hand = await member.locator('.risk-table > .risk-hand-seat').boundingBox();
      expect(notice!.y + notice!.height).toBeLessThanOrEqual(hand!.y);
    }
    await expect(draw).toBeHidden();
    const hand = page.getByRole('region', { name: '我的牌', exact: true });
    await expect(hand.getByRole('img')).toHaveCount(12);
    await hand.getByRole('img', { name: '5 点' }).scrollIntoViewIfNeeded();
    await expect(hand.getByRole('img', { name: '5 点' })).toBeInViewport({ ratio: 1 });
    expect(await tableLayout(page)).toEqual(initial);
    const lastDraw = (member: Page) => member.getByRole('group', { name: '最近抽到的牌' }).locator('.risk-last-drawer');
    const hostName = await lastDraw(page).textContent();
    expect(hostName).toMatch(/游客/);
    await expect(lastDraw(friend)).toHaveText(hostName!);
    await friend.getByRole('button', { name: '抽一张' }).click();
    await expect(ownToast.filter({ hasText: '抽到 6 点。' })).toHaveCount(1);
    await expect(lastDraw(page)).not.toHaveText(hostName!);
    const friendName = await lastDraw(page).textContent();
    await expectTouchControl(draw);
    await draw.click();
    await expect(ownToast).toHaveCount(3);
    await expect(ownToast.filter({ hasText: '抽到冰冻卡。' })).toHaveCount(1);
    const target = page.getByRole('button', { name: /^选择 玩家|^选择 游客/ });
    await expect(page.getByText('轮到你 · 选择冰冻目标')).toBeInViewport({ ratio: 1 });
    await target.scrollIntoViewIfNeeded();
    await expectTouchControl(target);
    expect((await target.boundingBox())!.width).toBeLessThanOrEqual(80);
    expect(await tableLayout(page)).toEqual(initial);
    await target.click();
    const frozen = `${hostName}对${friendName}使用冰冻卡。`;
    await expect(friendToast.filter({ hasText: frozen })).toHaveCount(1);
    await expect(ownToast).toHaveCount(3);
    await expect(ownToast.filter({ hasText: firstMessage })).toHaveCount(0);
    await expect(lastDraw(friend)).toHaveText(hostName!);
    expect(await tableLayout(page)).toEqual(initial);
    const batch = page.getByRole('region', { name: '牌桌通知' });
    await batch.focus();
    await expect(ownToast).toHaveCount(0, { timeout: 4800 });
    await expect(batch).toBeFocused();
    await expect(batch).toHaveText('暂无通知');
    await page.keyboard.press('Tab');
    await expect(batch).toHaveCount(0);
    expect(await tableLayout(page)).toEqual(initial);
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

test('keeps the short landscape deck and hand separated when a live notice arrives', async ({ page, browser }, info) => {
  test.skip(info.project.name !== 'desktop', 'Runs with the dedicated short landscape viewport.');
  const fixture = await startRoomFixture(true, 'registered');
  const viewport = { width: 844, height: 390 };
  await page.setViewportSize(viewport);
  const friend = await browser.newPage({ viewport });
  try {
    await createMatch(fixture, page, friend, true);
    const draw = page.getByRole('button', { name: '抽一张' });
    await expectTouchControl(draw);
    await expectTouchControl(page.getByRole('button', { name: '结算' }));
    const initial = await tableLayout(page);
    expect(initial.document).toEqual(viewport);
    expect(initial.workspace).toEqual({ x: 0, y: 0, ...viewport });
    const instruction = page.getByRole('region', { name: '回合状态' }).getByRole('status');
    await expect(instruction).toHaveText('轮到你 · 抽牌或结算');
    expect(await instruction.evaluate((text) => text.scrollWidth <= text.clientWidth)).toBe(true);
    await draw.click();
    const notice = page.getByRole('region', { name: '牌桌通知' });
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(notice).toContainText('抽到 5 点');
    await expect(instruction).toHaveText(/等待 2 号位.*行动/);
    expect(await instruction.evaluate((text) => text.scrollWidth <= text.clientWidth)).toBe(true);
    const piles = (await page.locator('.risk-piles').boundingBox())!;
    expect(initial.hand.y - piles.y - piles.height).toBeGreaterThanOrEqual(6);
    expect(await tableLayout(page)).toEqual(initial);
    await expectTouchControl(friend.getByRole('button', { name: '抽一张' }));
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
    const initial = await tableLayout(page);
    await page.route(`**${actions}`, (route) => route.fulfill({ status: 400, json: { message: '这一步无法提交。' } }), { times: 2 });
    for (let attempt = 0; attempt < 2; attempt++) {
      await draw.click();
      await expect(toast).toHaveText('这一步无法提交。');
      expect(await canvas.boundingBox()).toEqual(before);
      expect(await draw.boundingBox()).toEqual(drawBefore);
      expect(await tableLayout(page)).toEqual(initial);
      const appeared = performance.now();
      await expect(toast).toHaveCount(0, { timeout: 4400 });
      expect(performance.now() - appeared).toBeGreaterThan(2600);
    }
    const response = Promise.withResolvers<void>();
    await page.route(`**${actions}`, async (route) => {
      await response.promise;
      await route.fulfill({ status: 500, json: {} });
    }, { times: 1 });
    try {
      await draw.click();
      await expect(canvas.getByText('正在确认操作…')).toBeVisible();
      await expect(draw).toBeDisabled();
      expect(await tableLayout(page)).toEqual(initial);
    } finally {
      response.resolve();
    }
    const pendingError = canvas.getByRole('alert');
    await expect(pendingError).toContainText('未能确认操作结果');
    await expect(toast).toHaveCount(0);
    const retry = page.getByRole('button', { name: '重试操作' });
    await expectTouchControl(retry);
    expect(await canvas.boundingBox()).toEqual(before);
    expect(await draw.boundingBox()).toEqual(drawBefore);
    expect(await tableLayout(page)).toEqual(initial);
    await page.clock.install();
    await page.clock.fastForward(3500);
    await expect(pendingError).toBeVisible();
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(pendingError).toBeHidden();
    await expect(canvas.getByRole('region', { name: '我的牌', exact: true }).getByRole('img', { name: '5 点' })).toBeVisible();
    expect(await tableLayout(page)).toEqual(initial);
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
