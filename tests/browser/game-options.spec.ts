import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { optionGameId, optionModules } from '../fixtures/game-options.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

async function enter(page: Page, lobby: string) {
  await page.goto(`${lobby}/${optionGameId}/lobby`);
  await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
}

test('saves room options from mobile and keyboard controls and updates the other seat before readiness', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true, optionModules());
  const friendContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const friend = await friendContext.newPage();
  const lobby = fixture.origin;
  const editor = page.getByRole('region', { name: '游戏设置', exact: true });
  const selected = (player: Page) => player.getByRole('region', { name: '已保存的玩法' });
  const begin = page.getByRole('button', { name: '开始游戏' });
  const ready = friend.getByRole('button', { name: '准备', exact: true });
  const cancelReady = friend.getByRole('button', { name: '取消准备', exact: true });
  const checkbox = editor.getByRole('checkbox', { name: '提示' });
  const rhythm = editor.getByRole('button', { name: /^节奏/ });
  const rounds = editor.getByRole('spinbutton', { name: '奖励轮数' });
  const save = editor.getByRole('button', { name: '保存游戏设置' });
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [optionGameId]);
    await Promise.all([enter(page, lobby), enter(friend, lobby)]);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    await expect(editor).toBeVisible();
    const number = new URL(page.url()).pathname.split('/').at(-1);
    const { roomId } = await page.request.get(`${lobby}/api/room-directory/${optionGameId}/${number}`).then((response) => response.json());
    expect(roomId).toBeTruthy();
    const roomApi = `${lobby}/api/rooms/${roomId}`;
    const action = (data: object) => page.request.post(`${roomApi}/actions`, { data, headers: { origin: lobby } });
    await friend.reload();
    await friend.getByRole('button', { name: '快速匹配' }).click();
    await expect(selected(friend)).toContainText('快速');
    await expect(friend.getByRole('region', { name: '游戏设置', exact: true })).toHaveCount(0);
    await ready.click();
    await expect(cancelReady).toBeVisible();
    await expect(begin).toBeEnabled();

    for (const player of [page, friend]) {
      expect(await player.evaluate(() => document.documentElement.scrollWidth)).toBe(player.viewportSize()!.width);
    }
    const checkboxLabel = editor.locator('label').filter({ has: page.getByRole('checkbox', { name: '提示' }) });
    for (const hitTarget of [checkboxLabel, rhythm, rounds, save, ready.or(cancelReady)]) {
      expect((await hitTarget.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    }
    await expect(checkbox).toHaveAccessibleDescription('允许显示游戏提示。');
    if (isMobile) await checkboxLabel.tap();
    else await checkbox.press('Space');
    await expect(checkbox).toBeChecked();
    await expect(begin).toBeDisabled();
    await expect(editor.getByRole('status')).toHaveText('游戏设置有未保存的更改。');
    await checkbox.focus();
    await page.keyboard.press('Tab');
    await expect(rhythm).toBeFocused();
    await expect(rhythm).toHaveCSS('outline-style', 'solid');
    await rhythm.press('ArrowDown');
    const options = editor.getByRole('listbox', { name: '节奏' });
    await expect(options.getByRole('option', { name: '快速', selected: true })).toBeVisible();
    await options.press('ArrowDown');
    await options.press('Enter');
    await expect(rhythm).toHaveAccessibleName('节奏 从容');
    await expect(rhythm).toBeFocused();
    if (isMobile) {
      await rhythm.tap();
      const quick = options.getByRole('option', { name: '快速', selected: false });
      const highlight = await rhythm.evaluate((element) => getComputedStyle(element).getPropertyValue('-webkit-tap-highlight-color'));
      expect(highlight).not.toBe('');
      expect(highlight).not.toBe('rgba(0, 0, 0, 0)');
      await expect(quick).toHaveCSS('-webkit-tap-highlight-color', highlight);
      await quick.tap();
      await expect(rhythm).toHaveAccessibleName('节奏 快速');
      await expect(options).toBeHidden();
    }
    await rounds.fill('');
    await save.click();
    await expect(page.getByRole('alert')).toContainText('请输入 0 到 12 之间的整数。');
    await expect(rounds).toHaveValue('');

    const renamed = await action({ action: 'settings', name: '改过名字的玩法房', visibility: 'public', capacity: 3 });
    expect(renamed.ok()).toBeTruthy();
    await expect(page.getByRole('heading', { name: '改过名字的玩法房' })).toBeVisible();
    await expect(rounds).toHaveValue('');
    await expect(checkbox).toBeChecked();
    await expect(selected(friend)).toContainText('快速');
    await expect(cancelReady).toBeVisible();

    await rounds.fill('8');
    await page.route('**/api/rooms/*/actions', async (route) => {
      const submitted = route.request().postDataJSON();
      expect(submitted.action).toBe('game-options');
      const competing = await action({ action: 'game-options', expectedRulesRevision: submitted.expectedRulesRevision,
        options: { hints: false, style: 'quick', rounds: 4 } });
      expect(competing.ok()).toBeTruthy();
      await route.continue();
    }, { times: 1 });
    await save.click();
    await expect(page.getByRole('alert')).toContainText('房间规则已更新');
    await expect(rounds).toHaveValue('8');
    await expect(save).toBeDisabled();
    await expect(ready).toBeVisible();
    await expect(selected(friend)).toContainText('4');
    await editor.getByRole('button', { name: '载入当前设置' }).click();
    await expect(rounds).toHaveValue('4');
    await expect(checkbox).not.toBeChecked();
    await expect(page.getByRole('alert')).toHaveCount(0);

    await ready.click();
    await expect(cancelReady).toBeVisible();
    await rounds.fill('8');
    if (isMobile) await save.tap();
    else await save.click();
    await expect(page.locator('.app-notice').filter({ hasText: '游戏设置已保存。' })).toHaveCount(1);
    await expect(selected(friend)).toContainText('8');
    await expect(ready).toBeVisible();
    await expect(begin).toBeDisabled();
    await ready.click();
    await begin.click();
    await expect(editor).toHaveCount(0);
    await expect(selected(page)).toContainText('8');
    await expect(selected(friend)).toContainText('8');
    const snapshot = await page.request.get(roomApi).then((response) => response.json()) as RoomView;
    expect(snapshot.match?.view.details).toEqual({ hints: false, style: 'quick', rounds: 8, restores: 0 });
  } finally {
    try {
      await Promise.all([page.context().close(), friendContext.close()]);
    } finally {
      await fixture.close();
    }
  }
});
