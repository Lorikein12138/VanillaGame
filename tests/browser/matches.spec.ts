import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { Results, RoomView, Session } from '../../src/shared/platform.ts';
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
    await expect(actions(page)).toHaveCSS('min-height', '48px');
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
    await page.getByRole('button', { name: '退出游戏' }).click();
    await expect(page.getByRole('dialog', { name: '确认退出游戏' })).toBeVisible();
    await actions(friend).click();
    const ending = (member: Page) => member.getByRole('dialog', { name: '游戏结束', exact: true });
    await expect(ending(friend)).toContainText('你的结果胜利');
    await expect(ending(page)).toContainText('你的结果落败');
    await expect(ending(page)).toContainText(`获胜者${session.player?.displayName}`);
    await expect(ending(page)).toContainText('结束时间');
    await expect(ending(page)).toContainText('对局用时');
    await expect(ending(page).getByRole('listitem')).toHaveCount(2);
    await expect(page.locator('#game-table')).toBeVisible();
    await expect(page.locator('dialog[open]')).toHaveCount(1);
    await expect(ending(page).getByRole('button', { name: '退出游戏' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(ending(page)).toBeVisible();
    await expect(actions(friend)).toHaveCount(0);
    await friend.reload();
    await expect(ending(friend)).toContainText('你的结果胜利');
    await expect(friend.locator('#game-table')).toBeVisible();
    const oldTab = await page.context().newPage();
    await oldTab.goto(new URL('/matches', page.url()).href);
    const myRooms = oldTab.getByRole('region', { name: '我的房间' });
    await expect(myRooms.getByText('待查看结算', { exact: true })).toBeVisible();
    await expect(myRooms.getByRole('link', { name: '返回对局' })).toHaveCount(0);
    await myRooms.getByRole('link', { name: '查看结算' }).click();
    await expect(ending(oldTab)).toContainText('你的结果落败');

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
    await oldTab.evaluate(() => { document.body.dataset.reentryDocument = 'original'; });
    await closedMatch.getByRole('link', { name: '退出游戏' }).click();
    await expect(board(oldTab)).toContainText(/计数 0.*轮到你/);
    await expect(oldTab.locator('body')).toHaveAttribute('data-reentry-document', 'original');
    await expect(closedMatch).toHaveCount(0);
    await oldTab.close();
    await page.getByRole('button', { name: '退出游戏' }).click();
    const confirm = page.getByRole('dialog', { name: '确认退出游戏' });
    await expect(confirm).toContainText('如果所有真人都退出，本局将取消');
    await confirm.getByRole('button', { name: '确认退出' }).click();
    await expect(page).toHaveURL(`${lobby}/${fixtureGame.id}/lobby`);
    await expect(friend).toHaveURL(gamePath);
    await expect(board(friend)).toContainText('计数 0');
    await friend.getByRole('button', { name: '退出游戏' }).click();
    await friend.getByRole('button', { name: '确认退出' }).click();
    await expect(friend).toHaveURL(`${lobby}/${fixtureGame.id}/lobby`);
    await friend.goto(gamePath);
    const cancelled = friend.getByRole('dialog', { name: '房主已退出，游戏结束' });
    await expect(cancelled).toContainText('本局不计入战绩');
    await expect(cancelled).toContainText('结束时间');
    await expect(cancelled.getByRole('listitem')).toHaveCount(2);
    await expect(cancelled).not.toContainText('获胜者');
    await expect(friend.locator('#game-table')).toBeVisible();
    await friend.reload();
    await expect(cancelled).toBeVisible();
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

async function startCounterMatch(fixture: Awaited<ReturnType<typeof startRoomFixture>>, owner: Page, friend: Page) {
  const origin = fixture.origin;
  await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [fixtureGame.id]);
  await owner.goto(`${origin}/${fixtureGame.id}/lobby`);
  await guest(owner);
  const created = await owner.request.post(origin + '/api/rooms', {
    headers: { origin }, data: { gameId: fixtureGame.id, name: '历史绑定验收房', visibility: 'public', capacity: 2 },
  });
  expect(created.status()).toBe(201);
  const room = await created.json() as RoomView;
  const waiting = `${origin}/${fixtureGame.id}/room/${room.number}`;
  await Promise.all([owner.goto(waiting), friend.goto(waiting)]);
  await friend.getByRole('button', { name: '准备', exact: true }).click();
  await owner.getByRole('button', { name: '开始游戏' }).click();
  return { waiting, roomApi: origin + '/api/rooms/' + room.id };
}

async function processOldExit(page: Page, roomApi: string, release: () => void) {
  const oldExit = page.waitForResponse((response) => response.url() === roomApi + '/exit-game');
  release();
  await (await oldExit).finished();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('settles after the host leaves and exits to the game lobby', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true);
  const friend = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const lobby = `${fixture.origin}/${fixtureGame.id}/lobby`;
  const exit = (member: Page) => member.getByRole('button', { name: '退出游戏', exact: true });
  const move = (member: Page) => member.getByRole('button', { name: '推进验收计数' });
  try {
    const { waiting } = await startCounterMatch(fixture, page, friend);
    await move(page).click();
    await expect(move(friend)).toBeVisible();
    await exit(page).click();
    await page.getByRole('button', { name: '确认退出' }).click();
    await expect(page).toHaveURL(lobby);
    await expect(friend).toHaveURL(waiting.replace('/room/', '/game/'));
    await move(friend).click();
    const settlement = friend.getByRole('dialog', { name: '游戏结束', exact: true });
    await expect(settlement).toContainText('你的结果胜利');
    await friend.reload();
    await expect(settlement).toContainText('你的结果胜利');
    await settlement.getByRole('button', { name: '退出游戏', exact: true }).click();
    await expect(friend).toHaveURL(lobby);
    await expect(friend.getByText('当前没有等待加入的公开房间。')).toBeVisible();
  } finally {
    await friend.close();
    await page.context().close();
    await fixture.close();
  }
});

for (const delayed of ['waiting snapshot', 'match changed', 'missing room', 'current waiting refresh'] as const) {
  const title = delayed === 'current waiting refresh'
    ? 'returns to the waiting room after the pinned stream moves ahead'
    : `keeps the new match pinned after an old exit returns a ${delayed}`;
  test(title, async ({ page, browser, isMobile }) => {
    const fixture = await startRoomFixture(true);
    const origin = fixture.origin;
    const friendContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
    const friend = await friendContext.newPage();
    const secondTab = await page.context().newPage();
    const release = Promise.withResolvers<void>();
    const intercepted = Promise.withResolvers<void>();
    const exitButton = (which: Page) => which.getByRole('button', { name: '退出游戏', exact: true });
    const move = (which: Page) => which.getByRole('button', { name: '推进验收计数' });
    try {
      if (delayed === 'current waiting refresh') await page.addInitScript(() => {
        const original = window.EventSource;
        window.EventSource = class extends original {
          constructor(url: string | URL, options?: EventSourceInit) {
            super(url, options);
            this.addEventListener('room', (event: MessageEvent<string>) => {
              document.body.dataset.exitingRevision = String(JSON.parse(event.data).revision);
            });
          }
        };
      });
      const { waiting, roomApi } = await startCounterMatch(fixture, page, friend);
      await move(page).click();
      await move(friend).click();
      await expect(page.getByRole('heading', { name: '游戏结束' })).toBeVisible();
      const original = (await page.request.get(roomApi).then((response) => response.json()) as RoomView).match!;

      const reads: string[] = [];
      let exitRevision = 0;
      page.on('request', (request) => {
        if (request.method() === 'GET' && new URL(request.url()).pathname === new URL(roomApi).pathname) reads.push(request.url());
      });
      await page.route('**/api/rooms/*/exit-game', async (route) => {
        if (delayed !== 'match changed') {
          const response = await route.fetch();
          const snapshot = await response.json() as RoomView;
          expect(response.status()).toBe(200);
          expect(snapshot.status).toBe('waiting');
          exitRevision = snapshot.revision;
          intercepted.resolve();
          await release.promise;
          if (delayed === 'missing room') {
            await route.fulfill({ status: 404, json: { code: 'ROOM_NOT_FOUND', message: '没有可访问的房间。' } });
          } else await route.fulfill({ response });
        } else {
          intercepted.resolve();
          await release.promise;
          const response = await route.fetch();
          expect(response.status()).toBe(409);
          expect((await response.json()).code).toBe('MATCH_CHANGED');
          await route.fulfill({ response });
        }
      }, { times: 1 });

      await page.evaluate(() => { document.body.dataset.reentryDocument = 'original'; });
      await exitButton(page).click();
      await intercepted.promise;
      if (delayed === 'match changed') {
        const separate = await secondTab.request.post(roomApi + '/exit-game', { headers: { origin }, data: { matchId: original.id } });
        expect(separate.status()).toBe(200);
      }
      await exitButton(friend).click();
      await friend.getByRole('button', { name: '准备', exact: true }).click();
      if (delayed === 'current waiting refresh') {
        await expect.poll(() => page.locator('body').getAttribute('data-exiting-revision').then(Number)).toBeGreaterThan(exitRevision);
        await expect(page.getByRole('heading', { name: '游戏结束' })).toBeVisible();
        await processOldExit(page, roomApi, release.resolve);
        await expect(page).toHaveURL(waiting);
        await expect(page.getByRole('button', { name: '开始游戏' })).toBeEnabled();
        await expect(page.locator('body')).toHaveAttribute('data-reentry-document', 'original');
        expect(await page.evaluate(() => history.state?.vanillaGameMatch)).toBeUndefined();
        expect(reads).toContain(roomApi);
        return;
      }
      await secondTab.goto(waiting);
      await secondTab.getByRole('button', { name: '开始游戏' }).click();
      const closed = page.getByRole('dialog', { name: '此局已结束' });
      await closed.getByRole('link', { name: '退出游戏' }).click();
      await expect(move(page)).toBeVisible();
      await expect(page.locator('body')).toHaveAttribute('data-reentry-document', 'original');
      const current = (await page.request.get(roomApi).then((response) => response.json()) as RoomView).match!;
      expect(current.id).not.toBe(original.id);
      expect(await page.evaluate(() => history.state?.vanillaGameMatch?.matchId)).toBe(current.id);
      await expect.poll(() => reads.some((url) => new URL(url).searchParams.get('matchId') === current.id)).toBe(true);
      const before = reads.length;

      await processOldExit(page, roomApi, release.resolve);
      await expect(page).toHaveURL(waiting.replace('/room/', '/game/'));
      expect(await page.evaluate(() => history.state?.vanillaGameMatch?.matchId)).toBe(current.id);
      expect(reads).toHaveLength(before);
      await page.reload();
      await expect(move(page)).toBeVisible();
      await expect(closed).toHaveCount(0);
      expect(await page.evaluate(() => history.state?.vanillaGameMatch?.matchId)).toBe(current.id);
    } finally {
      release.resolve();
      await friendContext.close();
      await page.context().close();
      await fixture.close();
    }
  });
}

test('keeps the resumed seat after an old active exit succeeds', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true);
  const hostContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const host = await hostContext.newPage();
  const release = Promise.withResolvers<void>();
  const intercepted = Promise.withResolvers<void>();
  try {
    const { waiting, roomApi } = await startCounterMatch(fixture, host, page);
    const game = waiting.replace('/room/', '/game/');
    const pinned = () => page.evaluate(() => history.state?.vanillaGameMatch);
    await expect(page).toHaveURL(game);
    const prior = await pinned();
    await page.evaluate(() => { document.body.dataset.reentryDocument = 'original'; });
    await page.route('**/api/rooms/*/exit-game', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      expect((await response.json()).left).toBe(true);
      intercepted.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.getByRole('button', { name: '退出游戏' }).click();
    await page.getByRole('button', { name: '确认退出' }).click();
    await intercepted.promise;
    const ended = page.getByRole('dialog', { name: '此连接已退出游戏' });
    await ended.getByRole('link', { name: '重新进入' }).click();
    await expect(page.getByRole('button', { name: '退出游戏' })).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-reentry-document', 'original');
    const refreshed = await pinned();
    expect(refreshed.matchId).toBe(prior.matchId);
    expect(refreshed.presenceGeneration).toBe(prior.presenceGeneration + 1);

    await processOldExit(page, roomApi, release.resolve);
    await expect(page).toHaveURL(game);
    expect(await pinned()).toEqual(refreshed);
    await expect(ended).toHaveCount(0);
    await page.getByRole('button', { name: '退出游戏' }).click();
    await page.getByRole('button', { name: '确认退出' }).click();
    await expect(page).toHaveURL(`${fixture.origin}/${fixtureGame.id}/lobby`);
  } finally {
    release.resolve();
    await hostContext.close();
    await page.context().close();
    await fixture.close();
  }
});
