import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixtureAdmin, fixtureGame, startRoomFixture } from '../fixtures/rooms.ts';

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

async function signIn(page: Page) {
  await page.getByRole('textbox', { name: '邮箱' }).fill(fixtureAdmin.email);
  await page.getByLabel('密码', { exact: true }).fill(fixtureAdmin.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

async function enterGuest(page: Page) {
  await page.getByRole('button', { name: '以游客身份进入' }).click();
  await expect(page.getByText(/欢迎回来，游客/)).toBeVisible();
}

async function goAdmin(page: Page) {
  await page.goto(`${fixture.origin}/?view=login`);
  await signIn(page);
  await page.getByRole('link', { name: '管理后台' }).click();
}

test('two sessions match, prepare, lock seats and exit on administrator disable', async ({ page, browser, isMobile }) => {
  const device = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const admin = await browser.newPage(device);
  const guest = await browser.newPage(device);
  try {
    await goAdmin(admin);
    await admin.getByRole('button', { name: '启用', exact: true }).click();
    await expect(admin.getByText('已启用', { exact: true })).toBeVisible();

    await page.goto(fixture.origin);
    const logo = page.getByRole('link', { name: 'VanillaGame 大厅' }).locator('img');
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
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('围桌验收');
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('heading', { name: '围桌验收' })).toBeVisible();
    await expect(page.getByRole('button', { name: '开始游戏' })).toBeDisabled();
    await expectWithinViewport(page);

    await guest.goto(fixture.origin);
    await enterGuest(guest);
    await expect(guest.getByText('围桌验收')).toBeVisible();
    await guest.getByRole('button', { name: '快速匹配' }).click();
    const ready = guest.getByRole('button', { name: '准备', exact: true });
    await expect(ready).toHaveCSS('min-height', '44px');
    if (isMobile) await ready.tap();
    else {
      await ready.focus();
      await expect(ready).toBeFocused();
      await ready.press('Enter');
    }
    await expect(page.getByText('已准备')).toBeVisible();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(guest.getByText('已开局，座位已锁定。')).toBeVisible();
    await expect(guest.getByRole('button', { name: '离开房间' })).toHaveCount(0);
    await guest.reload();
    await expect(guest.getByText('已开局，座位已锁定。')).toBeVisible();

    await admin.getByRole('button', { name: '停用', exact: true }).click();
    for (const member of [page, guest]) {
      const dialog = member.getByRole('dialog', { name: '游戏已停用' });
      await expect(dialog).toBeVisible();
      const back = dialog.getByRole('link', { name: '返回大厅' });
      await expect(back).toBeFocused();
      await expectWithinViewport(member);
      if (isMobile) await back.tap();
      else await back.press('Enter');
      await expect(member.getByText('还没有开放的游戏。')).toBeVisible();
    }
  } finally {
    await guest.close();
    await admin.close();
  }
});

test('private invite excludes public matching and survives guest-to-account login', async ({ page, browser, isMobile }) => {
  const device = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const friend = await browser.newPage(device);
  try {
    await goAdmin(friend);
    await friend.getByRole('button', { name: '启用', exact: true }).click();
    await expect(friend.getByText('已启用', { exact: true })).toBeVisible();
    const permissions = friend.getByRole('checkbox', { name: '允许游客加入其他玩家的房间' });
    await permissions.uncheck();
    await friend.getByRole('button', { name: '保存平台设置' }).click();
    await expect(friend.getByText('平台设置已保存。')).toBeVisible();
    await friend.context().clearCookies();

    await page.goto(fixture.origin);
    await enterGuest(page);
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('只邀请朋友');
    const visibility = page.getByRole('button', { name: /可见范围/ });
    await visibility.focus();
    await visibility.press('ArrowDown');
    const options = page.getByRole('listbox', { name: '可见范围' });
    await expect(options).toBeFocused();
    await options.press('End');
    await options.press('Enter');
    await expect(visibility).toBeFocused();
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('heading', { name: '只邀请朋友' })).toBeVisible();
    await page.getByRole('button', { name: '生成邀请链接' }).click();
    const inviteInput = page.getByRole('textbox', { name: '邀请链接' });
    await expect(inviteInput).toHaveValue(/#code=[A-Za-z0-9_-]{43}$/);
    const invite = await inviteInput.inputValue();
    await expectWithinViewport(page);

    await friend.goto(fixture.origin);
    await expect(friend.getByText(fixtureGame.name)).toBeVisible();
    await expect(friend.getByText('只邀请朋友')).toHaveCount(0);
    await friend.goto(invite);
    await friend.getByRole('button', { name: '以游客身份接受邀请' }).click();
    await expect(friend.getByRole('alert')).toHaveText('当前仅允许登录账号加入其他玩家的房间。');
    await friend.getByRole('button', { name: '登录账号' }).click();
    await signIn(friend);
    await expect(friend.getByRole('textbox', { name: '邀请码或邀请链接' })).toHaveValue(new URL(invite).hash.slice(6));
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(friend).toHaveURL(/\?view=room&id=[0-9a-f-]+$/);
    await expect(friend.getByText('管理员（你）')).toBeVisible();
    await expect(page.getByText('管理员', { exact: true })).toBeVisible();
    await expectWithinViewport(friend);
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
    await page.goto(fixture.origin);
    await enterGuest(page);
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('断线重连');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByText('连接中断，正在重连…')).toBeVisible();
    expect(connections).toHaveLength(1);

    const roomId = new URL(page.url()).searchParams.get('id');
    const joined = await admin.request.post(`${fixture.origin}/api/rooms/${roomId}/join`, {
      headers: { origin: fixture.origin },
      data: {},
    });
    expect(joined.ok()).toBe(true);
    await page.clock.fastForward(1000);
    await expect(page.getByText('管理员', { exact: true })).toBeVisible();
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
