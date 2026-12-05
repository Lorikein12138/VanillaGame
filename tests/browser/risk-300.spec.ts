import { expect, test } from '@playwright/test';
import type { RoomView } from '../../src/shared/platform.ts';
import { legacyRiskGame, riskGame } from '../../src/shared/risk-300.ts';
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
    await page.goto(`${origin}/one-more-step/lobby`);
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
    await page.goto(`${origin}/${riskGame.id}/game/${room.number}?source=share#shared`);
    await expect(page).toHaveURL(`${origin}/one-more-step/game/${room.number}?source=share#shared`);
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
    await expect(game).toHaveAttribute('href', '/one-more-step/lobby');
    await expect(game.locator('img')).toBeVisible();
    expect(await game.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    const currentDocument = await page.evaluateHandle(() => document);
    await game.click();
    await expect(page).toHaveURL(/\/one-more-step\/lobby$/);
    expect(await currentDocument.evaluate((original) => original === document)).toBe(true);
    await expect(page.getByRole('heading', { name: '再探一步 游戏大厅' })).toBeVisible();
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
    await expect(page.getByText('支持 2–4 人', { exact: true })).toBeVisible();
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
    await expect(page).toHaveURL(/\/one-more-step\/lobby$/);
    await create.click();
    await expect(name).toHaveValue(/^再探一步 #[0-9A-Z]{4}$/);
    expect(await name.inputValue()).not.toBe(firstName);
    const roomName = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳';
    const formHeight = await form.evaluate((dialog) => (dialog as HTMLElement).offsetHeight);
    await name.fill(`${roomName}字`);
    await form.getByRole('button', { name: '创建房间' }).click();
    await expect(name).toBeFocused();
    await expect(name).toHaveAttribute('aria-invalid', 'true');
    await expect(form.getByText('请输入 1–16 个字符')).toBeVisible();
    expect(await form.evaluate((dialog) => (dialog as HTMLElement).offsetHeight)).toBe(formHeight);
    await name.fill(roomName);
    await form.getByRole('spinbutton', { name: '座位数' }).fill('4');
    await form.getByRole('button', { name: '创建房间' }).click();
    await expect(page).toHaveURL(/\/one-more-step\/room\/[A-Z0-9]{16}$/);
    await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
    const seats = page.getByRole('region', { name: '座位', exact: true }).getByRole('listitem');
    await expect(seats).toHaveCount(4);
    const seatHeights = () => seats.evaluateAll((rows) => rows.map((row) => Math.round(row.getBoundingClientRect().height)));
    const emptyHeights = await seatHeights();
    const add = seats.nth(3).getByRole('button', { name: '在 4 号座添加 AI' });
    await expect(add).toHaveCSS('min-height', '44px');
    await add.click();
    await expect(seats.nth(3).getByText('AI 1', { exact: true })).toBeVisible();
    expect(await seatHeights()).toEqual(emptyHeights);
    await seats.nth(3).getByRole('button', { name: '移除 4 号座的 AI' }).click();
    await expect(seats.nth(3).getByText('空位', { exact: true })).toBeVisible();
    await add.click();
    await expect(page.getByRole('heading', { name: '再探一步 游戏大厅' })).toHaveCount(0);
    const number = new URL(page.url()).pathname.split('/').at(-1);
    const address = await page.request.get(`${fixture.origin}/api/room-directory/${riskGame.id}/${number}`);
    expect(address.ok()).toBe(true);
    const { roomId } = await address.json();
    const room = await page.request.get(`${fixture.origin}/api/rooms/${roomId}`).then(response => response.json()) as RoomView;
    await page.getByRole('button', { name: '开始游戏' }).click();
    await expect(page).toHaveURL(/\/one-more-step\/game\/[A-Z0-9]{16}$/);
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
    await expect(page.getByRole('heading', { name: roomName })).toHaveText(roomName);
    const opponent = page.locator('.risk-scores strong').filter({ hasText: 'AI 1' });
    await expect(opponent).toBeVisible();
    expect(await opponent.evaluate((name) => name.scrollWidth <= name.clientWidth + 1)).toBe(true);
    const play = page.getByRole('region', { name: '对局', exact: true });
    await expect(page.getByRole('progressbar', { name: '行动剩余秒数' })).toBeVisible();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // A target card keeps the reveal in place until the player selects a seat.
    await fixture.pool.query(`UPDATE matches SET state = state || '{"current":0,"pending":null,"deck":[7,5,"freeze"]}'::jsonb,
      decision_actor_id = $2, decision_opened_at = clock_timestamp(),
      decision_deadline_at = clock_timestamp() + interval '30 seconds', bot_execute_at = NULL WHERE room_id = $1`,
    [roomId, room.viewerId]);
    await page.reload();
    await play.getByRole('button', { name: '抽一张' }).click();
    const revealed = play.getByRole('group', { name: '最近抽到的牌' }).getByRole('img');
    await expect(revealed).toBeVisible();
    await expect(revealed).toHaveAccessibleName('冰冻卡');
    const illustration = revealed.locator('img');
    await expect.poll(() => illustration.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(page.locator('.risk-motion')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()?.width);
  } finally {
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('normalizes legacy Risk 300 addresses and accepts old private invitation links', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const guest = await browser.newPage({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const { origin } = fixture;
  const lobby = `${origin}/one-more-step/lobby`;
  const legacy = `${origin}/${riskGame.id}`;
  const extras = '?source=share#shared';
  try {
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(`${legacy}/lobby/create${extras}`);
    await expect(page).toHaveURL(lobby + extras);
    await expect(page.getByRole('heading', { name: '再探一步 游戏大厅' })).toBeVisible();
    const response = await page.request.post(origin + '/api/rooms', {
      headers: { origin }, data: { gameId: riskGame.id, name: '新旧邀请链接', capacity: 3, visibility: 'private' },
    });
    expect(response.status()).toBe(201);
    const room = await response.json() as RoomView;
    expect(room.game.id).toBe('risk-300');
    const roomPath = `/room/${room.number}`;
    const canonical = origin + '/one-more-step' + roomPath;
    await page.goto(legacy + roomPath + extras);
    await expect(page).toHaveURL(canonical + extras);
    await expect(page.getByRole('heading', { name: room.name })).toBeVisible();
    await page.getByRole('button', { name: '生成邀请链接' }).click();
    const inviteInput = page.getByRole('textbox', { name: '邀请链接' });
    await expect(inviteInput).toHaveValue(/\/one-more-step\/room\/[A-Z0-9]{16}\/[A-Z0-9]{6}$/);
    const invite = new URL(await inviteInput.inputValue());
    const oldInvite = invite.href.replace('/one-more-step/', '/risk-300/');
    for (const link of [invite.href, oldInvite]) {
      const headers = (await page.request.get(link)).headers();
      expect(headers['cache-control']).toBe('no-store');
      expect(headers['referrer-policy']).toBe('no-referrer');
    }

    await guest.goto(oldInvite + extras);
    await expect(guest).toHaveURL(canonical);
    await expect(guest.getByRole('heading', { name: room.name })).toBeVisible();
    await guest.context().clearCookies();
    await guest.goto(legacy + '/lobby/invite' + extras);
    await expect(guest).toHaveURL(lobby + '/invite' + extras);
    const dialog = guest.getByRole('dialog', { name: '使用邀请码' });
    await dialog.getByRole('textbox', { name: '邀请码或邀请链接' }).fill(oldInvite);
    await dialog.getByRole('button', { name: '加入房间' }).click();
    await expect(guest).toHaveURL(canonical);
    await expect(guest.getByRole('heading', { name: room.name })).toBeVisible();
  } finally {
    await guest.close();
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('loads the active table once and animates confirmed draws and target effects', async ({ page, browser, isMobile }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const guestContext = await browser.newContext({ viewport: page.viewportSize()!, isMobile, hasTouch: isMobile });
  const guest = await guestContext.newPage();
  const origin = fixture.origin;
  const tableAssets: string[] = [];
  page.on('request', (request) => {
    const resource = new URL(request.url()).pathname;
    if (/\/(?:risk-300-[^/]+\.css|(?:card-back|bomb|freeze|settle|shield)-[^/]+\.webp)$/.test(resource)) tableAssets.push(resource);
  });
  try {
    await page.addInitScript(() => {
      const OriginalSource = window.EventSource;
      window.EventSource = class extends OriginalSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          const replay = (event: Event) => {
            if (this.readyState === EventSource.OPEN) this.dispatchEvent(new MessageEvent('room', { data: (event as CustomEvent<string>).detail }));
          };
          window.addEventListener('risk-replay-snapshot', replay);
          const close = this.close.bind(this);
          this.close = () => { window.removeEventListener('risk-replay-snapshot', replay); close(); };
        }
      };
    });
    await fixture.pool.query('UPDATE game_settings SET enabled = true WHERE game_id = $1', [riskGame.id]);
    await page.goto(`${origin}/one-more-step/lobby`);
    await expect(page.getByRole('button', { name: '创建房间' })).toBeVisible();
    const created = await page.request.post(origin + '/api/rooms', {
      headers: { origin }, data: { gameId: riskGame.id, name: '动效验收桌', capacity: 2, visibility: 'public' },
    });
    expect(created.status()).toBe(201);
    const room = await created.json() as RoomView;
    const address = `${origin}/one-more-step/room/${room.number}`;
    await Promise.all([page.goto(address), guest.goto(address)]);
    await guest.getByRole('button', { name: '准备', exact: true }).click();
    const current = await guest.request.get(origin + '/api/session').then((response) => response.json());
    const guestId: string = current.player.id;
    const guestName: string = current.player.displayName;
    const ownerName = room.members.find(({ id }) => id === room.viewerId)!.name;
    const start = page.getByRole('button', { name: '开始游戏' });
    await expect(start).toBeEnabled();
    expect(tableAssets).toEqual([]);
    await page.evaluate(() => { document.body.dataset.drawDocument = 'original'; });
    await start.click();
    await expect(page.getByRole('region', { name: '回合状态' })).toBeVisible();
    await expect(guest.getByRole('region', { name: '回合状态' })).toBeVisible();
    expect(tableAssets.filter((entry) => entry.endsWith('.css'))).toHaveLength(1);
    await expect.poll(() => tableAssets.some((entry) => entry.includes('/card-back-'))).toBe(true);
    await expect(page.locator('body')).toHaveAttribute('data-draw-document', 'original');

    const realMove = (clientPage: typeof page) => clientPage.getByRole('button', { name: '抽一张' }).click();
    const flight = (clientPage: typeof page, card: string) => clientPage.locator(`[data-risk-flight="${card}"]`);
    const effect = (clientPage: typeof page, name: string, target: string, zone = 'seat') =>
      clientPage.locator(`[data-risk-effect="${name}"][data-target="${target}"][data-zone="${zone}"]`);
    const roomApi = origin + '/api/rooms/' + room.id;
    const readState = async () => (await fixture.pool.query('SELECT state FROM matches WHERE room_id = $1', [room.id])).rows[0].state;
    const writeState = async (state: object) => {
      await fixture.pool.query('UPDATE matches SET state = $2 WHERE room_id = $1', [room.id, JSON.stringify(state)]);
    };
    const initial = await readState();
    initial.deck = [12, 'settle', 'freeze', 'bomb', 4, 5];
    initial.start = initial.current = 0;
    await fixture.pool.query(`UPDATE matches SET state = $2, decision_actor_id = $3, decision_opened_at = clock_timestamp(),
      decision_deadline_at = clock_timestamp() + interval '30 seconds' WHERE room_id = $1`,
    [room.id, JSON.stringify(initial), room.viewerId]);
    await Promise.all([page.reload(), guest.reload()]);
    await expect(guest.getByRole('region', { name: '回合状态' })).toBeVisible();

    await realMove(page);
    await Promise.all([
      expect(flight(page, '5')).toHaveAttribute('data-destination', 'hand'),
      expect(flight(guest, '5')).toHaveAttribute('data-destination', 'seat'),
      expect(flight(page, '5').locator('.risk-motion-turn')).toHaveCSS('animation-name', 'risk-card-flip'),
    ]);
    await expect(page.locator('.risk-motion')).toHaveAttribute('aria-hidden', 'true');
    await expect(page.locator('.risk-motion')).toHaveCSS('pointer-events', 'none');
    await expect(page.getByRole('region', { name: '我的牌' }).getByRole('img', { name: '5 点' })).toBeVisible();
    await expect(flight(page, '5')).toHaveCount(0);
    const replay = await page.request.get(roomApi).then((response) => response.json()) as RoomView;
    replay.name = '收到重复动效快照';
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('risk-replay-snapshot', { detail })), JSON.stringify(replay));
    await expect(page.getByRole('heading', { name: replay.name })).toBeVisible();
    await expect(page.locator('.risk-motion')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('region', { name: '我的牌' }).getByRole('img', { name: '5 点' })).toBeVisible();
    await expect(page.locator('.risk-motion')).toHaveCount(0);

    await realMove(guest);
    await expect(flight(guest, '4')).toHaveAttribute('data-destination', 'hand');
    await realMove(page);
    await expect(flight(page, 'bomb')).toHaveAttribute('data-destination', 'reveal');
    await page.getByRole('button', { name: `选择 ${guestName}` }).click();
    await Promise.all([
      expect(effect(page, 'bombed', guestId)).toBeAttached(),
      expect(effect(guest, 'bombed', guestId, 'hand')).toBeAttached(),
    ]);
    await expect(guest.getByText('暂无手牌')).toBeVisible();

    await realMove(guest);
    await guest.getByRole('button', { name: `选择 ${ownerName}` }).click();
    await expect(effect(guest, 'frozen', room.viewerId)).toBeAttached();
    await realMove(guest);
    await guest.getByRole('button', { name: `选择 ${ownerName}` }).click();
    await expect(effect(guest, 'settlement', room.viewerId).locator(':scope > strong')).toHaveText('+5');

    const last = await readState();
    last.players[1].shield = true;
    last.players[1].numbers = [4];
    last.deck = [12, 4, 4];
    await writeState(last);
    await realMove(guest);
    await expect(effect(guest, 'protected', guestId, 'hand')).toBeAttached();
    await realMove(guest);
    await expect(effect(guest, 'busted', guestId, 'hand')).toBeAttached();
    await expect(guest.getByRole('heading', { name: /第 2 轮/ })).toBeVisible();
  } finally {
    await guestContext.close();
    await page.context().close();
    fixture.app.server.closeAllConnections();
    await fixture.close();
  }
});

test('keeps the legacy eight players and every hand card accessible with public hand previews', async ({ page, isMobile }) => {
  const fixture = await startRoomFixture(true, 'registered');
  const origin = fixture.origin;
  const lobby = `${origin}/one-more-step/lobby`;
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
    const room = await post('/api/rooms', { gameId: riskGame.id, name: '八人牌桌', capacity: 4, visibility: 'public' });
    await fixture.pool.query('UPDATE rooms SET game_version = $2, capacity = 8 WHERE id = $1', [room.id, legacyRiskGame.version]);
    const roomApi = `/api/rooms/${room.id}`;
    await page.goto(`${origin}/one-more-step/room/${room.number}`);
    await expect(page.getByRole('heading', { name: '八人牌桌' })).toBeVisible();
    for (let seat = 1; seat < 8; seat++) await post(roomApi + '/actions', { action: 'add-bot' });
    await post(roomApi + '/actions', { action: 'start', expectedRulesRevision: room.rulesRevision });
    await expect(page).toHaveURL(/\/one-more-step\/game\/[A-Z0-9]{16}$/);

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
    for (const action of [pile, settle]) expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await seedRound(lateRound);
    const canvas = table.locator('.risk-table');
    const actions = table.getByRole('group', { name: '选择冰冻目标' });
    const scores = table.getByRole('list', { name: '座位与累计分' });
    const players = scores.getByRole('listitem');
    await expect(page.getByRole('navigation', { name: '主要导航' })).toHaveCount(0);
    await expect(scores.getByText('AI 1', { exact: true })).toBeVisible();
    await expect(scores.getByText('AI', { exact: true })).toHaveCount(0);
    await expect(players).toHaveCount(8);
    await expect(players.first().getByText('当前行动', { exact: true })).toBeVisible();
    const targets = actions.getByRole('button', { name: /^选择 / });
    await expect(targets).toHaveCount(7);
    await targets.first().scrollIntoViewIfNeeded();
    await expect(targets.first()).toBeInViewport({ ratio: 1 });
    for (const target of await targets.all()) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await targets.evaluateAll((buttons) => buttons.map((button) =>
      button.closest('[data-risk-seat]')?.querySelector('.seat-number')?.textContent))).toEqual(['2', '3', '4', '5', '6', '7', '8']);
    await expect(targets.last()).toHaveAccessibleName(/AI 7.*8 号位/);
    const timer = table.getByRole('progressbar', { name: '行动剩余秒数' });
    await expect(timer).toBeInViewport({ ratio: 1 });
    const timerBounds = (await timer.boundingBox())!;
    const faceBounds = (await table.getByRole('group', { name: '最近抽到的牌' }).boundingBox())!;
    expect(timerBounds.y + timerBounds.height).toBeLessThan(faceBounds.y);

    const hand = canvas.getByRole('region', { name: '我的牌', exact: true });
    const cards = hand.getByRole('img');
    await expect(cards).toHaveCount(13);
    for (const card of await cards.all()) {
      const bounds = (await card.boundingBox())!;
      expect(bounds.width).toBeGreaterThanOrEqual(40);
      expect(bounds.width / bounds.height).toBeCloseTo(2 / 3, 1);
    }
    expect(await hand.evaluate((row) => row.scrollHeight - row.clientHeight)).toBeLessThanOrEqual(1);
    if (viewport.width < 400) {
      expect(await hand.evaluate((row) => row.scrollWidth)).toBeGreaterThan((await hand.boundingBox())!.width);
      await hand.focus();
      await page.keyboard.press('ArrowRight');
      await expect.poll(() => hand.evaluate((row) => row.scrollLeft)).toBeGreaterThan(0);
    }
    await cards.last().scrollIntoViewIfNeeded();
    await expect(cards.last()).toBeInViewport({ ratio: 1 });
    await targets.last().scrollIntoViewIfNeeded();
    await expect(targets.last()).toBeInViewport({ ratio: 1 });
    const documentWidth = () => page.evaluate(() => document.documentElement.scrollWidth);
    expect(await documentWidth()).toBe(viewport.width);

    const previewButton = scores.getByRole('button', { name: '查看AI 1的公开手牌（12 张）' });
    const preview = page.getByRole('region', { name: 'AI 1的公开手牌' });
    if (isMobile) await previewButton.tap();
    else await previewButton.hover();
    await expect(preview.getByRole('img')).toHaveCount(12);
    for (const card of await preview.getByRole('img').all()) await expect(card).toBeInViewport({ ratio: 1 });
    expect(await documentWidth()).toBe(viewport.width);
    if (isMobile) {
      await preview.getByRole('button', { name: '关闭手牌预览' }).tap();
      await expect(previewButton).toBeFocused();
      await scores.getByRole('button', { name: '查看AI 2的公开手牌（5 张）' }).tap();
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
      const topRules = page.getByRole('button', { name: '查看规则' });
      await topRules.press('Enter');
      const overlaidRules = page.getByRole('dialog', { name: '再探一步规则' });
      await expect(overlaidRules).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(overlaidRules).toBeHidden();
      await expect(topRules).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
      await expect(previewButton).toBeFocused();
    }

    await page.getByRole('button', { name: '房间信息' }).click();
    const details = page.getByRole('dialog', { name: '房间信息' });
    await expect(details).toContainText(room.number);
    await details.getByRole('button', { name: '查看规则' }).click();
    const rules = page.getByRole('dialog', { name: '再探一步规则' });
    await expect(rules).toContainText('先累计到 300 分的玩家立即获胜');
    await page.keyboard.press('Escape');
    await expect(rules).toBeHidden();
    await details.getByRole('button', { name: '关闭', exact: true }).click();

    if (viewport.width === 320) {
      await page.setViewportSize({ width: 320, height: 355 });
      const pilesBounds = (await canvas.locator('.risk-piles').boundingBox())!;
      const handBounds = (await hand.boundingBox())!;
      expect(pilesBounds.y + pilesBounds.height).toBeLessThan(handBounds.y);
      expect(await documentWidth()).toBe(320);
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(355);
      await cards.last().evaluate((card) => card.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
      await expect(cards.last()).toBeInViewport({ ratio: 1 });
      expect(await page.locator('.room-workspace').evaluate((workspace) => workspace.scrollTop)).toBeGreaterThan(0);
    }
    await actions.getByRole('button', { name: /选择 AI 7/ }).click();
    await expect(table.getByRole('region', { name: '回合状态' })).toContainText('对8 号位使用冰冻卡');

    const exit = page.getByRole('button', { name: '退出游戏' });
    await exit.click();
    const confirmation = page.getByRole('dialog', { name: '确认退出游戏' });
    await expect(confirmation.getByRole('button', { name: '继续游戏' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(exit).toBeFocused();
    await exit.click();
    await expect(confirmation).toContainText('如果所有真人都退出，本局将取消');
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
