import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

type Point = { x: number; y: number };

export async function center(locator: Locator): Promise<Point> {
  await locator.scrollIntoViewIfNeeded();
  const bounds = await locator.boundingBox();
  expect(bounds).not.toBeNull();
  return { x: Math.round(bounds!.x + bounds!.width / 2), y: Math.round(bounds!.y + bounds!.height / 2) };
}

export async function pointer(page: Page, isMobile: boolean) {
  const cdp = isMobile ? await page.context().newCDPSession(page) : undefined;
  let position: Point;
  return {
    async start(point: Point) {
      position = point;
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      else {
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();
      }
    },
    async move(point: Point) {
      if (cdp) {
        for (const fraction of [.25, .5, .75, 1]) {
          const next = {
            x: Math.round(position.x + (point.x - position.x) * fraction),
            y: Math.round(position.y + (point.y - position.y) * fraction),
          };
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [next] });
        }
      } else await page.mouse.move(point.x, point.y, { steps: 4 });
      position = point;
    },
    async end() {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await page.mouse.up();
    },
    async addFinger(point: Point) {
      await cdp!.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
        { ...position, id: 0 }, { ...point, id: 1 },
      ] });
    },
    async cancel() {
      if (cdp) await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
      else {
        await page.keyboard.press('Escape');
        await page.mouse.up();
      }
    },
  };
}
