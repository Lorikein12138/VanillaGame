import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import type { Session } from '../../src/shared/platform.ts';
import { optionGameId, optionModules } from '../fixtures/game-options.ts';
import { client } from '../fixtures/room-client.ts';
import { fixtureAdmin, fixtureGame, fixturePlayer, roomFixtureModules, seedFixturePlayer, startRoomFixture } from '../fixtures/rooms.ts';

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

test('game directory, task navigation and independent guest pages without document reloads', async ({ page, isMobile }) => {
  const fixture = await startRoomFixture(true, [...roomFixtureModules, ...optionModules()]);
  const origin = fixture.origin;
  const roomListRequests: string[] = [];
  const documents: string[] = [];
  const scripts: string[] = [];
  let guestRequests = 0;
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/rooms') roomListRequests.push(request.url());
    if (path === '/api/auth/guest') guestRequests++;
    if (request.resourceType() === 'document') documents.push(path);
    if (request.resourceType() === 'script') scripts.push(path);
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
    const homeHeading = page.getByRole('heading', { name: '选一款桌游' });
    await expect(homeHeading).toBeVisible();
    await expect(page.getByRole('link', { name: 'VanillaGame' })).toHaveText('VanillaGame');
    const cover = page.getByRole('link', { name: fixtureGame.name, exact: true });
    await expect(cover).toHaveAttribute('href', `/${fixtureGame.id}/lobby`);
    const artwork = cover.locator('.game-card-mark');
    await expect(artwork).toBeVisible();
    await expect(artwork).toHaveText('游戏');
    expect(Math.round((await artwork.boundingBox())!.height)).toBeLessThanOrEqual(146);
    expect(Number.parseFloat(await homeHeading.evaluate((element) => getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(isMobile ? 32 : 48);
    await expect(cover).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('heading', { name: '公开房间' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '以游客身份进入' })).toHaveCount(0);
    expect(roomListRequests).toEqual([]);
    await expect.poll(session).toMatchObject({ player: { kind: 'guest', displayName: /^游客 #[0-9A-F]{4}$/ } });
    const first = await session();
    expect(guestRequests).toBe(1);
    expect(scripts.some((script) => /\/(account|my-matches|results-page|lobby)-/.test(script))).toBe(false);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#F6F0E6');
    await expect(page.locator(':root')).toHaveCSS('scrollbar-color', 'rgb(132, 107, 85) rgb(246, 240, 230)');
    const nav = page.getByRole('navigation', { name: '主要导航' });
    const navLinks = nav.getByRole('link');
    await expect(navLinks).toHaveCount(4);
    const account = nav.getByRole('link', { name: '账户', exact: true });
    await expect(nav.getByRole('link', { name: '主页', exact: true })).toHaveAttribute('aria-current', 'page');
    for (let index = 0; index < await navLinks.count(); index++) {
      const box = await navLinks.nth(index).boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    if (isMobile) {
      const navBox = await nav.boundingBox();
      expect(navBox?.width).toBeGreaterThan(250);
    }
    await expectWithinViewport(page);

    await cover.click();
    await expect(page.getByRole('heading', { name: `${fixtureGame.name} 游戏大厅` })).toBeVisible();
    await expect(page.getByText('当前没有等待加入的公开房间。')).toBeVisible();
    await expect(page.getByText('其他游戏的公开房')).toHaveCount(0);
    const quickMatch = await page.getByRole('button', { name: '快速匹配' }).boundingBox();
    expect(quickMatch?.height).toBeGreaterThanOrEqual(44);
    expect(quickMatch?.width).toBeGreaterThanOrEqual(44);
    expect(roomListRequests).toHaveLength(1);
    expect((await session()).player?.id).toBe(first.player?.id);
    await expectWithinViewport(page);

    await account.click();
    const nickname = page.getByRole('textbox', { name: '昵称' });
    await expect(nickname).toHaveValue(/^游客 #[0-9A-F]{4}$/);
    const longName = '长昵称'.repeat(10);
    await nickname.fill(longName);
    await nickname.press('Enter');
    await expect(page.locator('.app-notice').filter({ hasText: '资料已保存。' })).toHaveCount(1);
    await expect(page.getByText('暂无对局记录。')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '我的房间' })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(page.getByRole('link', { name: '登录账号' })).toHaveAttribute('href', '/login');
    await expect(page.getByRole('link', { name: '注册账号' })).toHaveAttribute('href', '/register');
    await expect(page.getByRole('link', { name: '返回主页' })).toHaveCount(0);
    await expectWithinViewport(page);
    await nav.getByRole('link', { name: '对局' }).click();
    await expect(page).toHaveURL(origin + '/matches');
    await expect(page.getByRole('heading', { name: '我的房间' })).toBeVisible();
    await expect(page.getByRole('heading', { name: '个人资料' })).toHaveCount(0);
    await nav.getByRole('link', { name: '战绩' }).click();
    await expect(page).toHaveURL(origin + '/results');
    await expect(page.getByText('暂无对局记录。')).toBeVisible();
    await expect(page.getByRole('heading', { name: '待续对局' })).toHaveCount(0);
    await page.goBack();
    await expect(page.getByRole('heading', { name: '对局', exact: true })).toBeVisible();
    await page.goForward();
    await expect(page.getByRole('heading', { name: '我的战绩' })).toBeVisible();
    await nav.getByRole('link', { name: '主页', exact: true }).click();
    await cover.click();
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
    expect(documents).toEqual(['/']);
    expect(guestRequests).toBe(1);
    for (const chunk of ['lobby', 'account', 'my-matches', 'results-page']) {
      expect(scripts.some((script) => script.startsWith('/assets/' + chunk + '-'))).toBe(true);
    }

    await page.goto(origin + '/?view=account#my-rooms-heading');
    await expect(page).toHaveURL(origin + '/matches');
    await expect(page.getByRole('heading', { name: '对局', exact: true })).toBeVisible();
    for (const path of ['/my-matches', '/my-matches/', '/matches/']) {
      await page.goto(origin + path);
      await expect(page).toHaveURL(origin + '/matches');
      await expect(page.getByRole('heading', { name: '对局', exact: true })).toBeVisible();
    }
    await page.goto(origin + '/account#results-heading');
    await expect(page).toHaveURL(origin + '/results');
    await expect(page.getByRole('heading', { name: '我的战绩' })).toBeVisible();

    for (const path of ['/api/lobby', '/api/game/unknown', '/assets/unknown.webp', '/assets/room/unknown']) {
      expect((await page.request.get(origin + path)).status()).toBe(404);
    }
    expect((await page.request.post(`${origin}/account`)).status()).toBe(404);
  } finally {
    await page.context().close();
    await fixture.close();
  }
});

test('serializes a pending guest request and account login across tabs', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const login = await context.newPage();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const guestRequests: string[] = [];
  context.on('request', (request) => {
    if (request.url().endsWith('/api/auth/guest')) guestRequests.push(request.url());
  });
  await page.route('**/api/auth/guest', async (route) => {
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await seedFixturePlayer(fixture.pool);
    await page.goto(fixture.origin);
    await requested.promise;
    await login.goto(fixture.origin + '/login');
    const waiting = login.getByRole('status').filter({ hasText: '正在读取会话…' });
    await expect(waiting.locator('.loading-glyph')).toBeVisible();
    await expect(waiting.getByText('正在读取会话…')).toHaveCSS('clip-path', 'inset(50%)');
    await expect(login.getByRole('button', { name: '登录', exact: true })).toHaveCount(0);
    release.resolve();
    await login.getByRole('textbox', { name: '邮箱' }).fill(fixturePlayer.email);
    await login.getByLabel('密码', { exact: true }).fill(fixturePlayer.password);
    await login.getByRole('button', { name: '登录', exact: true }).click();
    await expect(login).toHaveURL(fixture.origin + '/account');
    await expect(login.getByRole('link', { name: '管理后台' })).toHaveCount(0);
    const { player } = await page.request.get(fixture.origin + '/api/session').then((response) => response.json()) as Session;
    expect(player).toMatchObject({ kind: 'account', email: fixturePlayer.email });
    expect(guestRequests).toHaveLength(1);
  } finally {
    release.resolve();
    await context.close();
    await fixture.close();
  }
});

test('a late room creation does not redirect a newer visit to the same page', async ({ page }) => {
  const fixture = await startRoomFixture(true);
  const saved = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<string | null>();
  let creation: Request | undefined;
  page.on('requestfinished', (request) => { if (request === creation) settled.resolve(null); });
  page.on('requestfailed', (request) => { if (request === creation) settled.resolve(request.failure()?.errorText ?? 'request failed'); });
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await page.route('**/api/rooms', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      creation = route.request();
      const response = await route.fetch();
      try {
        expect(response.status()).toBe(201);
        const { id } = await response.json() as { id: string };
        saved.resolve(id);
        await release.promise;
        try {
          await route.fulfill({ response });
        } catch (error) {
          if (!await settled.promise) throw error;
        }
      } finally {
        await response.dispose();
      }
    });
    const lobbyPath = fixture.origin + '/' + fixtureGame.id + '/lobby';
    await page.goto(lobbyPath + '/create');
    await expect(page).toHaveURL(lobbyPath);
    await page.getByRole('link', { name: 'VanillaGame' }).click();
    await page.getByRole('link', { name: fixtureGame.name, exact: true }).click();
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('延迟响应的房间');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    const savedId = await saved.promise;
    const stored = await fixture.pool.query('SELECT name FROM rooms WHERE id = $1', [savedId]);
    expect(stored.rows).toEqual([{ name: '延迟响应的房间' }]);
    await page.goBack();
    await expect(page).toHaveURL(fixture.origin + '/');
    await page.getByRole('link', { name: fixtureGame.name, exact: true }).click();
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
    release.resolve();
    const browserError = await settled.promise;
    if (browserError) expect(browserError).toMatch(/abort|cancel/i);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page).toHaveURL(lobbyPath);
    await page.getByRole('navigation').getByRole('link', { name: '对局' }).click();
    await expect(page.getByText('延迟响应的房间')).toBeVisible();
  } finally {
    release.resolve();
    await page.context().close();
    await fixture.close();
  }
});

test('a missing browser page keeps the site layout and the HTTP 404 status', async ({ page }) => {
  const fixture = await startRoomFixture(true);
  try {
    const url = fixture.origin + '/missing-browser-page';
    expect((await page.goto(url))?.status()).toBe(404);
    await expect(page.getByRole('heading', { name: '未找到页面' })).toBeVisible();
    await expect(page.getByRole('link', { name: '返回主页' })).toBeVisible();
    for (const path of ['/api/missing-browser-page', '/assets/missing-browser-page.js']) {
      const response = await page.request.get(fixture.origin + path, { headers: { accept: 'text/html' } });
      expect(response.status()).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'NOT_FOUND' });
    }
  } finally {
    await page.context().close();
    await fixture.close();
  }
});

test('a failed page chunk keeps the sidebar usable and supports reload', async ({ page }) => {
  const fixture = await startRoomFixture(true);
  try {
    await page.route('**/assets/results-page-*.js', (route) => route.abort(), { times: 1 });
    await page.goto(fixture.origin);
    const navigation = page.getByRole('navigation', { name: '主要导航' });
    const results = navigation.getByRole('link', { name: '战绩' });
    const failure = page.getByRole('heading', { name: '页面加载失败' });
    await results.click();
    await expect(failure).toBeVisible();
    await expect(navigation).toBeVisible();
    await navigation.getByRole('link', { name: '账户' }).click();
    await expect(page.getByRole('heading', { name: '我的账户' })).toBeVisible();
    await results.click();
    await expect(failure).toBeVisible();
    await page.getByRole('button', { name: '重新加载当前页面' }).click();
    await expect(page.getByRole('heading', { name: '我的战绩' })).toBeVisible();
    await expect(page).toHaveURL(fixture.origin + '/results');
    await expect(failure).toHaveCount(0);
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
  await expect(page.getByRole('heading', { name: '登录账号' })).toHaveCSS('font-family', /Noto Serif SC/);
  const email = page.getByRole('textbox', { name: '邮箱' });
  await expect(email).toHaveCSS('background-color', 'rgb(255, 249, 241)');
  await email.fill('missing@example.com');
  const password = page.getByLabel('密码', { exact: true });
  await password.fill('Incorrect-password');
  await password.press('Enter');
  await expect(page.locator('.auth-panel form').getByRole('alert')).toHaveText('邮箱或密码不正确。');
  await expect(page.locator('.app-notice')).toHaveCount(0);
  await expectWithinViewport(page);
  await page.getByRole('link', { name: '注册账号' }).click();
  await expect(page.getByRole('heading', { name: '注册账号' })).toBeVisible();
  await expect(page.getByText('至少 12 个字符。')).toBeVisible();
  await expectWithinViewport(page);
  await page.goto('/verify');
  const verification = page.getByRole('region', { name: '验证邮箱' });
  await expect(verification.getByRole('alert')).toHaveText('链接缺少验证凭证，请重新申请。');
  await expect(verification.getByRole('link', { name: '返回登录' })).toBeVisible();
  await expect(page.getByText('输入注册时设置的密码，完成邮箱验证。')).toHaveCount(0);
  await page.goto('/?view=reset#token=fixture');
  await expect(page.getByLabel('新密码')).toBeVisible();
  await expect(page).toHaveURL(/\/reset#token=fixture$/);
  const skip = page.getByRole('link', { name: '跳到主要内容' });
  await skip.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await expect(page).toHaveURL(/\/reset#token=fixture$/);
  await expect(page.getByLabel('新密码')).toBeVisible();
  await page.goto('/forgot');
  await expect(page.getByRole('heading', { name: '找回密码' })).toBeVisible();
  expect(await page.request.get('/api/session').then((response) => response.json())).toMatchObject({ player: { kind: 'guest' } });
  expect(roomListRequests).toEqual([]);
  await expectWithinViewport(page);
});

test('admin dropdown supports themed options, keyboard and touch at every width', async ({ page, isMobile }) => {
  const email = process.env.BROWSER_ADMIN_EMAIL;
  const password = process.env.BROWSER_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set BROWSER_ADMIN_EMAIL and BROWSER_ADMIN_PASSWORD for the isolated app.');

  await page.goto('/console/login');
  await page.getByRole('textbox', { name: '邮箱' }).fill(email);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录后台' }).click();
  await expect(page).toHaveURL('/console');
  await expect(page.getByRole('heading', { name: '会话期限' })).toBeVisible();
  await expect(page.getByRole('spinbutton', { name: '暂停对局（小时）' })).toHaveCount(0);
  const retention = page.getByRole('spinbutton', { name: '游客会话（小时）' });
  const existingRetention = await retention.inputValue();
  await retention.fill('24');
  await page.getByRole('button', { name: '保存平台设置' }).click();
  await expect(page.locator('.app-notice').filter({ hasText: '平台设置已保存。' })).toHaveCount(1);
  await page.reload();
  await expect(retention).toHaveValue('24');
  await retention.fill(existingRetention);
  await page.getByRole('button', { name: '保存平台设置' }).click();
  await expect(page.locator('.app-notice').filter({ hasText: '平台设置已保存。' })).toHaveCount(1);
  await page.getByRole('navigation', { name: '后台分区' }).getByRole('link', { name: '邮件服务' }).click();
  await expect(page).toHaveURL('/console/mail');
  await expect(page.getByRole('button', { name: '发送测试邮件' })).toBeDisabled();
  await expect(page.getByRole('switch', { name: '启用 SMTP' }).locator('.console-switch-track')).toHaveCSS('border-radius', '999px');

  const trigger = page.getByRole('button', { name: /连接加密/ });
  const list = page.getByRole('listbox', { name: '连接加密' });
  await trigger.focus();
  await trigger.press('ArrowDown');
  await expect(list).toBeFocused();
  await expect(list).toHaveCSS('background-color', 'rgb(255, 249, 241)');
  await expect(list).toHaveCSS('scrollbar-color', 'rgb(132, 107, 85) rgb(246, 240, 230)');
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

async function signInConsole(page: Page) {
  await page.getByRole('textbox', { name: '邮箱' }).fill(fixtureAdmin.email);
  await page.getByLabel('密码', { exact: true }).fill(fixtureAdmin.password);
  await page.getByRole('button', { name: '登录后台' }).click();
}

async function expectIndependentConsole(page: Page) {
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('link', { name: /VanillaGame|返回主页/ })).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /展开导航|收起导航/ })).toHaveCount(0);
  await expectWithinViewport(page);
}

test('console signs in independently, navigates without reloading, and resumes an expired section', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const playerRequests: string[] = [];
  const adminRequests: string[] = [];
  const documents: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/session' || path === '/api/auth/guest') playerRequests.push(path);
    if (path.startsWith('/api/admin/') && request.method() === 'GET') adminRequests.push(path);
    if (request.resourceType() === 'document') documents.push(path);
  });
  const navigation = page.getByRole('navigation', { name: '后台分区' });
  const games = navigation.getByRole('link', { name: '游戏模块' });
  const mail = navigation.getByRole('link', { name: '邮件服务' });
  try {
    await page.goto(fixture.origin + '/?view=admin');
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await expect(page.getByRole('heading', { name: '管理后台登录' })).toBeVisible();
    await expect(navigation).toHaveCount(0);
    await expect(page.locator('.console-brand img')).toHaveAttribute('src', /^\/assets\/VanillaClub-/);
    await page.keyboard.press('Tab');
    await expect(page.getByRole('textbox', { name: '邮箱' })).toBeFocused();
    await expectIndependentConsole(page);
    expect(playerRequests).toEqual([]);

    await signInConsole(page);
    await expect(page).toHaveURL(fixture.origin + '/console');
    await expect(page.getByRole('heading', { name: '会话期限' })).toBeVisible();
    await expect(navigation.getByRole('link', { name: '平台设置' })).toHaveAttribute('aria-current', 'page');
    expect(adminRequests).toEqual(['/api/admin/session', '/api/admin/settings']);
    expect(playerRequests).toEqual([]);
    expect((await context.cookies(fixture.origin)).map(({ name }) => name)).toEqual(['vanillagame-admin']);

    await games.click();
    await expect(page).toHaveURL(fixture.origin + '/console/games');
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();
    await expect(games).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('main')).toBeFocused();
    await expectIndependentConsole(page);
    expect(adminRequests).toEqual(['/api/admin/session', '/api/admin/settings', '/api/admin/games']);
    await mail.click();
    await expect(page.getByRole('switch', { name: '启用 SMTP' })).toBeVisible();
    await expect(mail).toHaveAttribute('aria-current', 'page');
    await page.goBack();
    await expect(page).toHaveURL(fixture.origin + '/console/games');
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(fixture.origin + '/console/mail');
    await expect(mail).toHaveAttribute('aria-current', 'page');
    expect(documents).toEqual(['/']);
    expect(adminRequests.filter((path) => path === '/api/admin/session')).toHaveLength(1);

    const headers = { origin: fixture.origin };
    const guest = await page.request.post(`${fixture.origin}/api/auth/guest`, { headers, data: {} });
    expect(guest.ok()).toBe(true);
    const player = (await guest.json() as Session).player;
    await page.getByRole('button', { name: '退出后台' }).click();
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await expect(page.getByRole('button', { name: '登录后台' })).toBeVisible();
    expect(await page.evaluate(() => history.state?.vanillaGameConsoleSection)).toBeUndefined();
    expect(await page.request.get(fixture.origin + '/api/session').then((response) => response.json())).toEqual({ player });
    expect((await context.cookies(fixture.origin)).map(({ name }) => name)).toEqual(['vanillagame']);

    await page.goto(fixture.origin + '/console/games/');
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await page.reload();
    await signInConsole(page);
    await expect(page).toHaveURL(fixture.origin + '/console/games');
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => history.state?.vanillaGameConsoleSection)).toBeUndefined();
    await fixture.pool.query('UPDATE admin_sessions SET expires_at = clock_timestamp()');
    await page.getByRole('button', { name: '启用', exact: true }).click();
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await expect(page.getByRole('alert')).toHaveText('后台会话已过期，请重新登录。');
    await expect(navigation).toHaveCount(0);
    await expectIndependentConsole(page);
    await signInConsole(page);
    await expect(page).toHaveURL(fixture.origin + '/console/games');
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();
    expect(await page.request.get(fixture.origin + '/api/session').then((response) => response.json())).toEqual({ player });
    expect(playerRequests).toEqual([]);
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('console restores a mail deep link and rejects an unrecognized resume target', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  try {
    await page.goto(fixture.origin + '/console/mail?next=https://example.org/#next');
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await signInConsole(page);
    await expect(page).toHaveURL(fixture.origin + '/console/mail');
    await page.reload();
    await expect(page.getByRole('heading', { name: '邮件服务' })).toBeVisible();
    let smtpUpdates = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/api/admin/settings') && request.method() === 'PATCH') smtpUpdates++;
    });
    const smtp = page.getByRole('switch', { name: '启用 SMTP' });
    await expect(smtp).toHaveAttribute('aria-checked', 'false');
    await smtp.press('Space');
    await expect(smtp).toHaveAttribute('aria-checked', 'true');
    await expect(smtp).toContainText('保存后启用');
    expect(smtpUpdates).toBe(0);
    await page.getByRole('textbox', { name: 'SMTP 主机' }).fill('mail.example.test');
    await page.getByRole('textbox', { name: '发件邮箱' }).fill('sender@example.test');
    const send = page.getByRole('button', { name: '发送测试邮件' });
    await expect(send).toBeDisabled();
    await page.getByRole('button', { name: '保存邮件设置' }).click();
    await expect(page.getByRole('status')).toHaveText('邮件设置已保存。');
    await send.click();
    await expect(page.getByRole('status')).toContainText('测试邮件已发送。');
    expect(fixture.outbox.at(-1)?.to).toBe(fixtureAdmin.email);
    await page.reload();
    await expect(smtp).toHaveAttribute('aria-checked', 'true');
    expect(smtpUpdates).toBe(1);
    await expectIndependentConsole(page);

    await fixture.pool.query("UPDATE settings SET smtp_secret = 'fixture-unread-password' WHERE id = 1");
    await page.reload();
    const password = page.getByLabel('SMTP 密码');
    await expect(password).toHaveValue('');
    const clear = page.getByRole('button', { name: '清除已保存的密码' });
    await clear.click();
    await expect(page.getByText('保存后清除。')).toBeVisible();
    await expect(password).toBeDisabled();
    await page.getByRole('button', { name: '撤销清除' }).click();
    await expect(password).toBeEnabled();
    await expect(page.getByText('已有密码。留空时保留当前密码。')).toBeVisible();
    expect(smtpUpdates).toBe(1);
    await clear.click();
    await page.getByRole('button', { name: '保存邮件设置' }).click();
    await expect(page.getByText('未设置密码。')).toBeVisible();
    expect((await fixture.pool.query('SELECT smtp_secret FROM settings WHERE id = 1')).rows[0].smtp_secret).toBeNull();

    await page.goto(fixture.origin + '/console/login');
    await expect(page).toHaveURL(fixture.origin + '/console');
    await page.getByRole('button', { name: '退出后台' }).click();
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await page.evaluate(() => history.replaceState({ vanillaGameConsoleSection: 'https://example.org/', preserve: true }, ''));
    await signInConsole(page);
    await expect(page).toHaveURL(fixture.origin + '/console');
    expect(await page.evaluate(() => history.state)).toEqual({ preserve: true });
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('console session and section failures retry independently', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const serviceFailure = { status: 500, json: { code: 'INTERNAL_ERROR', message: '服务暂时不可用。' } };
  try {
    await page.route('**/api/admin/session', (route) => route.fulfill(serviceFailure), { times: 1 });
    await page.goto(fixture.origin + '/console/games');
    await expect(page.getByRole('alert')).toHaveText('服务暂时不可用。');
    await expect(page).toHaveURL(fixture.origin + '/console/games');
    await expectIndependentConsole(page);
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page).toHaveURL(fixture.origin + '/console/login');
    await signInConsole(page);
    await expect(page.getByRole('heading', { name: '游戏模块' })).toBeVisible();
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();

    await page.route('**/api/admin/settings', (route) => route.fulfill(serviceFailure), { times: 1 });
    await page.getByRole('link', { name: '邮件服务' }).click();
    await expect(page.getByRole('alert')).toHaveText('服务暂时不可用。');
    await expect(page).toHaveURL(fixture.origin + '/console/mail');
    await page.getByRole('button', { name: '重试读取邮件服务' }).click();
    await expect(page.getByRole('switch', { name: '启用 SMTP' })).toBeVisible();
    await expectIndependentConsole(page);
    expect((await page.request.get(fixture.origin + '/console/unknown')).status()).toBe(404);
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('console permissions save independently and preserve the session draft', async ({ page, context, isMobile }) => {
  const fixture = await startRoomFixture(true);
  const origin = fixture.origin;
  try {
    await page.goto(origin + '/console');
    await signInConsole(page);
    const permissionGroup = page.getByRole('region', { name: '游客权限' });
    const create = permissionGroup.getByRole('switch', { name: '允许游客创建房间' });
    const join = permissionGroup.getByRole('switch', { name: '允许游客加入其他玩家的房间' });
    const hours = page.getByRole('spinbutton', { name: '游客会话（小时）' });
    const days = await page.getByRole('spinbutton', { name: '玩家账号会话（天）' }).inputValue();
    await hours.fill('36');
    await expect(create).toHaveAttribute('aria-checked', 'true');
    await expect(join).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    await expect(create).toHaveCSS('min-height', '60px');

    await expect(permissionGroup.getByRole('heading', { name: '游客权限' })).toBeVisible();
    await expect(create).toBeVisible();
    await expectWithinViewport(page);

    const updates: object[] = [];
    const held = Promise.withResolvers<void>();
    const firstSaved = Promise.withResolvers<number>();
    let failCreate = false;
    await page.route('**/api/admin/settings', async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      const update = route.request().postDataJSON();
      updates.push(update);
      if (failCreate && update.guestCanCreate === true) {
        return route.fulfill({ status: 503, json: { message: '暂时无法保存游客权限。' } });
      }
      if (updates.length === 1) {
        const response = await route.fetch();
        firstSaved.resolve(response.status());
        await held.promise;
        await route.fulfill({ response });
      } else await route.continue();
    });

    try {
      await create.press('Space');
      expect(await firstSaved.promise).toBe(200);
      await expect(create).toBeFocused();
      await expect(create).toHaveAttribute('aria-disabled', 'true');
      await create.press('Enter');
      if (isMobile) await join.tap();
      else await join.press('Enter');
      await expect(join).toHaveAttribute('aria-checked', 'false');
      expect(updates).toEqual([{ guestCanCreate: false }, { guestCanJoin: false }]);
    } finally {
      held.resolve();
    }
    await expect(create).toHaveAttribute('aria-checked', 'false');
    await expect(join).toHaveAttribute('aria-checked', 'false');
    await expect(hours).toHaveValue('36');

    failCreate = true;
    await create.press('Space');
    await expect(page.getByRole('alert')).toHaveText('暂时无法保存游客权限。');
    await expect(create).toHaveAttribute('aria-checked', 'false');
    await expect(create).toBeFocused();
    await expect(hours).toHaveValue('36');
    await page.getByRole('button', { name: '保存平台设置' }).click();
    await expect(page.locator('.app-notice').filter({ hasText: '平台设置已保存。' })).toHaveCount(1);
    expect(updates).toEqual([
      { guestCanCreate: false }, { guestCanJoin: false }, { guestCanCreate: true },
      { guestSessionHours: 36, accountSessionDays: Number(days) },
    ]);
    await page.reload();
    await expect(hours).toHaveValue('36');
    await expect(create).toHaveAttribute('aria-checked', 'false');
    await expect(join).toHaveAttribute('aria-checked', 'false');
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('console waits for an old logout response before another document logs in', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const origin = fixture.origin;
  const second = await context.newPage();
  try {
    await second.goto(origin + '/console/login');
    await expect(second.getByRole('heading', { name: '管理后台登录' })).toBeVisible();
    await page.goto(origin + '/console');
    await signInConsole(page);
    await expect(page).toHaveURL(origin + '/console');
    await page.getByRole('link', { name: '游戏模块' }).click();
    await expect(page.getByText('已停用', { exact: true })).toBeVisible();

    const sectionReads: string[] = [];
    const loginRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/admin/settings') && request.method() === 'GET') sectionReads.push(request.url());
    });
    second.on('request', (request) => {
      if (request.url().endsWith('/api/admin/auth/login') && request.method() === 'POST') loginRequests.push(request.url());
    });
    let releaseLogout!: () => void;
    const heldLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
    let deleteFinished!: (status: number) => void;
    const deleted = new Promise<number>((resolve) => { deleteFinished = resolve; });
    await page.route('**/api/admin/auth/logout', async (route) => {
      const response = await route.fetch();
      expect(response.headers()['set-cookie']).toMatch(/^vanillagame-admin=;/);
      deleteFinished(response.status());
      await heldLogout;
      await route.fulfill({ response });
    });

    try {
      await page.getByRole('button', { name: '退出后台' }).click();
      expect(await deleted).toBe(200);
      expect((await page.request.get(origin + '/api/admin/session').then((response) => response.json())).admin).toBeNull();
      await page.goBack();
      await expect(page).toHaveURL(origin + '/console');
      await expect(page.getByRole('status')).toHaveText('正在退出后台…');
      await expect(page.getByRole('navigation', { name: '后台分区' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '登录后台' })).toHaveCount(0);
      expect(sectionReads).toEqual([]);

      await signInConsole(second);
      await expect.poll(() => second.evaluate(async () => (await navigator.locks.query()).pending?.map(({ name }) => name)))
        .toContain('vanillagame:admin-session');
      expect(loginRequests).toEqual([]);

      const direct = await context.newPage();
      await direct.goto(origin + '/console/mail');
      await expect(direct.getByRole('status')).toHaveText('正在验证管理员身份…');
      await expect(direct.getByRole('button', { name: '登录后台' })).toHaveCount(0);
      releaseLogout();
      await expect(second).toHaveURL(origin + '/console');
      await expect(second.getByRole('heading', { name: '平台设置' })).toBeVisible();
      await expect(direct.getByRole('heading', { name: '邮件服务' })).toBeVisible();
      expect(loginRequests).toHaveLength(1);
      expect((await second.request.get(origin + '/api/admin/session').then((response) => response.json())).admin).toMatchObject({ email: fixtureAdmin.email });
      await second.getByRole('link', { name: '游戏模块' }).click();
      await expect(second.getByText('已停用', { exact: true })).toBeVisible();
    } finally {
      releaseLogout();
    }
  } finally {
    await context.close();
    await fixture.close();
  }
});

test('console keeps a new login after the logout document is replaced', async ({ page, context }) => {
  const fixture = await startRoomFixture(true);
  const origin = fixture.origin;
  try {
    await page.goto(origin + '/console/login');
    await signInConsole(page);
    await expect(page.getByRole('heading', { name: '平台设置' })).toBeVisible();

    let releaseLogout!: () => void;
    const heldLogout = new Promise<void>((resolve) => { releaseLogout = resolve; });
    let notifyDeleted!: (status: number) => void;
    const deleted = new Promise<number>((resolve) => { notifyDeleted = resolve; });
    let notifyReleased!: () => void;
    const released = new Promise<void>((resolve) => { notifyReleased = resolve; });
    await page.route('**/api/admin/auth/logout', async (route) => {
      const response = await route.fetch();
      notifyDeleted(response.status());
      await heldLogout;
      // Full document navigation can cancel the original fetch before this response is released.
      await route.fulfill({ response }).catch(() => {});
      notifyReleased();
    });

    try {
      await page.getByRole('button', { name: '退出后台' }).click();
      expect(await deleted).toBe(200);
      const document = await page.goto(origin + '/console/mail');
      expect(document?.request().resourceType()).toBe('document');
      await expect(page).toHaveURL(origin + '/console/login');
      await signInConsole(page);
      await expect(page.getByRole('heading', { name: '邮件服务' })).toBeVisible();
      releaseLogout();
      await released;
      expect((await page.request.get(origin + '/api/admin/session').then((response) => response.json())).admin).toMatchObject({ email: fixtureAdmin.email });
      await page.getByRole('link', { name: '游戏模块' }).click();
      await expect(page.getByText('已停用', { exact: true })).toBeVisible();
    } finally {
      releaseLogout();
    }
  } finally {
    await context.close();
    await fixture.close();
  }
});
