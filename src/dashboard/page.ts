// The dashboard page: one self-contained document, no network requests except to this server.
// String.raw keeps backslashes, so the script below must not contain backticks or "${".
export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ds-factory Dashboard</title>
<style>
  :root {
    color-scheme: light;
    --paper: #ffffff; --field: #f4f5f7; --line: #e3e5ea; --edge: #8f95a1;
    --ink: #1e1f21; --ink-soft: #5b5f6b; --accent: #2f6fde;
    --tint-blue: #e8f0fe; --on-blue: #1f4fae; --tint-amber: #fff0d1; --on-amber: #8a5200; --tint-red: #fde8e6; --on-red: #b0261b;
    --tint-green: #def5e3; --on-green: #1c6b33; --tint-grey: #eceef2; --on-grey: #4a5060; --tint-purple: #ede7fd; --on-purple: #5b34b5;
    --tint-teal: #d9f5f0; --on-teal: #0c6458; --tint-pink: #fde6f1; --on-pink: #a8235f; --tint-sky: #e0f0fe; --on-sky: #175b94;
    --agent-in: #4263eb; --agent-pl: #7048c8; --agent-de: #c2337a; --agent-sp: #5b6472; --agent-bu: #b45309; --agent-re: #0f766e; --agent-ap: #2b7a3f; --agent-you: #2b2f38;
    --amber: #e08a12; --green: #25935a; --red: #dc3d43;
    --lift: 0 1px 2px rgb(20 24 40 / .07);
    --body: Inter, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    --mono: "Cascadia Code", ui-monospace, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { display: flex; flex-direction: column; height: 100dvh; margin: 0; background: var(--paper); color: var(--ink); font: 14px/20px var(--body); overflow: hidden; }
  button, input, textarea { font: inherit; color: inherit; }
  button { cursor: pointer; }
  h1, h2, h3, h4, p { margin: 0; }
  h1, h2, h3, h4 { font-weight: 600; letter-spacing: -.01em; }
  a { color: inherit; }
  svg.i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .quiet { color: var(--ink-soft); }

  .top { flex: none; display: flex; align-items: center; gap: 12px; height: 60px; padding: 0 24px; border-bottom: 1px solid var(--line); }
  .logo { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 9px; background: var(--accent); color: var(--paper); font-weight: 700; }
  .top h1 { min-width: 0; overflow: hidden; font-size: 18px; line-height: 24px; text-overflow: ellipsis; white-space: nowrap; }
  /* What happens now and what needs the person: the same form, a circle and a short text. */
  .now { flex: 1; display: flex; align-items: center; gap: 2px; min-width: 0; margin-left: 4px; padding-left: 10px; border-left: 1px solid var(--line); }
  .now button { display: flex; align-items: center; gap: 8px; min-width: 0; height: 36px; padding: 0 10px 0 6px; border: 0; border-radius: 9px; background: none; font-weight: 500; text-align: left; }
  .now button:enabled:hover { background: var(--field); }
  .now button:disabled { cursor: default; color: var(--ink-soft); font-weight: 400; }
  .now #needs { flex: none; }
  .now #status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .now .quiet { font-weight: 400; }
  .many { flex: none; display: grid; place-items: center; min-width: 24px; height: 24px; padding: 0 6px; border-radius: 99px; background: var(--tint-amber); color: var(--on-amber); font-size: 13px; font-weight: 600; line-height: 1; }
  .offline .now #status { color: var(--on-red); font-weight: 500; }
  .seg { flex: none; display: inline-flex; height: 36px; padding: 3px; border-radius: 9px; background: var(--field); }
  .seg button { padding: 0 13px; border: 0; border-radius: 7px; background: none; color: var(--ink-soft); font-weight: 500; white-space: nowrap; }
  .seg button:hover { color: var(--ink); }
  .seg button[aria-pressed="true"] { background: var(--paper); color: var(--ink); box-shadow: 0 1px 2px rgb(20 24 40 / .16); }
  .search { flex: 0 1 220px; display: flex; align-items: center; gap: 8px; min-width: 120px; height: 36px; padding: 0 12px; border-radius: 9px; background: var(--field); color: var(--ink-soft); }
  .search:focus-within { outline: 2px solid var(--accent); }
  .search input { width: 100%; min-width: 0; padding: 0; border: 0; outline: 0; background: none; color: var(--ink); }
  .search input::placeholder { color: var(--ink-soft); opacity: 1; }

  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 34px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); font-weight: 500; white-space: nowrap; }
  .btn:hover { background: var(--field); }
  .btn.go { border-color: var(--accent); background: var(--accent); color: var(--paper); }
  .btn.go:hover { filter: brightness(.93); }
  .btn.bare { border-color: transparent; color: var(--ink-soft); }
  .btn.small { height: 26px; padding: 0 9px; gap: 5px; border-radius: 7px; font-size: 13px; }
  .btn.icon { flex: none; width: 34px; padding: 0; color: var(--ink-soft); }
  .btn:disabled { opacity: .5; cursor: wait; }
  .label { display: inline-block; padding: 2px 8px; border-radius: 6px; background: var(--tint, var(--tint-grey)); color: var(--on, var(--on-grey)); font-size: 12px; font-weight: 500; line-height: 18px; white-space: nowrap; }
  .labels { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .agent svg { width: 14px; height: 14px; }
  .agent { flex: none; display: inline-grid; place-items: center; width: 24px; height: 24px; border-radius: 50%; background: var(--who); color: var(--paper); font-size: 10px; font-weight: 600; line-height: 1; letter-spacing: 0; }
  /* The ring says how far a job is, its color who has to act. */
  .ring { flex: none; width: 18px; height: 18px; margin-top: 1px; fill: none; stroke: var(--state); stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .ring .pie { stroke-width: 5; stroke-linecap: butt; }
  .ring .full { fill: var(--state); }
  .ring .mark { stroke: var(--paper); }
  .ring .turn { transform-origin: center; animation: turn 1.4s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
  .status { color: var(--say); font-weight: 500; }
  .status.with { display: inline-flex; align-items: center; gap: 7px; }
  .status .ring { margin: 0; }
  .name { padding: 0; border: 0; border-radius: 4px; background: none; text-align: left; font-weight: 500; overflow-wrap: anywhere; }

  .app { flex: 1; min-height: 0; display: flex; }
  .view { flex: 1; min-width: 0; overflow: hidden auto; container-type: inline-size; }

  /* The columns share the space, so the board never scrolls sideways. */
  .board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; min-height: 100%; padding: 16px 24px 20px; }
  .col { min-width: 0; padding: 8px 8px 1px; border-radius: 12px; background: var(--field); }
  @container (max-width: 840px) { .board { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @container (max-width: 460px) { .board { grid-template-columns: minmax(0, 1fr); } }
  .col h3 { padding: 4px 6px 10px; font-size: 14px; }
  .col h3 span { font-weight: 400; }
  .col > .quiet { padding: 0 6px 12px; font-size: 13px; }
  .card { display: grid; gap: 10px; margin-bottom: 8px; padding: 14px; border: 1px solid transparent; border-radius: 10px; background: var(--paper); box-shadow: var(--lift); cursor: pointer; transition: box-shadow .15s ease; }
  .card:hover { box-shadow: 0 4px 14px -4px rgb(20 24 40 / .18), var(--lift); }
  .card[aria-current] { border-color: var(--accent); }
  .card img { display: block; width: 100%; aspect-ratio: 2.3; border: 1px solid var(--line); border-radius: 7px; object-fit: cover; object-position: top; }
  .line { display: flex; align-items: flex-start; gap: 7px; min-width: 0; }
  .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-width: 0; font-size: 13px; }
  .foot > :last-child { margin-left: auto; }

  .list { padding: 4px 24px 28px; }
  .list h3 { padding: 18px 2px 8px; font-size: 14px; }
  .list h3 span { font-weight: 400; }
  .group { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; }
  .row { display: grid; grid-template-columns: minmax(0, 1fr) 176px 100px; align-items: center; gap: 16px; min-height: 52px; padding: 8px 16px; cursor: pointer; }
  .row + .row, .group .btn { border-top: 1px solid var(--line); }
  .row:hover { background: var(--field); }
  .row[aria-current] { background: var(--tint-blue); }
  .row .job { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-width: 0; }
  .row .line { align-items: center; }
  .row .ring { margin: 0; }
  .row .foot { flex-wrap: nowrap; }
  .row .foot > :last-child { margin: 0; }
  .row > :last-child { justify-self: end; }
  @container (max-width: 700px) { .row { grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; } .row .job { grid-column: 1 / -1; } .row .foot { padding-left: 25px; } }

  .empty { max-width: 460px; margin: 14vh auto 0; padding: 0 24px; text-align: center; }
  .empty h3 { margin-bottom: 6px; font-size: 18px; line-height: 26px; }
  .empty .cmd { justify-content: center; }
  .cmd { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
  .cmd code { min-width: 0; padding: 7px 12px; border-radius: 8px; background: var(--field); font: 13px/20px var(--mono); overflow-wrap: anywhere; }

  /* Over the page, attached to the top, right and bottom edges. */
  .dock { position: fixed; inset: 0 0 0 auto; width: min(680px, 100vw); max-width: none; height: 100dvh; max-height: none; margin: 0; padding: 0; border: 0; background: var(--paper); color: inherit; box-shadow: -16px 0 48px -16px rgb(20 24 40 / .3); flex-direction: column; }
  .dock[open] { display: flex; }
  .dock:not([open]) { pointer-events: none; }
  .dock:focus { outline: none; }
  /* In and out are the same movement. "allow-discrete" keeps the closed panel on screen until it has left. */
  .dock, .dock::backdrop { opacity: 0; transition: opacity .22s ease-out, transform .22s ease-out, overlay .22s allow-discrete, display .22s allow-discrete; }
  .dock { transform: translateX(64px); }
  .dock::backdrop { background: rgb(38 44 62 / .16); backdrop-filter: blur(5px); }
  .dock[open], .dock[open]::backdrop { opacity: 1; transform: none; }
  @starting-style { .dock[open], .dock[open]::backdrop { opacity: 0; } .dock[open] { transform: translateX(64px); } }
  .bar { flex: none; display: flex; align-items: center; gap: 6px; min-height: 50px; padding: 8px 14px 8px 24px; border-bottom: 1px solid var(--line); }
  .bar .tool { margin-left: auto; }
  .tool { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border: 0; border-radius: 8px; background: none; color: var(--ink-soft); }
  .tool:hover { background: var(--field); color: var(--ink); }
  .in { flex: 1; min-height: 0; padding: 20px 24px 32px; overflow-y: auto; }
  .dock h2 { margin-bottom: 16px; font-size: 24px; line-height: 30px; letter-spacing: -.02em; overflow-wrap: anywhere; }
  .fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 24px; margin: 0; padding: 14px 16px; border: 1px solid var(--line); border-radius: 10px; }
  dt { margin-bottom: 4px; color: var(--ink-soft); font-size: 12px; line-height: 16px; }
  dd { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 8px; min-width: 0; min-height: 24px; margin: 0; overflow-wrap: anywhere; }
  .type { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; margin-top: 12px; }
  .part { margin-top: 28px; }
  .part > h3 { margin-bottom: 10px; font-size: 16px; line-height: 22px; }
  .part p { max-width: 72ch; overflow-wrap: anywhere; }
  .part p + p, .part .cmd + p { margin-top: 10px; }
  .points { margin: 0 0 14px; padding-left: 18px; max-width: 72ch; }
  .task { padding: 12px 0; border-top: 1px solid var(--line); }
  .task h4 { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
  .task h4 span { color: var(--ink-soft); font-weight: 400; overflow-wrap: anywhere; }
  .goal { margin-top: 4px; }
  .goal span { margin-right: 8px; }
  .screens { display: grid; grid-template-columns: repeat(auto-fit, minmax(0, 1fr)); align-items: start; gap: 14px; margin-bottom: 14px; padding: 14px 14px 10px; border-radius: 12px; background: var(--field); }
  .screens.mixed { grid-template-columns: minmax(0, 3.1fr) minmax(0, 1fr); }
  .screens.more { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); margin: 12px 0 0; }
  .screens figure { margin: 0; }
  .screens a { display: block; border-radius: 8px; }
  .screens img { display: block; width: 100%; border-radius: 6px; background: var(--paper); box-shadow: 0 0 0 1px rgb(20 24 40 / .08), 0 6px 18px -8px rgb(20 24 40 / .25); }
  .screens.more img { height: 100px; object-fit: contain; }
  figcaption { margin-top: 5px; color: var(--ink-soft); font-size: 12px; overflow-wrap: anywhere; }
  .pick { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
  .pick button { display: grid; align-content: start; gap: 8px; padding: 6px 6px 9px; border: 1px solid var(--line); border-radius: 10px; background: none; font-weight: 500; line-height: 18px; text-align: left; overflow-wrap: anywhere; }
  .pick button:hover { background: var(--field); }
  .pick button[aria-pressed="true"] { border-color: var(--accent); background: var(--tint-blue); box-shadow: 0 0 0 1px var(--accent); }
  .pick img { display: block; width: 100%; aspect-ratio: 1.6; border-radius: 6px; object-fit: cover; object-position: top; }
  .pick span { padding: 0 3px; }
  .big { margin: 0 0 12px; }
  .big img { display: block; width: 100%; border-radius: 10px; box-shadow: 0 0 0 1px var(--line); }
  .part .hint { margin: -6px 0 12px; }
  .art { display: grid; grid-template-columns: 72px minmax(0, 1fr) auto; align-items: center; gap: 6px 14px; padding: 12px 0; border-top: 1px solid var(--line); }
  .art > img, .art > .hole { width: 72px; height: 72px; border-radius: 8px; background: var(--field); object-fit: cover; }
  .art > .hole { display: grid; place-items: center; border: 1px dashed var(--edge); color: var(--ink-soft); }
  .art b { font-weight: 500; }
  .art .labels { margin-top: 6px; }
  .art .do { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; }
  .art label.btn { position: relative; cursor: pointer; }
  .art label.btn:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
  .critic { display: flex; align-items: flex-start; gap: 10px; margin-top: 14px; }
  .files { border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  .files button { display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 14px; border: 0; background: none; text-align: left; }
  .files button + button { border-top: 1px solid var(--line); }
  .files button:hover { background: var(--field); }
  .files button:focus-visible { outline-offset: -2px; }
  .files svg { color: var(--ink-soft); }
  .files b { min-width: 104px; font-weight: 500; }
  .files span { flex: 1; min-width: 0; color: var(--ink-soft); }
  .back { display: inline-flex; align-items: center; gap: 6px; min-width: 0; height: 32px; margin-left: -8px; padding: 0 10px 0 6px; border: 0; border-radius: 8px; background: none; font-weight: 500; }
  .back span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .back:hover { background: var(--field); }
  .pages { display: flex; flex-wrap: wrap; gap: 4px; margin: -4px 0 22px -10px; }
  .pages button { height: 30px; padding: 0 10px; border: 0; border-radius: 8px; background: none; color: var(--ink-soft); font-weight: 500; }
  .pages button:hover { color: var(--ink); background: var(--field); }
  .pages button[aria-current] { background: var(--tint-blue); color: var(--on-blue); }
  .dock .doc-title { margin-bottom: 8px; }
  .unseen { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); } /* the highlighted tab says it; screen readers still get the heading */
  .by { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-bottom: 22px; color: var(--ink-soft); }
  .by .status { margin-left: auto; }
  .page { font-size: 15px; line-height: 24px; overflow-wrap: anywhere; }
  .page .lead { margin-bottom: 14px; font-size: 18px; line-height: 27px; letter-spacing: -.005em; text-wrap: pretty; }
  .page .labels { margin-bottom: 18px; }
  .page .why { display: block; padding: 12px 0 0; border-top: 1px solid var(--line); }
  .page > * { margin: 0 0 14px; }
  .page h3 { margin: 26px 0 8px; font-size: 17px; line-height: 24px; }
  .page h4 { margin: 20px 0 6px; font-size: 15px; }
  .page > h3:first-child { margin-top: 0; }
  .page ul, .page ol { padding-left: 20px; }
  .page li + li { margin-top: 5px; }
  .page .task h4 { margin: 0 0 4px; }
  .facts { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 10px 16px; padding: 16px; border-radius: 10px; background: var(--field); }
  .facts dt { margin: 0; font-size: 14px; line-height: 24px; }
  .page code { padding: 1px 5px; border-radius: 5px; background: var(--field); font: .88em var(--mono); }
  .page summary { cursor: pointer; color: var(--ink-soft); }
  .table { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; line-height: 20px; }
  th, td { padding: 8px 12px 8px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
  th { color: var(--ink-soft); font-weight: 500; }
  pre { margin: 10px 0 0; padding: 14px; border-radius: 8px; background: var(--field); font: 13px/20px var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }
  .use { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  .use th, .use td { padding: 7px 0; border-bottom: 1px solid var(--line); text-align: right; font-weight: 400; }
  .use th:first-child { text-align: left; }
  .use thead th { color: var(--ink-soft); font-size: 13px; }
  .use tbody th { color: var(--ink); }
  .use tbody th .agent { margin-right: 10px; vertical-align: middle; }
  .use + .hint { margin-top: 10px; }
  .feed { margin: 0; padding: 0; list-style: none; }
  .feed li { position: relative; display: flex; gap: 12px; padding-bottom: 18px; }
  .feed li:not(:last-child)::before { content: ""; position: absolute; left: 11.5px; top: 28px; bottom: 4px; width: 1px; background: var(--line); }
  .stop { padding: 14px 16px; border-radius: 10px; background: var(--tint-red); }
  .stop p { font-weight: 500; color: var(--on-red); }
  .fold { margin-top: 12px; border: 1px solid var(--line); border-radius: 10px; }
  .fold summary { padding: 10px 14px; border-radius: 10px; cursor: pointer; font-weight: 500; }
  .fold summary::marker { color: var(--ink-soft); font-size: .8em; }
  .fold > div { padding: 0 14px 14px; }
  .fold pre { margin-top: 0; }
  .feed b { margin-right: 6px; font-weight: 600; }
  .feed p { white-space: pre-wrap; }
  .foot-bar { flex: none; display: grid; gap: 10px; padding: 14px 24px 16px; border-top: 1px solid var(--line); background: var(--paper); }
  .choices, .send { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .choices .apart, .send .apart { margin-left: auto; }
  .writing .choices, .dock:not(.writing) .send { display: none; }
  .writing textarea { height: 104px; }
  textarea { display: block; width: 100%; height: 42px; min-height: 42px; max-height: 40vh; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--field); resize: vertical; }
  textarea::placeholder { color: var(--ink-soft); opacity: 1; }
  .problem { padding: 9px 12px; border-radius: 8px; background: var(--tint-red); color: var(--on-red); overflow-wrap: anywhere; }
  .problem:empty { display: none; }

  .toast { position: fixed; inset: 20px auto auto 50%; margin: 0; padding: 10px 18px 10px 14px; max-width: min(560px, calc(100vw - 32px)); translate: -50% 0; border: 0; border-radius: 10px; background: var(--ink); color: var(--paper); box-shadow: 0 12px 32px -8px rgb(0 0 0 / .4); overflow-wrap: anywhere; }
  .toast:popover-open { display: flex; align-items: baseline; gap: 10px; }
  .toast i { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--green); }
  .toast.bad i { background: var(--red); }

  @media (max-width: 860px) {
    .bar { flex-wrap: wrap; padding-left: 16px; }
    .in { padding: 16px 16px 28px; }
    .art { grid-template-columns: 56px minmax(0, 1fr); }
    .art > img, .art > .hole { width: 56px; height: 56px; }
    .art .do { grid-column: 2; justify-content: flex-start; }
    .foot-bar { padding: 12px 16px; }
    .foot-bar .btn { flex: 1 0 auto; }
  }
  @media (max-width: 700px) {
    .top { flex-wrap: wrap; height: auto; padding: 12px 16px; gap: 10px; }
    .seg { order: 1; flex: 1; }
    .seg button { flex: 1; padding: 0 8px; }
    .search { order: 1; flex: 1 1 100px; }
    .board { padding: 14px 16px; }
    .list { padding-left: 16px; padding-right: 16px; }
    .wide, .now .quiet { display: none; }
    .now { flex: 1 1 200px; min-width: 200px; margin-left: 0; padding-left: 6px; }
  }
  @media (prefers-reduced-motion: reduce) { *, ::backdrop { transition: none !important; animation: none !important; } }
</style>
</head>
<body>
<header class="top">
  <span class="logo" id="logo" aria-hidden="true">J</span>
  <h1 id="project">Jobs</h1>
  <div class="now"><button type="button" id="live" disabled><span id="live-agent" hidden></span><span id="status" role="status">Connecting</span></button><button type="button" id="needs" hidden></button></div>
  <div class="seg" role="group" aria-label="View"><button type="button" data-view="board">Board</button><button type="button" data-view="list">List</button><button type="button" data-view="finished">Finished</button></div>
  <label class="search"><svg class="i" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.4"/><path d="m10.4 10.4 3.2 3.2"/></svg><input id="search" type="search" placeholder="Search jobs" aria-label="Search jobs" autocomplete="off"></label>
</header>
<div class="app" id="app">
  <main class="view" id="main"></main>
</div>
<dialog class="dock" id="sheet" tabindex="-1" aria-labelledby="sheet-title"></dialog>
<div class="toast" id="toast" role="status" popover="manual"></div>
<script>
'use strict';
// Kept in this browser, so that the address without the token, which a chat may show, works here too.
const TOKEN = new URLSearchParams(location.search).get('token') || localStorage.getItem('ds-factory-token') || '';
if (TOKEN) localStorage.setItem('ds-factory-token', TOKEN);
const STAGES = { intake: 'Reading the brief', plan: 'Planning', design: 'Designing', spec: 'Writing the spec', build: 'Building', gate: 'Running checks', review: 'In review', approve: 'Final approval', delivering: 'Delivering' };
/** The columns of the board. A stopped job stays in the column where it stopped. */
const COLUMNS = ['Plan', 'Design', 'Build', 'Done'];
const COLUMN_OF = { intake: 'Plan', 'needs-info': 'Plan', plan: 'Plan', 'plan-review': 'Plan', design: 'Design', 'direction-review': 'Design', 'design-review': 'Design', 'final-review': 'Build', done: 'Done', rejected: 'Done' };
/** Who does each stage, and what they are called. */
const AGENT_OF = { intake: 'intake', 'needs-info': 'intake', plan: 'planner', 'plan-review': 'planner', design: 'designer', 'direction-review': 'designer', 'design-review': 'designer', spec: 'spec-writer', build: 'builder', gate: 'builder', review: 'reviewer-code', approve: 'approver', 'final-review': 'builder', delivering: 'approver', done: 'approver' };
const EYE = '<path d="M1.8 8S4 3.9 8 3.9 14.2 8 14.2 8 12 12.1 8 12.1 1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.7"/>';
const AGENTS = {
  intake: ['Intake', 'in', 'Read the brief', '<path d="M2.4 9h3.2l1 1.9h2.8l1-1.9h3.2M2.4 9v3.6h11.2V9l-2-5.4H4.4z"/>'],
  planner: ['Planner', 'pl', 'Wrote the plan', '<path d="M6.2 4.4h7M6.2 8h7M6.2 11.6h7M3 4.4h.01M3 8h.01M3 11.6h.01"/>'],
  designer: ['Designer', 'de', 'Made a design', '<path d="m3 13 .7-2.8 7-7 2.1 2.1-7 7zM9.4 4.5l2.1 2.1"/>'],
  'spec-writer': ['Spec writer', 'sp', 'Wrote the spec', '<path d="M4 2.4h5.2l2.8 2.8v8.4H4zM6.2 8h3.6M6.2 10.6h3.6"/>'],
  builder: ['Builder', 'bu', 'Wrote the code', '<path d="m5.4 4.5-3 3.5 3 3.5M10.6 4.5l3 3.5-3 3.5"/>'],
  'reviewer-code': ['Code reviewer', 're', 'Checked the code', EYE], 'reviewer-design': ['Design reviewer', 're', 'Checked the screens', EYE],
  approver: ['Approver', 'ap', 'Made the final decision', '<path d="M8 2.2 3.2 4v3.8c0 3 2 5 4.8 6 2.8-1 4.8-3 4.8-6V4zM6 7.9l1.5 1.5 2.7-2.9"/>'],
};
/** Jobs that wait for the person, in the order in which they are listed. */
const YOURS = ['final-review', 'design-review', 'direction-review', 'plan-review', 'needs-info', 'needs-human'];
/** What the start of an error means for the person. */
const VIOLATIONS = {
  'worktree-modified': 'An agent that is not the builder wrote code. It was removed and saved.',
  'main-modified': 'Files in your project folder changed during the run. If you changed them, try again.',
  'agent-scope': 'An agent wrote files that belong to another role.',
};
const REASONS = {
  'agent-error': 'The agent failed or stopped before it finished.',
  'agent-violation': 'The agent changed files it is not allowed to change.',
  'browser-unavailable': 'ds-factory has no browser to take pictures with.',
  'no-start-command': 'ds-factory does not know how to start this app.',
  stopped: 'You stopped this job. What the agents saved is still there.',
  'approval-invalid': 'The approved plan or design changed after you approved it.',
  'approver-escalated': 'The approver agent wants your decision.',
  'ds-designer': 'ds-designer could not work, so the design cannot be checked.',
  'check-cannot-run': 'A check cannot work on this computer, and no builder can change that. Remove the cause, then try again.',
  'max-rounds': 'The work did not pass its checks in the allowed number of rounds.',
  'page-problems': 'The pages still have mistakes after two corrections.',
  'plan-invalid': 'The plan is not valid.',
  'tools-missing': 'This computer does not have everything that the build needs.',
  'token-limit': 'This design task reached its token limit.',
  'usage-limit': 'The usage limit of your AI provider is reached. Wait or switch to another plan, then try again.',
  'worktree-create-failed': 'The working copy for this job could not be created.',
};
const DOCS = {
  'intake.md': ['Intake', 'What the agents understood from your brief'], 'plan.md': ['Plan', 'The tasks and when each one is done'], 'spec.md': ['Spec', 'What the builder has to build'], 'build.md': ['Build notes', 'What was changed in the code'], 'decision.md': ['Decision', 'The final check before delivery'],
  'gate.md': ['checks', 'Results of the automatic checks'], 'review-code.md': ['code review', 'What the code reviewer found'], 'review-design.md': ['design review', 'What the design reviewer found'], 'critique.md': ['critic', 'What the critic found in the design'],
};
const HISTORY = 5;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const icon = (d, css) => '<svg class="i ' + (css || '') + '" viewBox="0 0 16 16" aria-hidden="true">' + d + '</svg>';
const ICONS = {
  check: '<path d="m3.4 8.6 3 3 6.2-7"/>',
  open: '<path d="M9.5 2.8h3.7v3.7M13 3 7.6 8.4M11.6 9.6v2.6a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V5.4a1 1 0 0 1 1-1h2.6"/>',
  picture: '<rect x="2.2" y="3" width="11.6" height="10" rx="1.6"/><path d="m2.6 11.4 3.2-3.2 2.4 2.4 1.8-1.8 3.4 3.2M10.6 6h.01"/>',
  play: '<path d="M5 3.5v9l7-4.5z"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  back: '<path d="M9.5 3.5 5 8l4.5 4.5"/>',
  next: '<path d="m6.5 3.5 4.5 4.5-4.5 4.5"/>',
  file: '<path d="M4 2.2h5.2L12.4 5.4v8.4H4z"/><path d="M9 2.4v3.2h3.2M6 8.6h4.4M6 11h3"/>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>',
};

let jobs = [], running = false, runningJob = null, allDone = false, view = localStorage.getItem('ds-factory-view');
if (!['board', 'list', 'finished'].includes(view)) view = 'board';
let picked = 'A'; // the direction that is shown large
let dropping = false; // the text box asks why the job is dropped
let selected = null, detail = null, detailKey = '', activeFile = null, writing = false;
const drafts = new Map(); // text that was typed but not sent, per job

const isYours = (job) => YOURS.includes(job.stage);
const isFinished = (job) => job.stage === 'done' || job.stage === 'rejected';
const isRunning = (job) => job.id === runningJob;
const isReady = (job) => !isYours(job) && !isFinished(job) && !isRunning(job);
const GROUPS = [['Needs you', isYours], ['Working', isRunning], ['Waiting', isReady], ['Finished', isFinished]];

const typeOf = (job) => job.type || 'design'; // jobs of older versions have no type
const otherType = (job) => typeOf(job) === 'develop' ? 'design' : 'develop';
/** "0001" for "0001-the-title-again". Commands accept it, unless two jobs share the number. */
const shortId = (job) => {
  const number = /^\d+(?=-)/.exec(job.id)?.[0];
  return number && jobs.filter((j) => j.id.startsWith(number)).length === 1 ? number : job.id;
};
const reasonOf = (job) => VIOLATIONS[String(job.error || '').split(':')[0]] || REASONS[job.reason] || job.reason || '';
const stageOf = (job) => job.stage === 'needs-human' ? job.resumeStage || (job.reason === 'plan-invalid' ? 'plan' : 'build') : job.stage;
const columnOf = (job) => COLUMN_OF[stageOf(job)] || 'Build';

async function api(url, options = {}) {
  const headers = {};
  if (options.method === 'POST') { headers['content-type'] = 'application/json'; headers['x-ds-factory-token'] = TOKEN; }
  const res = await fetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({ error: 'The dashboard server sent an unreadable answer.' }));
  if (res.status === 403 && /token/.test(data.error)) throw new Error('This browser may only look. To decide here, open the whole address that "npx ds-factory dashboard" shows in its window.');
  if (!res.ok) throw new Error(data.error || 'Request failed: ' + res.status);
  return data;
}
const post = (id, verb, body) => api('/api/jobs/' + encodeURIComponent(id) + '/' + verb, { method: 'POST', body: JSON.stringify(body) });

/** Replaces the content only when it changed, and keeps keyboard focus on the same control. */
function paint(el, html) {
  if (el.painted === html) return;
  const key = el.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  el.innerHTML = el.painted = html;
  if (key) el.querySelector('[data-key="' + CSS.escape(key) + '"]')?.focus();
}

// --- What a job is doing -----------------------------------------------------

const chip = (text, tone) => '<span class="label" style="--tint:var(--tint-' + tone + ');--on:var(--on-' + tone + ')">' + esc(text) + '</span>';
const agent = (role) => { const a = AGENTS[role]; return a ? '<span class="agent" style="--who:var(--agent-' + a[1] + ')" title="' + a[0] + '" role="img" aria-label="' + a[0] + '">' + icon(a[3]) + '</span>' : ''; };
const YOU = '<span class="agent" style="--who:var(--agent-you)" aria-hidden="true">' + icon('<circle cx="8" cy="5.4" r="2.4"/><path d="M3.4 13c.5-2.6 2.3-3.9 4.6-3.9s4.1 1.3 4.6 3.9"/>') + '</span>';
/** Who worked on it last, or who has it now. */
const nowOf = (job) => job.checking ? 'reviewer-design' : AGENT_OF[stageOf(job)] || 'builder';
const roleOf = (job) => job.stage === 'final-review' ? 'builder' : /^(direction|design)-review$/.test(job.stage) ? 'designer' : (isYours(job) || isFinished(job)) && job.lastRole || nowOf(job);
const workingOn = (job) => job.checking ? 'Checking the design' : STAGES[job.stage];

/** Says what is really happening: a job in the stage "plan" is only being planned while a run works on it. */
function status(job) {
  if (job.stage === 'needs-human') return ['Stopped', 'red'];
  if (job.stage === 'plan-review') return ['Review plan', 'amber'];
  if (job.stage === 'direction-review') return ['Pick a direction', 'amber'];
  if (job.stage === 'design-review') return ['Review design', 'amber'];
  if (job.stage === 'final-review') return ['Final look', 'amber'];
  if (job.stage === 'needs-info') return ['Question', 'amber'];
  if (job.stage === 'done') return ['Delivered', 'green'];
  if (job.stage === 'rejected') return ['Rejected', 'grey'];
  if (isRunning(job)) return job.chat ? ['Waiting for your chat', 'amber'] : [workingOn(job), 'blue'];
  return running ? ['Waiting', 'grey'] : job.runProblem ? ['Run failed', 'red'] : ['Ready to run', 'grey'];
}
const COLOR = { amber: 'amber', red: 'red', green: 'green', blue: 'accent', grey: 'edge' };

/** How far the job is: a quarter after the plan, full when it is delivered. */
function ring(job) {
  const tone = status(job)[1], steps = typeOf(job) === 'develop' ? ['Plan', 'Build'] : ['Plan', 'Design', 'Build'];
  const part = (steps.indexOf(columnOf(job)) + 1) / (steps.length + 1) * 100;
  const circle = '<circle cx="9" cy="9" r="7"/>';
  const inner = job.stage === 'done' ? '<circle class="full" cx="9" cy="9" r="7"/><path class="mark" d="m5.9 9.2 2.1 2.1 4.1-4.5"/>'
    : job.stage === 'rejected' ? circle + '<path d="m6.6 6.6 4.8 4.8M11.4 6.6l-4.8 4.8"/>'
    : job.stage === 'needs-human' ? '<circle class="full" cx="9" cy="9" r="7"/><path class="mark" d="M9 5.6v4M9 12.3h.01"/>'
    : isRunning(job) ? '<circle cx="9" cy="9" r="7" opacity=".25"/><circle class="turn" cx="9" cy="9" r="7" pathLength="100" stroke-dasharray="28 72"/>'
    : circle + '<circle class="pie" cx="9" cy="9" r="2.5" pathLength="100" stroke-dasharray="' + Math.round(part) + ' 100" transform="rotate(-90 9 9)"/>';
  return '<svg class="ring" viewBox="0 0 18 18" aria-hidden="true" style="--state:var(--' + COLOR[tone] + ')">' + inner + '</svg>';
}
/** Plain colored text, so that it does not look like one more label. */
const say = (job, withRing) => { const [text, tone] = status(job); return '<span class="status' + (withRing ? ' with' : '') + '" style="--say:' + (tone === 'grey' ? 'var(--ink-soft)' : 'var(--on-' + tone + ')') + '">' + (withRing ? ring(job) : '') + esc(text) + '</span>'; };

function statusDetail(job) {
  const task = job.taskCount > 1 ? 'Design ' + (job.taskIndex + 1) + ' of ' + job.taskCount : '';
  if (job.stage === 'needs-human') return job.resumeStage ? 'while ' + (STAGES[job.resumeStage] || job.resumeStage).toLowerCase() : '';
  if (job.stage === 'design-review' || job.stage === 'design' && isRunning(job)) return task;
  if (isRunning(job)) return job.round > 1 ? 'Round ' + job.round + ' of ' + job.maxRounds : '';
  if (!isReady(job)) return '';
  const other = jobs.find(isRunning);
  return running ? 'Runs after ' + (other ? other.title : 'the current run') : job.runProblem || 'Next: ' + STAGES[job.stage].toLowerCase();
}

const TYPES = { design: ['Design', 'purple'], develop: ['Develop', 'teal'] };
const KINDS = { new: ['New look', 'sky'], extend: ['Same style', 'grey'], redesign: ['Redesign', 'pink'] };
/** From what intake decided. Cards show only what sets a job apart: "UI" and "Same style" are nearly always true. */
function labelsOf(job, all) {
  const has = (surface) => (job.surfaces || []).includes(surface);
  const list = [job.risk === 'high' && ['High risk', 'red'], TYPES[job.type], job.type === 'design' && (all || job.designKind !== 'extend') && KINDS[job.designKind], all && has('ui') && ['UI', 'sky'], has('security') && ['Security', 'green']];
  return list.filter(Boolean).map((l) => chip(...l)).join('');
}
const labels = (job) => { const html = labelsOf(job); return html ? '<div class="labels">' + html + '</div>' : ''; };

function since(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  const text = !(min >= 1) ? 'now' : min < 60 ? min + ' min' : min < 1440 ? Math.floor(min / 60) + ' h' : count(Math.floor(min / 1440), 'day');
  return text.replaceAll(' ', '\u00a0'); // a number and its unit stay on one line
}
const ago = (iso) => since(iso) === 'now' ? 'just now' : since(iso) + '\u00a0ago';
const when = (job) => isRunning(job) || isReady(job) ? 'for ' + (since(job.updatedAt) === 'now' ? 'a moment' : since(job.updatedAt)) : ago(job.updatedAt);
const minutes = (seconds) => seconds < 60 ? 'under 1 min' : Math.round(seconds / 60) + ' min';
const money = (usd) => usd > 0 ? '$' + usd.toFixed(2) : '';
const short = (n) => n >= 999500 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
const tokens = (n) => n > 0 ? short(n) + ' tokens' : '';
const used = (m) => [minutes(m.seconds), tokens(m.tokens), money(m.costUsd)].filter(Boolean).join(', ');

// --- Board and list ----------------------------------------------------------

const command = (text) => '<div class="cmd"><code>' + esc(text) + '</code><button type="button" class="btn icon" data-copy="' + esc(text) + '" aria-label="Copy" title="Copy">' + icon(ICONS.copy) + '</button></div>';
const attributes = (job) => ' data-job="' + esc(job.id) + '"' + (job.id === selected ? ' aria-current="true"' : '');
const title = (job) => '<div class="line">' + ring(job) + '<button type="button" class="name" data-key="' + esc(job.id) + '">' + esc(job.title) + '</button></div>';

/** What can be started without opening the job. */
function quickButton(job) {
  const button = (verb, text) => '<button type="button" class="btn small" data-key="' + esc(job.id) + ':do" data-do="' + verb + '">' + text + '</button>';
  if (running) return '';
  if (job.stage === 'needs-human') return job.resumeStage ? button('retry', 'Try again') : '';
  return isReady(job) ? button('run', icon(ICONS.play) + 'Run') : '';
}

const card = (job) => '<article class="card"' + attributes(job) + '>' + (/^(direction|design)-review$/.test(job.stage) && job.cover ? '<img src="' + esc(job.cover) + '" alt="">' : '') + title(job) + labels(job) +
  '<div class="foot">' + agent(roleOf(job)) + say(job) + (quickButton(job) || '<span class="quiet">' + when(job) + '</span>') + '</div></article>';

const row = (job) => '<article class="row"' + attributes(job) + '><div class="job">' + title(job) + labels(job) + '</div><div class="foot">' + agent(roleOf(job)) + say(job) + '</div>' + (quickButton(job) || '<span class="quiet">' + when(job) + '</span>') + '</article>';

const newest = (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt));
/** Jobs that need the person first, the oldest of them on top. */
const byNeed = (a, b) => isYours(b) - isYours(a) || (isYours(a) ? YOURS.indexOf(a.stage) - YOURS.indexOf(b.stage) || newest(b, a) : newest(a, b));

/** Finished jobs pile up, so only the last ones are shown until the person asks for more. */
function finishedPart(list, draw) {
  const visible = allDone ? list : list.slice(0, HISTORY);
  return visible.map(draw).join('') + (visible.length < list.length ? '<button type="button" class="btn bare" data-more>Show all ' + list.length + '</button>' : '');
}

function boardView(shown) {
  return '<div class="board">' + COLUMNS.map((name) => {
    const list = shown.filter((j) => columnOf(j) === name).sort(byNeed);
    return '<section class="col"><h3>' + name + ' <span class="quiet">' + list.length + '</span></h3>' + (!list.length ? '<p class="quiet">No jobs</p>' : name === 'Done' ? finishedPart(list, card) : list.map(card).join('')) + '</section>';
  }).join('') + '</div>';
}

function listView(shown) {
  const groups = GROUPS.map(([name, test]) => {
    const list = shown.filter(test).sort(byNeed);
    if (!list.length && (view === 'finished' || name !== 'Needs you')) return '';
    return (view === 'finished' ? '' : '<h3>' + name + ' <span class="quiet">' + list.length + '</span></h3>') + (!list.length ? '<p class="quiet">Nothing needs you right now.</p>' : '<div class="group">' + (name === 'Finished' && view !== 'finished' ? finishedPart(list, row) : list.map(row).join('')) + '</div>');
  }).join('');
  return '<div class="list">' + (view === 'finished' ? '<h3>Finished <span class="quiet">' + shown.length + '</span></h3>' : '') + groups + '</div>';
}

function render() {
  document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === view)));
  const words = $('search').value.trim().toLowerCase();
  const shown = jobs.filter((j) => (view !== 'finished' || isFinished(j)) && (j.title + ' ' + j.id).toLowerCase().includes(words));
  const empty = (heading, body) => '<div class="empty"><h3>' + heading + '</h3>' + body + '</div>';
  paint($('main'), !jobs.length ? empty('Start your first job', '<p class="quiet">Write a brief in a Markdown file, then hand it to ds-factory.</p>' + command('npx ds-factory brief <file>'))
    : !shown.length ? (words ? empty('No job matches “' + esc(words) + '”', '<p class="quiet">Search looks at titles and job numbers.</p>') : empty('No job is finished yet', '<p class="quiet">Delivered and rejected jobs appear here.</p>'))
    : view === 'board' ? boardView(shown) : listView(shown));
}

/** Who is working and how many jobs need the person. Without either, one quiet sentence says so. */
function renderLive() {
  const job = jobs.find(isRunning), waiting = jobs.filter(isYours).length;
  $('live').hidden = !job && !running && waiting > 0;
  $('live').disabled = !job;
  $('live').title = job ? 'Open ' + job.title : '';
  $('live-agent').hidden = !job;
  $('live-agent').innerHTML = job ? agent(nowOf(job)) : '';
  $('status').innerHTML = job?.chat ? 'Waiting for your chat' : job ? AGENTS[nowOf(job)][0] + '<span class="wide"> is working</span> <span class="quiet">' + since(job.updatedAt) + '</span>' : running ? 'A run is starting' : 'Nothing to do right now';
  $('needs').hidden = !waiting;
  $('needs').title = 'Show these jobs first';
  $('needs').innerHTML = '<span class="many">' + waiting + '</span><span>' + (waiting === 1 ? '<span class="wide">job </span>needs you' : '<span class="wide">jobs </span>need you') + '</span>';
}

async function poll() {
  try {
    const data = await api('/api/jobs');
    jobs = data.jobs; running = data.running; runningJob = data.runningJob || null;
    document.body.className = running ? 'running' : '';
    $('project').textContent = data.project;
    $('logo').textContent = data.project.slice(0, 1).toUpperCase();
    renderLive();
    render();
    if (selected) await loadDetail();
  } catch (err) {
    document.body.className = 'offline';
    $('live-agent').hidden = $('needs').hidden = $('live').disabled = true;
    $('live').hidden = false;
    $('status').textContent = err instanceof TypeError ? 'Disconnected. Start it again with npx ds-factory dashboard' : err.message;
  }
}

// --- One job, in a panel over the jobs ----------------------------------------

async function openJob(id) {
  if (id !== selected) { detail = null; detailKey = ''; activeFile = null; dropping = false; picked = 'A'; writing = drafts.has(id); $('sheet').innerHTML = ''; }
  selected = id;
  if (!$('sheet').open) $('sheet').showModal();
  if (location.hash.slice(1) !== encodeURIComponent(id)) location.hash = encodeURIComponent(id); // so that Back closes the job
  render();
  try { await loadDetail(); $('sheet').focus(); $('main').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (err) { if (selected === id) closeJob(); toast(err.message, true); }
}

function closeJob() {
  const id = selected;
  selected = detail = null;
  $('sheet').close(); // the content stays, because the panel is still visible while it slides out
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  render();
  if (id) document.querySelector('.name[data-key="' + CSS.escape(id) + '"]')?.focus();
}

/** What the person decides about. When it changes, typed text may no longer fit. */
const stepOf = (job) => job.stage + ' ' + job.taskIndex + ' ' + job.round + ' ' + typeOf(job);

/** Redraws the job, but not while the person types about the step that is shown. */
async function loadDetail() {
  const id = selected;
  const data = await api('/api/jobs/' + encodeURIComponent(id));
  if (id !== selected) return;
  const key = JSON.stringify([data, running, runningJob, jobs.find((j) => j.id === id)?.chat]);
  const moved = detail && stepOf(data.job) !== stepOf(detail.job);
  if (key === detailKey || (writing && detail && !moved)) return;
  detail = data; detailKey = key;
  if (moved) dropping = false;
  if (!data.files.includes(activeFile)) activeFile = null;
  await renderSheet();
  if (moved && $('message')) $('problem').textContent = 'This job moved on. Check that your answer still fits, then send it again.';
}

const part = (heading, body) => '<section class="part">' + (heading ? '<h3>' + heading + '</h3>' : '') + body + '</section>';
const fold = (heading, body) => '<details class="fold"><summary>' + heading + '</summary><div>' + body + '</div></details>';
const isPhone = (shot) => /mobile|phone|small/i.test(shot.rel.split('/').pop());
const shotName = (shot) => shot.rel.split('/').pop().replace(/\.\w+$/, '').replace(/^\d+-/, '').replace(/^./, (c) => c.toUpperCase());
const figure = (shot, caption) => '<figure><a href="' + esc(shot.url) + '" target="_blank" rel="noopener" title="Open in a new tab"><img src="' + esc(shot.url) + '" alt="' + esc(shot.label) + '"></a><figcaption>' + esc(caption) + '</figcaption></figure>';
const currentShots = (job) => job.stage === 'direction-review' ? detail.previews.filter((p) => p.task === 'directions') : job.stage === 'design-review' ? detail.previews.filter((p) => p.task === 'T' + (job.taskIndex + 1)).sort((a, b) => isPhone(a) - isPhone(b)) : job.stage === 'final-review' ? detail.previews.filter((p) => p.task === 'round-' + job.round) : [];
/** Two whole pages side by side, or all parts of long ones. */
const screens = (shots) => '<div class="screens' + (shots.length === 2 && !isPhone(shots[0]) && isPhone(shots[1]) ? ' mixed' : '') + '">' + shots.map((p) => figure(p, shotName(p))).join('') + '</div>';
const photosNote = () => detail.missingPhotos.length ? '<p class="quiet hint">' + (detail.missingPhotos.length === 1 ? 'A photo is' : 'Photos are') + ' still missing, and a placeholder is shown: ' + esc(detail.missingPhotos.join(', ')) + '</p>' : '';
const cli = (job, verb, text) => command('npx ds-factory ' + verb + ' ' + shortId(job) + (text ? ' -m "' + text + '"' : ''));
const goal = (text) => '<p class="goal"><span class="quiet">Done when</span>' + esc(text) + '</p>';

const tasksView = (tasks) => tasks.map((t, i) => '<div class="task"><h4>' + (i + 1) + '. ' + esc(t.title) + '<span>' + esc((t.app_routes || []).join(', ')) + '</span></h4><p>' + esc(t.goal) + '</p>' + goal(t.done_when) + '</div>').join('');
/** The plan as a list that a person can read, instead of the file with its JSON block. */
const planView = () => (detail.summary.length ? '<ul class="points">' + detail.summary.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ul>' : '') + tasksView(detail.tasks);

/** Where the icons come from, and the one moving effect, because the person approves both with the plan. */
function lookView(job) {
  const { icons, effect } = detail.look;
  if (!icons && !effect) return '';
  const line = (name, text) => text ? '<p class="goal"><span class="quiet">' + name + '</span>' + esc(text) + '</p>' : '';
  return (icons ? part('Icons', '<p>' + esc(icons) + '</p>') : '') +
    (effect ? part('Moving effect', '<p class="quiet hint">The builder makes this in code. The design shows only the still version.</p><div class="task"><h4>' + esc(effect.where) + '</h4><p>' + esc(effect.looks) + '</p>' + line('Moves', effect.moves) + line('Mouse', effect.mouse) + line('Still', effect.still) + '</div>') : '');
}

const directionShot = (id) => detail.previews.find((p) => p.task === 'directions' && p.rel.split('/').pop().startsWith(id + '.'));
/** The real pages, for designs made with ds-designer. The pictures below show them standing still. */
const liveButton = () => detail.html ? '<p style="margin-bottom:14px"><button type="button" class="btn" data-key="open-live" data-live>' + icon(ICONS.open) + 'Open live</button></p>' : '';

/** Three small pictures to compare, and the chosen one large. */
function directionsView() {
  const list = detail.directions, now = list.find((d) => d.id === picked) || list[0], shot = now && directionShot(now.id);
  if (!now) return part('Three directions', '<p>The notes of the designer could not be read. Request changes to get new directions.</p>');
  return part('Three directions', '<p class="quiet hint">Rough layouts of the first screen. Only the one that you pick is finished.</p><div class="pick" role="group" aria-label="Directions">' +
    list.map((d) => { const s = directionShot(d.id); return '<button type="button" data-pick="' + esc(d.id) + '" aria-pressed="' + (d === now) + '">' + (s ? '<img src="' + esc(s.url) + '" alt="">' : '') + '<span>' + esc(d.id) + ': ' + esc(d.name) + '</span></button>'; }).join('') + '</div><p style="margin-bottom:12px">' + esc(now.idea) + '</p>' + liveButton() +
    (shot ? '<figure class="big"><a href="' + esc(shot.url) + '" target="_blank" rel="noopener" title="Open in a new tab"><img src="' + esc(shot.url) + '" alt="Direction ' + esc(now.id) + '"></a></figure>' : ''));
}

const ART_BY = { you: ['Yours', 'green'], agent: ['Generated', 'sky'], reference: ['From your references', 'grey'] };
/** The pictures that the plan asks for. A design tool cannot draw them, so the person can add them here. */
function artworkView(job) {
  if (!detail.artwork.length || !(/-review$/.test(job.stage) || stageOf(job) === 'design' && job.id !== runningJob)) return '';
  const missing = detail.artwork.some((a) => !a.url);
  return part('Pictures', (missing ? '<p class="quiet hint">Add your own for the best result. ' + (detail.html ? 'The design shows a placeholder for a missing one.' : 'If one is missing, the designer generates it when it has an image tool. Otherwise it leaves a marked placeholder.') + '</p>' : '') +
    detail.artwork.map((a) => '<div class="art">' + (a.url ? '<img src="' + esc(a.url) + '" alt="' + esc(a.shows) + '">' : '<span class="hole">' + icon(ICONS.picture) + '</span>') +
      '<div><b>' + esc(a.shows) + '</b><div class="labels">' + chip(...(a.url ? ART_BY[a.by] : ['Missing', 'amber'])) + '<span class="quiet">' + esc(a.size.replace('x', ' × ')) + '</span></div></div>' +
      '<div class="do">' + (a.url ? '' : '<button type="button" class="btn small bare" data-copy="' + esc(a.prompt) + '" data-said="The description is copied. Paste it into an image generator." title="Copy a description for an image generator">Copy prompt</button>') +
      '<label class="btn small">' + (a.url ? 'Replace' : 'Add picture') + '<input class="unseen" type="file" accept="image/png,image/jpeg,image/webp" data-art="' + esc(a.name) + '" aria-label="' + (a.url ? 'Replace' : 'Add') + ' picture: ' + esc(a.shows) + '"></label></div></div>').join(''));
}

/** The agents work in a chat of the person, and none has picked up this job yet. */
const chatView = (chat) => chat ? part(chat.goOn ? 'Go on in your chat' : 'Start in a new chat', '<p>' + (chat.full ? 'The chat that led this job is full. The job is saved. Open a new chat in this project and paste this line:' : chat.goOn ? 'Write “go on” in the chat that leads this job. If you closed it, open a new chat in this project and paste this line:' : 'The agents work in your chat. Open a new chat in this project and paste this line:') + '</p>' + command(chat.message)) : '';

/** A Flutter app is not opened in the browser, so the person starts it. */
const phoneView = (job) => '<p>See the app on an emulator or a phone before you approve. No agent has seen it. Run in the project folder:</p>' + (/^flutter /.test(job.phoneStart || '') ? command(job.phoneStart) : job.phoneStart ? '<p>' + esc(job.phoneStart) + '.</p>' : '') + command('cd "' + detail.app + '"') + command('flutter run');

/** What the decision is about. */
function workOf(job) {
  if (job.stage === 'direction-review') return directionsView();
  if (job.stage === 'plan-review') return (job.missing?.length ? part('Needed before the build', '<p class="quiet hint">This computer does not have it yet. You can install it while the design is made.</p>' + job.missing.map((m) => '<p>' + esc(m.what + '. ' + m.fix) + '</p>').join('')) : '') + part('Plan', (typeOf(job) === 'develop' ? '<p class="quiet" style="margin-bottom:10px">This job has no design step: after you approve, the agents build it.</p>' : '') + planView()) + lookView(job);
  if (job.stage === 'design-review') {
    const task = detail.tasks[job.taskIndex], shots = currentShots(job);
    return part('Design ' + (job.taskIndex + 1) + ' of ' + detail.tasks.length + (task ? ': ' + esc(task.title) : ''),
      liveButton() + photosNote() + (shots.length ? screens(shots) : '<p>This design has no screens.</p>') + (task ? goal(task.done_when) : '') +
      (detail.critic ? '<div class="critic">' + agent('reviewer-design') + '<p>The critic ' + esc(detail.critic) + '.' + (detail.movement ? '<br>' + esc(detail.movement) : '') + '</p></div>' : ''));
  }
  if (job.stage === 'final-review') {
    const shots = currentShots(job), design = detail.previews.filter((p) => /^T\d+$/.test(p.task));
    return part('The finished app', '<p class="quiet hint">All checks passed. After you approve, this is delivered.</p>' + photosNote() + (shots.length ? screens(shots) : detail.app ? phoneView(job) : '<p>There are no pictures, because this app is not opened in a browser. Look at it yourself before you approve: ' + esc(job.worktree) + '</p>')) +
      (design.length ? part('', fold('The design that you approved', liveButton() + screens(design))) : '');
  }
  if (job.stage === 'needs-info') return part('The agents ask', '<p style="white-space:pre-line">' + esc(job.question) + '</p>' + (job.source === 'github' ? '<p class="quiet hint">You can answer here or on the GitHub issue.</p>' : ''));
  if (job.stage === 'needs-human') {
    return '<section class="part"><div class="stop"><p>' + esc(reasonOf(job)) + '</p></div>' + (job.question ? '<p style="margin-top:12px;white-space:pre-line">' + esc(job.question) + '</p>' : '') + (job.error ? fold('Technical details', '<pre>' + esc(job.error) + '</pre>') : '') +
      fold('Other ways to go on', '<p class="quiet">' + (typeOf(job) === 'develop' ? 'Plan it again' : 'Start the design again') + ':</p>' + cli(job, 'redesign', 'what to change')) + '</section>';
  }
  if (job.stage === 'rejected') return part('Why it was rejected', '<p>' + esc(reasonOf(job)) + '</p>');
  if (job.stage === 'done' && photosNote()) return part('Photos', photosNote()) + part('Plan', planView());
  return detail.tasks.length ? part('Plan', planView()) : part('', '<p class="quiet">The agents have not made a plan yet.</p>');
}

const button = (act, text, css) => '<button type="button" class="btn ' + (css || '') + '" data-act="' + act + '">' + text + '</button>';
/** Before this there is nothing that the builder could fix. */
const canFeedback = (job) => job.stage === 'needs-human' && Boolean(typeOf(job) === 'develop' ? job.planHash : job.designHash);

const dropView = (job) => isYours(job) ? part('', fold('Drop this job', '<p class="quiet">The code that the agents wrote for it is deleted. The plan, the design and the reports stay in the job folder.</p><p style="margin-top:10px">' + button('drop', 'Drop the job', 'small') + '</p>')) : '';

/** The decisions, in the footer together with the text box. */
function actionsOf(job) {
  if (isRunning(job)) return job.stage === 'delivering' ? '' : button('stop', icon(ICONS.close) + 'Stop', 'apart');
  if (job.stage === 'needs-info') return button('write', 'Answer', 'go');
  if (job.stage === 'direction-review' && detail.directions.length) {
    return button(running ? 'approve' : 'approve-run', icon(ICONS.check) + 'Pick ' + picked + (running ? '' : ' and run'), 'go') + (running ? '' : button('approve', 'Pick ' + picked + ' only')) + button('write', 'Write a note or ask for others', 'apart');
  }
  if (job.stage === 'direction-review') return button('write', 'Request changes', 'go');
  if (/^(plan|design|final)-review$/.test(job.stage)) {
    return button(running ? 'approve' : 'approve-run', icon(ICONS.check) + (running ? 'Approve' : job.stage === 'final-review' ? 'Approve and deliver' : 'Approve and run'), 'go') + (running ? '' : button('approve', 'Approve only')) + button('write', 'Request changes', 'apart');
  }
  if (job.stage === 'needs-human') {
    const wait = job.resumeStage && running ? '<span class="quiet">You can try again when the current run has ended.</span>' : '';
    return (job.resumeStage && !running ? button('retry', 'Try again', 'go') : wait) + (canFeedback(job) ? button('write', 'Give feedback', 'apart') : '');
  }
  return isReady(job) && !running ? button('run', icon(ICONS.play) + 'Run', 'go') : '';
}

/** The critic writes one file for each check of a design: "design/T1/critique-2.md". */
const critique = (file) => /^design\/T(\d+)\/critique-(\d+)\.md$/.exec(file);
const docKey = (file) => critique(file) ? 'critique.md' : file.split('/').pop();

function docName(file) {
  const c = critique(file);
  if (c) return 'Design ' + c[1] + ' critic' + (c[2] > 1 ? ' ' + c[2] : '');
  const [dir, name] = file.includes('/') ? file.split('/') : ['', file];
  const doc = DOCS[name]?.[0] || name;
  return dir ? dir.replace('round-', 'Round ') + ' ' + doc : doc;
}

const WRITER = { 'intake.md': 'intake', 'plan.md': 'planner', 'spec.md': 'spec-writer', 'build.md': 'builder', 'decision.md': 'approver', 'review-code.md': 'reviewer-code', 'review-design.md': 'reviewer-design', 'critique.md': 'reviewer-design' };

/** Which file this is, who wrote it, and the way to the other files. */
function fileHead(job) {
  const role = WRITER[docKey(activeFile)], run = activeFile.includes('/') ? null : job.metrics.findLast((m) => m.role === role);
  const at = run && Date.parse(run.startedAt) + run.seconds * 1000;
  return (detail.files.length > 1 ? '<nav class="pages" aria-label="Files">' + detail.files.map((f) => '<button type="button" data-file="' + esc(f) + '"' + (f === activeFile ? ' aria-current="true"' : '') + '>' + esc(docName(f)) + '</button>').join('') + '</nav>' : '') +
    '<h2 class="doc-title' + (detail.files.length > 1 ? ' unseen' : '') + '" id="sheet-title">' + esc(docName(activeFile)) + '</h2><div class="by">' + (role ? agent(role) + '<span>' + AGENTS[role][0] + (at ? ', ' + ago(new Date(at).toISOString()) : '') + '</span>' : '<span>Checked by ds-factory</span>') + '<span id="verdict"></span></div>';
}

function filesOf(job) {
  const shown = currentShots(job).map((p) => p.rel), others = detail.previews.filter((p) => !shown.includes(p.rel));
  if (!detail.files.length && !others.length) return '';
  return part('Files', (detail.files.length ? '<div class="files">' + detail.files.map((f) => '<button type="button" data-file="' + esc(f) + '">' + icon(ICONS.file) + '<b>' + esc(docName(f)) + '</b><span>' + (DOCS[docKey(f)]?.[1] || '') + '</span>' + icon(ICONS.next) + '</button>').join('') + '</div>' : '') +
    (others.length ? '<div class="screens more">' + others.map((p) => figure(p, p.task.replace('round-', 'Round ').replace(/^T(\d+)$/, 'Design $1').replace('directions', 'Direction') + (p.task === 'directions' ? ' ' : ', ') + shotName(p))).join('') + '</div>' : ''));
}

/** Which agent used how much, in the order in which they first worked. */
function tokensOf(job) {
  const total = job.metrics.reduce((sum, m) => sum + (m.tokens || 0), 0), silent = job.metrics.filter((m) => !m.tokens).length;
  if (!total) return '';
  const rows = [...new Set(job.metrics.map((m) => m.role))].map((role) => {
    const runs = job.metrics.filter((m) => m.role === role), sum = runs.reduce((all, m) => all + (m.tokens || 0), 0), share = Math.round(sum / total * 100);
    return '<tr><th scope="row">' + agent(role) + (AGENTS[role]?.[0] || esc(role)) + '</th><td>' + runs.length + '</td><td>' + (sum ? short(sum) : 'unknown') + '</td><td>' + (!sum ? '' : share ? share + '%' : 'under 1%') + '</td></tr>';
  }).join('');
  return part('Tokens', '<table class="use"><thead><tr><th scope="col">Agent</th><th scope="col">Runs</th><th scope="col">Tokens</th><th scope="col">Share</th></tr></thead><tbody>' + rows + '</tbody></table><p class="quiet hint">Every step sends the conversation again. Most providers charge less for those repeated tokens, and they are included here.' + (silent ? ' ' + silent + (silent === 1 ? ' run' : ' runs') + ' reported no tokens.' : '') + '</p>');
}

/** Where an approval came from. In a chat an agent types the command, so the person can see here whether it was told to. */
const VIA = { dashboard: 'in this dashboard', terminal: 'in a terminal', chat: 'through a chat with an agent' };

/** What the agents did and what the person told them, newest first. */
function activityOf(job, info) {
  const entry = (who, name, when, text, note) => '<li>' + who + '<div><b>' + esc(name) + '</b><span class="quiet">' + when + '</span><p>' + esc(text) + (note ? ' <span class="quiet">(' + note + ')</span>' : '') + '</p></div></li>';
  const events = job.metrics.map((m) => {
    const a = AGENTS[m.role] || [m.role, 'sp', 'Worked on the job', ''];
    const at = Date.parse(m.startedAt) + m.seconds * 1000;
    return { at: at || 0, html: entry(agent(m.role), a[0], at ? ago(new Date(at).toISOString()) : '', a[2], used(m)) };
  }).concat((job.decisions || []).map((d) => ({ at: Date.parse(d.at), html: entry(YOU, 'You', ago(d.at), 'Approved ' + d.what.replace(/^design T/, 'design ') + ' ' + VIA[d.via]) })), detail.messages.map((m) => ({ at: Date.parse(m.at), html: entry(YOU, 'You', m.about + ', ' + ago(m.at), m.text) }))).sort((a, b) => b.at - a.at);
  const now = isRunning(job) && !info.chat ? entry(agent(nowOf(info)), AGENTS[nowOf(info)][0], 'working now', workingOn(info) + ', ' + since(info.updatedAt)) : '';
  return part('Activity', now || events.length ? '<ul class="feed">' + now + events.map((e) => e.html).join('') + '</ul>' : '<p class="quiet">No agent has worked on this job yet.</p>');
}

const field = (name, value) => value ? '<div><dt>' + name + '</dt><dd>' + value + '</dd></div>' : '';

function renderSheet() {
  const job = detail.job, info = jobs.find((j) => j.id === job.id) || { ...job, taskCount: detail.tasks.length };
  const actions = actionsOf(job), typed = $('message')?.value, top = document.querySelector('.in')?.scrollTop || 0;
  const canWrite = dropping || /-review$/.test(job.stage) || job.stage === 'needs-info' || canFeedback(job);
  const choosing = job.stage === 'direction-review' && detail.directions.length > 0;
  const hint = dropping ? 'Write why you drop this job' : job.stage === 'needs-info' ? 'Write your answer' : choosing ? 'Write a note for the one that you pick, or what new directions should do differently' : job.stage === 'direction-review' ? 'Write what the new directions should do differently' : canFeedback(job) || job.stage === 'final-review' ? 'Tell the builder what to fix' : 'Write what should change';
  const send = dropping ? button('send-drop', 'Drop the job', 'go')
    : choosing ? button(running ? 'approve-note' : 'approve-note-run', 'Pick ' + picked + ' with this note', 'go') + button(running ? 'send' : 'send-run', 'Ask for others')
    : running ? button('send', 'Send', 'go') : button('send-run', 'Send and run', 'go') + button('send', 'Send only');
  const problem = '<p class="problem" id="problem" role="alert"></p>';
  const pr = /^https:\/\//.test(job.prUrl || '') ? '<a href="' + esc(job.prUrl) + '" target="_blank" rel="noopener">Open pull request</a>' : '';
  const type = (job.typeBy === 'you' ? 'You chose ' : 'Intake chose ') + typeOf(job) + (job.typeBy !== 'you' && job.typeReason ? ': ' + job.typeReason : '');
  const role = AGENTS[roleOf(info)];
  $('sheet').innerHTML = '<div class="bar">' + (activeFile ? '<button type="button" class="back" data-back>' + icon(ICONS.back) + '<span>' + esc(job.title) + '</span></button>' : '<span class="quiet">Job ' + esc(shortId(job)) + '</span>') +
    '<button type="button" class="tool" data-close aria-label="Close" title="Close">' + icon(ICONS.close) + '</button></div>' +
    '<div class="in">' + (activeFile ? fileHead(job) + '<div class="page" id="viewer"></div></div>' : '<h2 id="sheet-title">' + esc(job.title) + '</h2><div class="body"><dl class="fields">' +
    field('Status', say(info, true) + '<span class="quiet">' + esc(statusDetail(info)) + '</span>') + field(/-review$/.test(job.stage) ? 'Made by' : isFinished(job) ? 'Last agent' : 'Agent', agent(roleOf(info)) + role[0]) + field('Labels', labelsOf(info, true)) +
    field('Used so far', info.seconds ? used(info) : '') + field('Issue', job.issue ? esc(job.issue) : '') + field('Delivery', pr) + '</dl>' + (job.stage === 'plan-review' ? '<div class="type"><span class="quiet">' + esc(type) + '</span>' + button('type', 'Make it a ' + otherType(job) + ' job', 'small') + '</div>' : '') +
    '<div class="work">' + chatView(info.chat) + workOf(job) + artworkView(job) + dropView(job) + '</div><div class="more-info">' + filesOf(job) + tokensOf(job) + activityOf(job, info) + '</div></div></div>') +
    (!activeFile && (canWrite || actions) ? '<div class="foot-bar">' + problem + (canWrite ? '<textarea id="message" aria-label="' + hint + '" placeholder="' + hint + '"></textarea><div class="send">' + send + button('cancel', 'Cancel', 'bare apart') + '</div>' : '') + (actions ? '<div class="choices">' + actions + '</div>' : '') + '</div>' : '');
  document.querySelector('.in').scrollTop = top;
  if ($('message')) $('message').value = typed ?? drafts.get(job.id) ?? '';
  showWriting(writing && canWrite);
  return loadFile();
}

// --- Files as pages -----------------------------------------------------------

/** Text from an agent: always escaped first, then a few safe marks are added. */
const inline = (text) => String(text).split(/(\x60[^\x60]+\x60)/).map((piece, i) => i % 2 ? '<code>' + esc(piece.slice(1, -1)) + '</code>' : esc(piece)
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')).join('');

const RISKS = { low: ['Low risk', 'grey'], medium: ['Medium risk', 'amber'], high: ['High risk', 'red'] };
const sentence = (text) => String(text).trim().replace(/^./, (c) => c.toUpperCase()).replace(/([^.!?])$/, '$1.');

/** The answer of intake. Its decision is said only when it was not a plain yes. */
function intakeView(data) {
  const has = (surface) => (data.surfaces || []).includes(surface);
  const chips = [TYPES[data.type], data.type !== 'develop' && KINDS[data.design_kind], has('ui') && ['UI', 'sky'], has('security') && ['Security', 'green'], RISKS[data.risk]].filter(Boolean).map((l) => chip(...l)).join('');
  return (data.decision === 'REJECT' ? '<div class="stop"><p>' + esc(sentence(data.reason || 'This request was rejected.')) + '</p></div>' : '') +
    (data.scope ? '<p class="lead">' + esc(sentence(data.scope)) + '</p>' : '') + (chips ? '<div class="labels">' + chips + '</div>' : '') +
    (data.type && data.type_reason ? '<p class="why"><span class="quiet">Why a ' + esc(data.type) + ' job:</span> ' + esc(sentence(data.type_reason)) + '</p>' : '') +
    (data.questions?.length ? '<h3>Questions for you</h3><ul>' + data.questions.map((q) => '<li>' + esc(q) + '</li>').join('') + '</ul>' : '');
}

/** The data block of a file is for ds-factory. The person gets the same content as a list. */
function dataView(source) {
  const raw = '<pre>' + esc(source) + '</pre>';
  let data;
  try { data = JSON.parse(source); } catch { return raw; }
  if (Array.isArray(data?.tasks)) return tasksView(data.tasks);
  if (typeof data?.decision === 'string') return intakeView(data);
  const entries = Object.entries(data || {}).filter(([, v]) => v !== '' && v !== null && !(Array.isArray(v) && !v.length));
  if (Array.isArray(data) || entries.some(([, v]) => typeof v === 'object' && !Array.isArray(v) || Array.isArray(v) && v.some((x) => typeof x === 'object'))) return '<details><summary>Technical details</summary>' + raw + '</details>';
  return '<dl class="facts">' + entries.map(([k, v]) => '<dt>' + esc(k.replaceAll('_', ' ')) + '</dt><dd>' + esc(Array.isArray(v) ? v.join(', ') : v) + '</dd>').join('') + '</dl>';
}

/** The parts of Markdown that the agents use. Everything else stays plain text. */
function pageOf(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/, FENCE = /^\s*(\x60{3,}|~{3,})\s*(\w*)/, HEAD = /^(#{1,6})\s+(.*)$/, RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  const html = [];
  let verdict = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim() || RULE.test(line)) continue;
    if ((m = FENCE.exec(line))) {
      const body = [];
      while (++i < lines.length && !lines[i].trim().startsWith(m[1])) body.push(lines[i]);
      html.push(m[2].toLowerCase() === 'json' ? dataView(body.join('\n')) : '<pre>' + esc(body.join('\n')) + '</pre>');
    } else if ((m = HEAD.exec(line))) html.push('<h' + (m[1].length < 3 ? 3 : 4) + '>' + inline(m[2]) + '</h' + (m[1].length < 3 ? 3 : 4) + '>');
    else if ((m = /^\s*(VERDICT|DECISION|Status):\s*([A-Z]+)\s*$/.exec(line))) verdict = m[2];
    else if (line.includes('|') && /^[\s|:-]*-[\s|:-]*$/.test(lines[i + 1] || '')) {
      const head = cells(line), rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      i--;
      html.push('<div class="table"><table><thead><tr>' + head.map((c) => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' + rows.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>');
    } else if ((m = LIST.exec(line))) {
      const ordered = /\d/.test(m[2]), items = [];
      for (; i < lines.length && (LIST.test(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i]) && !FENCE.test(lines[i]))); i++) {
        const item = LIST.exec(lines[i]);
        if (item) items.push({ depth: Math.min(3, Math.floor(item[1].length / 2)), text: item[3] });
        else items.at(-1).text += ' ' + lines[i].trim();
      }
      i--;
      html.push('<' + (ordered ? 'ol' : 'ul') + '>' + items.map((x) => '<li' + (x.depth ? ' style="margin-left:' + x.depth * 18 + 'px"' : '') + '>' + inline(x.text) + '</li>').join('') + '</' + (ordered ? 'ol' : 'ul') + '>');
    } else {
      const text = [line.replace(/^\s*>\s?/, '')];
      while (i + 1 < lines.length && lines[i + 1].trim() && ![LIST, FENCE, HEAD, RULE].some((r) => r.test(lines[i + 1])) && !lines[i + 1].includes('|')) text.push(lines[++i].replace(/^\s*>\s?/, ''));
      html.push('<p>' + inline(text.join(' ')) + '</p>');
    }
  }
  // The title of the page already says what a first "Summary" heading would.
  if (/^<h3>Summary<\/h3>$/.test(html[0] || '')) html.shift();
  return { html: html.join(''), verdict };
}

const VERDICTS = { PASS: ['Passed', 'green'], APPROVE: ['Approved', 'green'], FAIL: ['Failed', 'red'], CHANGES: ['Changes needed', 'red'], ESCALATE: ['Asks you to decide', 'amber'] };

async function loadFile() {
  const file = activeFile;
  if (!file || !$('viewer')) return;
  let html = '<p>This file could not be loaded.</p>', verdict = '';
  try {
    const res = await fetch('/files/' + encodeURIComponent(selected) + '/' + file.split('/').map(encodeURIComponent).join('/'));
    if (res.ok) {
      const page = pageOf(await res.text());
      const intake = file === 'intake.md' && page.html.indexOf('<p class="lead">');
      // Intake writes its notes first, but what will be done matters more.
      html = intake > 0 ? page.html.slice(intake) + '<h3>Notes</h3>' + page.html.slice(0, intake) : page.html || '<p class="quiet">This file is empty.</p>';
      verdict = page.verdict;
    }
  } catch { /* the message above says it */ }
  if (file !== activeFile || !$('viewer')) return;
  $('viewer').innerHTML = html;
  const [text, tone] = VERDICTS[verdict] || [];
  $('verdict').outerHTML = text ? '<span class="status" style="--say:var(--on-' + tone + ')">' + text + '</span>' : '';
}

let toastTimer;
function toast(text, bad = false) {
  const el = $('toast');
  if (el.matches(':popover-open')) el.hidePopover();
  el.className = bad ? 'toast bad' : 'toast';
  el.innerHTML = '<i></i><span>' + esc(text) + '</span>';
  el.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.hidePopover(), 7000);
}

/** While the person writes, the panel offers only sending or cancelling, so that text is never lost by approving. */
function showWriting(on) {
  writing = on;
  $('sheet').classList.toggle('writing', on);
  $('sheet').querySelectorAll('.send [data-act]:not([data-act="cancel"])').forEach((b) => { b.disabled = !$('message').value.trim(); });
}

async function act(name) {
  if (name === 'write') { showWriting(true); $('message').focus(); return; }
  if (name === 'drop') { dropping = true; await renderSheet(); showWriting(true); $('message').focus(); return; }
  if (name === 'cancel') {
    drafts.delete(selected); $('message').value = ''; $('problem').textContent = ''; showWriting(false);
    if (dropping) { dropping = false; await renderSheet(); }
    await loadDetail();
    return;
  }
  if (name === 'stop' && !confirm('Stop the agents that work on this job now? What they saved stays, and you can go on later.')) return;
  const text = $('message')?.value.trim() || '';
  if (/^send|note/.test(name) && !text) return;
  const id = selected, heading = detail.job.title, step = stepOf(detail.job);
  const shown = () => selected === id; // the person may have opened another job while waiting
  const lock = (on) => $('sheet').querySelectorAll('[data-act]').forEach((b) => { b.disabled = on; }); // showWriting() sets them again
  lock(true);
  try {
    const now = await api('/api/jobs/' + encodeURIComponent(id));
    if (name !== 'stop' && stepOf(now.job) !== step) { if (shown()) await loadDetail(); return; }
    const verb = name.startsWith('approve') ? 'approve' : name === 'type' ? 'request-changes' : name === 'send-drop' ? 'reject' : name.startsWith('send') ? canFeedback(now.job) ? 'feedback' : now.job.stage === 'needs-info' ? 'reply' : 'request-changes' : name;
    const body = { ...(name.endsWith('-run') ? { run: true } : {}), ...(name.startsWith('approve') && now.job.stage === 'direction-review' ? { pick: picked, ...(name.includes('note') ? { note: text } : {}) } : name === 'type' ? { message: text, type: otherType(now.job) } : name.startsWith('send') ? { message: text } : {}) };
    const res = await post(id, verb, body);
    drafts.delete(id);
    if (shown()) closeJob();
    toast(res.message);
    await poll();
  } catch (err) {
    if (shown() && $('problem')) $('problem').textContent = err.message;
    else toast(heading + ': ' + err.message, true);
  } finally {
    if (shown()) { lock(false); if ($('message')) showWriting(writing); }
  }
}

/** A picture for the design. The text that the person typed stays. */
async function addPicture(input) {
  const id = selected, file = input.files[0];
  if (!file) return;
  input.disabled = true;
  try {
    toast((await api('/api/jobs/' + encodeURIComponent(id) + '/artwork/' + input.dataset.art, { method: 'POST', body: file })).message);
    const data = await api('/api/jobs/' + encodeURIComponent(id));
    if (selected === id) { detail = data; detailKey = ''; await renderSheet(); }
  } catch (err) {
    toast(err.message, true);
    input.disabled = false;
    input.value = '';
  }
}

/** The tab is opened first, because a browser blocks one that opens after waiting. */
async function openLive(control) {
  const id = selected, tab = window.open('', '_blank');
  control.disabled = true;
  try {
    const { url } = await post(id, 'live', { pick: picked });
    if (!tab) throw new Error('Your browser blocked the new tab. Open ' + url);
    tab.opener = null;
    tab.location.replace(url);
  } catch (err) {
    tab?.close();
    toast(err.message, true);
  }
  control.disabled = false;
}

/** Run or retry straight from a card. */
async function quick(control) {
  const id = control.closest('[data-job]').dataset.job;
  control.disabled = true;
  try {
    toast((await post(id, control.dataset.do, {})).message);
  } catch (err) {
    toast(err.message, true);
  }
  control.disabled = false;
  await poll();
}

/** The backdrop belongs to the dialog element, so only the position tells it from the panel. */
const beside = (e) => e.target === $('sheet') && e.clientX < $('sheet').getBoundingClientRect().left;
let listTop = 0; // where the person was before opening a file
let pressedBeside = false; // a selection that is dragged out of the panel must not close it
document.addEventListener('pointerdown', (e) => { pressedBeside = beside(e); });
document.addEventListener('input', (e) => {
  if (e.target.id !== 'message') return;
  if (e.target.value.trim()) drafts.set(selected, e.target.value);
  else drafts.delete(selected);
  $('problem').textContent = '';
  showWriting(writing || Boolean(e.target.value.trim()));
});
document.addEventListener('change', (e) => { if (e.target.dataset.art) addPicture(e.target); });
document.addEventListener('click', (e) => {
  const hit = (name) => e.target.closest('[data-' + name + ']');
  if (hit('do')) quick(hit('do'));
  else if (hit('job')) openJob(hit('job').dataset.job);
  else if (e.target.closest('#live')) { if (runningJob) openJob(runningJob); }
  else if (e.target.closest('#needs')) { view = 'list'; localStorage.setItem('ds-factory-view', view); render(); $('main').scrollTop = 0; }
  else if (hit('pick')) { picked = hit('pick').dataset.pick; renderSheet(); $('sheet').querySelector('[data-pick="' + picked + '"]').focus({ preventScroll: true }); }
  else if (hit('live')) openLive(hit('live'));
  else if (hit('act')) act(hit('act').dataset.act);
  else if (hit('view')) { view = hit('view').dataset.view; localStorage.setItem('ds-factory-view', view); render(); }
  else if (hit('more')) { allDone = true; render(); }
  else if (hit('copy')) navigator.clipboard.writeText(hit('copy').dataset.copy).then(() => toast(hit('copy').dataset.said || 'Copied: ' + hit('copy').dataset.copy), () => toast('Your browser blocked copying.', true));
  else if (hit('file')) { if (!activeFile) listTop = document.querySelector('.in').scrollTop; activeFile = hit('file').dataset.file; renderSheet(); document.querySelector('.in').scrollTop = 0; ($('sheet').querySelector('.pages [aria-current]') || $('sheet').querySelector('.back')).focus(); }
  else if (hit('back')) {
    const file = activeFile;
    activeFile = null;
    renderSheet();
    document.querySelector('.in').scrollTop = listTop;
    $('sheet').querySelector('[data-file="' + CSS.escape(file) + '"]')?.focus({ preventScroll: true });
  } else if (hit('close') || (pressedBeside && beside(e))) closeJob();
});
document.addEventListener('keydown', (e) => {
  if (e.target.id === 'message' && e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('sheet').querySelector('.send [data-act^="approve"]')) act($('sheet').querySelector('.send .btn').dataset.act); // text for a direction can mean two things
});
$('sheet').addEventListener('cancel', (e) => { e.preventDefault(); closeJob(); }); // Escape
/** Back and Forward of the browser, and a reload on an open job. */
function followAddress() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (id && id !== selected) openJob(id);
  else if (!id && selected) closeJob();
}
window.addEventListener('hashchange', followAddress);
$('search').addEventListener('input', render);
poll().then(followAddress);
setInterval(poll, 5000);
</script>
</body>
</html>
`;
