import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { client } from '../fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, startRoomFixture } from '../fixtures/rooms.ts';

async function delayResponse(page: Page, pattern: string) {
  const entered = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  await page.route(pattern, async (route) => {
    entered.resolve();
    await finished.promise;
    await route.continue();
  }, { times: 1 });
  return { entered: entered.promise, release: () => finished.resolve() };
}

async function expectLoading(scope: Page | Locator, message: string, messageVisible = false) {
  const status = scope.getByRole('status').filter({ hasText: message });
  const text = status.locator('.loading-text');
  const glyph = status.locator('.loading-glyph');
  await expect(glyph).toBeVisible();
  await expect(glyph).toHaveAttribute('aria-hidden', 'true');
  await expect(text).toHaveText(message);
  await expect(text).toHaveCSS('clip-path', messageVisible ? 'none' : 'inset(50%)');
  if (!messageVisible) await expect(text).toHaveCSS('width', '1px');
  expect(await status.ariaSnapshot()).toContain(message);
  return glyph;
}

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

async function buttonLayout(button: Locator) {
  const layout = await button.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    const parent = element.parentElement!.getBoundingClientRect();
    const label = element.querySelector('.loading-button-label')!.getBoundingClientRect();
    const units = (...values: number[]) => values.map((value) => Math.round(value * 64));
    return {
      button: units(left - parent.left, top - parent.top, width, height),
      label: units(label.left - left, label.top - top, label.width, label.height),
      center: units(label.left + label.width / 2 - left - width / 2, label.top + label.height / 2 - top - height / 2),
    };
  });
  expect(layout.center.every((offset) => Math.abs(offset) <= 64)).toBe(true);
  return layout;
}

test('shows decorative rings in the game directory, lobby and public room list', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const gates: Awaited<ReturnType<typeof delayResponse>>[] = [];
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    const directory = await delayResponse(page, '**/api/games');
    gates.push(directory);
    await page.goto(fixture.origin);
    await directory.entered;
    const ring = await expectLoading(page, '正在加载游戏目录…', true);
    await expect(ring).toHaveCSS('animation-name', 'loading-rotate');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(ring).toHaveCSS('animation-name', 'none');
    await expect(ring).toBeVisible();
    await expect(ring).toHaveCSS('border-top-width', '2px');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectWithinViewport(page);
    directory.release();
    const game = page.getByRole('link', { name: fixtureGame.name, exact: true });
    await expect(game).toBeVisible();
    await expect(ring).toHaveCount(0);

    const lobby = await delayResponse(page, '**/api/games');
    const rooms = await delayResponse(page, '**/api/rooms');
    gates.push(lobby, rooms);
    await game.click();
    await lobby.entered;
    await expectLoading(page, '正在加载游戏…');
    lobby.release();
    await rooms.entered;
    const publicRooms = page.getByRole('region', { name: '公开房间' });
    await expectLoading(publicRooms, '正在读取公开房间…');
    const refresh = publicRooms.getByRole('button', { name: '刷新' });
    await expect(refresh).toBeDisabled();
    await expect(refresh.locator('.loading-glyph')).toBeHidden();
    await expectWithinViewport(page);
    rooms.release();
    const emptyState = publicRooms.getByText('当前没有等待加入的公开房间。');
    await expect(emptyState).toBeVisible();
    await expect(publicRooms.getByRole('status')).toHaveCount(0);

    const refreshResponse = await delayResponse(page, '**/api/rooms');
    gates.push(refreshResponse);
    const before = await buttonLayout(refresh);
    await refresh.click();
    await refreshResponse.entered;
    await expect(refresh).toBeDisabled();
    await expect(refresh.locator('.loading-glyph')).toBeVisible();
    await expect(publicRooms.getByText('正在刷新公开房间…')).toHaveCSS('clip-path', 'inset(50%)');
    expect(await buttonLayout(refresh)).toEqual(before);
    await expect(publicRooms.getByRole('status')).toHaveCount(0);
    refreshResponse.release();
    await expect(emptyState).toBeVisible();
    await expect(refresh).toBeEnabled();
    await expect(refresh.locator('.loading-glyph')).toBeHidden();
    expect(await buttonLayout(refresh)).toEqual(before);
  } finally {
    for (const gate of gates) gate.release();
    await context.close();
    await fixture.close();
  }
});

test('keeps match and invite controls named and shows room loading in place', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const gates: Awaited<ReturnType<typeof delayResponse>>[] = [];
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    const host = client(fixture.origin);
    await host.guest();
    async function createRoom(name: string, visibility: 'public' | 'private') {
      const response = await host.request('/rooms', 'POST', { name, gameId: fixtureGame.id, visibility, capacity: 2 });
      expect(response.status).toBe(201);
      return await response.json() as RoomView;
    }
    const publicRoom = await createRoom('加载验收公开房间', 'public');
    const privateRoom = await createRoom('加载验收私密房间', 'private');
    const { code } = await (await host.action(privateRoom, { action: 'invite' })).json();
    const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
    await page.goto(lobby);
    const match = page.getByRole('button', { name: '快速匹配' });
    await expect(match).toBeEnabled();
    const matchResponse = await delayResponse(page, '**/api/match');
    const locateRoom = await delayResponse(page, `**/api/room-directory/${fixtureGame.id}/${publicRoom.number}`);
    const readRoom = await delayResponse(page, `**/api/rooms/${publicRoom.id}`);
    gates.push(matchResponse, locateRoom, readRoom);
    const matchLayout = await buttonLayout(match);
    await match.click();
    await matchResponse.entered;
    await expect(match).toBeDisabled();
    await expect(match.locator('.loading-glyph')).toBeVisible();
    await expect(page.getByText('正在匹配公开房间…')).toHaveCSS('clip-path', 'inset(50%)');
    expect(await buttonLayout(match)).toEqual(matchLayout);
    await expect(page.getByRole('button', { name: '刷新' }).locator('.loading-glyph')).toBeHidden();
    matchResponse.release();
    await locateRoom.entered;
    await expectLoading(page, '正在进入房间…');
    locateRoom.release();
    await readRoom.entered;
    await expectLoading(page, '正在读取房间…');
    readRoom.release();
    await expect(page.getByRole('heading', { name: publicRoom.name })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(lobby);

    await page.getByRole('button', { name: '使用邀请码' }).click();
    const invite = page.getByRole('dialog', { name: '使用邀请码' });
    await invite.getByRole('textbox', { name: '邀请码或邀请链接' }).fill(code);
    await invite.getByRole('textbox', { name: '房间号' }).fill(privateRoom.number);
    const enter = invite.getByRole('button', { name: '加入房间' });
    const inviteResponse = await delayResponse(page, '**/api/rooms/join-invite');
    gates.push(inviteResponse);
    const inviteLayout = await buttonLayout(enter);
    await enter.click();
    await inviteResponse.entered;
    await expect(enter).toBeDisabled();
    await expect(enter.locator('.loading-glyph')).toBeVisible();
    await expect(invite.getByText('正在加入房间…')).toHaveCSS('clip-path', 'inset(50%)');
    expect(await buttonLayout(enter)).toEqual(inviteLayout);
    await expectWithinViewport(page);
    inviteResponse.release();
    await expect(page.getByRole('heading', { name: privateRoom.name })).toBeVisible();
  } finally {
    for (const gate of gates) gate.release();
    await context.close();
    await fixture.close();
  }
});

test('keeps submit labels and button bounds during account and admin activity', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const gates: Awaited<ReturnType<typeof delayResponse>>[] = [];
  try {
    await page.goto(fixture.origin + '/account');
    await page.getByRole('textbox', { name: '昵称' }).fill('加载验收玩家');
    const profile = await delayResponse(page, '**/api/me');
    gates.push(profile);
    const save = page.getByRole('button', { name: '保存资料' });
    const dimensions = await buttonLayout(save);
    await save.click();
    await profile.entered;
    await expect(save).toBeDisabled();
    await expect(save.locator('.loading-glyph')).toBeVisible();
    await expect(page.getByText('正在保存资料…')).toHaveCSS('clip-path', 'inset(50%)');
    expect(await buttonLayout(save)).toEqual(dimensions);
    profile.release();
    await expect(page.getByRole('status')).toHaveText('资料已保存。');
    await expect(save.locator('.loading-glyph')).toBeHidden();
    expect(await buttonLayout(save)).toEqual(dimensions);

    const session = await delayResponse(page, '**/api/admin/session');
    gates.push(session);
    await page.goto(fixture.origin + '/console/login');
    await session.entered;
    await expectLoading(page, '正在验证管理员身份…');
    session.release();
    await page.getByRole('textbox', { name: '邮箱' }).fill(fixtureAdmin.email);
    await page.getByLabel('密码', { exact: true }).fill(fixtureAdmin.password);
    const login = page.getByRole('button', { name: '登录后台' });
    const signIn = await delayResponse(page, '**/api/admin/auth/login');
    gates.push(signIn);
    const original = await buttonLayout(login);
    await login.click();
    await signIn.entered;
    await expect(login).toBeDisabled();
    await expect(login.locator('.loading-glyph')).toBeVisible();
    await expect(page.getByText('正在登录管理后台…')).toHaveCSS('clip-path', 'inset(50%)');
    expect(await buttonLayout(login)).toEqual(original);
    await expectWithinViewport(page);
    signIn.release();
    await expect(page.getByRole('heading', { name: '平台设置' })).toBeVisible();
  } finally {
    for (const gate of gates) gate.release();
    await context.close();
    await fixture.close();
  }
});
