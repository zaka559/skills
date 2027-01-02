import fs from 'node:fs';
import path from 'node:path';
import { serveDesign } from '../core/dsDesigner.js';
import { ensureDir } from '../core/fs.js';
import type { PlanTask } from '../core/types.js';
import { DEFAULT_VIEWPORTS } from './browser.js';

/** In seconds. Close together at first, so that a direction can be seen. */
export const MOMENTS = [0, 1, 2, 4, 8];

/** Pictures of the moving effect in the pages of a task. Returns the files, or none when nothing moves there. */
export type MomentTaker = (jobDir: string, task: PlanTask, outDir: string) => Promise<string[]>;

/** Edge or Chrome is enough, as for ds-designer. */
export async function launchBrowser(): Promise<import('playwright').Browser> {
  const { chromium } = await import('playwright');
  let why: unknown;
  for (const channel of [undefined, 'msedge', 'chrome']) {
    try {
      return await chromium.launch(channel ? { channel } : {});
    } catch (err) {
      why ??= err;
    }
  }
  throw why;
}

/**
 * "ds-designer check" takes its pictures with everything standing still. So ds-factory takes some moments itself, in the
 * way that the check uses for contrast: effects/play.js draws the moment that the event "effect-time" names.
 */
export const takeMoments: MomentTaker = async (jobDir, task, outDir) => {
  if (!task.pages?.length) throw new Error(`task ${task.id} has no pages`); // nothing was seen, which is not "nothing moves"
  fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
  const live = await serveDesign(jobDir, 'design');
  const files: string[] = [];
  let browser: import('playwright').Browser | undefined;
  try {
    browser = await launchBrowser();
    for (const { file, sizes } of task.pages) {
      const { width, height } = DEFAULT_VIEWPORTS[sizes[0] === 'phone' ? 1 : 0];
      // Half the size is enough for a movement, and a model reads it with few tokens.
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 0.5, reducedMotion: 'reduce' });
      const page = await context.newPage();
      await page.goto(new URL(`${task.id}/${file}`, live.address).href, { waitUntil: 'load', timeout: 20_000 });
      const show = (seconds: number): Promise<void> =>
        page.evaluate((at) => {
          for (const canvas of document.querySelectorAll('canvas')) canvas.dispatchEvent(new CustomEvent('effect-time', { detail: at }));
          for (const a of document.getAnimations()) {
            if (a.timeline !== document.timeline) continue; // it follows the scrolling
            if (a.effect?.getTiming().iterations !== Infinity) a.finish();
            else {
              a.pause();
              a.currentTime = at * 1000;
            }
          }
        }, seconds);
      const shot = async (seconds: number): Promise<Buffer> => {
        await show(seconds);
        return page.screenshot();
      };
      await page.evaluate(() => document.querySelector('canvas')?.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.waitForTimeout(500); // an effect starts when it is seen for the first time
      await show(0); // first, so that nothing starts to run
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => {
        if (document.querySelector('canvas')) return;
        const moving = document.getAnimations().find((a) => a.effect?.getTiming().iterations === Infinity)?.effect as KeyframeEffect | undefined;
        moving?.target?.scrollIntoView({ block: 'center', behavior: 'instant' });
      });
      const pictures: Buffer[] = [];
      for (const seconds of MOMENTS) pictures.push(await shot(seconds));
      const again = await shot(MOMENTS[0]);
      await context.close();
      if (!again.equals(pictures[0])) throw new Error(`the movement in ${file} does not follow a given moment`);
      if (pictures.every((p) => p.equals(pictures[0]))) continue;
      ensureDir(outDir);
      for (const [i, picture] of pictures.entries()) {
        const target = path.join(outDir, `${path.parse(file).name}-${MOMENTS[i]}s.png`);
        fs.writeFileSync(target, picture);
        files.push(target);
      }
    }
    return files;
  } finally {
    await browser?.close();
    await live.close();
  }
};
