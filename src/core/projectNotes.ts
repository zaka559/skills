import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { gitOut } from './git.js';

/** About 1,000 tokens. Every role pays for this text, so it must cost less than the searching it saves. */
const MAX_CHARS = 4000;

const PAGE = /(^|\/)(app|pages|routes|views|screens)\/.*\.(tsx?|jsx?|vue|svelte|astro)$|(^|\/)([Pp]ages|screens|routes|views)\/.*\.(razor|dart)$/;
const STYLE = /((^|\/)tailwind\.config\.\w+|\.(css|scss|less)|(^|\/)(theme|tokens)\.\w+)$/;
const COMPONENT = /(^|\/)(components?|ui)\/.*\.(tsx|jsx|vue|svelte|astro)$|\.razor$|(^|\/)(components?|ui|widgets)\/.*\.dart$/;
const NOISE = /(^|\/)(\.ds-factory|node_modules|dist|build)\/|\.(test|spec|stories)\.\w+$/;

function limited(title: string, items: string[], max: number): string[] {
  if (items.length === 0) return [];
  return [`${title}:`, ...items.slice(0, max).map((i) => `- ${i}`), ...(items.length > max ? [`- and ${items.length - max} more`] : [])];
}

/** Folders down to three levels, with the number of files below each. */
function folders(files: string[]): string[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const parts = file.split('/').slice(0, -1);
    for (let depth = 1; depth <= Math.min(parts.length, 3); depth++) {
      const dir = parts.slice(0, depth).join('/');
      counts.set(dir, (counts.get(dir) ?? 0) + 1);
    }
  }
  const largest = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 25);
  return largest.sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([dir, n]) => `${dir}/ (${n})`);
}

function packageFacts(dir: string): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const names = (key: string): string => Object.keys(pkg[key] ?? {}).slice(0, 40).join(', ');
    return [
      ...(names('scripts') ? [`Scripts: ${names('scripts')}`] : []),
      ...(names('dependencies') ? [`Dependencies: ${names('dependencies')}`] : []),
      ...(names('devDependencies') ? [`Dev dependencies: ${names('devDependencies')}`] : []),
    ];
  } catch {
    return [];
  }
}

function pubspecFacts(dir: string): string[] {
  try {
    const spec = YAML.parse(fs.readFileSync(path.join(dir, 'pubspec.yaml'), 'utf8')) as Record<string, object | null>;
    const line = (title: string, key: string): string[] => (spec[key] ? [`${title}: ${Object.keys(spec[key]).slice(0, 40).join(', ')}`] : []);
    return [...line('Dependencies', 'dependencies'), ...line('Dev dependencies', 'dev_dependencies')];
  } catch {
    return [];
  }
}

function dotnetFacts(checkout: string, projects: string[]): string[] {
  return projects.slice(0, 5).flatMap((file) => {
    try {
      const names = [...fs.readFileSync(path.join(checkout, file), 'utf8').matchAll(/<PackageReference\s+Include="([^"]+)"/g)].map((m) => m[1]);
      return names.length ? [`Packages of ${file}: ${names.slice(0, 40).join(', ')}`] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Where things are in the project, so that not every role has to search again. Made from git without a model, for each
 * run, so it costs nothing to write and is never out of date.
 */
export function projectNotes(checkout: string, projectRoot = '.'): string {
  let files: string[];
  try {
    files = gitOut(checkout, ['ls-files', '-z']).split('\0').filter((f) => f && !NOISE.test(f) && !/[\u0000-\u001f]/.test(f));
  } catch {
    return '';
  }
  const projects = files.filter((f) => f.endsWith('.csproj'));
  // In other projects, bin/ can hold scripts.
  if (projects.length) files = files.filter((f) => !/(^|\/)(bin|obj)\//.test(f));
  const text = [
    ...packageFacts(path.join(checkout, projectRoot)),
    ...pubspecFacts(path.join(checkout, projectRoot)),
    ...dotnetFacts(checkout, projects),
    ...limited('Pages and routes', files.filter((f) => PAGE.test(f)), 20),
    ...limited('Styles and tokens', files.filter((f) => STYLE.test(f)), 10),
    ...limited('Components', files.filter((f) => COMPONENT.test(f) && !PAGE.test(f)), 30),
    ...limited('Folders (number of files)', folders(files), 25),
  ].join('\n');
  return text.length > MAX_CHARS ? `${text.slice(0, text.lastIndexOf('\n', MAX_CHARS))}\n- (shortened)` : text;
}
