import { expect, test } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { riskGame } from '../../src/shared/risk-300.ts';
import { startRoomFixture } from '../fixtures/rooms.ts';

test('uses a server clock sample despite device skew, and gives special targets a new timer', async ({ page }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const origin = fixture.origin;
  try {
    await page.addInitScript(() => {
      const originalNow = Date.now;
      Date.now = () => originalNow() + Number(sessionStorage.getItem('test-clock-skew') ?? -45_000);
      const OriginalSource = window.EventSource;
      window.EventSource = class extends OriginalSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          window.addEventListener('test-clock-snapshot', (event) => {
            if (this.readyState === EventSource.OPEN) this.dispatchEvent(new MessageEvent('room', {
              data: (event as CustomEvent<string>).detail,
            }));
          });
        }
      };
    });
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(`${origin}/${riskGame.id}/lobby`);
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
    async function post(path: string, data: object) {
      const response = await page.request.post(origin + path, { headers: { origin }, data });
      expect(response.ok()).toBe(true);
      return await response.json() as RoomView;
    }
    const room = await post('/api/rooms', { gameId: riskGame.id, name: '时钟测试', capacity: 2, visibility: 'public' });
    const roomApi = `/api/rooms/${room.id}`;
    await post(roomApi + '/actions', { action: 'add-bot' });
    await post(roomApi + '/actions', { action: 'start', expectedRulesRevision: room.rulesRevision });
    const { rows: [initial] } = await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id]);
    initial.state.current = 0;
    initial.state.deck = [7, 5, 'bomb'];
    initial.state.players[1].numbers = [10];
    await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = clock_timestamp(),
      decision_deadline_at = clock_timestamp() + interval '30 seconds' WHERE room_id = $1`,
    [room.id, JSON.stringify(initial.state), room.viewerId]);
    await page.goto(`${origin}/${riskGame.id}/game/${room.number}`);
    const progress = page.getByRole('progressbar', { name: '行动剩余秒数' });
    const seconds = async () => Number(await progress.getAttribute('value'));
    await expect(progress).toHaveAttribute('max', '30');
    expect(await seconds()).toBeGreaterThanOrEqual(29);
    expect(await seconds()).toBeLessThanOrEqual(30);
    await expect.poll(seconds).toBeLessThanOrEqual(28);

    await page.evaluate(() => sessionStorage.setItem('test-clock-skew', '45000'));
    const snapshot = await (await page.request.get(origin + roomApi)).json() as RoomView;
    if (snapshot.match?.status !== 'active' || !snapshot.match.decision) throw new Error('Expected an active clock decision');
    const decision = snapshot.match.decision;
    const sendSample = async (name: string, remainingMs: number) => {
      decision.remainingMs = remainingMs;
      snapshot.name = name;
      await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('test-clock-snapshot', { detail })), JSON.stringify(snapshot));
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    };
    await sendSample('收到晚到的同轮快照', 30_000);
    expect(await seconds()).toBeLessThanOrEqual(28);
    expect(await seconds()).toBeGreaterThan(20);
    await sendSample('收到较短的同轮快照', 4_800);
    await expect.poll(seconds).toBeLessThanOrEqual(5);
    await expect(page.locator('.risk-clock')).toHaveAttribute('data-urgent', 'true');

    const moved = page.waitForResponse((response) => response.url().endsWith(roomApi + '/actions') && response.request().method() === 'POST');
    await page.getByRole('button', { name: '抽一张' }).click();
    const target = await moved;
    expect(target.ok()).toBe(true);
    const pending = await target.json() as RoomView;
    if (pending.match?.status !== 'active') throw new Error('Expected a special-card target decision');
    expect(pending.match.decision?.remainingMs).toBeGreaterThanOrEqual(29_000);
    await expect(page.getByRole('button', { name: '选择 AI 1' })).toBeVisible();
    expect(await seconds()).toBeGreaterThanOrEqual(29);
    expect(await seconds()).toBeLessThanOrEqual(30);
    await expect(page.locator('.risk-clock')).toHaveAttribute('data-urgent', 'false');
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('a single visitor opens Risk 300, adds AI and draws an illustrated card', async ({ page }) => {
  const fixture = await startRoomFixture(true, 'registered');
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(fixture.origin);
    const game = page.getByRole('link', { name: riskGame.name, exact: true });
    await expect(game.locator('img')).toBeVisible();
    expect(await game.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await game.click();
    await expect(page).toHaveURL(/\/risk-300\/lobby$/);
    await expect(page.getByRole('heading', { name: '再探一步 - 游戏大厅' })).toBeVisible();
    await expect(page).toHaveTitle('再探一步 - 游戏大厅 · VanillaGame');
    const rulesButton = page.getByRole('button', { name: '查看规则' });
    await rulesButton.click();
    const rules = page.getByRole('dialog', { name: '再探一步规则' });
    await expect(rules).toContainText('先累计到 300 分的玩家立即获胜');
    await page.keyboard.press('Escape');
    await expect(rules).toBeHidden();
    await expect(rulesButton).toBeFocused();
    const roomHeader = page.getByRole('group', { name: '大厅操作' });
    await expect(roomHeader.getByRole('button', { name: '使用邀请码' })).toBeVisible();
    await expect(roomHeader.getByRole('button', { name: '创建房间' })).toBeVisible();
    await expect(roomHeader.getByRole('button', { name: '快速匹配' })).toBeVisible();
    const art = (await page.locator('.lobby-hero').boundingBox())!;
    expect(art.width / art.height).toBeCloseTo(1.5, 1);
    const actions = (await roomHeader.boundingBox())!;
    const quick = (await roomHeader.getByRole('button', { name: '快速匹配' }).boundingBox())!;
    expect(quick.width).toBeCloseTo(actions.width, 0);
    if (page.viewportSize()!.width >= 1000) {
      expect(art.x + art.width).toBeLessThan(actions.x);
      expect(art.width).toBeGreaterThanOrEqual(300);
      expect(Math.abs(art.y - actions.y)).toBeLessThan(24);
    }
    const publicRooms = page.getByRole('region', { name: '公开房间' });
    await expect(publicRooms.getByText('0 间可加入')).toBeVisible();
    await expect(publicRooms.getByRole('button', { name: '刷新' })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
    const create = page.getByRole('button', { name: '创建房间' });
    const form = page.getByRole('dialog', { name: '创建房间' });
    const name = form.getByRole('textbox', { name: '房间名称' });
    await create.click();
    await expect(form).toBeVisible();
    await expect(name).toHaveValue(/^再探一步 #[0-9A-Z]{4}$/);
    const firstName = await name.inputValue();
    await name.fill('只用于检查编辑');
    await page.keyboard.press('Escape');
    await expect(form).toBeHidden();
    await expect(create).toBeFocused();
    await expect(page).toHaveURL(/\/risk-300\/lobby$/);
    await create.click();
    await expect(name).toHaveValue(/^再探一步 #[0-9A-Z]{4}$/);
    const roomName = await name.inputValue();
    expect(roomName).not.toBe(firstName);
    await form.getByRole('spinbutton', { name: '座位数' }).fill('2');
    await page.getByRole('dialog', { name: '创建房间' }).getByRole('button', { name: '创建房间' }).click();
    await expect(page).toHaveURL(/\/risk-300\/room\/[A-Z0-9]{16}$/);
    await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
    await page.getByRole('button', { name: '添加 AI' }).click();
    await expect(page.getByText('AI 1', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '再探一步 - 游戏大厅' })).toHaveCount(0);
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(page).toHaveURL(/\/risk-300\/game\/[A-Z0-9]{16}$/);
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    const play = page.getByRole('region', { name: '对局', exact: true });
    await expect(page.getByRole('progressbar', { name: '行动剩余秒数' })).toBeVisible();
    await play.getByRole('button', { name: '抽一张' }).click();
    const revealed = play.locator('.risk-face-up .risk-card img');
    await expect(revealed).toBeVisible();
    await expect.poll(() => revealed.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('keeps the full board, eight players and every hand card in view while offering public hand previews', async ({ page, isMobile }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const origin = fixture.origin;
  const lobby = `${origin}/${riskGame.id}/lobby`;
  try {
    const viewport = page.viewportSize()!;
    if (!isMobile) await page.setViewportSize({ width: viewport.width, height: 640 });
    if (viewport.width === 320) await page.setViewportSize({ width: 320, height: 568 });
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(lobby);
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
    async function post(path: string, data: object) {
      const response = await page.request.post(origin + path, { headers: { origin }, data });
      expect(response.ok()).toBe(true);
      return await response.json() as RoomView;
    }
    const room = await post('/api/rooms', { gameId: riskGame.id, name: '八人牌桌', capacity: 8, visibility: 'public' });
    const roomApi = `/api/rooms/${room.id}`;
    await page.goto(`${origin}/${riskGame.id}/room/${room.number}`);
    await expect(page.getByRole('heading', { name: '八人牌桌' })).toBeVisible();
    for (let seat = 1; seat < 8; seat++) await post(roomApi + '/actions', { action: 'add-bot' });
    await post(roomApi + '/actions', { action: 'start', expectedRulesRevision: room.rulesRevision });
    await expect(page).toHaveURL(/\/risk-300\/game\/[A-Z0-9]{16}$/);

    // Seed a late round so the layout sees full hands and real special-card choices immediately.
    const { rows } = await fixture.pool.query<{ state: { players: Record<string, unknown>[] } }>(
      'SELECT state FROM matches WHERE room_id = $1', [room.id],
    );
    const fullHand = Array.from({ length: 12 }, (_, card) => card + 1);
    const lateRound = {
      ...rows[0].state, current: 0, round: 5, pending: 'freeze', winner: null, lastCard: 'freeze',
      event: '1 号位抽到冰冻卡。',
      players: rows[0].state.players.map((player, index) => ({
        ...player, opened: true, status: 'active', frozen: false,
        numbers: index < 2 ? fullHand.slice(index) : [8, 9, 10, 11, 12],
        shield: index <= 1,
      })),
    };
    async function seedRound(state: object) {
      await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = now(),
        decision_deadline_at = now() + interval '30 seconds' WHERE room_id = $1`,
      [room.id, JSON.stringify(state), room.viewerId]);
      await page.reload();
    }
    await seedRound({ ...lateRound, pending: null, lastCard: 12, event: '1 号位抽到 12 点。' });
    const table = page.getByRole('region', { name: '对局', exact: true });
    const pile = table.getByRole('button', { name: '抽一张' });
    const settle = table.getByRole('button', { name: '结算' });
    await expect(pile).toBeInViewport({ ratio: 1 });
    await expect(settle).toBeInViewport({ ratio: 1 });
    if (viewport.width === 320) {
      expect((await table.getByRole('region', { name: '行动区' }).boundingBox())?.width).toBeGreaterThanOrEqual(160);
      expect(await pile.locator('strong').evaluate((text) => {
        const pile = text.parentElement!;
        return text.scrollWidth <= text.clientWidth &&
          text.getBoundingClientRect().bottom <= pile.getBoundingClientRect().bottom;
      })).toBe(true);
      await expect(settle).toHaveCSS('white-space', 'nowrap');
    }
    await seedRound(lateRound);
    const info = page.locator('#room-information');
    const canvas = table.locator('.risk-table');
    const felt = canvas.locator('.risk-felt');
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    const scores = info.getByRole('list', { name: '座位与累计分' });
    const players = scores.getByRole('listitem');
    await expect(scores.getByText('AI 1', { exact: true })).toBeVisible();
    await expect(scores.getByText('AI', { exact: true })).toHaveCount(0);
    await expect(players).toHaveCount(8);
    for (const player of await players.all()) await expect(player).toBeInViewport({ ratio: 1 });
    await expect(info.getByRole('button', { name: '选择 AI 7' })).toBeInViewport({ ratio: 1 });
    await expect(canvas).toBeInViewport({ ratio: 1 });
    await expect(felt).toHaveCSS('border-image-source', /table-.*\.webp/);
    const canvasBounds = (await canvas.boundingBox())!;
    const workspaceBounds = (await table.boundingBox())!;
    expect(canvasBounds.width).toBeCloseTo(workspaceBounds.width, 0);
    expect(canvasBounds.height).toBeCloseTo(workspaceBounds.height, 0);
    expect((await felt.boundingBox())?.height).toBeCloseTo(canvasBounds.height, 0);
    const hand = canvas.getByRole('region', { name: '我的牌', exact: true });
    const cards = hand.getByRole('img');
    await expect(cards).toHaveCount(13);
    for (const card of await cards.all()) {
      await expect(card).toBeInViewport({ ratio: 1 });
      const bounds = (await card.boundingBox())!;
      expect(bounds.y).toBeGreaterThan(canvasBounds.y);
      expect(bounds.y + bounds.height).toBeLessThan(canvasBounds.y + canvasBounds.height);
      expect(bounds.width / bounds.height).toBeCloseTo(2 / 3, 1);
    }
    expect(await hand.evaluate((row) => [row.scrollWidth - row.clientWidth, row.scrollHeight - row.clientHeight])).toEqual([0, 0]);
    const documentSize = () => page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
    const { width, height } = page.viewportSize()!;
    const viewportSize = [width, height];
    expect(await documentSize()).toEqual(viewportSize);
    await expect(info.getByRole('progressbar', { name: '行动剩余秒数' })).toBeInViewport({ ratio: 1 });
    await expect(players.first().getByText('当前行动', { exact: true })).toBeVisible();

    const previewButton = info.getByRole('button', { name: '查看AI 1的手牌（12 张）' });
    const preview = page.getByRole('region', { name: 'AI 1的公开手牌' });
    if (isMobile) await previewButton.tap();
    else await previewButton.hover();
    await expect(preview.getByRole('img')).toHaveCount(12);
    for (const card of await preview.getByRole('img').all()) await expect(card).toBeInViewport({ ratio: 1 });
    expect(await documentSize()).toEqual(viewportSize);
    if (isMobile) {
      await info.getByRole('button', { name: '查看AI 2的手牌（5 张）' }).tap();
      const second = page.getByRole('region', { name: 'AI 2的公开手牌' });
      await expect(second.getByRole('img')).toHaveCount(5);
      await second.getByRole('button', { name: '关闭手牌预览' }).tap();
      await expect(second).toBeHidden();
    } else {
      await preview.hover();
      await expect(preview).toBeVisible();
      await page.mouse.move(1, 1);
      await expect(preview).toBeHidden();
      await previewButton.focus();
      await expect(preview).toBeVisible();
      await previewButton.press('Enter');
      await expect(preview.getByRole('button', { name: '关闭手牌预览' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
      await expect(previewButton).toBeFocused();
    }
    await info.getByRole('button', { name: '房间信息' }).click();
    const details = page.getByRole('dialog', { name: '房间信息' });
    await expect(details).toContainText(room.number);
    await details.getByRole('button', { name: '查看规则' }).click();
    const rules = page.getByRole('dialog', { name: '再探一步规则' });
    await expect(rules).toContainText('先累计到 300 分的玩家立即获胜');
    await page.keyboard.press('Escape');
    await expect(rules).toBeHidden();
    await details.getByRole('button', { name: '关闭', exact: true }).click();
    await info.getByRole('button', { name: '选择 AI 7' }).click();
    await expect(info).toContainText('对8 号位使用冰冻卡');

    await info.getByRole('button', { name: '退出游戏' }).click();
    const confirmation = page.getByRole('dialog', { name: '确认退出游戏' });
    await expect(confirmation).toContainText('本局不计入战绩');
    await confirmation.getByRole('button', { name: '确认退出' }).click();
    await expect(page).toHaveURL(lobby);
    await expect(page.getByRole('navigation', { name: '主要导航' })).toBeVisible();
    const stillSeated = (await (await page.request.get(origin + roomApi)).json()) as RoomView;
    expect(stillSeated.match?.status).toBe('cancelled');
    expect((await fixture.pool.query('SELECT 1 FROM match_results')).rowCount).toBe(0);
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});
