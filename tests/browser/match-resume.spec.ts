import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixtureGame, startRoomFixture } from '../fixtures/rooms.ts';

async function enter(page: Page, origin: string) {
  await page.goto(`${origin}/${fixtureGame.id}/lobby`);
  await expect(page.getByText(/欢迎回来，游客/)).toBeVisible();
}

const table = (page: Page) => page.getByRole('region', { name: '对局', exact: true });
const count = (page: Page) => table(page).getByRole('button', { name: '推进验收计数' });

test('saves the table, reopens from My Matches and lets original guests return after play resumes', async ({ page, browser, isMobile }) => {
  test.setTimeout(35_000);
  const fixture = await startRoomFixture(true);
  const options = { viewport: page.viewportSize()!, isMobile, hasTouch: isMobile };
  const originalContext = await browser.newContext(options);
  const outsiderContext = await browser.newContext(options);
  const secondHost = await page.context().newPage();
  const friend = await originalContext.newPage();
  const outsider = await outsiderContext.newPage();
  const origin = fixture.origin;

  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await Promise.all([enter(page, origin), enter(friend, origin), enter(outsider, origin)]);
    await page.getByRole('link', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('下次接着玩');
    await page.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('button', { name: /可见范围/ }).click();
    await page.getByRole('option', { name: '私密' }).click();
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('heading', { name: '下次接着玩' })).toBeVisible();
    await page.getByRole('button', { name: '生成邀请链接' }).click();
    await friend.goto(await page.getByRole('textbox', { name: '邀请链接', exact: true }).inputValue());
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await friend.getByRole('button', { name: '准备', exact: true }).click();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(table(friend)).toContainText(/计数 0.*密签 2-/);
    const mark = (await table(friend).innerText()).match(/密签 2-\d+/)![0];
    await count(page).click();
    await expect(table(friend)).toContainText('计数 1');
    await expect(table(page)).toContainText('计数 1');

    const pause = page.getByRole('button', { name: '暂停并保存' });
    await expect(pause).toHaveCSS('min-height', '44px');
    if (isMobile) await pause.tap();
    else {
      await pause.focus();
      await expect(pause).toBeFocused();
      await pause.press('Enter');
    }
    await expect(page.getByText('对局已暂停。')).toBeVisible();
    await expect(friend.getByText('请等待原房主重开房间。')).toBeVisible();
    await expect(table(friend)).toHaveCount(0);
    await expect(friend.getByText(mark)).toHaveCount(0);
    await page.getByRole('link', { name: '退出房间' }).click();
    await page.getByRole('navigation').getByRole('link', { name: '对局', exact: true }).click();
    const saved = page.getByRole('region', { name: '待续对局' });
    await expect(saved).toContainText('下次接着玩');
    await expect(saved).toContainText('已暂停');
    await expect(saved.locator('time')).toHaveAttribute('datetime', /Z$/);
    await saved.getByRole('link', { name: '打开对局' }).click();
    await page.getByRole('button', { name: '重开房间' }).click();
    const link = page.getByRole('textbox', { name: '续局邀请链接' });
    const secondLink = secondHost.getByRole('textbox', { name: '续局邀请链接' });
    const rotate = (host: Page) => host.getByRole('button', { name: '更新续局邀请' });
    await expect(link).toHaveValue(/\/room\/[A-Z0-9]{16}\/[A-Z0-9]{6}$/);
    const oldInvite = await link.inputValue();
    await secondHost.goto(page.url());
    await rotate(secondHost).click();
    await expect(secondLink).toHaveValue(/\/room\/[A-Z0-9]{16}\/[A-Z0-9]{6}$/);
    await expect(link).toHaveCount(0);
    await expect(page.getByRole('button', { name: '复制邀请码' })).toHaveCount(0);

    const lost = { request: '' };
    await secondHost.route('**/api/rooms/*/actions', async (route) => {
      lost.request = route.request().postData()!;
      const committed = await route.fetch();
      expect(committed.status()).toBe(200);
      await committed.dispose();
      await route.abort();
    }, { times: 1 });
    await rotate(secondHost).click();
    await expect(secondHost.getByRole('alert')).toContainText('未能确认操作结果');
    await expect(secondLink).toHaveCount(0);
    const retryRequest = secondHost.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/actions'));
    await secondHost.getByRole('button', { name: '重试续局操作' }).click();
    expect((await retryRequest).postData()).toBe(lost.request);
    await expect(secondHost.getByRole('alert')).toHaveCount(0);
    await expect(secondLink).toHaveCount(0);

    await page.reload();
    const issued = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    try {
      await page.route('**/api/rooms/*/actions', async (route) => {
        const committed = await route.fetch();
        try {
          expect(committed.status()).toBe(200);
          issued.resolve();
          await deliver.promise;
          await route.fulfill({ response: committed });
        } finally {
          await committed.dispose();
        }
      }, { times: 1 });
      await rotate(page).click();
      await issued.promise;
      // The current signing advances the room revision. A fresh host view can then continue before the reply arrives.
      await secondHost.reload();
      await secondHost.getByRole('button', { name: '继续对局' }).click();
      await expect(table(page)).toContainText(/计数 1.*等待其他玩家/);
      await expect(link).toHaveCount(0);
    } finally {
      deliver.resolve();
    }
    await expect(link).toHaveValue(/\/room\/[A-Z0-9]{16}\/[A-Z0-9]{6}$/);
    const invite = await link.inputValue();
    expect(invite).not.toBe(oldInvite);
    await expect(page.getByRole('textbox', { name: '续局邀请码' })).toHaveValue(/^[A-Z0-9]{6}$/);
    await expect(page.getByText('已回席 1 / 2 人')).toBeVisible();
    await expect(page.getByText('轮到缺席玩家时，对局会等待该玩家回席。')).toBeVisible();
    await expect(friend.getByText('请向原房主索取本轮续局邀请。')).toBeVisible();
    await expect(table(friend)).toHaveCount(0);
    await outsider.goto(invite);
    await outsider.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(outsider.getByRole('alert')).toContainText('此邀请无效或已失效。');
    await friend.goto(oldInvite);
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(friend.getByRole('alert')).toContainText('此邀请无效或已失效。');
    await friend.goto(invite);
    await expect(friend.getByRole('heading', { name: '加入邀请房间' })).toBeVisible();
    await friend.getByRole('button', { name: '接受邀请', exact: true }).click();
    await expect(table(friend)).toContainText(mark);
    await expect(table(page)).not.toContainText(mark);
    await expect(page.getByText('已回席 2 / 2 人')).toBeVisible();
    await expect(link).toHaveValue(invite);
    for (const participant of [page, friend, outsider]) {
      expect(await participant.evaluate(() => document.documentElement.scrollWidth)).toBe(participant.viewportSize()!.width);
    }
    await count(friend).click();
    await expect(table(friend)).toContainText('胜利');
    await expect(table(page)).toContainText('落败');
    await expect(link).toHaveCount(0);
  } finally {
    await Promise.all([originalContext.close(), outsiderContext.close(), page.context().close()]);
    await fixture.close();
  }
});
