import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Session } from '../../src/shared/platform.ts';
import { optionGameId, optionModules } from '../fixtures/game-options.ts';
import { client } from '../fixtures/room-client.ts';
import { fixtureGame, roomFixtureModules, startRoomFixture } from '../fixtures/rooms.ts';

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

test('game directory, collapsible navigation and real guest account', async ({ page }) => {
  const fixture = await startRoomFixture(true, [...roomFixtureModules, ...optionModules()]);
  const origin = fixture.origin;
  const roomListRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/rooms') roomListRequests.push(request.url());
  });
  const session = async () => await page.request.get(`${origin}/api/session`).then((response) => response.json()) as Session;
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true');
    const host = client(origin);
    await host.guest();
    const otherRoom = await host.request('/rooms', 'POST', { name: '其他游戏的公开房', gameId: optionGameId, visibility: 'public', capacity: 2 });
    expect(otherRoom.status).toBe(201);
    await page.goto(origin);
    await expect(page).toHaveTitle('主页 · VanillaGame');
    await expect(page.getByRole('heading', { name: '主页' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'VanillaGame' })).toHaveText('VanillaGame');
    const cover = page.getByRole('link', { name: fixtureGame.name, exact: true });
    await expect(cover).toHaveAttribute('href', `/${fixtureGame.id}/lobby`);
    await expect(cover.locator('.game-card-cover')).toBeVisible();
    expect((await cover.boundingBox())?.width).toBeLessThan(200);
    await expect(page.getByRole('heading', { name: '公开房间' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '以游客身份进入' })).toHaveCount(0);
    expect(roomListRequests).toEqual([]);
    expect(await session()).toEqual({ player: null });
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#F5F2E9');
    await expect(page.locator(':root')).toHaveCSS('scrollbar-color', 'rgb(167, 146, 127) rgb(245, 242, 233)');
    const nav = page.getByRole('navigation', { name: '主要导航' });
    const toggle = nav.locator('button[aria-controls="workspace-nav-links"]');
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toHaveCSS('min-height', '44px');
    await expect(page.locator('.site-header button')).toHaveCount(0);
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const account = nav.getByRole('link', { name: '账户', exact: true });
    await expect(account.locator('span')).toBeVisible();
    await expectWithinViewport(page);
    await toggle.press('Enter');
    await expect(account.locator('span')).toBeHidden();
    await page.reload();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await cover.click();
    await expect(page.getByRole('heading', { name: `${fixtureGame.name}大厅` })).toBeVisible();
    await expect(page.getByText('当前没有等待加入的公开房间。')).toBeVisible();
    await expect(page.getByText('其他游戏的公开房')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '以游客身份进入' })).toHaveCSS('min-height', '44px');
    expect(roomListRequests).toHaveLength(1);
    expect(await session()).toEqual({ player: null });
    await expectWithinViewport(page);

    await account.click();
    const nickname = page.getByRole('textbox', { name: '昵称' });
    await expect(nickname).toHaveValue(/^游客 #[0-9A-F]{4}$/);
    const first = await session();
    expect(first.player?.kind).toBe('guest');
    await page.reload();
    await expect(nickname).toHaveValue(first.player!.displayName);
    expect((await session()).player?.id).toBe(first.player?.id);
    const longName = '长昵称'.repeat(10);
    await nickname.fill(longName);
    await nickname.press('Enter');
    await expect(page.getByText('资料已保存。')).toBeVisible();
    await expect(page.getByText('暂无对局记录。')).toBeVisible();
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '登录账号' })).toHaveAttribute('href', '/login');
    await expect(page.getByRole('link', { name: '注册账号' })).toHaveAttribute('href', '/register');
    await expectWithinViewport(page);
    await page.getByRole('link', { name: '返回主页' }).click();
    await cover.click();
    await expect(page.getByText(`欢迎回来，${longName}。`)).toBeVisible();

    for (const path of ['/api/lobby', '/api/game/unknown', '/assets/unknown.webp', '/assets/room/unknown']) {
      expect((await page.request.get(origin + path)).status()).toBe(404);
    }
    expect((await page.request.post(`${origin}/account`)).status()).toBe(404);
  } finally {
    await page.context().close();
    await fixture.close();
  }
});

test('auth pages share the theme and display live form errors', async ({ page }) => {
  const roomListRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/me/rooms') roomListRequests.push(request.url());
  });
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: '登录账号' })).toHaveCSS('font-family', /Georgia/);
  const email = page.getByRole('textbox', { name: '邮箱' });
  await expect(email).toHaveCSS('background-color', 'rgb(255, 254, 249)');
  await email.fill('missing@example.com');
  const password = page.getByLabel('密码', { exact: true });
  await password.fill('Incorrect-password');
  await password.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('邮箱或密码不正确。');
  await expectWithinViewport(page);
  await page.getByRole('link', { name: '注册账号' }).click();
  await expect(page.getByRole('heading', { name: '注册账号' })).toBeVisible();
  await expect(page.getByText('至少 12 个字符。')).toBeVisible();
  await expectWithinViewport(page);
  await page.goto('/verify');
  await expect(page.getByRole('alert')).toHaveText('链接缺少验证凭证，请重新申请。');
  await page.goto('/?view=reset#token=fixture');
  await expect(page.getByLabel('新密码')).toBeVisible();
  await expect(page).toHaveURL(/\/reset#token=fixture$/);
  await page.goto('/forgot');
  await expect(page.getByRole('heading', { name: '找回密码' })).toBeVisible();
  expect(await page.request.get('/api/session').then((response) => response.json())).toEqual({ player: null });
  expect(roomListRequests).toEqual([]);
  await expectWithinViewport(page);
});

test('admin dropdown supports themed options, keyboard and touch at every width', async ({ page, isMobile }) => {
  const email = process.env.BROWSER_ADMIN_EMAIL;
  const password = process.env.BROWSER_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set BROWSER_ADMIN_EMAIL and BROWSER_ADMIN_PASSWORD for the isolated app.');

  await page.goto('/login');
  await page.getByRole('textbox', { name: '邮箱' }).fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByRole('link', { name: '管理后台' }).click();
  await expect(page.getByRole('heading', { name: '游客权限和会话期限' })).toBeVisible();
  const retention = page.getByRole('spinbutton', { name: '暂停对局（小时）' });
  const existingRetention = await retention.inputValue();
  await retention.fill('24');
  await page.getByRole('button', { name: '保存平台设置' }).click();
  await expect(page.getByText('平台设置已保存。')).toBeVisible();
  await page.reload();
  await expect(retention).toHaveValue('24');
  await retention.fill(existingRetention);
  await page.getByRole('button', { name: '保存平台设置' }).click();
  await expect(page.getByText('平台设置已保存。')).toBeVisible();
  await expect(page.getByRole('button', { name: '发送测试邮件' })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: '启用 SMTP' })).toHaveCSS('border-radius', '5px');

  const trigger = page.getByRole('button', { name: /连接加密/ });
  const list = page.getByRole('listbox', { name: '连接加密' });
  await trigger.focus();
  await trigger.press('ArrowDown');
  await expect(list).toBeFocused();
  await expect(list).toHaveCSS('background-color', 'rgb(255, 254, 249)');
  await expect(list).toHaveCSS('scrollbar-color', 'rgb(167, 146, 127) rgb(245, 242, 233)');
  await list.press('ArrowDown');
  await list.press('Enter');
  await expect(trigger).toHaveText('隐式 TLS');
  await expect(trigger).toBeFocused();

  const starttls = page.getByRole('option', { name: 'STARTTLS' });
  if (isMobile) {
    await trigger.tap();
    await starttls.tap();
  } else {
    await trigger.click();
    await starttls.click();
  }
  await expect(trigger).toHaveText('STARTTLS');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  await trigger.press('Enter');
  await list.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await list.press('Tab');
  await expect(list).toHaveCount(0);
  const sender = page.getByRole('textbox', { name: '发件邮箱' });
  await expect(sender).toBeFocused();

  await trigger.press('ArrowDown');
  await list.press('Shift+Tab');
  await expect(list).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await trigger.press('Tab');
  await expect(sender).toBeFocused();
  await expect(list).toHaveCount(0);

  await trigger.press('ArrowDown');
  await sender.focus();
  await expect(list).toHaveCount(0);
  await expectWithinViewport(page);
});
