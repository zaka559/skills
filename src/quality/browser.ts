import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Page } from 'playwright';
import { ensureDir } from '../core/fs.js';

// This package is ESM.
const require = createRequire(import.meta.url);

interface Viewport {
  name: string;
  width: number;
  height: number;
}

export const DEFAULT_VIEWPORTS: Viewport[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 390, height: 844 },
];

/** The smallest phone that a page has to fit. The pictures show 390 px. */
export const NARROW = { width: 320, height: 640 };

interface BrowserRunOptions {
  baseUrl: string;
  routes: string[];
  shotsDir: string;
  viewports: Viewport[];
  /** Wait until the app has loaded its files. Blazor shows a page with "10%" before that. */
  quiet?: boolean;
  /** The app must also fit a small phone. Without a picture. */
  narrow?: boolean;
}

interface BrowserRunResult {
  errors: string[];
  shots: string[];
}

export type BrowserRunner = (opts: BrowserRunOptions) => Promise<BrowserRunResult>;

export class BrowserUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserUnavailableError';
  }
}

export function chromiumInstalled(): { ok: boolean; detail: string } {
  try {
    const pw = require('playwright') as typeof import('playwright');
    const exe = pw.chromium.executablePath();
    if (fs.existsSync(exe)) return { ok: true, detail: exe };
    return { ok: false, detail: `Playwright Chromium is not installed (expected ${exe}). Run "npx playwright install chromium".` };
  } catch (err) {
    return { ok: false, detail: `Could not load playwright: ${(err as Error).message}` };
  }
}

/** Like the pictures of ds-designer, so that a model can read them and compare both. */
const PART_HEIGHT = 1800;
const MAX_HEIGHT = 20_000;
const READY_MS = 5_000;
/** The development server of Next.js puts a round badge into every page. */
const HIDE_DEV_BADGE = 'nextjs-portal { display: none !important }';

/** Fonts and pictures are there, or it took too long. */
async function ready(page: Page, lazyToo: boolean): Promise<void> {
  await page.evaluate(
    ([max, all]) =>
      Promise.race([
        Promise.all([
          document.fonts.ready,
          // A lazy picture below the screen starts only after scrolling.
          ...[...document.images].filter((i) => !i.complete && (all || i.loading !== 'lazy')).map((i) => new Promise((done) => ['load', 'error'].forEach((e) => i.addEventListener(e, done, { once: true })))),
        ]).then(() => undefined),
        new Promise<undefined>((done) => setTimeout(() => done(undefined), max)),
      ]),
    [READY_MS, lazyToo] as [number, boolean],
  );
}

/** Content that loads or appears only when somebody scrolls to it. */
async function scrollThrough(page: Page): Promise<void> {
  await page.evaluate(async (max) => {
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, max); y += window.innerHeight * 0.8) {
      window.scrollTo({ top: y, behavior: 'instant' });
      await new Promise((done) => setTimeout(done, 60));
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, MAX_HEIGHT);
}

/** One picture for a short page, and numbered parts from top to bottom for a long one. */
async function takePictures(page: Page, file: string, width: number): Promise<string[]> {
  const height = Math.min(MAX_HEIGHT, await page.evaluate(() => Math.max(document.documentElement.scrollHeight, window.innerHeight)));
  const files: string[] = [];
  const parts = Math.ceil(height / PART_HEIGHT);
  for (let i = 0; i < parts; i++) {
    const target = parts === 1 ? `${file}.png` : `${file}-${i + 1}.png`;
    const y = i * PART_HEIGHT;
    await page.screenshot({ path: target, animations: 'disabled', style: HIDE_DEV_BADGE, fullPage: true, clip: { x: 0, y, width, height: Math.min(PART_HEIGHT, height - y) } });
    files.push(target);
  }
  return files;
}

function routeSlug(route: string): string {
  const cleaned = route.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9]+/g, '_');
  return cleaned || 'root';
}

function joinUrl(baseUrl: string, route: string): string {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  if (!route.startsWith('/')) return `${normalizedBase}/${route}`;
  return `${normalizedBase}${route}`;
}

export const playwrightBrowserRunner: BrowserRunner = async (opts) => {
  let chromium: typeof import('playwright').chromium;
  try {
    const pw = await import('playwright');
    chromium = pw.chromium;
  } catch (err) {
    throw new BrowserUnavailableError(`Playwright is not available: ${(err as Error).message}`);
  }
  fs.rmSync(opts.shotsDir, { recursive: true, force: true }); // an earlier check of this round may have left more parts
  ensureDir(opts.shotsDir);
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (err) {
    throw new BrowserUnavailableError(
      `Could not launch Playwright Chromium. Run "npx playwright install chromium". ${(err as Error).message}`,
    );
  }
  const errors: string[] = [];
  const shots: string[] = [];
  try {
    for (const route of opts.routes) {
      for (const vp of opts.viewports) {
        const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
        const page = await context.newPage();
        const url = joinUrl(opts.baseUrl, route);
        page.on('pageerror', (err) => {
          errors.push(`${route} [${vp.name}] page error: ${err.message}`);
        });
        page.on('console', (msg) => {
          if (msg.type() === 'error') errors.push(`${route} [${vp.name}] console error: ${msg.text()}`);
        });
        try {
          await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
          // Without an end, for example in an app that asks its server all the time, the pictures are taken anyway.
          if (opts.quiet) await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
          await ready(page, false);
          await scrollThrough(page);
          await ready(page, true);
          await page.waitForTimeout(300);
          if (vp.width <= 500) {
            const overflow = await page.evaluate(() => {
              const doc = document.documentElement;
              const body = document.body;
              const width = Math.max(doc ? doc.scrollWidth : 0, body ? body.scrollWidth : 0);
              return width > window.innerWidth + 1;
            });
            if (overflow) errors.push(`${route} [${vp.name}] horizontal overflow: page is wider than ${vp.width}px`);
          }
          shots.push(...(await takePictures(page, path.join(opts.shotsDir, `${routeSlug(route)}-${vp.name}`), vp.width)));
          if (opts.narrow && vp.width <= 500) {
            await page.setViewportSize(NARROW);
            await page.waitForTimeout(300);
            const width = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0));
            if (width > NARROW.width + 1) errors.push(`${route} [${vp.name}] horizontal overflow: at ${NARROW.width}px the page is ${width}px wide`);
          }
        } catch (err) {
          errors.push(`${route} [${vp.name}] navigation/screenshot failed: ${(err as Error).message}`);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
  return { errors, shots };
};
