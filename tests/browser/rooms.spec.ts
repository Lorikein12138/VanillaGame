import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { hashPassword } from '../../src/server/security.ts';
import type { Session } from '../../src/shared/platform.ts';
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
    await guest.getByRole('link', { name: '围桌验收' }).click();
    await expect(guest).toHaveURL(roomPath);
    await guest.getByRole('button', { name: '加入房间', exact: true }).click();
    const ready = guest.getByRole('button', { name: '准备', exact: true });
    await expect(ready).toHaveCSS('min-height', '44px');
    if (isMobile) await ready.tap();
    else {
      await ready.focus();
      await expect(ready).toBeFocused();
      await ready.press('Enter');
    }
    await expect(page.getByText('已准备')).toBeVisible();
    if (isMobile) await guest.getByRole('button', { name: '展开导航' }).click();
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
    await exited.getByRole('link', { name: '重新进入' }).click();
    await expect(otherGuestTab.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await otherGuestTab.close();
    await guest.getByRole('navigation').getByRole('link', { name: '对局', exact: true }).click();
    const activeRooms = guest.getByRole('region', { name: '我的房间' });
    await expect(activeRooms.getByText('房间验收模块 · 版本 2 · 对局进行中')).toBeVisible();
    await activeRooms.getByRole('link', { name: '返回对局' }).click();
    await expect(guest.getByRole('heading', { name: '围桌验收' })).toBeVisible();
    await guest.reload();
    await expect(guest.getByRole('button', { name: '退出游戏' })).toBeVisible();

    await admin.getByRole('button', { name: '停用', exact: true }).click();
    for (const member of [page, guest]) {
      const dialog = member.getByRole('dialog', { name: '游戏已停用' });
      await expect(dialog).toBeVisible();
      await expect(dialog.locator('.notice-layer:popover-open')).toBeVisible();
      await expect(dialog.getByRole('alert')).toContainText('已停用');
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
    const permissions = friend.getByRole('checkbox', { name: '允许游客加入其他玩家的房间' });
    await permissions.uncheck();
    await friend.getByRole('button', { name: '保存平台设置' }).click();
    await expect(friend.locator('.app-notice').filter({ hasText: '平台设置已保存。' })).toHaveCount(1);
    await friend.context().clearCookies();

    await page.goto(`${fixture.origin}/${fixtureGame.id}/lobby`);
    await enterGuest(page);
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill(roomName);
    const visibility = page.getByRole('button', { name: /可见范围/ });
    await visibility.focus();
    await visibility.press('ArrowDown');
    const options = page.getByRole('listbox', { name: '可见范围' });
    await expect(options).toBeFocused();
    await options.press('End');
    await options.press('Enter');
    await expect(visibility).toBeFocused();
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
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
    await expect(friend.getByRole('heading', { name: `${fixtureGame.name} - 游戏大厅` })).toBeVisible();
    await expect(friend.getByText(roomName)).toHaveCount(0);
    await friend.goto(invite);
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(friend.getByRole('alert')).toHaveText('当前仅允许登录账号加入其他玩家的房间。');
    await friend.getByRole('button', { name: '登录账号' }).click();
    await signIn(friend);
    await expect(friend.getByRole('textbox', { name: '邀请码或邀请链接' })).toHaveValue(new URL(invite).pathname.split('/').at(-1)!);
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(friend).toHaveURL(/\/room\/[A-Z0-9]{16}$/);
    await expect(friend.getByText(`${fixturePlayerName}（你）`)).toBeVisible();
    await expect(page.getByText(fixturePlayerName, { exact: true })).toBeVisible();
    await expectWithinViewport(friend);

    await page.getByRole('link', { name: '对局', exact: true }).click();
    const guestRooms = page.getByRole('region', { name: '我的房间' });
    await expect(guestRooms.getByText(roomName, { exact: true })).toBeVisible();
    await expect(guestRooms.getByText('房间验收模块 · 版本 2 · 等候开局')).toBeVisible();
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
    await otherDevice.goto(invite);
    await expect(otherDevice.getByRole('textbox', { name: '邀请码或邀请链接' })).toHaveAttribute('readonly', '');
    await otherDevice.getByRole('button', { name: '切换账号' }).click();
    await signIn(otherDevice);
    await expect(otherDevice).toHaveURL(invite);
    await otherDevice.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(otherDevice).toHaveURL(roomUrl);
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
    await friend.getByRole('button', { name: '加入房间', exact: true }).click();
    await friend.getByRole('button', { name: '准备', exact: true }).click();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(friend.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await friend.goto(`${origin}/account`);
    await friend.getByRole('button', { name: '退出登录' }).click();
    await expect(friend).toHaveURL(`${origin}/`);
    await friend.goto(`${origin}/login`);
    await signIn(friend, other);
    await expect(friend).toHaveURL(`${origin}/account`);
    await friend.goto(waitingLink);
    await expect(friend.getByRole('alert')).toHaveText('没有可访问的房间。');
    await friend.getByRole('button', { name: '切换账号' }).click();
    await signIn(friend);
    await expect(friend).toHaveURL(waitingLink.replace('/room/', '/game/'));
    await expect(friend.getByRole('button', { name: '退出游戏' })).toBeVisible();
  } finally {
    await friend.close();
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
    await expect(rooms.getByRole('button', { name: '正在加载…' })).toBeDisabled();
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
    await expect(secondTab.getByRole('heading', { name: '主页' })).toBeVisible();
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
