import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { RUNNABLE_STAGES, type Job } from '../core/types.js';
import { ensureDir } from '../core/fs.js';
import { jobDir, listJobs, loadJob, safeJoin } from '../core/jobs.js';
import { isGitRepo, repoRootOf } from '../core/git.js';
import { isJobLocked, isRunActive } from '../core/lock.js';
import { startRun, type StartRun } from '../core/background.js';
import { waitsForChat } from '../core/openRoles.js';
import { DIRECTION_IDS, imageExt, parseDirections, parseJobType, parsePlan } from '../core/contracts.js';
import { artworkOf, lookOf } from '../core/artwork.js';
import { messagesOf } from '../core/messages.js';
import { iconTitle } from '../core/icons.js';
import { criticText, DIRECTIONS, movementText } from '../core/directions.js';
import { pagesOf, serveDesign, usesDsDesigner, type LiveDesign } from '../core/dsDesigner.js';
import { appFolder, missingPhotos } from '../core/stageHint.js';
import { addArtwork, approveJob, feedbackJob, rejectJob, replyJob, requestChanges, retryJob, stopJob } from '../commands/actions.js';
import { noteDashboard } from '../core/dashboardAddress.js';
import { PAGE } from './page.js';

/** The bullets under "## Summary" of a document that an agent wrote. */
function summaryOf(markdown: string): string[] {
  const section = /^\s*##\s+Summary[^\n]*\n([\s\S]*?)(?=^#|^```|(?![\s\S]))/im.exec(markdown.replace(/\r\n/g, '\n'))?.[1] ?? '';
  return section.split('\n').map((l) => l.replace(/^\s*[-*]\s+/, '').trim()).filter(Boolean).slice(0, 6);
}

interface DashboardHandle {
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
};

interface Preview {
  task: string;
  rel: string;
  label: string;
  url: string;
}

/** Part 10 of a long page comes after part 2. */
const byNumber = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true });

function designPreviews(repoRoot: string, id: string): Preview[] {
  const designDir = path.join(jobDir(repoRoot, id), 'design');
  if (!fs.existsSync(designDir)) return [];
  const previews: Preview[] = [];
  for (const taskEntry of fs.readdirSync(designDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))) {
    if (!taskEntry.isDirectory()) continue;
    for (const sub of ['previews', 'round-shots']) {
      const pdir = path.join(designDir, taskEntry.name, sub);
      if (!fs.existsSync(pdir)) continue;
      for (const f of fs.readdirSync(pdir).sort(byNumber)) {
        if (!/\.(png|jpe?g|webp)$/i.test(f)) continue;
        const rel = `design/${taskEntry.name}/${sub}/${f}`;
        previews.push({ task: taskEntry.name, rel, label: `${taskEntry.name} ${f}`, url: `/files/${encodeURIComponent(id)}/${rel.split('/').map(encodeURIComponent).join('/')}` });
      }
    }
  }
  return previews;
}

/** The first screen of the current design task, or of the last task that has one. */
function coverOf(previews: Preview[], taskIndex: number): string | undefined {
  const task = previews.some((p) => p.task === `T${taskIndex + 1}`) ? `T${taskIndex + 1}` : previews.at(-1)?.task;
  return previews.find((p) => p.task === task)?.url;
}

function jobSummary(job: Job, repoRoot: string): Record<string, unknown> {
  let taskTitles: string[] = [];
  try {
    const planFile = path.join(jobDir(repoRoot, job.id), 'plan.md');
    if (fs.existsSync(planFile)) taskTitles = parsePlan(fs.readFileSync(planFile, 'utf8')).map((t) => t.title);
  } catch {
    /* plan not valid yet */
  }
  let cover: string | undefined;
  try {
    cover = coverOf(designPreviews(repoRoot, job.id), job.taskIndex);
  } catch {
    /* one unreadable design folder must not hide the other jobs */
  }
  return {
    id: job.id,
    title: job.title,
    stage: job.stage,
    round: job.round,
    reason: job.reason,
    resumeStage: job.resumeStage,
    source: job.source,
    issue: job.issue,
    taskIndex: job.taskIndex,
    taskCount: taskTitles.length,
    taskTitles,
    approvedCount: Object.keys(job.taskApprovals).length,
    prUrl: job.prUrl,
    updatedAt: job.updatedAt,
    question: job.question,
    type: job.type,
    risk: job.risk,
    surfaces: job.surfaces,
    designKind: job.designKind,
    lastRole: job.metrics.at(-1)?.role,
    checking: job.stage === 'design' && job.critic?.next === 'critic',
    maxRounds: job.config.max_rounds,
    seconds: Math.round(job.metrics.reduce((sum, m) => sum + m.seconds, 0)),
    tokens: job.metrics.reduce((sum, m) => sum + (m.tokens ?? 0), 0),
    costUsd: job.metrics.reduce((sum, m) => sum + (m.costUsd ?? 0), 0),
    error: job.error?.split('\n')[0],
    cover,
  };
}

function jobDetail(job: Job, repoRoot: string): Record<string, unknown> {
  const dir = jobDir(repoRoot, job.id);
  let tasks: unknown[] = [];
  let summary: string[] = [];
  try {
    const planFile = path.join(dir, 'plan.md');
    if (fs.existsSync(planFile)) {
      const plan = fs.readFileSync(planFile, 'utf8');
      summary = summaryOf(plan);
      tasks = parsePlan(plan);
    }
  } catch {
    tasks = [];
  }
  const previews = designPreviews(repoRoot, job.id);
  // Gate screenshots for each round.
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^round-\d+$/.test(entry.name)) continue;
    const shotsDir = path.join(dir, entry.name, 'shots');
    if (!fs.existsSync(shotsDir)) continue;
    for (const f of fs.readdirSync(shotsDir).sort(byNumber)) {
      if (!/\.(png|jpe?g|webp)$/i.test(f)) continue;
      const rel = `${entry.name}/shots/${f}`;
      previews.push({ task: entry.name, rel, label: `${entry.name} ${f}`, url: `/files/${encodeURIComponent(job.id)}/${rel.split('/').map(encodeURIComponent).join('/')}` });
    }
  }
  const candidates = ['intake.md', 'plan.md', 'spec.md', 'build.md', 'decision.md'];
  for (let i = 1; i <= tasks.length; i++) for (let n = 1; n <= 5; n++) candidates.push(`design/T${i}/critique-${n}.md`);
  let directions: unknown[] = [];
  const directionNotes = path.join(dir, 'design', DIRECTIONS, 'notes.md');
  if (job.stage === 'direction-review' && fs.existsSync(directionNotes)) {
    try {
      directions = parseDirections(fs.readFileSync(directionNotes, 'utf8'));
    } catch {
      /* the pictures are still shown */
    }
  }
  const look = lookOf(dir);
  const artwork = artworkOf(repoRoot, dir).map(({ path: file, ...item }) => ({
    ...item,
    ...(file ? { url: `/api/jobs/${encodeURIComponent(job.id)}/artwork/${item.name}?v=${Math.round(fs.statSync(file).mtimeMs)}`, by: job.ownArtwork?.includes(item.name) ? 'you' : file.startsWith(dir) ? 'agent' : 'reference' } : {}),
  }));
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !/^round-\d+$/.test(entry.name)) continue;
    for (const f of ['gate.md', 'review-code.md', 'review-design.md']) {
      candidates.push(`${entry.name}/${f}`);
    }
  }
  const files = candidates.filter((rel) => fs.existsSync(path.join(dir, rel)));
  return {
    job,
    tasks,
    summary,
    messages: messagesOf(dir),
    previews,
    files,
    directions,
    artwork,
    look: { ...look, ...(look.icons ? { icons: iconTitle(look.icons) } : {}) },
    critic: job.stage === 'design-review' && job.critic ? criticText(job.critic) : undefined,
    movement: job.stage === 'design-review' && job.critic ? movementText(job.critic) : undefined,
    html: usesDsDesigner(job),
    ...(job.config.project.stack === 'flutter' ? { app: appFolder(job) } : {}),
    missingPhotos: ['design-review', 'final-review', 'done'].includes(job.stage) ? missingPhotos(job) : [],
  };
}

/** A little more than the largest picture, so that the message about the size comes from there. */
const MAX_PICTURE_BODY = 20_000_000;

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > max) throw new Error('Request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, 1_000_000)).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('Request body must be a JSON object');
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

export async function startDashboard(cwd: string, port = 4317, opts: { token?: string; host?: string; startRun?: StartRun } = {}): Promise<DashboardHandle> {
  if (!isGitRepo(cwd)) throw new Error('Not inside a git repository.');
  const repoRoot = repoRootOf(cwd);
  const token = opts.token ?? randomBytes(24).toString('hex');
  const host = opts.host ?? '127.0.0.1';
  let boundPort = port;

  let started: string | undefined; // the job whose run this dashboard started, until that run ends
  const runProblems = new Map<string, string>();
  const runningJob = (): string | undefined =>
    started ?? (isRunActive(repoRoot) ? listJobs(repoRoot).find((j) => RUNNABLE_STAGES.includes(j.stage) && isJobLocked(jobDir(repoRoot, j.id)))?.id : undefined);
  const refuseSecondRun = (): void => {
    if (started || isRunActive(repoRoot)) throw new Error(`Cannot start a run: ${runningJob() ?? 'another job'} is running. Only one job runs at a time.`);
  };
  const runJob = (id: string): void => {
    const job = loadJob(repoRoot, id);
    if (!RUNNABLE_STAGES.includes(job.stage)) throw new Error(`Cannot run job ${id}: it is at "${job.stage}".`);
    refuseSecondRun();
    const logDir = path.join(jobDir(repoRoot, id), 'logs');
    ensureDir(logDir);
    started = id;
    runProblems.delete(id);
    (opts.startRun ?? startRun)(repoRoot, id, path.join(logDir, `run-${Date.now()}.log`), (problem) => {
      started = undefined;
      if (problem) runProblems.set(id, problem);
    });
  };

  /** One live view for each folder, started when somebody opens it and ended together with the dashboard. */
  const live = new Map<string, Promise<LiveDesign>>();
  const openLive = async (id: string, pick: unknown): Promise<string> => {
    const job = loadJob(repoRoot, id);
    if (!usesDsDesigner(job) || !['direction-review', 'design-review', 'final-review'].includes(job.stage)) throw new Error(`Cannot open a live design: job ${id} has no design to judge now.`);
    const dir = jobDir(repoRoot, job.id);
    const directions = job.stage === 'direction-review';
    const folder = directions ? `design/${DIRECTIONS}` : 'design';
    const key = path.join(dir, folder);
    let view = live.get(key);
    if (!view) {
      view = serveDesign(dir, folder);
      live.set(key, view);
      const forget = (): boolean => live.get(key) === view && live.delete(key);
      view.then((v) => v.ended.then(forget), forget);
    }
    const task = directions ? undefined : parsePlan(fs.readFileSync(path.join(dir, 'plan.md'), 'utf8'), true)[job.taskIndex];
    const page = task ? pagesOf(task)[0] : `${DIRECTION_IDS.find((d) => d === pick) ?? 'A'}.html`;
    return `${new URL('/', (await view).address).href}?page=${encodeURIComponent(page)}`;
  };

  const checkToken = (req: http.IncomingMessage): boolean => {
    const raw = req.headers['x-ds-factory-token'];
    const provided = Array.isArray(raw) ? raw[0] : raw;
    if (!provided) return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const allowedHosts = (): string[] => [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
  /** Refuses DNS rebinding: a foreign page whose hostname resolves to 127.0.0.1 still sends its own Host. */
  const checkHost = (req: http.IncomingMessage): boolean => allowedHosts().includes((req.headers.host ?? '').toLowerCase());
  const checkSameOrigin = (req: http.IncomingMessage): boolean => {
    const origin = req.headers.origin?.toLowerCase();
    return !origin || allowedHosts().some((h) => origin === `http://${h}`);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (!checkHost(req)) {
          sendJson(res, 403, { error: 'Unknown host refused' });
          return;
        }
        const method = req.method ?? 'GET';
        const parsedUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${boundPort}`}`);
        const pathname = parsedUrl.pathname;

        if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(PAGE);
          return;
        }

        if (method === 'GET' && pathname === '/api/jobs') {
          const current = runningJob();
          const jobs = listJobs(repoRoot).map((j) => ({
            ...jobSummary(j, repoRoot),
            runProblem: runProblems.get(j.id),
            ...(j.id === current ? { chat: waitsForChat(path.join(jobDir(repoRoot, j.id), 'logs'), j.id) } : {}),
          }));
          sendJson(res, 200, { project: path.basename(repoRoot), running: started !== undefined || isRunActive(repoRoot), runningJob: current, jobs });
          return;
        }

        const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
        if (method === 'GET' && jobMatch) {
          const id = decodeURIComponent(jobMatch[1]);
          let job: Job;
          try {
            job = loadJob(repoRoot, id);
          } catch {
            sendJson(res, 404, { error: 'Unknown job' });
            return;
          }
          sendJson(res, 200, jobDetail(job, repoRoot));
          return;
        }

        const artworkMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/artwork\/([a-z0-9-]+)$/);
        if (artworkMatch && (method === 'GET' || method === 'POST')) {
          const id = decodeURIComponent(artworkMatch[1]);
          if (method === 'POST') {
            if (!checkSameOrigin(req) || !checkToken(req)) return sendJson(res, 403, { error: 'Missing or invalid session token' });
            try {
              const result = await addArtwork(repoRoot, id, artworkMatch[2], await readBody(req, MAX_PICTURE_BODY));
              return sendJson(res, 200, { ok: true, message: result.message });
            } catch (err) {
              return sendJson(res, 400, { error: (err as Error).message });
            }
          }
          let file: string | undefined;
          try {
            file = artworkOf(repoRoot, jobDir(repoRoot, loadJob(repoRoot, id).id)).find((a) => a.name === artworkMatch[2])?.path;
          } catch {
            /* unknown job: the same answer as a missing picture */
          }
          const ext = file && imageExt(file);
          if (!file || !ext) return sendJson(res, 404, { error: 'No such picture' });
          res.writeHead(200, { 'content-type': CONTENT_TYPES[ext], 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          return void fs.createReadStream(file).pipe(res);
        }

        const actionMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/(approve|request-changes|feedback|reply|reject|stop|run|retry|live)$/);
        if (method === 'POST' && actionMatch) {
          if (!checkSameOrigin(req)) {
            sendJson(res, 403, { error: 'Cross-origin request refused' });
            return;
          }
          if (!checkToken(req)) {
            sendJson(res, 403, { error: 'Missing or invalid session token' });
            return;
          }
          const id = decodeURIComponent(actionMatch[1]);
          const action = actionMatch[2];
          let body: Record<string, unknown>;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, 400, { error: (err as Error).message });
            return;
          }
          try {
            if (action === 'live') return sendJson(res, 200, { ok: true, url: await openLive(id, body.pick) });
            let result;
            // Checked before the decision is saved, so that "approve and run" or "send and run" is done completely or not at all.
            const run = action === 'run' || action === 'retry' || body.run === true;
            if (run) refuseSecondRun();
            if (action === 'approve') {
              const note = typeof body.note === 'string' ? body.note : undefined;
              const pick = typeof body.pick === 'string' ? body.pick : undefined;
              result = await approveJob(repoRoot, id, { ...(note ? { note } : {}), ...(pick ? { pick } : {}), approver: 'dashboard', via: 'dashboard' });
            } else if (action === 'request-changes') {
              const type = body.type === undefined ? undefined : parseJobType(body.type);
              result = await requestChanges(repoRoot, id, typeof body.message === 'string' ? body.message : '', type, 'dashboard');
            } else if (action === 'feedback' || action === 'reply' || action === 'reject') {
              const send = { feedback: feedbackJob, reply: replyJob, reject: rejectJob }[action];
              result = await send(repoRoot, id, typeof body.message === 'string' ? body.message : '', 'dashboard');
            } else if (action === 'stop') {
              result = await stopJob(repoRoot, id, 'dashboard');
            } else if (action === 'retry') {
              result = await retryJob(repoRoot, id, 'dashboard');
            } else {
              result = { job: loadJob(repoRoot, id), message: '' };
            }
            if (run) runJob(result.job.id);
            sendJson(res, 200, { ok: true, message: run ? 'The agents are working on it.' : result.message, job: jobSummary(result.job, repoRoot) });
          } catch (err) {
            const msg = (err as Error).message;
            const status = /Unknown job|Cannot |is required|is busy/.test(msg) ? 409 : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        const fileMatch = pathname.match(/^\/files\/([^/]+)\/(.+)$/);
        if (method === 'GET' && fileMatch) {
          const jobId = decodeURIComponent(fileMatch[1]);
          const relRaw = fileMatch[2]
            .split('/')
            .map((s) => decodeURIComponent(s))
            .join('/');
          let job: Job;
          try {
            job = loadJob(repoRoot, jobId);
          } catch {
            sendJson(res, 404, { error: 'Unknown job' });
            return;
          }
          const dir = jobDir(repoRoot, job.id);
          let abs: string;
          try {
            abs = safeJoin(dir, relRaw);
          } catch {
            sendJson(res, 400, { error: 'Invalid path' });
            return;
          }
          try {
            const realDir = fs.realpathSync(dir);
            const realFile = fs.realpathSync(abs);
            if (!realFile.startsWith(realDir + path.sep)) {
              sendJson(res, 403, { error: 'Path escapes job folder' });
              return;
            }
            if (!fs.statSync(realFile).isFile()) {
              sendJson(res, 404, { error: 'Not a file' });
              return;
            }
            const type = CONTENT_TYPES[path.extname(realFile).toLowerCase()];
            if (!type) {
              sendJson(res, 415, { error: 'File type is not served' });
              return;
            }
            res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
            fs.createReadStream(realFile).pipe(res);
          } catch {
            sendJson(res, 404, { error: 'File not found' });
          }
          return;
        }

        sendJson(res, 404, { error: 'Not found' });
      } catch (err) {
        try {
          sendJson(res, 500, { error: (err as Error).message });
        } catch {
          /* response already sent */
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const addr = server.address() as AddressInfo | null;
      boundPort = addr && typeof addr === 'object' ? addr.port : port;
      resolve();
    });
  });
  const forget = noteDashboard(repoRoot, boundPort);

  return {
    url: `http://127.0.0.1:${boundPort}/?token=${token}`,
    port: boundPort,
    token,
    close: async () => {
      forget();
      await Promise.allSettled([...live.values()].map(async (view) => (await view).close()));
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
