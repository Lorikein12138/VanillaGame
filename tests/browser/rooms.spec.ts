import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { digestToken, hashPassword, newToken } from '../../src/server/security.ts';
import type { RoomView, Session } from '../../src/shared/platform.ts';
import { fixtureAdmin, fixtureGame, fixturePlayer, fixturePlayerName, seedFixturePlayer, startRoomFixture } from '../fixtures/rooms.ts';

let fixture: Awaited<ReturnType<typeof startRoomFixture>>;

test.beforeEach(async () => { fixture = await startRoomFixture(true); });
test.afterEach(async ({ context }) => {
  try {
    // End the browser's SSE and HTTP connections before shutting down Fastify.
    await context.close();
  } finally {
    await fixture?.close();
  }
});

test('empty quick match refreshes rooms, restores focus and opens the shared form without creating a room', async ({ page }) => {
  await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
  await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
  const match = page.getByRole('button', { name: '快速匹配' });
  const prompt = page.getByRole('dialog', { name: '没有可加入的房间' });
  const form = page.getByRole('dialog', { name: '创建房间' });
  await expect(page.getByText('0 间可加入')).toBeVisible();
  let matchPosts = 0;
  let roomPosts = 0;
  let roomReads = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/match') && request.method() === 'POST') matchPosts++;
    if (request.url().endsWith('/api/rooms')) {
      if (request.method() === 'GET') roomReads++;
      if (request.method() === 'POST') roomPosts++;
    }
  });
  await match.click();
  await expect(prompt.getByRole('button', { name: '取消' })).toBeFocused();
  await expect.poll(() => roomReads).toBe(1);
  await page.keyboard.press('Escape');
  await expect(prompt).toBeHidden();
  await expect(match).toBeFocused();
  await match.press('Enter');
  await prompt.getByRole('button', { name: '取消' }).click();
  await expect(match).toBeFocused();
  await match.click();
  await prompt.getByRole('button', { name: '创建房间' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(1);
  await expect(form.getByRole('textbox', { name: '房间名称' })).toBeFocused();
  await expect(form.getByRole('textbox', { name: '房间名称' })).toHaveValue(/^房间验收模块 #[0-9A-Z]{4}$/);
  await expect(form.getByRole('spinbutton', { name: '座位数' })).toHaveAttribute('max', '4');
  expect(matchPosts).toBe(3);
  expect(roomPosts).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
  await form.getByRole('button', { name: '取消' }).click();
  await expect(match).toBeFocused();
  await match.click();
  await prompt.getByRole('button', { name: '创建房间' }).click();
  await form.getByRole('button', { name: '创建房间' }).click();
  await expect(page).toHaveURL(/\/room\/[A-Z0-9]{16}$/);
  expect(roomPosts).toBe(1);
});

test('a stale room list uses the quick match response, but a late response or another error does not open the prompt', async ({ page }) => {
  await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
  const seeded = await fixture.pool.query<{ id: string }>(`INSERT INTO principals (id, kind, display_name)
    VALUES ($1, 'guest', '大厅主人') RETURNING id`, [randomUUID()]);
  const roomId = randomUUID();
  await fixture.pool.query(`INSERT INTO rooms (id, game_id, game_version, name, visibility, capacity, host_id)
    VALUES ($1, $2, $3, '会消失的房间', 'public', 2, $4)`, [roomId, fixtureGame.id, fixtureGame.version, seeded.rows[0].id]);
  await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
  await expect(page.getByRole('button', { name: '会消失的房间' })).toBeVisible();
  await fixture.pool.query("UPDATE rooms SET visibility = 'private' WHERE id = $1", [roomId]);
  const match = page.getByRole('button', { name: '快速匹配' });
  const prompt = page.getByRole('dialog', { name: '没有可加入的房间' });
  await match.click();
  await expect(prompt).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('0 间可加入')).toBeVisible();
  await expect(match).toBeFocused();
  await page.route('**/api/match', (route) => route.fulfill({ status: 409, json: { code: 'GAME_DISABLED', message: '游戏已停用。' } }), { times: 1 });
  await match.click();
  await expect(page.getByRole('alert').getByText('游戏已停用。', { exact: true })).toBeVisible();
  await expect(prompt).toHaveCount(0);
  let respond!: () => void;
  const responseGate = new Promise<void>((resolve) => { respond = resolve; });
  let matched!: () => void;
  const requestArrived = new Promise<void>((resolve) => { matched = resolve; });
  await page.route('**/api/match', async (route) => {
    matched();
    await responseGate;
    await route.fulfill({ status: 404, json: { code: 'NO_MATCH', message: '当前没有可加入的公开房间。' } }).catch(() => {});
  }, { times: 1 });
  await match.click();
  await requestArrived;
  await expect(page.getByRole('button', { name: '查看规则' })).toBeDisabled();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await page.getByRole('link', { name: '返回游戏目录' }).click();
  await expect(page).toHaveURL(`${fixture.origin}/`);
  respond();
  await expect(prompt).toHaveCount(0);
});

test('a quick-match prompt does not reopen when the original account returns in another tab', async ({ page, context }) => {
  await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
  await seedFixturePlayer(fixture.pool);
  const login = await page.request.post(`${fixture.origin}/api/auth/login`, {
    headers: { origin: fixture.origin }, data: fixturePlayer,
  });
  expect(login.ok()).toBe(true);
  const original = await login.json() as Session;
  await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
  const prompt = page.getByRole('dialog', { name: '没有可加入的房间' });
  const match = page.getByRole('button', { name: '快速匹配' });
  await match.click();
  await expect(prompt).toBeVisible();

  const secondTab = await context.newPage();
  await secondTab.goto(`${fixture.origin}/account`);
  await secondTab.getByRole('button', { name: '退出登录' }).click();
  await expect(prompt).toHaveCount(0);
  await secondTab.goto(`${fixture.origin}/login`);
  const refreshed = page.waitForResponse(async (response) =>
    response.url().endsWith('/api/session') && response.ok() && (await response.json() as Session).player?.id === original.player?.id);
  await signIn(secondTab);
  await refreshed;
  await expect(prompt).toHaveCount(0);
  await match.click();
  await expect(prompt).toBeVisible();
});

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

async function signIn(page: Page, login = fixturePlayer) {
  await page.getByRole('textbox', { name: '邮箱' }).fill(login.email);
  await page.getByLabel('密码', { exact: true }).fill(login.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

async function seedOtherAccount() {
  const login = { email: 'other-browser@example.com', password: 'other-browser-test-password' };
  await fixture.pool.query(`INSERT INTO principals (id, kind, display_name, email, password_hash, verified_at)
    VALUES ($1, 'account', '另一位玩家', $2, $3, now())`, [randomUUID(), login.email, await hashPassword(login.password)]);
  return login;
}

async function enterGuest(page: Page) {
  await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
}

async function goAdmin(page: Page) {
  await page.goto(`${fixture.origin}/console`);
  await expect(page).toHaveURL(`${fixture.origin}/console/login`);
  await page.getByRole('textbox', { name: '邮箱' }).fill(fixtureAdmin.email);
  await page.getByLabel('密码', { exact: true }).fill(fixtureAdmin.password);
  await page.getByRole('button', { name: '登录后台' }).click();
  await expect(page).toHaveURL(`${fixture.origin}/console`);
  await page.getByRole('navigation', { name: '后台分区' }).getByRole('link', { name: '游戏模块' }).click();
  await expect(page).toHaveURL(`${fixture.origin}/console/games`);
}

async function createRoom(page: Page, name: string, visibility: 'public' | 'private', capacity = 2) {
  const response = await page.request.post(`${fixture.origin}/api/rooms`, {
    headers: { origin: fixture.origin }, data: { gameId: fixtureGame.id, name, visibility, capacity },
  });
  expect(response.status()).toBe(201);
  return await response.json() as RoomView;
}

async function seedWaitingRooms(principalId: string, name: string, first: number, last: number) {
  await fixture.pool.query(`WITH new_rooms AS (
    INSERT INTO rooms (id, game_id, game_version, name, visibility, capacity, host_id)
    SELECT ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
      $1, $2, $4 || ' ' || n, 'private', 2, $3
      FROM generate_series($5::int, $6::int) n
    RETURNING id
  ) INSERT INTO room_members (room_id, principal_id, seat) SELECT id, $3, 1 FROM new_rooms`,
  [fixtureGame.id, fixtureGame.version, principalId, name, first, last]);
}

test('two sessions match, prepare, lock seats and exit on administrator disable', async ({ page, browser, isMobile }) => {
  const device = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const admin = await browser.newPage(device);
  const guestContext = await browser.newContext(device);
  const guest = await guestContext.newPage();
  try {
    await goAdmin(admin);
    await admin.getByRole('button', { name: '启用', exact: true }).click();
    await expect(admin.getByText('已启用', { exact: true })).toBeVisible();

    await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
    const logo = page.getByRole('link', { name: 'VanillaGame' }).locator('img');
    const favicon = page.locator('link[rel="icon"]');
    await expect(logo).toHaveAttribute('src', /^\/assets\/VanillaClub-[^/]+\.png$/);
    await expect(favicon).toHaveAttribute('href', /^\/assets\/VanillaClub-[^/]+\.ico$/);
    await expect(logo).toHaveJSProperty('naturalWidth', 1024);
    const paths = await Promise.all([logo.getAttribute('src'), favicon.getAttribute('href')]);
    const resources = await Promise.all(paths.map((path) => page.request.get(new URL(path!, fixture.origin).href)));
    for (const response of resources) expect(response.status()).toBe(200);
    const iconWidth = await favicon.evaluate(async (link: HTMLLinkElement) => {
      const image = new Image();
      image.src = link.href;
      await image.decode();
      return image.naturalWidth;
    });
    expect(iconWidth).toBeGreaterThan(0);
    await enterGuest(page);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('围桌验收');
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('heading', { name: '围桌验收' })).toBeVisible();
    await expect(page).toHaveURL(/\/room\/[A-Z0-9]{16}$/);
    const roomPath = page.url();
    await expect(page.getByRole('textbox', { name: '邀请链接' })).toHaveValue(roomPath);
    await expect(page.getByRole('textbox', { name: '邀请码', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '开始游戏' })).toBeDisabled();
    await expectWithinViewport(page);

    await guest.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
    await guest.getByRole('button', { name: '围桌验收' }).click();
    await expect(guest).toHaveURL(roomPath);
    const ready = guest.getByRole('button', { name: '准备', exact: true });
    await expect(ready).toHaveCSS('min-height', '48px');
    if (isMobile) await ready.tap();
    else {
      await ready.focus();
      await expect(ready).toBeFocused();
      await ready.press('Enter');
    }
    await expect(page.getByText('已准备')).toBeVisible();
    await expect(guest.getByRole('navigation', { name: '主要导航' })).toBeVisible();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(guest.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await expect(guest).toHaveURL(roomPath.replace('/room/', '/game/'));
    await expect(page).toHaveURL(roomPath.replace('/room/', '/game/'));
    await expect(guest.getByRole('button', { name: '退出房间' })).toHaveCount(0);
    await expect(guest.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    await expect(guest.locator('main[inert]')).toHaveCount(0);
    const otherGuestTab = await guest.context().newPage();
    await otherGuestTab.goto(guest.url());
    await expect(otherGuestTab.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await guest.getByRole('button', { name: '退出游戏' }).click();
    await guest.getByRole('button', { name: '确认退出' }).click();
    const exited = otherGuestTab.getByRole('dialog', { name: '此连接已退出游戏' });
    await expect(exited).toBeVisible();
    await otherGuestTab.reload();
    await expect(exited).toBeVisible();
    await otherGuestTab.evaluate(() => { document.body.dataset.reentryDocument = 'original'; });
    await exited.getByRole('link', { name: '重新进入' }).click();
    await expect(otherGuestTab.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await expect(otherGuestTab.locator('body')).toHaveAttribute('data-reentry-document', 'original');
    await expect(exited).toHaveCount(0);
    await otherGuestTab.close();
    await guest.getByRole('navigation').getByRole('link', { name: '对局', exact: true }).click();
    const activeRooms = guest.getByRole('region', { name: '我的房间' });
    await expect(activeRooms.locator('.match-row-meta').getByText('房间验收模块', { exact: true })).toBeVisible();
    await expect(activeRooms.locator('.match-row-meta').getByText('版本 2', { exact: true })).toBeVisible();
    await expect(activeRooms.locator('.match-row-meta').getByText('对局进行中', { exact: true })).toBeVisible();
    await activeRooms.getByRole('link', { name: '返回对局' }).click();
    await expect(guest.getByRole('heading', { name: '围桌验收' })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole('button', { name: '退出游戏' })).toBeVisible();

    await admin.getByRole('button', { name: '停用', exact: true }).click();
    const confirmation = admin.getByRole('dialog', { name: '停用游戏模块' });
    await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused();
    await expect(confirmation).toHaveAccessibleDescription(/房间验收模块.*关闭.*在用房间/);
    await confirmation.getByRole('button', { name: '取消' }).click();
    await expect(confirmation).toBeHidden();
    await expect(admin.getByText('已启用', { exact: true })).toBeVisible();
    await admin.getByRole('button', { name: '停用', exact: true }).click();
    await confirmation.getByRole('button', { name: '确认停用' }).click();
    for (const member of [page, guest]) {
      const dialog = member.getByRole('dialog', { name: '游戏已停用' });
      await expect(dialog).toBeVisible();
      const explanation = '管理员已停用此游戏，房间现已关闭访问。';
      await expect(dialog.getByText(explanation, { exact: true })).toBeVisible();
      await expect(dialog).toHaveAccessibleDescription(explanation);
      const back = dialog.getByRole('link', { name: '返回主页' });
      await expect(back).toBeFocused();
      await expectWithinViewport(member);
      if (isMobile) await back.tap();
      else await back.press('Enter');
      await expect(member.getByText('还没有开放的游戏。')).toBeVisible();
    }
  } finally {
    await guestContext.close();
    await admin.close();
  }
});

test('private invite excludes public matching and survives guest-to-account login', async ({ page, browser, isMobile }) => {
  const device = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const friend = await browser.newPage(device);
  const otherDevice = await browser.newPage(device);
  const roomName = 'LongPrivateRoomName'.repeat(2).slice(0, 32);
  try {
    await seedFixturePlayer(fixture.pool);
    await goAdmin(friend);
    await friend.getByRole('button', { name: '启用', exact: true }).click();
    await expect(friend.getByText('已启用', { exact: true })).toBeVisible();
    await friend.getByRole('navigation', { name: '后台分区' }).getByRole('link', { name: '平台设置' }).click();
    const permissions = friend.getByRole('switch', { name: '允许游客加入其他玩家的房间' });
    await permissions.click();
    await expect(permissions).toHaveAttribute('aria-checked', 'false');
    await friend.context().clearCookies();

    await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
    await enterGuest(page);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill(roomName.slice(0, 16));
    const visibility = page.getByRole('group', { name: '可见范围' });
    await visibility.getByRole('radio', { name: '公开' }).press('ArrowRight');
    await expect(visibility.getByRole('radio', { name: '私密' })).toBeChecked();
    await expect(visibility.getByRole('radio', { name: '私密' })).toBeFocused();
    const created = page.waitForResponse((response) => response.url().endsWith('/api/rooms') && response.request().method() === 'POST');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    const room = await response.json() as RoomView;
    await page.waitForURL(/\/room\/[A-Z0-9]{16}$/);
    await fixture.pool.query('UPDATE rooms SET name = $2 WHERE id = $1', [room.id, roomName]);
    await page.reload();
    await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
    const roomUrl = page.url();
    await page.getByRole('button', { name: '生成邀请链接' }).click();
    const inviteInput = page.getByRole('textbox', { name: '邀请链接' });
    await expect(inviteInput).toHaveValue(/\/room\/[A-Z0-9]{16}\/[A-Z0-9]{6}$/);
    const invite = await inviteInput.inputValue();
    const invitePage = await page.request.get(invite);
    expect(invitePage.headers()['cache-control']).toBe('no-store');
    expect(invitePage.headers()['referrer-policy']).toBe('no-referrer');
    await expectWithinViewport(page);

    await friend.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
      await expect(friend.getByRole('heading', { name: `${fixtureGame.name} 游戏大厅` })).toBeVisible();
    await expect(friend.getByText(roomName)).toHaveCount(0);
    let invitePosts = 0;
    friend.on('request', (request) => { if (request.url().endsWith('/api/rooms/join-invite') && request.method() === 'POST') invitePosts++; });
    const inviteWithExtras = `${invite}?source=share#shared`;
    await friend.goto(inviteWithExtras);
    await expect(friend.getByRole('alert')).toHaveText('当前仅允许登录账号加入其他玩家的房间。');
    expect(invitePosts).toBe(1);
    await friend.getByRole('button', { name: '登录账号' }).click();
    const login = friend.getByRole('dialog', { name: '登录账号' });
    await expect(login).toBeVisible();
    await login.getByRole('button', { name: '取消' }).click();
    await expect(login).toBeHidden();
    await expect(friend.getByRole('button', { name: '登录账号' })).toBeFocused();
    await expect(friend.getByRole('alert')).toHaveText('当前仅允许登录账号加入其他玩家的房间。');
    await expect(friend).toHaveURL(inviteWithExtras);
    expect(invitePosts).toBe(1);
    await friend.getByRole('button', { name: '登录账号' }).click();
    await signIn(friend);
    await expect(friend).toHaveURL(roomUrl);
    await expect(friend.getByText(`${fixturePlayerName}（你）`)).toBeVisible();
    expect(invitePosts).toBe(2);
    await expect(page.getByText(fixturePlayerName, { exact: true })).toBeVisible();
    await expectWithinViewport(friend);

    await page.getByRole('link', { name: '对局', exact: true }).click();
    const guestRooms = page.getByRole('region', { name: '我的房间' });
    await expect(guestRooms.getByText(roomName, { exact: true })).toBeVisible();
    await expect(guestRooms.locator('.match-row-meta').getByText('房间验收模块', { exact: true })).toBeVisible();
    await expect(guestRooms.locator('.match-row-meta').getByText('版本 2', { exact: true })).toBeVisible();
    await expect(guestRooms.locator('.match-row-meta').getByText('等候开局', { exact: true })).toBeVisible();
    await expectWithinViewport(page);
    const openRoom = guestRooms.getByRole('link', { name: '打开房间' });
    await expect(openRoom).toHaveCSS('min-height', '44px');
    if (isMobile) await openRoom.tap();
    else {
      await openRoom.focus();
      await expect(openRoom).toBeFocused();
      await openRoom.press('Enter');
    }
    await expect(page).toHaveURL(roomUrl);

    await otherDevice.goto(`${fixture.origin}/login`);
    await signIn(otherDevice, await seedOtherAccount());
    await expect(otherDevice.getByRole('heading', { name: '我的账户' })).toBeVisible();
    await page.getByRole('button', { name: '生成邀请链接' }).click();
    await expect(page.getByRole('textbox', { name: '邀请链接' })).not.toHaveValue(invite);
    await otherDevice.goto(invite);
    await expect(otherDevice.getByRole('alert')).toHaveText('此邀请无效或已失效。');
    let restorePosts = 0;
    otherDevice.on('request', (request) => { if (request.url().endsWith('/api/rooms/join-invite') && request.method() === 'POST') restorePosts++; });
    await otherDevice.getByRole('button', { name: '切换账号' }).click();
    await signIn(otherDevice);
    await expect(otherDevice).toHaveURL(roomUrl);
    expect(restorePosts).toBe(0);
    await otherDevice.goBack();
    await expect(otherDevice).toHaveURL(`${fixture.origin}/account`);
    await otherDevice.getByRole('link', { name: '对局', exact: true }).click();
    const accountRoom = otherDevice.getByRole('region', { name: '我的房间' }).getByRole('link', { name: '打开房间' });
    await accountRoom.click();
    await expect(otherDevice).toHaveURL(roomUrl);
    await expect(otherDevice.getByText(`${fixturePlayerName}（你）`)).toBeVisible();
  } finally {
    await otherDevice.close();
    await friend.close();
  }
});

test('switches accounts on an active room link and automatically returns to the original seat', async ({ page, browser, isMobile }) => {
  const friend = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const origin = fixture.origin;
  try {
    await seedFixturePlayer(fixture.pool);
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    const other = await seedOtherAccount();
    await page.goto(`${origin}/${fixtureGame.id}/lobby`);
    await enterGuest(page);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    const waitingLink = await page.getByRole('textbox', { name: '邀请链接' }).inputValue();
    await friend.goto(`${origin}/login`);
    await signIn(friend);
    await expect(friend).toHaveURL(`${origin}/account`);
    await friend.goto(waitingLink);
    await friend.getByRole('button', { name: '准备', exact: true }).click();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(friend.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await friend.goto(`${origin}/account`);
    await friend.getByRole('button', { name: '退出登录' }).click();
    await expect(friend).toHaveURL(`${origin}/`);
    await friend.goto(`${origin}/login`);
    await signIn(friend, other);
    await expect(friend).toHaveURL(`${origin}/account`);
    await friend.goto(waitingLink.replace('/room/', '/game/'));
    await expect(friend.getByRole('alert')).toHaveText('没有可访问的房间。');
    await friend.getByRole('button', { name: '切换账号' }).click();
    await signIn(friend);
    await expect(friend).toHaveURL(waitingLink.replace('/room/', '/game/'));
    await expect(friend.getByRole('button', { name: '退出游戏' })).toBeVisible();
  } finally {
    await friend.close();
  }
});

test('joins from the lobby button, quick match and the invite dialog without duplicate requests', async ({ page, browser, isMobile }) => {
  const guest = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await page.goto(lobby);
    await enterGuest(page);
    const byButton = await createRoom(page, '按钮入座', 'public');
    const match = await createRoom(page, '匹配入座', 'public');
    const invite = await createRoom(page, '短码入座', 'private');
    const number = 'AB12CD34EF56GH78';
    const code = 'A7B8C9';
    await fixture.pool.query('UPDATE rooms SET number = $1, invitation_digest = $2 WHERE id = $3',
      [number, digestToken(`${invite.id}:${code}`), invite.id]);

    let joins = 0;
    let matches = 0;
    guest.on('request', (request) => {
      if (request.method() !== 'POST') return;
      if (request.url().endsWith('/join')) joins++;
      if (request.url().endsWith('/api/match')) matches++;
    });
    await guest.goto(lobby);
    const row = guest.getByRole('listitem').filter({ hasText: byButton.name });
    await row.getByRole('button', { name: '加入', exact: true }).waitFor();
    await expect(row.getByRole('button', { name: '加入', exact: true })).toBeEnabled();
    await row.evaluate((element) => {
      const buttons = element.querySelectorAll('button');
      buttons[1].click();
      buttons[0].click();
      document.querySelector<HTMLButtonElement>('.lobby-quick-match button')?.click();
    });
    await expect(guest).toHaveURL(`${fixture.origin}/${fixtureGame.id}/room/${byButton.number}`);
    await expect(guest.getByRole('button', { name: '准备', exact: true })).toBeVisible();
    expect(joins).toBe(1);
    expect(matches).toBe(0);
    await guest.goBack();
    await expect(guest).toHaveURL(lobby);
    await guest.getByRole('button', { name: '快速匹配' }).click();
    await expect(guest).toHaveURL(`${fixture.origin}/${fixtureGame.id}/room/${match.number}`);
    await expect(guest.getByRole('button', { name: '准备', exact: true })).toBeVisible();
    expect(matches).toBe(1);

    await guest.goto(`${lobby}/invite`);
    const dialog = guest.getByRole('dialog', { name: '使用邀请码' });
    const codeField = dialog.getByRole('textbox', { name: '邀请码或邀请链接' });
    await expect(guest.getByRole('heading', { name: `${fixtureGame.name} 游戏大厅` })).toBeAttached();
    await expect(codeField).toBeFocused();
    await guest.keyboard.press('Escape');
    const trigger = guest.getByRole('button', { name: '使用邀请码' });
    await expect(trigger).toBeFocused();
    await expect(guest).toHaveURL(lobby);
    await trigger.press('Enter');
    await codeField.pressSequentially(code);
    await dialog.getByRole('button', { name: '加入房间' }).click();
    await expect(guest.getByRole('alert')).toHaveText('请输入 16 位房间号。');
    await dialog.getByRole('textbox', { name: '房间号' }).pressSequentially(number);
    await codeField.press('Enter');
    await expect(guest).toHaveURL(`${fixture.origin}/${fixtureGame.id}/room/${number}`);
    await expect(guest.getByRole('heading', { name: invite.name })).toBeVisible();
    await expectWithinViewport(guest);
  } finally {
    await guest.close();
  }
});

test('joins a pasted link or a legacy fragment and ignores active game URLs without a seat', async ({ page, browser, isMobile }) => {
  const guest = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await page.goto(lobby);
    await enterGuest(page);
    const pasted = await createRoom(page, '粘贴邀请入座', 'private');
    const legacy = await createRoom(page, '旧邀请入座', 'private');
    const publicRoom = await createRoom(page, '旧对局不开放新座', 'public');
    const legacyCode = newToken();
    const shortCode = 'V5A1B2';
    await fixture.pool.query('UPDATE rooms SET invitation_digest = $1 WHERE id = $2', [digestToken(legacyCode), legacy.id]);
    await fixture.pool.query('UPDATE rooms SET invitation_digest = $1 WHERE id = $2', [digestToken(`${pasted.id}:${shortCode}`), pasted.id]);
    const pastedRoomUrl = `${fixture.origin}/${fixtureGame.id}/room/${pasted.number}`;

    await guest.goto(lobby);
    await guest.getByRole('button', { name: '使用邀请码' }).click();
    const dialog = guest.getByRole('dialog', { name: '使用邀请码' });
    await dialog.getByRole('textbox', { name: '邀请码或邀请链接' }).fill(`${pastedRoomUrl}/${shortCode}`);
    await dialog.getByRole('button', { name: '加入房间' }).click();
    await expect(guest).toHaveURL(pastedRoomUrl);
    await expect(guest.getByRole('heading', { name: pasted.name })).toBeVisible();

    await guest.goto(`${fixture.origin}/?view=invite#code=${legacyCode}`);
    await expect(guest).toHaveURL(`${fixture.origin}/${fixtureGame.id}/room/${legacy.number}`);
    await expect(guest.getByRole('heading', { name: legacy.name })).toBeVisible();

    const joins: string[] = [];
    guest.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/join')) joins.push(request.url());
    });
    await guest.goto(`${fixture.origin}/${fixtureGame.id}/room/${publicRoom.number}/${shortCode}`);
    await expect(guest.getByRole('alert')).toHaveText('此邀请无效或已失效。');
    await guest.goto(`${fixture.origin}/${fixtureGame.id}/game/${publicRoom.number}`);
    await expect(guest.getByRole('alert')).toHaveText('没有可访问的房间。');
    await expect(guest.getByRole('button', { name: '登录账号' })).toBeVisible();
    expect(joins).toEqual([]);
  } finally {
    await guest.close();
  }
});

test('drops legacy invite login continuation after going back to the lobby', async ({ page, browser, isMobile }) => {
  const guest = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
  try {
    await seedFixturePlayer(fixture.pool);
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await fixture.pool.query('UPDATE settings SET guest_can_join = false WHERE id = 1');
    await page.goto(lobby);
    await enterGuest(page);
    const room = await createRoom(page, '离开后不续办', 'private');
    const code = 'A1B2C3';
    await fixture.pool.query('UPDATE rooms SET invitation_digest = $1 WHERE id = $2', [digestToken(`${room.id}:${code}`), room.id]);

    let invitePosts = 0;
    guest.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/rooms/join-invite')) invitePosts++;
    });
    await guest.goto(lobby);
    await enterGuest(guest);
    await guest.evaluate((url) => {
      const link = document.createElement('a');
      link.href = url;
      document.querySelector('main')?.append(link);
      link.click();
      link.remove();
    }, `${lobby}/invite`);

    const invite = guest.getByRole('dialog', { name: '使用邀请码' });
    await invite.getByRole('textbox', { name: '邀请码或邀请链接' }).fill(code);
    await invite.getByRole('textbox', { name: '房间号' }).fill(room.number);
    await invite.getByRole('button', { name: '加入房间' }).click();
    await expect(invite.getByRole('alert')).toHaveText('当前仅允许登录账号加入其他玩家的房间。');
    await invite.getByRole('button', { name: '登录账号' }).click();
    const login = guest.getByRole('dialog', { name: '登录账号' });

    let releaseLogin!: () => void;
    const hold = new Promise<void>((resolve) => { releaseLogin = resolve; });
    await guest.route('**/api/auth/login', async (route) => {
      await hold;
      await route.continue();
    });
    const started = guest.waitForRequest('**/api/auth/login');
    const loginResponse = guest.waitForResponse('**/api/auth/login');
    try {
      await signIn(guest);
      await started;
      await guest.goBack();
      await expect(guest).toHaveURL(lobby);
      await expect(login).toBeHidden();
      await expect(invite).toBeHidden();
    } finally {
      releaseLogin();
    }
    expect((await loginResponse).status()).toBe(200);
    await guest.evaluate(async () => navigator.locks.request('vanillagame:session', () => {}));
    const session = await guest.request.get(`${fixture.origin}/api/session`).then((response) => response.json()) as Session;
    expect(session.player?.kind).toBe('account');
    const { rowCount } = await fixture.pool.query('SELECT principal_id FROM room_members WHERE room_id = $1 AND principal_id = $2',
      [room.id, session.player?.id]);
    expect(rowCount).toBe(0);
    expect(invitePosts).toBe(1);
    await expect(guest).toHaveURL(lobby);
  } finally {
    await guest.close();
  }
});

test('refreshes a stale full room and leaves a new page alone when a join response arrives late', async ({ page, browser, isMobile }) => {
  const device = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const guest = await browser.newPage(device);
  const lastSeat = await browser.newPage(device);
  const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await page.goto(lobby);
    await enterGuest(page);
    const full = await createRoom(page, '马上满房', 'public');
    const late = await createRoom(page, '迟到的加入结果', 'public');
    const fullAddress = `${fixture.origin}/${fixtureGame.id}/room/${full.number}`;

    await guest.goto(lobby);
    const row = guest.getByRole('listitem').filter({ hasText: full.name });
    await expect(row.getByRole('button', { name: '加入', exact: true })).toBeEnabled();
    await lastSeat.goto(fullAddress);
    await expect(lastSeat.getByRole('button', { name: '准备', exact: true })).toBeVisible();
    await row.getByRole('button', { name: '加入', exact: true }).click();
    await expect(guest.getByRole('alert')).toHaveText('房间已满。');
    await expect(guest).toHaveURL(lobby);
    await expect(row).toHaveCount(0);

    let sendLateResponse!: () => void;
    const hold = new Promise<void>((resolve) => { sendLateResponse = resolve; });
    let alreadyJoined!: (status: number) => void;
    const posted = new Promise<number>((resolve) => { alreadyJoined = resolve; });
    let posts = 0;
    await guest.route(`**/api/rooms/${late.id}/join`, async (route) => {
      posts++;
      const response = await route.fetch();
      alreadyJoined(response.status());
      await hold;
      await route.fulfill({ response });
    });
    try {
      await guest.getByRole('button', { name: late.name }).click();
      expect(await posted).toBe(200);
      await guest.getByRole('link', { name: 'VanillaGame' }).click();
    } finally {
      sendLateResponse();
    }
    await expect(guest).toHaveURL(`${fixture.origin}/`);
    await expect(guest.getByRole('heading', { name: '选一款桌游' })).toBeVisible();
    await guest.goto(`${fixture.origin}/${fixtureGame.id}/room/${late.number}`);
    await expect(guest.getByRole('button', { name: '准备', exact: true })).toBeVisible();
    expect(posts).toBe(1);
  } finally {
    await guest.close();
    await lastSeat.close();
  }
});

test('restores a room stream after a failed handshake and stops on disable', async ({ page, browser }) => {
  const admin = await browser.newPage();
  try {
    await goAdmin(admin);
    await admin.getByRole('button', { name: '启用', exact: true }).click();
    await expect(admin.getByText('已启用', { exact: true })).toBeVisible();

    const connections: string[] = [];
    await page.clock.install();
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          Reflect.set(window, 'lastRoomStream', this);
        }
      };
    });
    await page.route(/\/api\/rooms\/[^/]+\/events\?generation=/, async (route) => {
      connections.push(route.request().url());
      if (connections.length === 1) await route.fulfill({ status: 500, body: 'Temporary failure' });
      else await route.continue();
    });
    await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
    await enterGuest(page);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('断线重连');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByText('连接中断，正在重连…')).toBeVisible();
    expect(connections).toHaveLength(1);

    await seedFixturePlayer(fixture.pool);
    const login = await admin.request.post(`${fixture.origin}/api/auth/login`, { headers: { origin: fixture.origin }, data: fixturePlayer });
    expect(login.ok()).toBe(true);
    const roomId = new URL(connections[0]).pathname.split('/')[3];
    const joined = await admin.request.post(`${fixture.origin}/api/rooms/${roomId}/join`, {
      headers: { origin: fixture.origin },
      data: {},
    });
    expect(joined.ok()).toBe(true);
    await page.clock.fastForward(1000);
    await expect(page.getByText(fixturePlayerName, { exact: true })).toBeVisible();
    expect(connections).toEqual([connections[0], connections[0]]);

    await admin.getByRole('button', { name: '停用', exact: true }).click();
    await admin.getByRole('dialog', { name: '停用游戏模块' }).getByRole('button', { name: '确认停用' }).click();
    await expect(page.getByRole('dialog', { name: '游戏已停用' })).toBeVisible();
    expect(await page.evaluate(() => Reflect.get(window, 'lastRoomStream').readyState === EventSource.CLOSED)).toBe(true);
    await page.clock.fastForward(10_000);
    expect(connections).toHaveLength(2);
  } finally {
    await admin.close();
  }
});

test('retries the next room page without losing the rooms already loaded', async ({ page }) => {
  await page.goto(`${fixture.origin}/account`);
  await expect(page.getByRole('textbox', { name: '昵称' })).toHaveValue(/^游客 #/);
  const { player } = await (await page.request.get(`${fixture.origin}/api/session`)).json();
  await seedWaitingRooms(player.id, '找回分页', 1, 21);

  let nextRequests = 0;
  let releaseFailure!: () => void;
  const readyToFail = new Promise<void>((resolve) => { releaseFailure = resolve; });
  await page.route('**/api/me/rooms?cursor=*', async (route) => {
    nextRequests++;
    if (nextRequests !== 1) return route.continue();
    await readyToFail;
    await route.fulfill({ status: 500, json: { message: '暂时无法读取房间。' } });
  });

  await page.getByRole('link', { name: '对局', exact: true }).click();
  const rooms = page.getByRole('region', { name: '我的房间' });
  const rows = rooms.getByRole('listitem');
  await expect(rows).toHaveCount(20);
  await expect(rooms.getByText('此游戏已停用')).toHaveCount(20);
  await expect(rooms.getByRole('link')).toHaveCount(0);
  const firstPage = await rows.getByText(/^找回分页 /).allTextContents();
  await rooms.getByRole('button', { name: '加载更多' }).click();
  try {
    const loadMore = rooms.getByRole('button', { name: '加载更多' });
    await expect(loadMore).toBeDisabled();
    await expect(loadMore.locator('.loading-glyph')).toBeVisible();
    await expect(rows).toHaveCount(20);
  } finally {
    releaseFailure();
  }
  await expect(page.getByRole('alert')).toHaveText('暂时无法读取房间。');
  await rooms.getByRole('button', { name: '重试' }).click();
  await expect(rows).toHaveCount(21);
  const allRooms = await rows.getByText(/^找回分页 /).allTextContents();
  expect(allRooms.slice(0, 20)).toEqual(firstPage);
  expect(new Set(allRooms).size).toBe(21);
  expect(nextRequests).toBe(2);
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(rooms.getByRole('button')).toHaveCount(0);
  await expectWithinViewport(page);
});

for (const change of ['logout', 'switch account'] as const) {
  test(`clears the previous account room list after a shared-cookie ${change}`, async ({ page, context }) => {
    const secondTab = await context.newPage();
    const otherLogin = { email: 'other-reentry@example.com', password: 'other-reentry-password' };
    const otherId = randomUUID();
    await fixture.pool.query(`INSERT INTO principals (id, kind, display_name, email, password_hash, verified_at)
      VALUES ($1, 'account', '另一位玩家', $2, $3, now())`, [otherId, otherLogin.email, await hashPassword(otherLogin.password)]);
    await seedWaitingRooms(otherId, '新身份私密房', 1, 1);

    await seedFixturePlayer(fixture.pool);
    const login = await page.request.post(`${fixture.origin}/api/auth/login`, {
      headers: { origin: fixture.origin }, data: fixturePlayer,
    });
    expect(login.ok()).toBe(true);
    const original = await login.json() as Session;
    await seedWaitingRooms(original.player!.id, '原身份私密房', 100, 120);
    await page.goto(`${fixture.origin}/matches`);
    const rooms = page.getByRole('region', { name: '我的房间' });
    await expect(rooms.getByText(/^原身份私密房 /)).toHaveCount(20);

    await secondTab.goto(`${fixture.origin}/account`);
    await secondTab.getByRole('button', { name: '退出登录' }).click();
    await expect(secondTab.getByRole('heading', { name: '选一款桌游' })).toBeVisible();
    if (change === 'switch account') {
      await secondTab.goto(`${fixture.origin}/login`);
      await signIn(secondTab, otherLogin);
      await expect(secondTab.getByRole('heading', { name: '我的账户' })).toBeVisible();
      await secondTab.getByRole('link', { name: '对局', exact: true }).click();
      await expect(secondTab.getByText('新身份私密房 1')).toBeVisible();
    }

    await expect(rooms.getByText(/^原身份私密房 /)).toHaveCount(0);
    if (change === 'logout') {
      await expect(rooms.getByText('当前没有可返回的房间或进行中的对局。')).toBeVisible();
      expect((await page.request.get(`${fixture.origin}/api/session`).then((response) => response.json()) as Session).player?.kind).toBe('guest');
    } else {
      await expect(rooms.getByText('新身份私密房 1')).toBeVisible();
    }
  });
}
