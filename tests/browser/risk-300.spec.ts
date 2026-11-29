import { expect, test } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { riskGame } from '../../src/shared/risk-300.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

test('a single visitor opens Risk 300, adds AI and draws an illustrated card', async ({ page }) => {
  const fixture = await startRoomFixture(true, 'registered');
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(fixture.origin);
    const game = page.getByRole('link', { name: riskGame.name, exact: true });
    await expect(game.locator('img')).toBeVisible();
    expect(await game.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await game.click();
    await expect(page).toHaveURL(/\/risk-300\/lobby$/);
    await expect(page.getByRole('heading', { name: '险点300大厅' })).toBeVisible();
    await expect(page.getByRole('region', { name: '游戏规则' })).toContainText('先累计到 300 分者获胜');
    const roomHeader = page.getByRole('region', { name: '公开房间' }).locator('header');
    await expect(roomHeader.getByRole('link', { name: '使用邀请码' })).toBeVisible();
    await expect(roomHeader.getByRole('link', { name: '创建房间' })).toBeVisible();
    await expect(roomHeader.getByRole('button', { name: '快速匹配' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page).toHaveURL(/\/risk-300\/room\/[A-Z0-9]{16}$/);
    await page.getByRole('button', { name: '添加 AI' }).click();
    await expect(page.getByText('AI 1', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(page).toHaveURL(/\/risk-300\/game\/[A-Z0-9]{16}$/);
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    const play = page.getByRole('region', { name: '对局', exact: true });
    await expect(page.getByRole('progressbar', { name: '行动剩余秒数' })).toBeVisible();
    await play.getByRole('button', { name: '抽一张' }).click();
    const revealed = play.locator('.risk-face-up .risk-card img');
    await expect(revealed).toBeVisible();
    await expect.poll(() => revealed.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('fits eight seats and long public hands without cropping the board or losing the seat on exit', async ({ page, isMobile }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const origin = fixture.origin;
  const lobby = `${origin}/${riskGame.id}/lobby`;
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(lobby);
    await expect(page.getByRole('link', { name: '创建房间' })).toBeVisible();
    async function post(path: string, data: object) {
      const response = await page.request.post(origin + path, { headers: { origin }, data });
      expect(response.ok()).toBe(true);
      return await response.json() as RoomView;
    }
    const room = await post('/api/rooms', { gameId: riskGame.id, name: '八人牌桌', capacity: 8, visibility: 'public' });
    const roomApi = `/api/rooms/${room.id}`;
    await page.goto(`${origin}/${riskGame.id}/room/${room.number}`);
    await expect(page.getByRole('heading', { name: '八人牌桌' })).toBeVisible();
    for (let seat = 1; seat < 8; seat++) await post(roomApi + '/actions', { action: 'add-bot' });
    await post(roomApi + '/actions', { action: 'start', expectedRulesRevision: room.rulesRevision });
    await expect(page).toHaveURL(/\/risk-300\/game\/[A-Z0-9]{16}$/);

    // Seed a late round so the layout sees full hands and real special-card choices immediately.
    const { rows } = await fixture.pool.query<{ state: { players: Record<string, unknown>[] } }>(
      'SELECT state FROM matches WHERE room_id = $1', [room.id],
    );
    const lateRound = {
      ...rows[0].state, current: 0, round: 5, pending: 'freeze', winner: null, lastCard: 'freeze',
      event: '1 号位抽到冰冻卡。',
      players: rows[0].state.players.map((player, index) => ({
        ...player, opened: true, status: 'active', frozen: false,
        numbers: index === 0 ? Array.from({ length: 12 }, (_, card) => card + 1) : [2, 5, 6, 8, 10, 11, 12],
        shield: index <= 1,
      })),
    };
    await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = now(),
      decision_deadline_at = now() + interval '30 seconds' WHERE room_id = $1`,
    [room.id, JSON.stringify(lateRound), room.viewerId]);
    const address = page.url();
    await page.reload();
    const info = page.locator('#room-information');
    const table = page.getByRole('region', { name: '对局', exact: true });
    const image = table.locator('.risk-felt');
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    await expect(info.getByRole('list', { name: '座位与累计分' }).getByRole('listitem')).toHaveCount(8);
    await expect(table.getByRole('button', { name: '选择 AI 7' })).toBeVisible();
    const geometry = await image.evaluate((img: HTMLImageElement) => {
      const { width, height } = img.getBoundingClientRect();
      return { ratio: width / height, sourceRatio: img.naturalWidth / img.naturalHeight, fit: getComputedStyle(img).objectFit };
    });
    expect(geometry.ratio).toBeCloseTo(16 / 9, 2);
    expect(geometry.sourceRatio).toBeCloseTo(16 / 9, 2);
    expect(geometry.fit).toBe('contain');
    const hand = table.getByRole('region', { name: '我的牌', exact: true });
    await expect(hand.getByRole('img')).toHaveCount(13);
    const scrollingHand = isMobile ? hand : table.getByRole('region', { name: 'AI 1的手牌', exact: true });
    await scrollingHand.focus();
    await expect(scrollingHand).toBeFocused();
    expect(await scrollingHand.evaluate((row) => {
      if (row.scrollWidth <= row.clientWidth) return false;
      row.scrollLeft = row.scrollWidth;
      return row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
    })).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    if (isMobile) {
      await table.getByRole('button', { name: '房间信息' }).click();
      await expect(info).toBeFocused();
      await info.getByRole('button', { name: '返回牌桌' }).click();
      await expect(table).toBeFocused();
      await expect(page).toHaveURL(address);
    }
    await table.getByRole('button', { name: '选择 AI 7' }).click();
    await expect(info).toContainText('对8 号位使用冰冻卡');

    await info.getByRole('link', { name: '退出房间' }).click();
    await expect(page).toHaveURL(lobby);
    await expect(page.getByRole('navigation', { name: '主要导航' })).toBeVisible();
    const stillSeated = (await (await page.request.get(origin + roomApi)).json()) as RoomView;
    expect(stillSeated.members.some((member) => member.id === room.viewerId)).toBe(true);
    expect(stillSeated.members).toHaveLength(8);
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});
