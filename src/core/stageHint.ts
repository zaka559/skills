import { movementText } from './directions.js';
import { usesDsDesigner } from './dsDesigner.js';
import type { Job } from './types.js';

/** Photos that the design, and so the finished app, shows only as a placeholder. */
export function missingPhotos(job: Job): string[] {
  const all = Object.entries(job.missingPhotos ?? {});
  if (job.stage === 'design-review') return all.find(([task]) => task === `T${job.taskIndex + 1}`)?.[1] ?? [];
  // The builder uses a picture that the person added after the design was finished.
  return [...new Set(all.flatMap(([, names]) => names))].filter((name) => !job.ownArtwork?.includes(name.split(' (')[0]));
}

/** Where the finished app is until it is delivered. */
export const appFolder = (job: Job): string => (job.config.project.root === '.' ? job.worktree : `${job.worktree}/${job.config.project.root}`);

/** What the person can do now. `dashboard` is its address when it is running. */
export function stageHint(job: Job, dashboard?: string): string[] {
  const live = `"Open live" in the dashboard${dashboard ? `, which is running: ${dashboard}` : ''}`;
  const lines: string[] = [];
  const photos = ['design-review', 'final-review', 'done'].includes(job.stage) ? missingPhotos(job) : [];
  if (photos.length) lines.push(`Photos still missing (a placeholder is shown): ${photos.join(', ')}`);
  switch (job.stage) {
    case 'direction-review':
      lines.push(`Compare the three directions: .ds-factory/jobs/${job.id}/design/directions/`);
      if (usesDsDesigner(job)) lines.push(`See the real pages: ds-designer serve ".ds-factory/jobs/${job.id}/design/directions"  OR  ${live}`);
      lines.push(`Next: ds-factory approve ${job.id} --pick A  (or B, C)  OR  ds-factory request-changes ${job.id} -m "..."`);
      break;
    case 'plan-review':
      lines.push(`Review plan: .ds-factory/jobs/${job.id}/plan.md`);
      for (const m of job.missing ?? []) lines.push(`Needed before the build: ${m.what}. ${m.fix}`);
      lines.push(`Next: ds-factory approve ${job.id}  OR  ds-factory request-changes ${job.id} -m "..."`);
      break;
    case 'design-review':
      lines.push(`Review design for current task ${job.taskIndex + 1}: .ds-factory/jobs/${job.id}/design/`);
      if (usesDsDesigner(job)) lines.push(`See the real pages: ds-designer serve ".ds-factory/jobs/${job.id}/design"  OR  ${live}`);
      if (job.critic) lines.push(...[movementText(job.critic) ?? []].flat());
      lines.push(`Next: ds-factory approve ${job.id}  OR  ds-factory request-changes ${job.id} -m "..."`);
      break;
    case 'final-review':
      if (job.config.project.stack === 'flutter') {
        if (job.phoneStart) lines.push(`Start a phone first: ${job.phoneStart}`);
        lines.push(`See the app on an emulator or a phone. In ${appFolder(job)} run: flutter run`);
      } else lines.push(`Look at the finished app before it is delivered: ${job.config.project.dev ? `.ds-factory/jobs/${job.id}/round-${job.round}/shots/` : job.worktree}`);
      lines.push(`Next: ds-factory approve ${job.id}  (delivers it)  OR  ds-factory request-changes ${job.id} -m "..."  (back to the builder)`);
      break;
    case 'needs-info':
      if (job.source === 'local') lines.push(`Next: ds-factory reply ${job.id} -m "..."`);
      else lines.push(`Waiting for a trusted reply on GitHub issue #${job.issue}.`);
      break;
    case 'needs-human':
      lines.push(`Reason: ${job.reason ?? 'unknown'}`);
      if (job.question) lines.push(`Question: ${job.question}`);
      if (job.error) lines.push(`Detail: ${job.error.split('\n').slice(0, 4).join(' | ')}`);
      if (job.resumeStage) lines.push(`Next: ds-factory retry ${job.id}  (resumes at ${job.resumeStage}, no round spent)`);
      lines.push(`Or: ds-factory feedback ${job.id} -m "..."  |  ds-factory redesign ${job.id} -m "..."  |  ds-factory reject ${job.id} -m "..."`);
      break;
    case 'rejected':
      lines.push(`Rejected: ${job.reason ?? ''}`);
      break;
    case 'done':
      lines.push(`Delivered.${job.prUrl ? ` PR: ${job.prUrl}` : ''}`);
      if (job.keptDesign) lines.push(`The approved design is in ${job.keptDesign}/, and later jobs go on with its look. Commit it to keep it with the project.`);
      break;
    default:
      lines.push(`Run "ds-factory run ${job.id}" to continue.`);
  }
  return lines;
}
