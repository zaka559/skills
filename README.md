# ds-factory

Small local runtime for UI/UX design + front-end delivery. Agents do the work; the runtime enforces state, approvals, hashes, gate, and delivery.

- Human checkpoints are mandatory: approve the plan, each design task, and at the end the finished app before it is delivered. Jobs without design work have only the plan approval.
- The design is real HTML pages, made with [ds-designer](https://github.com/zaka559/ds-designer). You open them live, and ds-factory checks them. Penpot, Pencil and other MCP design tools work too: then the design stays there, and ds-factory stores previews, notes and the link.
- Per-project install (no global link). File-based state, git worktrees, one active run.
- Clean project layout: `docs/` for human inputs, `.ds-factory/` for runtime state.
- Local-first; GitHub delivery is optional.

## Requirements

- Node.js 24+
- git (no GitHub account or git identity needed for local delivery)
- A harness CLI (`opencode` or `claude`)
- ds-designer 0.6.1 or newer (installed below), or a configured MCP design tool
- What your technology needs: see [Project types](#project-types)
- Playwright Chromium (installed below)
- Only for GitHub delivery: your own git `user.name` / `user.email`, an `origin` remote and `gh auth login`

## Install in a project

Run this in your project folder. It installs the ready-built package from this public repository, so you need no clone, build step or GitHub account.

```sh
npm install --save-dev https://github.com/zaka559/ds-factory/raw/main/release/ds-factory-0.9.1.tgz
npx playwright install chromium
npm install -g https://github.com/zaka559/ds-designer/raw/main/release/ds-designer-0.6.1.tgz
npx ds-factory --version
```

Then run the guided setup shown below.

- The package is not on the npm registry, so `npm install ds-factory` does not work.
- To update, run the same command with the newer file name from [`release/`](https://github.com/zaka559/ds-factory/tree/main/release).
- The address of 0.2.0 has changed. If `npm install` or `npm ci` fails in a project that uses it, run the install command above.

## Setup

```sh
npx ds-factory init          # existing project
npx ds-factory init --new    # new project: website, web app or mobile app
```

Init looks at your computer and your project first, then asks six questions. Each one has a recommended answer:

1. **Harness**: OpenCode or Claude Code, whichever is installed.
2. **Who runs the agents**: you, in your own chat (default), or ds-factory.
3. **Models**: only asked when ds-factory runs the agents. Free, Low cost, Premium, or pick each one. Prices and image support come from the model catalogue ([models.dev](https://models.dev)).
4. **Design tool**: ds-designer (default), Penpot, Pencil or another MCP design tool. Init shows whether ds-designer is installed and which MCP tools are connected.
5. **Project**: for a new project, what you build and with which technology. For an existing one, init recognizes the technology and asks for the type, the commands and a few facts for `docs/rules.md`.
6. **Delivery**: local or GitHub, and the base branch.

Nothing is written until you choose "Write files". Init then runs `doctor` and lists what is left to fix. It never overwrites existing files.

**One chat of yours leads the job by default** (`--mode session`). It starts a helper with an empty memory for each role, and the model selected in that chat does the work. The model ids in the config are not used. With "ds-factory runs them" (`--mode cli`), agents run unattended: they work without asking for each permission, act as your user account, and may use paid models.

### Project types

| Type | For | Technologies (the first one is the recommendation) |
|---|---|---|
| Website (`website`) | pages that people read and find | `nextjs`, `react-vite`, `blazor-web-app`, `blazor-wasm` |
| Web app (`web-app`) | a tool that people work in, in the browser | `react-vite`, `nextjs`, `blazor-web-app`, `blazor-wasm` |
| Mobile app (`mobile-app`) | phones, Android and iOS | `flutter` |

```sh
npx ds-factory init --new                                    # asks for both
npx ds-factory init --new --yes --type website --stack nextjs
npx ds-factory init --type web-app                           # existing project: the technology is recognized
```

The design is the same for all: HTML pages that you look at in the browser. A mobile app gets only phone screens. After you approved the design, the builder builds it in the chosen technology.

ds-factory checks what the technology needs. It names what is missing in `init`, in `doctor` and together with the plan, and it does not start the build without it. Install it and press "Try again" (or `retry`). Your approvals stay. ds-factory installs nothing itself.

| Technology | Needed |
|---|---|
| `react-vite`, `nextjs` | npm (or the package manager of the project), Playwright Chromium |
| `blazor-web-app`, `blazor-wasm` | .NET SDK, Playwright Chromium |
| `flutter` | Flutter, and the Android SDK with accepted licenses |

**Mobile app:** the checks are `flutter analyze`, `flutter test` and `flutter build apk --debug`. The first build on a computer takes several minutes. ds-factory takes no pictures of the finished app, so no agent has seen it: at the final look, it gives you the commands to open the app on an emulator or a phone. iPhone builds need a Mac.

If you connect the official Dart MCP server, the builder can also start the app on a device and look for errors. It is optional:

```sh
opencode mcp add dart --global -- dart mcp-server
claude mcp add --scope user dart -- dart mcp-server
```

Other technologies in an existing project work too, with the commands that you enter. They get no instructions of their own.

### New project with base branch `dev`

```sh
mkdir my-app && cd my-app
npm init -y
npm install --save-dev https://github.com/zaka559/ds-factory/raw/main/release/ds-factory-0.9.1.tgz
npx playwright install chromium
npx ds-factory init --new --base dev
```

This creates `main`, makes the initial commit, then creates and checks out `dev`. In a repository that already has commits, the base branch must exist locally.

Delivery is `local` by default: finished work is merged into your base branch on this machine. If git has no `user.name` / `user.email`, init sets a placeholder commit author ("ds-factory") for this project only. GitHub delivery works through pull requests and needs your own git author.

### Without questions

`init --yes` accepts the recommendations. Without a terminal (CI, or an agent that runs the command) and without `--yes`, init writes nothing: it lists the open questions with their flags and exits with code 1. A flag for every question also works. `--yes` picks free models first, then low-cost ones, and never a premium one. Each flag answers one question:

| Flag | Values |
|---|---|
| `--harness` | `opencode`, `claude-code` |
| `--mode` | `session` (default: your chat), `cli` (ds-factory runs the agents) |
| `--model-fast`, `--model-smart`, `--model-vision` | model ids, used only with `--mode cli` |
| `--type` | `website`, `web-app`, `mobile-app` |
| `--stack` | only with `--new`: `react-vite`, `nextjs`, `blazor-web-app`, `blazor-wasm`, `flutter` |
| `--design-tool` | `ds-designer` (default), `penpot`, `pencil`, or another name |
| `--delivery` | `local`, `github`, `auto` |
| `--base` | branch name or `auto` |

## Change the settings

```sh
npx ds-factory init --reconfigure
npx ds-factory init --reconfigure --yes --mode cli --model-smart opencode/some-model
```

You see the changed lines before they are written (with `--yes`, they are printed after). Comments and your own keys are kept. Only comments inside a list that you change are lost. Existing jobs keep the config they were created with.

You can also edit `.ds-factory/config.yaml` yourself. Agents cannot change it.

```yaml
base_branch: "dev" # auto | dev | main | ...
default_harness: opencode
harnesses:
  opencode:
    command: opencode
    mode: session # session | cli; configs without this line use session
    models: # only used with mode: cli
      fast: "opencode/deepseek-v4.1-flash-free"
      smart: "opencode/deepseek-v4.1-flash-free"
      vision: "opencode/nemotron-3.5-super-vl-free" # must accept images
roles:
  intake: { model: fast }
  planner: { model: smart }
  designer: { model: vision }
  spec-writer: { model: smart }
  builder: { model: smart }
  reviewer-code: { model: smart }
  reviewer-design: { model: vision }
  approver: { model: smart }
delivery: local # local | github | auto (github when it is ready, else local)
project:
  type: web-app # website | web-app | mobile-app; optional
  stack: react-vite # see "Project types"; optional
```

For Claude Code with `mode: cli`, init also writes `extra_args: [ "--permission-mode", "auto" ]`. Without a permission mode, `claude -p` cannot edit files.

Add mood-board files to `docs/references/` (user-managed, read-only for agents), then check the setup at any time with `npx ds-factory doctor`.

Keep the pictures of one job in a folder of their own, together with the brief. You need no job for that, and any name works:

```text
docs/references/
  brand/logo.png           shared: every job reads it
  landing-page/
    brief.md
    hero-idea.jpg          only for jobs of this brief
```

```sh
npx ds-factory brief docs/references/landing-page/brief.md
```

A folder with a `brief.md` is read only by the jobs of that brief. All other files and folders are shared. The brief in such a folder must have the name `brief.md`. Add or change files only while no agent is working, because a change during a run stops the job.

### References from Motif

If you keep your design references in Motif, name one board in the brief, on a line of its own:

```text
Motif board: my landing page
```

- `npx ds-factory brief` then reads the board once and saves its sections, notes, colors and pictures with the job, in `.ds-factory/jobs/<job>/motif/`. Git ignores that folder. If you change the board later, only the next job sees it.
- The planner, the designer and the critic get them. What you wrote on the board counts more than what a website shows. The plan says for each reference what it takes from it, asks you when references clash, and names sections that the board does not have.
- Without that line, Motif is not used at all. The line works only in a brief, not in a GitHub issue.
- It needs `MOTIF_URL` (the address of Motif) and `MOTIF_AGENT_KEY` (in Motif under Settings, Agent access) as environment variables. ds-factory only reads, and never saves the key.
- One job uses one board with at most 30 references. What is in "Unsorted" is not used. When the name is wrong or Motif cannot be reached, you get the reason and no job is created.

## Chat mode

With `mode: session` (the default), one chat leads the whole job. Open a chat of OpenCode or Claude Code in your project, also in a desktop app, and paste one line:

```text
Run "npx ds-factory next" and do what it prints.
```

1. The chat asks ds-factory which role is next and starts a helper (a subagent) with an empty memory for it. The helper does the work, saves the file and reports in a few lines. Then the chat goes on with the next role by itself.
2. It stops when you are needed: to approve the plan, pick a direction, approve a design or answer a question. Answer in the chat or in the dashboard. After **Approve and run** or **Send and run** in the dashboard, the chat goes on by itself.
   - Claude Code: the chat waits with a command in the background, which uses no tokens. Keep the chat open.
   - OpenCode: ds-factory sends one message to the chat. This works for a chat on the OpenCode background server, the one that `opencode api` talks to.
   - **Approve only** and **Send only** save your answer and start nothing. The chat tells you so and waits until you start the agents in the dashboard or write "go on". A picture that you add is saved for the next design step, and the chat does not need to know.
   - If a chat does not go on, the dashboard says so. Then write "go on" in it.
   - The chat hears what you decided in the dashboard or in a terminal, with your note. When a role works a second time, the chat also hears what the check, the critic or a reviewer found.
3. When the chat is full, it gives the job to a new chat (see below). Nothing is lost: `docs/handoff-current.md` says where the job stands, and what you decided and said.

You can also start with `npx ds-factory run` in a terminal or with **Run** in the dashboard. Then ds-factory opens the chat window for you, or shows the line to paste.

**The model selected in the chat does the work.** Helpers use the model of the chat. The models in the config count only for `mode: cli`, and in chat mode you can leave them out. This is the same for OpenCode and Claude Code. To give a role another model, change the model of the chat before that role starts, for example when you approve the plan.

The designer and the design reviewer need a model that can see images.

The mode decides this, not where you type the command. With `mode: cli`, a run that you start from inside a chat still uses the models of the config. `run` prints the model of each role. To switch, use `npx ds-factory init --reconfigure --yes --mode session`. Existing jobs keep the mode they were created with.

Helpers keep the chat small, and no helper reviews its own work. The two reviews of a design job run at the same time.

- **A chat is full at 40% of the memory of its model, and at 200,000 tokens at the latest**, because long chats forget and mix things up well before they are technically full. That is 80,000 tokens for a model with 200,000, and 200,000 for a model with a million. ds-factory reads the size from the files of Claude Code or from the OpenCode server, before each role and while the chat waits for you. A chat must also have grown by 30% of the limit since it started, because otherwise a new one would not be smaller. Change it with `session: { limit: 50% }` or a number of tokens under the harness in the config.
- **What a full chat does.** It gets no more work. First it saves what you said there about the job (`npx ds-factory note`), then it runs `npx ds-factory next <job> --new-chat`, which writes the handoff and starts the new chat:
  - OpenCode: a new chat starts by itself, with the same model.
  - Claude Code in a terminal: a new window opens by itself.
  - Claude Code in another app: the chat starts or offers a new session when the app has a tool for that.
  - Otherwise you get one line to paste into a new chat. The old chat refuses more work for this job.
- **One chat can do several jobs.** A new job alone is no reason for a new chat, only a full one is.
- When ds-factory cannot see the size of a chat, the chat says so. When it gets long, run `npx ds-factory next <job> --new-chat` in it.
- **A long design**: after about 30 steps a helper writes down where it stands, and a new helper goes on from there. The token limit for design tasks works only in `cli` mode.
- A helper has 60 minutes, and a role waits two hours for a chat. After that the job stops, and `retry` goes on.
- To never get a chat window, set `session: { open: false }`. Without a screen (SSH, CI) this is automatic.
- `session: { command: "..." }` gives each role a window of its own with this command, instead of a helper. Placeholders: `{prompt}` `{output}` `{role}` `{model}` `{cwd}`.
- A role with another `harness` in the config cannot be a helper of this chat. You get a line to paste into that harness.
- Helpers get no edit rules, because a chat cannot give them any. The checks after each run still apply: changes outside the job of a role are taken back.

## Dashboard

`npx ds-factory dashboard` opens on this computer only. The header says which agent is working. **Board** shows the jobs by step, **List** puts the jobs that need you first, and **Finished** shows what was delivered.

- A job opens in a panel over the right side of the page: the plan or the screens, the files as readable pages, and what the agents and you did. Your text box and the buttons are together at the bottom. Click a screen to open it in full size.
- **Open live** shows the pages of a ds-designer job in a new tab, with their links, states and motion. It ends with the dashboard.
- **Labels** come from intake: Design or Develop, New look, Same style or Redesign, UI, Security, and High risk.
- **Answer** questions of the agents here, and write a note for the direction that you pick.
- **Stop** ends the agents that work on a job now. What they saved stays, and **Try again** goes on from there. **Drop the job** is in the panel of every job that waits for you.
- **Final look**: a design job shows you the finished app next to the design that you approved, before it is delivered. Approve it, or write what the builder has to change. `npx ds-factory status <job>` and the chat say how to start the app itself, so that you can click through it. Stop it before the delivery.
- **Photos that are still missing** are named at the design, at the final look and after the delivery.
- **Activity** says where each approval came from: this dashboard, a terminal, or a chat with an agent.
- **Run**, **Approve and run**, **Send and run** and **Try again** start the agents, which may use paid models. **Approve only** and **Send only** do not.
- One job runs at a time. Closing the dashboard does not stop a run. Its output is in `.ds-factory/jobs/<job>/logs/run-*.log`.
- Actions need the private link that the command prints. Your browser keeps it, so later the plain address, which chats and `status` name while the dashboard runs, works there too.
- **Tokens** shows what each agent used, and `npx ds-factory status <job>` shows the total. Every step of an agent sends its whole conversation again, and all steps are counted. A chat shows only the size of its last step, so its number is much smaller. In chat mode, ds-factory reads this from the files of Claude Code or from the OpenCode server. The chat that leads the job and the last answer of each helper are not counted.
- The cost is what the harness reported and can be lower than your bill.

## Designs with ds-designer

The plan names every page with its sizes. One page is one task, so a landing page needs one design approval. The designer writes the pages as HTML in the job folder: `design/T1/home.html`, with the colors and type of the whole design in `design/T1/tokens.css`.

- After the designer, ds-factory runs `ds-designer check`. It finds mistakes such as a missing page, a page that is wider than the phone, or a dead link, and takes the pictures that you see. Mistakes go back to the designer at most twice. Then the job stops with `page-problems`: run `retry`, or correct the page yourself first. Places that may be wrong, such as pale text, go to the critic.
- ds-factory also opens each phone page at 320 px. A page that scrolls sideways there goes back to the designer in the same way, and the finished app is measured at that width too.
- Screenshots of the finished app that are the same file as an approved picture are named to the design reviewer, which then looks only at what pictures do not show.
- Your approval covers all files of a task. If one changes later, the job stops.
- The builder takes exact values, illustrations and effects from these files and builds them with the components of your project.
- When ds-designer is missing or too old, the job stops with `ds-designer` before it uses a model. Install it, then run `retry`.
- A missing picture stays a placeholder with a caption. Nothing generates it.

To switch a project that uses another tool: `npx ds-factory init --reconfigure --yes --design-tool ds-designer`. Existing jobs keep their tool.

## Design quality

A design job needs to know how your app starts (`dev` under `project:` in the config), because the finished app is opened and compared with the approved pages. Without it, the job stops before the design and asks. If the app cannot be opened in a browser, write `dev: false`. Then nobody compares pictures.

These things keep a design from looking generated:

- **Real pictures.** The plan lists the illustrations and photos that the design needs. Add yours in the dashboard or with `npx ds-factory artwork <job> <name> <file>` (PNG, JPG or WebP, best under 2 MB). **Copy prompt** gives you a description for an image generator. When a picture is missing, the design shows a placeholder. Only with an MCP design tool, a designer whose model has a working image tool generates it. For Penpot, ds-factory serves the pictures on this computer while the designer works, so they cost almost no tokens.
- **Real icons.** All icons come from one free set, and no agent draws them. ds-factory finds the set that your project uses. Without one, the plan picks Lucide, Phosphor, Tabler, Heroicons or Material Symbols. The designer places them as editable shapes, and the builder uses the same ones. ds-factory loads them from `api.iconify.design` and sends only the names of the icons.
- **At most one moving effect**, such as a slow light behind the headline. The plan describes it only when the request asks for it or the idea needs it. With ds-designer it already runs in the page. Another design tool cannot show it, so the design has a still version and the builder makes the effect in code. People who turned motion off, and slow devices, see the still version.
- **Your taste.** With ds-designer, intake asks up to three short questions when a new look is needed and neither the brief, the project rules nor reference pictures say what you like. "You decide" is a fine answer. The planner collects your words under "Taste" in the plan, and the designer gets them from there. Check that section when you approve the plan.
- **One design, or three directions first.** The designer makes one design. With `directions: true` in the config, it first makes three rough versions of the first screen for a new look or a redesign. You pick one, and only that one is finished: `npx ds-factory approve <job> --pick A`, or ask for others with `request-changes`.
- **A critic.** Before you see a design, the model of `reviewer-design` compares it with the plan, the direction and your references. It can send the design back twice. The dashboard says what it found. It needs a model that can see pictures. For a moving effect in the pages of ds-designer it gets pictures of five moments, from 0 to 8 seconds. So it can judge what moves and in which direction, but not whether it runs smoothly. At the design you read whether the movement was checked. Watch it yourself with **Open live**.
- **Notes about your references.** For each picture in `docs/references/` the plan says what to take from it. Correct these notes at plan-review if you meant something else.
- **The same look in the next job.** After the delivery, the approved pages of ds-designer are copied to `docs/designs/<job>/`. A later job in the same style starts from their colors, type and components. Commit the folder to keep it with the project.
- **Your own rules for designs.** What you write in `notes` under `design:` goes to the designer of every job.

Directions and critic use extra tokens. To change the defaults for new jobs, set this in `.ds-factory/config.yaml`:

```yaml
design:
  directions: true    # three rough versions first, default false
  critic_rounds: 0    # 0 = no critic, default 2
  final_look: false   # deliver without showing you the finished app first
```

In `cli` mode the corrections count toward the token limit of the design task. The critic itself does not. In chat mode there is no such limit, so only `critic_rounds` limits what corrections cost.

## Token use

ds-factory sends each role what it needs, and nothing twice:

- **Library documentation**: the builder can look up the current documentation of a library with [Context7](https://context7.com), for the version in your project. It needs no account. The name of the library and a general question go to that service, and the builder is told to send nothing of your project. One lookup is about 2,000 tokens, and at most 3 questions are allowed for a task. Without a network the builder works as before.
- **Skills** are sent as a short version. The full skill is a file in the job folder that the agent opens when it needs a detail.
- **Project notes** (pages, components, styles, packages, folders) are made from git for each run, without a model. The planner adds the places that matter for the job to `plan.md`.
- **A file in the wrong format** is corrected in the same session with a short prompt (`cli` mode).
- **From round 2 on**, the builder gets only the findings, and each reviewer checks its earlier findings and the changes since its last review. After `feedback` or `redesign`, everything is reviewed again.

- **The designer** gets only its own task from the plan, a short Penpot guide instead of Penpot's long manual, and never draws illustrations or photos from shapes, which used a third of the tokens in one real run.

- **One file for each helper**: in chat mode it has the whole task, so no step is spent on opening a second file.
- **The designer** (ds-designer) looks at its pages in rounds: it decides everything that has to change, changes it, and checks once. It gets ready pictures of a moving effect and writes no scripts of its own for that.
- **Corrections from the critic** (ds-designer) start with the findings. The designer opens the guide, the references and other pictures again only when a finding needs them.

No check is skipped to save tokens.

### Design tasks

Every step of an agent sends the whole conversation again, so one long design conversation is by far the most expensive part of a job. With OpenCode in `cli` mode:

- **After 20 steps** the designer writes a summary, and a new conversation goes on from it. The design itself stays in the design tool.
- **Exported Penpot pictures** are saved by ds-factory. The designer only names them in `notes.md`. This also works in `session` mode, with OpenCode and with Claude Code.
- **A limit for each design task**, 3 million tokens by default. It works only in `cli` mode: in chat mode you see the work and can stop it, and ds-factory knows the tokens of a helper only when its work is done. It is checked after every conversation, so a task can go a little over it. Then the job stops, and `retry` goes on with the same limit again. Change it with `max_tokens` under `design:` in `.ds-factory/config.yaml`. A job keeps the value it started with.
- **After a stop** (time, usage limit of your provider, or a closed terminal) `retry` or `run` goes on from the saved progress in `.ds-factory/jobs/<job>/logs/progress-<task>.md`.

Tokens are counted with the part that the provider reads from its cache, which most providers charge at a lower price.

## Job types

| Type | For | You approve |
|---|---|---|
| `design` | The look has to be decided: new screen, redesign, new visual component | The plan, each design task and the finished app |
| `develop` | The look is decided or not affected: bug fix, data, refactoring, text change | The plan |

Intake suggests a type and gives a reason. When it is unsure, it picks `design`. Your choice always wins:

```sh
npx ds-factory brief ./brief.md --type develop          # decide at the start
npx ds-factory request-changes <job> --type design      # change it at plan-review; the plan is written again
npx ds-factory redesign <job> --type design -m "..."    # change it for a stopped job
```

`status` and the dashboard show the type. In a `develop` job, the design review only looks for unwanted visual changes, and it runs only when the gate made screenshots.

## Flow

```mermaid
flowchart TD
  A[brief/issue] --> I[intake]
  I -->|NEEDS-INFO| NI[needs-info] -->|reply| I
  I -->|REJECT| R[rejected]
  I -->|ACCEPT| P[plan] --> PR[plan-review]
  PR -->|request changes| P
  PR -->|approve plan, develop job| S
  PR -->|approve plan, new look, directions: true| W[three directions] --> WR[direction-review]
  WR -->|request changes| W
  WR -->|pick one| D
  PR -->|approve plan| D[design T1..Tn] --> C[critic]
  C -->|CHANGES, at most twice| D
  C --> DR[design-review]
  DR -->|request changes| D
  DR -->|approve task / last=sign-off| S[spec] --> B[build] --> G[gate]
  G -->|fail| B
  G -->|pass| V[review]
  V -->|CHANGES| B
  V -->|PASS| AP[approve] -->|APPROVE, design job| FR[final-review] -->|approve| DL[deliver] --> DN[done]
  FR -->|request changes| B
  AP -->|APPROVE, develop job| DL
  AP -->|ESCALATE| NH[needs-human]
  DL -->|fail| NH
```

Typical run:

```sh
npx ds-factory brief ./brief.md
npx ds-factory run                  # -> plan-review
npx ds-factory approve <job>        # approve plan
npx ds-factory run                  # -> design-review (T1)
npx ds-factory approve <job>        # approve each task; last = sign-off
npx ds-factory run                  # spec/build/gate/review -> final-review
npx ds-factory approve <job>        # you saw the finished app
npx ds-factory run                  # deliver
npx ds-factory status <job>
```

## Commands

| Command | Purpose |
|---|---|
| `npx ds-factory init [--new] [--yes]` | Guided setup |
| `npx ds-factory init --reconfigure` | Change the settings |
| `npx ds-factory doctor` | Check env/config/harness/skills |
| `npx ds-factory brief <file> [--title "..."] [--type design\|develop]` | Create local job |
| `npx ds-factory run [job]` | Advance runnable jobs |
| `npx ds-factory next [job] [--wait] [--new-chat]` | For the chat that leads a job: says what to do now. With `--wait` it first waits until you decided. With `--new-chat` it gives the job to a new chat |
| `npx ds-factory note <job> -m "..."` | Keep what you said in a chat, for the planner and for new chats |
| `npx ds-factory status [job] [--json]` | Show status |
| `npx ds-factory approve <job> [--pick A\|B\|C] [--note "..."]` | Approve plan/design task/finished app, or pick a direction |
| `npx ds-factory artwork <job> [<name> <file>]` | List the pictures that the plan needs, or add one |
| `npx ds-factory request-changes <job> -m "..." [--type design\|develop]` | Send plan/design/finished app back, or change the job type |
| `npx ds-factory feedback <job> -m "..."` | needs-human -> rebuild (fresh round) |
| `npx ds-factory retry <job>` | Resume saved needs-human stage |
| `npx ds-factory stop <job>` | End the agents that work on it now; `retry` goes on |
| `npx ds-factory redesign <job> -m "..." [--type design\|develop]` | Archive design/plan/spec and replan |
| `npx ds-factory reject <job> -m "..."` | Terminal cleanup |
| `npx ds-factory reply <job> -m "..."` | Answer local needs-info |
| `npx ds-factory dashboard [--port 4317]` | Local UI: see all jobs, review, approve and run |

## Notes

- Run `doctor` first; fix every ERROR.
- Approvals are CLI/dashboard only (never GitHub comments). In chat mode the chat types the command for you, so a chat that misunderstands you could approve something. `status` and the dashboard show where each approval came from. To allow approvals only in the dashboard, set `approvals: dashboard` in the config.
- `docs/references/`, `docs/rules.md`, `AGENTS.md`, `CLAUDE.md` and `.ds-factory/config.yaml` are read-only for agents; changes during a run => `needs-human`. Do not edit them yourself while a run is active.
- Each role does only its own job. Only the designer designs and only the builder writes code; the planner does neither. In `cli` mode ds-factory gives every role except intake and the builder rules that refuse other edits, and refuses design tools to everyone but the designer and the builder (who may read them). Every run is checked afterwards:
  - Code in the job worktree is saved as `.ds-factory/jobs/<job>/logs/stray-*.patch` and taken back. The role gets one more attempt, then the job stops.
  - A plan with more than 15 lines of code is refused.
  - A change in your main project folder stops the job. ds-factory cannot tell your edits from those of an agent, so do not save files there while a run is active. It never changes or deletes them. If they are yours, run `retry`: work that an agent had finished is kept and only checked. Commits are fine.
- To use your own agent or settings for all roles, put `--agent` (OpenCode) or `--settings` (Claude Code) in `extra_args`. ds-factory then leaves out its edit rules and the step limit of the designer, but still checks.
- Setup, checks and the dev server run inside `project.root`. The gate fails if a check rewrites tracked files (for example `lint --fix`): commit the result instead.
- Only the commit that passed gate and review is delivered. If the job branch moves later it is gated and reviewed again; if the base branch moved, it is merged into the job branch and re-gated first.
- Agents that ds-factory starts itself (`cli` mode) and project commands run with `DS_FACTORY_AGENT=1`; the CLI refuses human decisions there. Chats and their helpers (`session` mode) do not have this mark. All of this, and `approvals: dashboard` too, prevents mistakes and is not a sandbox: agents run as your user.
- `approval-invalid` => `redesign`. `max-rounds` / approver escalate => `feedback` or `redesign` (`feedback` needs a signed-off design, or an approved plan in a `develop` job). Delivery/resume issue => fix cause, then `retry`. `token-limit` and `stopped` => `retry` to go on. `tools-missing` => install what the message names, then `retry`. `no-start-command` and `browser-unavailable` => follow the message, then `retry`. `check-cannot-run` => a check failed because of this computer, such as its npm settings, network or login, so no builder gets it: remove the cause, then `retry` repeats only the check. `usage-limit` => wait or change your plan, then `retry`.
- Local delivery needs a checkout on `base_branch` without uncommitted changes. New files that git does not know yet do not matter, unless the job adds a file with the same name. GitHub delivery needs your own git author, `origin` and `gh auth login`; jobs are refused until all three are ready.

## Dev

```sh
npm install
npm run build
```

To publish a new version, raise `version` in `package.json`, change the file name in the install commands above, then build the package and commit it. There are no automatic tests, so install the package in an empty project first and run `init` and `doctor` there. Never replace an existing file in `release/`: projects lock its checksum.

```sh
npm pack --pack-destination release
```

Bundled skills keep their authors' `LICENSE` files in `skills/<name>/`; sources and pinned commits are in `skills.lock.json`.

