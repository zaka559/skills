import fs from 'node:fs';
import path from 'node:path';
import type { ProjectSection, ProjectType, StackId } from './types.js';

/** What ds-factory knows about one technology. Setup, readiness, instructions and skills all read this list. */
export interface Stack {
  id: StackId;
  label: string;
  hint: string;
  setup: string[];
  checks: string[];
  /** Left out = the app is not opened in a browser. */
  dev?: string;
  /** Makes a new app in the folder starter-tmp. */
  starter: string;
  rules: string[];
  /** Skills for the builder and the code reviewer. */
  skills: string[];
  /** The browser has to load the program first, and shows "10%" until then. */
  quiet?: boolean;
}

/** Without the development mode, the styles of a Blazor Web App are missing. */
const BLAZOR_RUN = '--no-launch-profile -e ASPNETCORE_ENVIRONMENT=Development --urls http://127.0.0.1:{port}';
const BLAZOR_RULES = [
  'One component for each part, with CSS isolation.',
  'A new project is named Site, never App, because that does not compile. bin/ and obj/ are in .gitignore.',
];
const BLAZOR_SKILLS = ['author-component', 'coordinate-components', 'collect-user-input'];
const NPM = { setup: ['npm install'], checks: ['npm run lint', 'npm run build'], dev: 'npm run dev -- --port {port}' };
const DOTNET = { setup: ['dotnet restore'], checks: ['dotnet build --no-restore'], quiet: true };

export const STACKS: Stack[] = [
  {
    id: 'react-vite',
    label: 'React with Vite',
    hint: 'runs in the browser; fast to build',
    ...NPM,
    starter: 'npx -y create-vite@latest starter-tmp --template react-ts --no-interactive',
    rules: ['Each page has its own address, with the router that the project has, or React Router.'],
    skills: ['vercel-react-best-practices'],
  },
  {
    id: 'nextjs',
    label: 'Next.js',
    hint: 'pages come ready from the server; good for search engines',
    ...NPM,
    // Without --skip-install the installation runs inside npx, and some npm settings refuse that.
    starter: 'npx -y create-next-app@latest starter-tmp --yes --ts --eslint --app --use-npm --no-tailwind --disable-git --skip-install',
    rules: ['Read the guide for your task in node_modules/next/dist/docs before you write code. Use the App Router. Use server components, unless a part reacts to the person.'],
    skills: ['vercel-react-best-practices'],
  },
  {
    id: 'blazor-web-app',
    label: 'Blazor Web App',
    hint: 'a .NET server sends the first page; interactive parts run in the browser',
    ...DOTNET,
    dev: `dotnet run --project Site/Site.csproj ${BLAZOR_RUN}`,
    starter: 'dotnet new blazor -n Site -o starter-tmp -int WebAssembly',
    rules: [...BLAZOR_RULES, 'Interactive components belong in the .Client project, and each says its render mode.'],
    skills: [...BLAZOR_SKILLS, 'support-prerendering'],
  },
  {
    id: 'blazor-wasm',
    label: 'Blazor WebAssembly Standalone',
    hint: 'runs only in the browser; needs no .NET server',
    ...DOTNET,
    dev: `dotnet run ${BLAZOR_RUN}`,
    starter: 'dotnet new blazorwasm -n Site -o starter-tmp',
    rules: BLAZOR_RULES,
    skills: BLAZOR_SKILLS,
  },
  {
    id: 'flutter',
    label: 'Flutter',
    hint: 'one app for Android and iOS',
    setup: ['flutter pub get'],
    checks: ['flutter analyze --no-fatal-infos', 'flutter test', 'flutter build apk --debug'],
    starter: 'flutter create --platforms android,ios --project-name app starter-tmp',
    rules: [
      'Put the tokens into ThemeData, with theme extensions for what it does not have. Use SafeArea. Draw icons with flutter_svg. Name the routes as in app_routes.',
      'Keep the imports of the starter: in new versions, Material is the package material_ui.',
      'Keep at least one widget test that opens the first screen.',
      'When the tools of the Dart MCP server and a device are there, start the app, look for errors and overflow, and stop it again. Start no emulator, and never wait for a device.',
    ],
    skills: ['flutter-build-responsive-layout', 'flutter-setup-declarative-routing', 'flutter-fix-layout-issues', 'flutter-add-widget-test'],
  },
];

export const TYPES: Record<ProjectType, { label: string; hint: string }> = {
  website: { label: 'Website', hint: 'pages that people read and find, such as a landing page or a shop window' },
  'web-app': { label: 'Web app', hint: 'a tool that people work in, in the browser' },
  'mobile-app': { label: 'Mobile app', hint: 'for phones, built with Flutter' },
};
export const TYPE_IDS = Object.keys(TYPES) as ProjectType[];

/** The suggested one first. */
const FITS: Record<ProjectType, StackId[]> = {
  website: ['nextjs', 'react-vite', 'blazor-web-app', 'blazor-wasm'],
  'web-app': ['react-vite', 'nextjs', 'blazor-web-app', 'blazor-wasm'],
  'mobile-app': ['flutter'],
};

/** `vite-react-ts` is the name from older versions. */
export const stackOf = (id: string | undefined): Stack | undefined => STACKS.find((s) => s.id === (id === 'vite-react-ts' ? 'react-vite' : id));
export const stacksFor = (type: ProjectType): Stack[] => FITS[type].map((id) => stackOf(id)!);
export const typesOf = (id: StackId): ProjectType[] => TYPE_IDS.filter((type) => FITS[type].includes(id));
/** "a, b or c" */
export const orList = (items: string[]): string => (items.length < 2 ? items.join() : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`);
const ALL = STACKS.map((s) => s.id).join(', ');

/** What is wrong with a technology for a type. `names` are the words for the two in the message. */
export function pairProblem(type: ProjectType, id: StackId, names: { type: string; stack: string }): string | undefined {
  return FITS[type].includes(id) ? undefined : `${names.stack}${id} is only for ${names.type} ${orList(typesOf(id))}`;
}

/** Type and technology of a new project. What is not given gets the suggestion. */
export function chooseNew(type?: ProjectType, stack?: string): { type: ProjectType; stack: StackId } {
  const found = stackOf(stack);
  if (stack !== undefined && !found) throw new Error(`Unsupported --stack "${stack}". Use one of: ${ALL}.`);
  if (!found) return { type: type ?? 'web-app', stack: stacksFor(type ?? 'web-app')[0].id };
  const fitting = type ?? (typesOf(found.id).includes('web-app') ? 'web-app' : typesOf(found.id)[0]);
  const problem = pairProblem(fitting, found.id, { type: '--type', stack: '' });
  if (problem) throw new Error(problem);
  return { type: fitting, stack: found.id };
}

/** Reads the two values of the config. Flutter needs no type, because only one fits. */
export function readKind(type: unknown, stack: unknown): Pick<ProjectSection, 'type' | 'stack'> {
  if (type !== undefined && !TYPE_IDS.includes(type as ProjectType)) throw new Error(`project.type must be ${orList(TYPE_IDS)}`);
  const found = typeof stack === 'string' ? stackOf(stack) : undefined;
  if (stack !== undefined && !found) throw new Error(`project.stack must be one of ${ALL}`);
  const only = found && typesOf(found.id).length === 1 ? typesOf(found.id)[0] : undefined;
  const kind = (type as ProjectType | undefined) ?? only;
  const problem = kind && found && pairProblem(kind, found.id, { type: 'project.type', stack: 'project.stack ' });
  if (problem) throw new Error(problem);
  return { ...(kind ? { type: kind } : {}), ...(found ? { stack: found.id } : {}) };
}

const LOCAL_URL = 'http://localhost:{port}';

export function projectFor(id: StackId, type: ProjectType): ProjectSection {
  const { setup, checks, dev } = stackOf(id)!;
  return { root: '.', type, stack: id, setup: [...setup], checks: [...checks], dev: dev ? { command: dev, url: LOCAL_URL } : false };
}

/** A recognized technology. Without commands, those of package.json count. */
export interface FoundStack {
  type: ProjectType;
  stack: StackId;
  setup?: string[];
  checks?: string[];
  dev?: ProjectSection['dev'];
}

const SKIP = new Set(['node_modules', 'bin', 'obj', 'build', '.ds-factory', '.git']);
const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/** Files with this ending, relative with /, down to three folders. */
function filesBelow(root: string, ending: string, rel = '', depth = 0): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const at = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return depth < 3 && !SKIP.has(e.name) ? filesBelow(root, ending, at, depth + 1) : [];
    return e.name.endsWith(ending) ? [at] : [];
  });
}

function findBlazor(root: string): FoundStack | undefined {
  const projects = filesBelow(root, '.csproj').map((file) => {
    const text = read(path.join(root, file));
    return { file, text, sdk: /<Project\s+Sdk="([^"]+)"/.exec(text)?.[1] };
  });
  const servers = projects.filter((p) => p.sdk === 'Microsoft.NET.Sdk.Web');
  // The .Client project of a Web App looks like Standalone, so the Web App is looked for first.
  const web = servers.find((p) => {
    const dir = path.join(root, path.dirname(p.file));
    return filesBelow(dir, '.cs').some((file) => read(path.join(dir, file)).includes('AddRazorComponents'));
  });
  // One that a server hosts cannot be started alone, so it is none of the list.
  const found = web ?? projects.find((p) => p.sdk === 'Microsoft.NET.Sdk.BlazorWebAssembly' && !servers.some((s) => s.text.includes(path.basename(p.file))));
  if (!found) return undefined;
  const quoted = (file: string): string => (/\s/.test(file) ? `"${file}"` : file);
  const here = projects.filter((p) => !p.file.includes('/')).map((p) => p.file);
  const solutions = fs.readdirSync(root).filter((name) => /\.slnx?$/.test(name));
  // dotnet finds a single solution or project itself, and refuses to choose between two.
  const alone = solutions.length ? solutions.length + here.length === 1 : here.length === 1 && here[0] === found.file;
  const target = alone ? '' : ` ${quoted(solutions[0] ?? found.file)}`;
  const run = here.length === 1 && here[0] === found.file ? '' : `--project ${quoted(found.file)} `;
  return {
    type: 'web-app',
    stack: web ? 'blazor-web-app' : 'blazor-wasm',
    setup: [`dotnet restore${target}`],
    checks: [`dotnet build --no-restore${target}`],
    dev: { command: `dotnet run ${run}${BLAZOR_RUN}`, url: LOCAL_URL },
  };
}

/** The technology of an existing project, or undefined when it is none of the list. */
export function detectStack(root: string): FoundStack | undefined {
  let deps: Record<string, string> = {};
  try {
    const pkg = JSON.parse(read(path.join(root, 'package.json')) || '{}');
    deps = { ...pkg.dependencies, ...pkg.devDependencies };
  } catch {
    /* detectProject says that it cannot be read */
  }
  const has = (name: string): boolean => Object.hasOwn(deps, name);
  if (!['electron', 'expo', 'react-native', 'astro'].some(has)) {
    if (has('next')) return { type: 'web-app', stack: 'nextjs' };
    if (has('vite') && has('react')) return { type: 'web-app', stack: 'react-vite' };
  }
  if (/^\s+flutter:\s*$/m.test(read(path.join(root, 'pubspec.yaml')))) {
    const needs: Record<string, string> = { 'flutter test': 'test', 'flutter build apk --debug': 'android' };
    const { setup, checks } = stackOf('flutter')!;
    return { type: 'mobile-app', stack: 'flutter', setup, checks: checks.filter((c) => !needs[c] || fs.existsSync(path.join(root, needs[c]))), dev: false };
  }
  // Another web project can have a Blazor sample.
  return ['vue', 'svelte', 'astro', '@angular/core', 'react', 'electron'].some(has) ? undefined : findBlazor(root);
}
