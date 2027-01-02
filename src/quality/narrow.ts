import { serveDesign } from '../core/dsDesigner.js';
import type { PlanTask } from '../core/types.js';
import { NARROW } from './browser.js';
import { launchBrowser } from './motion.js';

/** One line for each page that is wider than a small phone. */
export type NarrowCheck = (jobDir: string, task: PlanTask) => Promise<string[]>;

/** "ds-designer check" looks at 1440 and 390 px. A page can fit there and still scroll sideways on a smaller phone. */
export const narrowProblems: NarrowCheck = async (jobDir, task) => {
  const pages = (task.pages ?? []).filter((p) => p.sizes.includes('phone'));
  if (pages.length === 0) return [];
  const live = await serveDesign(jobDir, 'design');
  let browser: import('playwright').Browser | undefined;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: NARROW, reducedMotion: 'reduce' });
    await page.addInitScript('globalThis.__name ??= (f) => f'); // tsx adds it to functions that are sent to the page
    const found: string[] = [];
    for (const { file } of pages) {
      await page.goto(new URL(`${task.id}/${file}`, live.address).href, { waitUntil: 'load', timeout: 20_000 });
      const wide = await page.evaluate(async () => {
        await Promise.race([document.fonts.ready, new Promise((done) => setTimeout(done, 5_000))]);
        const width = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0);
        if (width <= window.innerWidth + 1) return undefined;
        // The innermost one that reaches farthest is the cause, and the ones around it only follow.
        let widest: Element | undefined;
        let right = window.innerWidth + 1;
        for (const el of document.body.querySelectorAll('*')) {
          const edge = el.getBoundingClientRect().right;
          if (edge > right || (widest && edge === right && widest.contains(el))) [widest, right] = [el, edge];
        }
        return { width, what: widest ? `${[widest.tagName.toLowerCase(), ...widest.classList].join('.')} "${(widest.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)}"` : '' };
      });
      if (wide) found.push(`${task.id}/${file}, ${NARROW.width} px wide: the page is ${wide.width} px wide and scrolls sideways on a small phone${wide.what ? `. What reaches farthest: ${wide.what}` : ''}`);
    }
    return found;
  } finally {
    await browser?.close();
    await live.close();
  }
};
