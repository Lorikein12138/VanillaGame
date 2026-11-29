import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

async function expectWithinViewport(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
}

test('lobby, real guest session and responsive account', async ({ page, browser, baseURL }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '游戏大厅' })).toBeVisible();
  const tableArt = page.locator('img.table-art');
  await expect(tableArt).toBeVisible();
  await expect(tableArt).toHaveAttribute('alt', '');
  await expect(tableArt).toHaveJSProperty('naturalWidth', 720);
  await expect(tableArt).toHaveJSProperty('naturalHeight', 480);
  await expect(page.getByText('还没有开放的游戏。')).toBeVisible();
  await expect(page.getByText('当前没有等待加入的公开房间。')).toBeVisible();
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#F5F2E9');
  await expect(page.locator(':root')).toHaveCSS('scrollbar-color', 'rgb(167, 146, 127) rgb(245, 242, 233)');
  await expect(page.getByRole('button', { name: '以游客身份进入' })).toHaveCSS('min-height', '44px');
  await expectWithinViewport(page);
  await page.getByRole('button', { name: '以游客身份进入' }).click();
  await expect(page.getByText(/欢迎回来，游客/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/欢迎回来，游客/)).toBeVisible();

  const another = await browser.newContext();
  try {
    const session = await another.request.get(`${baseURL}/api/session`);
    expect(await session.json()).toEqual({ player: null });
  } finally {
    await another.close();
  }

  await page.getByRole('link', { name: '账户', exact: true }).click();
  const nickname = page.getByRole('textbox', { name: '昵称' });
  const longName = '长昵称'.repeat(10);
  await nickname.fill(longName);
  await nickname.press('Enter');
  await expect(page.getByRole('status')).toHaveText('资料已保存。');
  await expect(page.getByText('暂无对局记录。')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await expectWithinViewport(page);
  await page.getByRole('link', { name: '返回大厅' }).click();
  await expect(page.getByText(`欢迎回来，${longName}。`)).toBeVisible();
  await expectWithinViewport(page);
});

test('auth pages share the theme and display live form errors', async ({ page }) => {
  const roomListRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/me/rooms') roomListRequests.push(request.url());
  });
  await page.goto('/?view=account');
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
  await page.goto('/?view=verify');
  await expect(page.getByRole('alert')).toHaveText('链接缺少验证凭证，请重新申请。');
  await page.goto('/?view=reset#token=fixture');
  await expect(page.getByLabel('新密码')).toBeVisible();
  expect(roomListRequests).toEqual([]);
  await expectWithinViewport(page);
});

test('admin dropdown supports themed options, keyboard and touch at every width', async ({ page, isMobile }) => {
  const email = process.env.BROWSER_ADMIN_EMAIL;
  const password = process.env.BROWSER_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set BROWSER_ADMIN_EMAIL and BROWSER_ADMIN_PASSWORD for the isolated app.');

  await page.goto('/?view=login');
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
