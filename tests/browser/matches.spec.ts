import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Results, Session } from '../../src/shared/platform.ts';
import { fixtureGame, startRoomFixture } from '../fixtures/rooms.ts';

const account = { email: 'match-browser@example.com', password: 'match-browser-test-password', displayName: '本地战绩验收' };

async function guest(page: Page) {
  await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
}

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

test('plays from two personalized sessions, retries and keeps guest results with the original browser', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true);
  const friendContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const friend = await friendContext.newPage();
  const lobby = fixture.origin;
  const accountPage = `${lobby}/account`;
  const resultsPage = `${lobby}/results`;
  const actions = (member: Page) => member.getByRole('button', { name: '推进验收计数' });
  const board = (member: Page) => member.getByRole('region', { name: '对局', exact: true });
  const visibleResults = (member: Page) => member.getByRole('main').getByRole('listitem');
  const api = (member: Page, path: string, data: object) => member.request.post(`${lobby}/api${path}`, { data, headers: { origin: lobby } });
  const streams: string[] = [];
  page.on('request', (request) => {
    if (request.resourceType() === 'eventsource') streams.push(request.url());
  });
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
    await fixture.pool.query(`UPDATE settings SET smtp = smtp || '{"enabled": true, "sender": "game@example.com"}'::jsonb`);
    await Promise.all([page.goto(`${lobby}/${fixtureGame.id}/lobby`), friend.goto(`${lobby}/${fixtureGame.id}/lobby`)]);
    await Promise.all([guest(page), guest(friend)]);
    const session = await friend.request.get(`${lobby}/api/session`).then((response) => response.json()) as Session;
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('textbox', { name: '房间名称' }).fill('计数验收房');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('heading', { name: '计数验收房' })).toBeVisible();
    const publicRooms = friend.getByRole('region', { name: '公开房间' });
    await publicRooms.getByRole('button', { name: '刷新' }).click();
    await expect(publicRooms.getByText('1 间可加入')).toBeVisible();
    await expect(publicRooms.getByRole('button', { name: '计数验收房' })).toBeVisible();
    await friend.getByRole('button', { name: '快速匹配' }).click();
    await friend.getByRole('button', { name: '准备', exact: true }).click();
    const waitingPath = page.url();
    await expect.poll(() => streams.length).toBe(1);
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(board(page)).toContainText(/计数 0.*轮到你.*密签 1-/);
    await expect(board(friend)).toContainText(/计数 0.*等待其他玩家.*密签 2-/);
    await expect(page).toHaveURL(waitingPath.replace('/room/', '/game/'));
    await expect.poll(() => streams.length).toBe(2);
    await expect(board(page)).not.toContainText('密签 2-');
    await expect(board(friend)).not.toContainText('密签 1-');
    await expect(actions(friend)).toHaveCount(0);
    await expect(actions(page)).toHaveCSS('min-height', '44px');
    await expectWithinViewport(page);
    await expectWithinViewport(friend);

    const submissions: object[] = [];
    await page.route('**/api/rooms/*/actions', async (route) => {
      submissions.push(route.request().postDataJSON());
      if (submissions.length === 1) {
        const committed = await route.fetch();
        expect(committed.status()).toBe(200);
        await committed.dispose();
        await route.abort();
      } else await route.continue();
    });
    if (isMobile) await actions(page).tap();
    else {
      await actions(page).focus();
      await expect(actions(page)).toBeFocused();
      await actions(page).press('Enter');
    }
    await expect(page.getByRole('alert')).toContainText('未能确认操作结果');
    await expect(board(friend)).toContainText(/计数 1.*轮到你/);
    await board(page).getByRole('button', { name: '重试操作' }).click();
    await expect(board(page)).toContainText(/计数 1.*等待其他玩家/);
    await expect(page.getByRole('alert')).toHaveCount(0);
    expect(submissions).toEqual([submissions[0], submissions[0]]);
    await friend.reload();
    await expect(board(friend)).toContainText(/计数 1.*轮到你.*密签 2-/);
    await actions(friend).click();
    await expect(friend.getByRole('status')).toContainText('胜利');
    await expect(page.getByRole('status')).toContainText('落败');
    await expect(actions(friend)).toHaveCount(0);
    await friend.reload();
    await expect(friend.getByRole('status')).toContainText('胜利');
    const oldTab = await page.context().newPage();
    await oldTab.goto(page.url());
    await expect(oldTab.getByRole('status')).toContainText('落败');

    await page.getByRole('button', { name: '退出游戏' }).click();
    await expect(page).toHaveURL(waitingPath);
    await expect(page.getByRole('button', { name: '开始游戏' })).toBeDisabled();
    await expect(page.getByText('结算中', { exact: true })).toBeVisible();
    await expect(friend).toHaveURL(waitingPath.replace('/room/', '/game/'));
    await friend.getByRole('button', { name: '退出游戏' }).click();
    await expect(friend).toHaveURL(waitingPath);
    await friend.getByRole('button', { name: '准备', exact: true }).click();
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(board(page)).toContainText(/计数 0.*轮到你/);
    const gamePath = waitingPath.replace('/room/', '/game/');
    await expect(friend).toHaveURL(gamePath);
    await expect(oldTab.getByRole('dialog', { name: '此局已结束' })).toBeVisible();
    await oldTab.reload();
    const closedMatch = oldTab.getByRole('dialog', { name: '此局已结束' });
    await expect(closedMatch).toBeVisible();
    await expect(actions(oldTab)).toHaveCount(0);
    await expect(oldTab).toHaveURL(gamePath);
    await closedMatch.getByRole('link', { name: '退出游戏' }).click();
    await expect(board(oldTab)).toContainText(/计数 0.*轮到你/);
    await oldTab.close();
    await page.getByRole('button', { name: '退出游戏' }).click();
    const confirm = page.getByRole('dialog', { name: '确认退出游戏' });
    await expect(confirm).toContainText('本局不计入战绩');
    await confirm.getByRole('button', { name: '确认退出' }).click();
    await expect(page).toHaveURL(`${lobby}/${fixtureGame.id}/lobby`);
    await expect(friend).toHaveURL(gamePath);
    await expect(friend.getByRole('heading', { name: '房主已退出，游戏结束' })).toBeVisible();
    await friend.reload();
    await expect(friend.getByRole('heading', { name: '房主已退出，游戏结束' })).toBeVisible();
    await friend.getByRole('link', { name: '退出游戏' }).click();
    await expect(friend).toHaveURL(`${lobby}/${fixtureGame.id}/lobby`);

    await Promise.all([page.goto(resultsPage), friend.goto(resultsPage)]);
    await expect(visibleResults(page)).toHaveCount(1);
    await expect(visibleResults(page)).toContainText('落败');
    await expect(visibleResults(friend)).toHaveCount(1);
    await expect(visibleResults(friend)).toContainText('胜利');
    const guestResults = await friend.request.get(`${lobby}/api/me/results`).then((response) => response.json()) as Results;
    expect(guestResults.results).toEqual([]);

    await page.getByRole('link', { name: '账户', exact: true }).click();
    await page.getByRole('button', { name: '退出游客会话' }).click();
    await expect(page).toHaveURL(`${lobby}/`);
    await page.getByRole('link', { name: '战绩', exact: true }).click();
    await expect(page.getByText('暂无对局记录。')).toBeVisible();

    expect((await api(friend, '/auth/register', account)).status()).toBe(202);
    await friend.goto(fixture.outbox.at(-1)!.text.split('\n').at(-1)!);
    await friend.getByLabel('密码', { exact: true }).fill(account.password);
    await friend.getByRole('button', { name: '验证并登录' }).click();
    await expect(friend).toHaveURL(accountPage);
    await friend.getByRole('link', { name: '战绩', exact: true }).click();
    await expect(visibleResults(friend)).toHaveCount(1);
    await expect(visibleResults(friend)).toContainText('胜利');
    const upgraded = await friend.request.get(`${lobby}/api/session`).then((response) => response.json()) as Session;
    expect(upgraded.player).toMatchObject({ id: session.player?.id, kind: 'account' });

    await page.goto(`${lobby}/login`);
    await page.getByRole('textbox', { name: '邮箱' }).fill(account.email);
    await page.getByLabel('密码', { exact: true }).fill(account.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(accountPage);
    await page.getByRole('link', { name: '战绩', exact: true }).click();
    await expect(page.getByText('暂无对局记录。')).toBeVisible();
  } finally {
    await Promise.all([friendContext.close(), page.context().close()]);
    await fixture.close();
  }
});
