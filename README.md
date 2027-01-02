# ds-factory

AI agents plan, design, build and review your website, web app or mobile app on your computer. You approve the plan, each design and the finished app. ds-factory keeps the order, checks the work and delivers it.

- The design is real HTML pages, made with [ds-designer](https://github.com/zaka559/ds-designer). You open them live in the browser. Penpot, Pencil and other MCP design tools work too.
- It is installed per project. Your files are in `docs/`, its own state is in `.ds-factory/`.
- Finished work is merged on your computer. GitHub is optional.

## Install

You need Node.js 24+, git, and OpenCode or Claude Code. Run this in your project folder. In an empty folder, run `npm init -y` first.

```sh
npm install --save-dev https://github.com/zaka559/ds-factory/raw/main/release/ds-factory-0.9.1.tgz
npx playwright install chromium
npm install -g https://github.com/zaka559/ds-designer/raw/main/release/ds-designer-0.6.1.tgz

npx ds-factory init          # existing project
npx ds-factory init --new    # new project
```

To update, run the first command with the newest file name from [`release/`](https://github.com/zaka559/ds-factory/tree/main/release). The package is not on the npm registry.

## First job

1. Describe what you want in a file, for example `brief.md`, and run `npx ds-factory brief brief.md`.
2. Open a chat of OpenCode or Claude Code in the project and paste:

   ```text
   Run "npx ds-factory next" and do what it prints.
   ```

3. The chat does the work and stops when it needs you. Answer there or in `npx ds-factory dashboard`.

## Setup

`init` asks six questions, each with a recommendation: harness, who runs the agents, models, design tool, project, delivery. Nothing is written until you choose "Write files", and existing files are never overwritten. Then `doctor` lists what is left to fix. Fix every ERROR.

| Type | Technologies (the first one is recommended) |
|---|---|
| `website` | `nextjs`, `react-vite`, `blazor-web-app`, `blazor-wasm` |
| `web-app` | `react-vite`, `nextjs`, `blazor-web-app`, `blazor-wasm` |
| `mobile-app` | `flutter` |

In an existing project, the technology is recognized. Others work too, with the commands that you enter.

**What the technology needs:** React and Next.js need npm, Blazor the .NET SDK, Flutter the Android SDK with accepted licenses. All except Flutter need Playwright Chromium. ds-factory names what is missing and does not build without it, but installs nothing itself. Install it, then run `retry`.

**Mobile apps:** no agent sees the finished app. At the final look you get the commands to open it on an emulator or a phone. iPhone builds need a Mac. Optional, so that the builder can start the app and look for errors:

```sh
opencode mcp add dart --global -- dart mcp-server
claude mcp add --scope user dart -- dart mcp-server
```

### Without questions

`init --yes` accepts the recommendations and never picks a premium model. Without a terminal and without `--yes`, init only lists the open questions and exits with code 1.

| Flag | Values |
|---|---|
| `--harness` | `opencode`, `claude-code` |
| `--mode` | `session` (default: your chat), `cli` (ds-factory runs the agents) |
| `--model-fast`, `--model-smart`, `--model-vision` | model ids, only for `--mode cli` |
| `--type` | `website`, `web-app`, `mobile-app` |
| `--stack` | a technology from the table, only with `--new` |
| `--design-tool` | `ds-designer` (default), `penpot`, `pencil`, or another name |
| `--delivery` | `local`, `github`, `auto` |
| `--base` | branch name or `auto`. With `--new` it is created, otherwise it must exist |

### Settings

Change them with `npx ds-factory init --reconfigure` (also with the flags above), or edit `.ds-factory/config.yaml`. Existing jobs keep the settings they were created with. These are the useful lines, not a whole file:

```yaml
base_branch: "dev"        # auto | branch name
default_harness: opencode
harnesses:
  opencode:
    command: opencode
    mode: session         # session | cli
    models:               # only used with mode: cli
      fast: "..."
      smart: "..."
      vision: "..."       # must accept images
    session:
      limit: 50%          # when a chat is full: percent or tokens. Default: 40%, but at most 200,000 tokens
      open: false         # never open a chat window
      # command: "..."    # own window for each role: {prompt} {output} {role} {model} {cwd}
roles:
  designer: { model: vision }   # also intake, planner, spec-writer, builder, reviewer-code, reviewer-design, approver
delivery: local           # local | github | auto (github when it is ready)
approvals: dashboard      # approve only in the dashboard; leave it out to allow all ways
project:
  type: web-app
  stack: react-vite
  root: "."               # folder of the app
  setup: ["npm install"]
  checks: ["npm run lint", "npm run build"]
  dev:                    # starts your app for the check; "dev: false" = it cannot be opened in a browser
    command: "npm run dev -- --port {port}"
    url: "http://localhost:{port}"
design:
  tool: ds-designer
  directions: true        # first three rough versions of a new look, default false
  critic_rounds: 0        # 0 = no critic, default 2
  final_look: false       # deliver without showing you the finished app
  max_tokens: 3000000     # for each design task, only in cli mode
  notes: "..."            # your rules for every design
```

With Claude Code and `mode: cli`, keep `extra_args: [ "--permission-mode", "auto" ]`, or it cannot edit files. If you put your own `--agent` (OpenCode) or `--settings` (Claude Code) there, ds-factory leaves out its edit rules and the step limit of the designer.

### References

Put logos, pictures and inspiration in `docs/references/`. Every job reads them, except a folder with a `brief.md`: that one is only for jobs of this brief.

```text
docs/references/
  brand/logo.png           shared
  landing-page/
    brief.md               npx ds-factory brief docs/references/landing-page/brief.md
    hero-idea.jpg          only for this brief
```

**Motif:** to use a board, write `Motif board: <name>` on its own line in the brief. Set `MOTIF_URL` and `MOTIF_AGENT_KEY` (Motif: Settings, Agent access) as environment variables. The board is read once, with at most 30 references and without "Unsorted". This does not work in GitHub issues.

## Chat mode

This is the default (`mode: session`). One chat leads the job and starts a helper with an empty memory for each role.

- **The model selected in the chat does the work**, not the models in the config. The designer and the design reviewer need a model that can see images.
- **Approve and run** and **Send and run** in the dashboard make the chat go on by itself. **Approve only** and **Send only** just save your answer. If the chat does not go on, write "go on" in it.
- Keep a Claude Code chat open while it waits. Waiting costs no tokens. In OpenCode, the chat must be on the background server.
- **A full chat hands the job to a new one.** It opens by itself, or you get one line to paste. Nothing is lost: the state is in `docs/handoff-current.md`. To do it yourself, run `npx ds-factory next <job> --new-chat` in the chat.
- A helper has 60 minutes, and a role waits two hours for a chat. Then the job stops, and `retry` goes on.
- A role with another harness gives you a line to paste there.

With `mode: cli`, ds-factory runs the agents itself. They ask for no permission, act as your user and may use paid models.

## Dashboard

`npx ds-factory dashboard` works only on this computer. Use the private link that it prints.

- Read plans, open the pages with **Open live**, answer questions, approve, or write what has to change.
- **Run**, **Approve and run**, **Send and run** and **Try again** start agents, which may use paid models.
- **Stop** ends the agents. What they saved stays, and **Try again** goes on.
- **Final look** shows the finished app next to the approved design. `npx ds-factory status <job>` says how to start the app itself. Stop it before the delivery.
- Closing the dashboard does not stop a run. Logs are in `.ds-factory/jobs/<job>/logs/`.
- **Tokens** counts every step of each agent, but not the chat that leads the job. The cost can be lower than your bill.

## Jobs

| Type | For | You approve |
|---|---|---|
| `design` | The look has to be decided: new screen, redesign | The plan, each design task and the finished app |
| `develop` | The look is decided or not affected: bug fix, data, text | The plan |

Intake suggests the type. You can set it with `--type` in `brief`, `request-changes` and `redesign`.

```mermaid
flowchart LR
  A[brief] --> P[plan] --> PR{you approve}
  PR -->|design job| D[design + critic] --> DR{you approve}
  PR -->|develop job| B
  DR --> B[spec + build] --> G[checks + reviews]
  G -->|problems| B
  G -->|design job| F{final look} --> DL[deliver]
  G -->|develop job| DL
```

One job runs at a time. You can also go step by step without a chat: `run`, then `approve <job>`, then `run` again.

### Designs

- One page is one design task. ds-factory checks it for missing pages, dead links, and sideways scrolling on a phone and at 320 px. A critic then compares it with the plan and your references. Each can send it back twice.
- Your approval covers all files of a task. If one changes later, the job stops.
- **Pictures:** the plan lists what the design needs. Add yours in the dashboard or with `artwork` (PNG, JPG or WebP, best under 2 MB). A missing one stays a placeholder.
- **Icons** come from one free set: the one that your project uses, or one that the plan picks.
- **Three versions first:** with `directions: true`, pick one with `approve <job> --pick A`.
- A design gets at most one moving effect. Agents cannot judge whether it runs smoothly, so watch it with **Open live**.
- Check "Taste" and the notes about your references when you approve the plan. The designer works from them.
- After the delivery, the approved pages are in `docs/designs/<job>/`. Commit them: later jobs continue this look.

## Commands

Write `npx ds-factory` before each one. `<job>` can be the start of its id, such as `0001`, or a GitHub issue number.

| Command | Purpose |
|---|---|
| `init [--new] [--yes]`, `init --reconfigure` | Set up, or change the settings |
| `doctor` | Check the setup |
| `brief <file> [--title "..."] [--type design\|develop]` | Create a job |
| `next [job] [--wait] [--new-chat]` | For the chat that leads a job: what to do now |
| `run [job]` | Go on with a job |
| `status [job] [--json]` | Show where a job stands, and its tokens |
| `dashboard [--port 4317]` | See, review and approve jobs in the browser |
| `approve <job> [--pick A\|B\|C] [--note "..."]` | Approve the plan, a design or the finished app |
| `request-changes <job> -m "..." [--type design\|develop]` | Send the plan, a design or the finished app back |
| `reply <job> -m "..."` | Answer a question |
| `artwork <job> [<name> <file>]` | List the pictures that the plan needs, or add one |
| `note <job> -m "..."` | Keep what you said, for the planner and new chats |
| `handoff [job] [--note "..."]` | Write where the job stands, for a new chat |
| `stop <job>`, `retry <job>` | End the agents, or go on with a stopped job |
| `feedback <job> -m "..."` | Build again with your note |
| `redesign <job> -m "..." [--type design\|develop]` | Start again from the plan |
| `reject <job> -m "..."` | End the job for good |

## When a job stops

| Reason | What to do |
|---|---|
| `token-limit`, `stopped` | `retry` |
| `tools-missing`, `ds-designer` | Install what the message names, then `retry` |
| `no-start-command`, `browser-unavailable` | Follow the message, then `retry` |
| `page-problems` | `retry`, or correct the page first |
| `check-cannot-run` | Remove the cause on this computer (npm, network, login), then `retry` |
| `usage-limit` | Wait or change your plan, then `retry` |
| `main-modified`, `protected-modified` | If the changes are yours, `retry`: finished work is kept |
| `max-rounds`, or the approver is unsure | `feedback` or `redesign` |
| `approval-invalid` | `redesign` |
| The delivery failed | Fix the cause, then `retry` |

## Good to know

- **Do not save files in the project while agents work.** The job stops, because ds-factory cannot tell your changes from theirs. It never deletes them. Commits are fine.
- Agents may not change `docs/references/`, `docs/rules.md`, `AGENTS.md`, `CLAUDE.md` or the config. Each role does only its own job, and code from the wrong role is taken back and saved as `logs/stray-*.patch`.
- **This prevents mistakes and is not a sandbox.** Agents run as your user. In chat mode the chat types the approval for you, so it could misunderstand you. `approvals: dashboard` avoids that.
- Only the commit that passed the checks and reviews is delivered. A check must not change files that git tracks (for example `lint --fix`).
- Local delivery needs the base branch checked out, without uncommitted changes. GitHub delivery makes pull requests and needs your git `user.name` and `user.email`, an `origin` remote and `gh auth login`.
- **Services on the internet:** icon names go to `api.iconify.design`, library names and general questions to [Context7](https://context7.com), and prices come from [models.dev](https://models.dev). Nothing of your project is meant to be sent there.

## Development

```sh
npm install
npm run build
npm pack --pack-destination release
```

For a new version, raise `version` in `package.json`, change the file name in the install command above, build the package and commit it. There are no automatic tests, so install it in an empty project first and run `init` and `doctor`. Never replace a file in `release/`: projects lock its checksum.

Bundled skills keep their `LICENSE` files in `skills/<name>/`. Their sources are in `skills.lock.json`.
