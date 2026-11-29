import { expect, test } from '@playwright/test';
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
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page).toHaveURL(/\/risk-300\/room\/[A-Z0-9]{16}$/);
    await page.getByRole('button', { name: '添加 AI' }).click();
    await expect(page.getByText('AI 1', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(page).toHaveURL(/\/risk-300\/game\/[A-Z0-9]{16}$/);
    const play = page.getByRole('region', { name: '对局', exact: true });
    await expect(play.getByRole('progressbar', { name: '行动剩余秒数' })).toBeVisible();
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
