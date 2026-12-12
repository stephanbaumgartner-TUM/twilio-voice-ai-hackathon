// @ts-check
import { publicView } from "./reports.js";

// The HTML of the shift report and of the live page. Inline CSS, inline SVG, no framework, nothing loaded from
// another server. Everything shown is a number, a signal phrase or one of our fixed sentences.

/** @param {string} text */
export const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (char) => /** @type {Record<string, string>} */ ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);

/**
 * The mood curve as SVG markup. Written without outside references, because the live page embeds the source of
 * this function and draws the same chart in the browser.
 *
 * @param {number} startMood Mood before the first round, shown as a faint dot.
 * @param {{ mood: number, change: number }[]} rounds One point per round.
 * @param {number} slots How many rounds the horizontal axis has room for (at least the number of rounds).
 * @param {{ round: number, secondMood: number | null } | null} [rewind] The replay of the worst round: a second, differently shaped
 *   marker (a diamond with a dashed line from the mood before that round) where the second answer would have left the customer.
 */
export function moodChart(startMood, rounds, slots, rewind = null) {
  const width = 320;
  const height = 190;
  const left = 30;
  const right = 12;
  const top = 12;
  const bottom = 28;
  const span = Math.max(slots, rounds.length, 1);
  /** @param {number} index */
  const x = (index) => left + (index * (width - left - right)) / span;
  /** @param {number} mood */
  const y = (mood) => top + ((10 - Math.min(10, Math.max(0, mood))) * (height - top - bottom)) / 10;
  const points = [{ mood: startMood, change: 0 }, ...rounds];
  const line = points.map((point, index) => `${x(index).toFixed(1)},${y(point.mood).toFixed(1)}`).join(" ");
  let grid = "";
  for (const level of [0, 2, 5, 10]) {
    grid += `<line class="grid${level === 2 ? " goal" : ""}" x1="${left}" x2="${width - right}" y1="${y(level).toFixed(1)}" y2="${y(level).toFixed(1)}"/>`;
    grid += `<text class="axis" x="${left - 5}" y="${(y(level) + 3.5).toFixed(1)}" text-anchor="end">${level}</text>`;
  }
  let dots = `<circle class="start" cx="${x(0).toFixed(1)}" cy="${y(startMood).toFixed(1)}" r="3"><title>Start: mood ${startMood}</title></circle>`;
  rounds.forEach((round, index) => {
    const kind = round.change < 0 ? "calmer" : round.change > 0 ? "angrier" : "same";
    dots += `<circle class="pt ${kind}" cx="${x(index + 1).toFixed(1)}" cy="${y(round.mood).toFixed(1)}" r="5"><title>Round ${index + 1}: mood ${round.mood}</title></circle>`;
    dots += `<text class="axis" x="${x(index + 1).toFixed(1)}" y="${height - 10}" text-anchor="middle">${index + 1}</text>`;
  });
  let retry = "";
  if (rewind && rewind.secondMood !== null && rewind.round >= 1 && rewind.round <= rounds.length) {
    const fromMood = rewind.round >= 2 ? (rounds[rewind.round - 2]?.mood ?? startMood) : startMood;
    const cx = x(rewind.round);
    const cy = y(rewind.secondMood);
    const size = 7;
    retry =
      `<line class="retry-line" x1="${x(rewind.round - 1).toFixed(1)}" y1="${y(fromMood).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${cy.toFixed(1)}"/>` +
      `<polygon class="retry" points="${cx.toFixed(1)},${(cy - size).toFixed(1)} ${(cx + size).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + size).toFixed(1)} ${(cx - size).toFixed(1)},${cy.toFixed(1)}"><title>Rewind of round ${rewind.round}: mood ${rewind.secondMood}</title></polygon>`;
  }
  return (
    `<svg class="chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Customer mood after each round, from 0 calm to 10 walks out">` +
    `<title>Customer mood after each round</title>${grid}` +
    `<text class="axis" x="${width - right}" y="${(y(10) + 12).toFixed(1)}" text-anchor="end">walks out</text>` +
    `<text class="axis" x="${width - right}" y="${(y(0) - 5).toFixed(1)}" text-anchor="end">calm</text>` +
    `<polyline class="curve" points="${line}"/>${dots}${retry}` +
    `<text class="axis" x="${left}" y="${height - 10}" text-anchor="end">round</text></svg>`
  );
}

const STYLE = `
:root{color-scheme:light dark;--bg:#faf8f4;--fg:#1d2420;--muted:#5d675f;--card:#fff;--line:#d8d4c8;--good:#1a7a3c;--bad:#b3261e;--accent:#2c5a45;--retry:#6a3fb5}
@media (prefers-color-scheme:dark){:root{--bg:#161a17;--fg:#ecefe9;--muted:#a3ada5;--card:#1f2521;--line:#38413b;--good:#5fd18a;--bad:#ff8a80;--accent:#8fd1b0;--retry:#c3a6ff}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:34rem;margin:0 auto;padding:1rem}
h1{font-size:1.4rem;margin:.5rem 0}h2{font-size:1.05rem;margin:1.4rem 0 .4rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem;margin:.8rem 0}
.muted{color:var(--muted)}.code{font-variant-numeric:tabular-nums;letter-spacing:.15em}
.chart{width:100%;height:auto;display:block}
.chart .grid{stroke:var(--line);stroke-width:1}.chart .goal{stroke:var(--good);stroke-dasharray:4 3}
.chart .axis{fill:var(--muted);font-size:10px}
.chart .curve{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linejoin:round}
.chart .start{fill:var(--muted)}.chart .pt{stroke:var(--card);stroke-width:2;fill:var(--muted)}
.chart .retry{fill:var(--card);stroke:var(--retry);stroke-width:2.5}.chart .retry-line{stroke:var(--retry);stroke-width:2;stroke-dasharray:4 3}
.chart .calmer{fill:var(--good)}.chart .angrier{fill:var(--bad)}
ol.rounds{list-style:none;margin:0;padding:0}ol.rounds li{border-top:1px solid var(--line);padding:.6rem 0}ol.rounds li:first-child{border-top:0}
.good{color:var(--good)}.bad{color:var(--bad)}
.tip{border-left:4px solid var(--accent)}.rewind{border-left:4px solid var(--retry)}
form{display:flex;gap:.5rem;flex-wrap:wrap}input,button{font:inherit;padding:.6rem .8rem;border-radius:8px;border:1px solid var(--line)}
input{width:8rem;background:var(--card);color:var(--fg)}button{background:var(--accent);color:var(--bg);border-color:var(--accent);cursor:pointer}
a{color:var(--accent)}
`;

/**
 * @param {string} title
 * @param {string} body
 * @param {{ head?: string, script?: string }} [extra]
 */
function layout(title, body, { head = "", script = "" } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>${head}<style>${STYLE}</style></head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

/**
 * The rewind as one plain sentence: the round, the change of each try and the verdict. Written without outside references,
 * because the live page embeds the source of this function and builds the same text in the browser.
 *
 * @param {{ round: number, firstChange: number, secondChange: number | null, verdictText: string }} rewind
 */
export function rewindSummary(rewind) {
  /** @param {number} change */
  const describe = (change) => (change < 0 ? "calmer by " + -change : change > 0 ? "angrier by " + change : "no change");
  return (
    "Rewind of round " + rewind.round + ". First try: " + describe(rewind.firstChange) + ". Second try: " +
    (rewind.secondChange === null ? "no usable answer" : describe(rewind.secondChange)) + ". " + rewind.verdictText
  );
}

/** @param {ReturnType<typeof publicView>["rounds"][number]} round */
function roundItem(round) {
  const mood = `mood ${round.mood}`;
  const trend = round.change < 0 ? '<span class="good">calmer</span>' : round.change > 0 ? '<span class="bad">angrier</span>' : "no change";
  const techniques =
    round.techniques.length === 0
      ? '<span class="muted">Nothing that moved them.</span>'
      : round.techniques.map((item) => `<span class="${item.good ? "good" : "bad"}">${escapeHtml(item.text)}.</span>`).join(" ");
  return `<li><strong>Round ${round.round}</strong> <span class="muted">${mood}, </span>${trend}<br>${techniques}</li>`;
}

/**
 * The shift report page.
 *
 * @param {import("./reports.js").Report} report
 */
export function shiftPage(report) {
  const view = publicView(report, Date.now());
  const status = view.finished
    ? escapeHtml(view.outcomeText ?? "")
    : "The shift is still running. This page refreshes by itself.";
  const tip = view.tip
    ? `<h2>Tip for next time</h2><div class="card tip">${escapeHtml(view.tip)}</div>`
    : view.finished
      ? '<h2>Tip for next time</h2><div class="card tip">This shift ended before the debrief, so there is no tip. Call again.</div>'
      : "";
  const body = `<p class="muted">Shift report <span class="code">${escapeHtml(report.code)}</span></p>
<h1>${status}</h1>
<div class="card">${view.rounds.length === 0 ? '<p class="muted">No rounds yet.</p>' : ""}${moodChart(view.startMood, view.rounds, Math.max(view.rounds.length, 3), view.rewind)}
<p class="muted">The customer's mood after each round. Lower is calmer, ten means they walk out.${view.rewind ? " The diamond is the second try of the rewind." : ""}</p></div>
${view.rewind ? `<h2>Rewind</h2><div class="card rewind">${escapeHtml(rewindSummary(view.rewind))}</div>` : ""}
<h2>What you did, round by round</h2>
<div class="card">${view.rounds.length === 0 ? '<p class="muted">Nothing yet.</p>' : `<ol class="rounds">${view.rounds.map(roundItem).join("")}</ol>`}</div>
${tip}
<p class="muted">Only mood numbers and the names of techniques are kept, never what was said. This report disappears after seven days.</p>`;
  return layout(`Shift report ${report.code}`, body, { head: view.finished ? "" : '<meta http-equiv="refresh" content="5">' });
}

/** @param {string} message */
export function messagePage(message) {
  return layout("Shift report", `<h1>${escapeHtml(message)}</h1><p><a href="/live">Watch a shift live</a></p>`);
}

/**
 * The live page: asks for a code, or follows the latest team call, and draws the curve from server-sent events.
 *
 * @param {{ team: boolean }} options Whether this request carried the team token. The page never contains the token;
 *   its script passes on the one in the address.
 */
export function livePage({ team }) {
  const body = `<h1>Live shift</h1>
<div class="card" id="ask"><form method="get" action="/live"><label for="c">Shift code</label>
<input id="c" name="code" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required><button>Watch</button></form></div>
<div id="view" hidden><p class="muted" id="status"></p><div class="card" id="chart"></div><div class="card rewind" id="rewind" hidden></div><div class="card"><ol class="rounds" id="rounds"></ol></div></div>`;
  const script = `
${moodChart.toString()}
${rewindSummary.toString()}
const params = new URLSearchParams(location.search);
const code = /^[0-9]{4}$/.test(params.get("code") || "") ? params.get("code") : null;
const teamToken = ${team ? 'params.get("team")' : "null"};
const teamMode = Boolean(teamToken);
const state = { startMood: 0, rounds: [], rewind: null, outcomeText: "" };
const $ = (id) => document.getElementById(id);
const text = (value) => { const el = document.createElement("span"); el.textContent = value; return el; };
function draw() {
  $("chart").innerHTML = moodChart(state.startMood, state.rounds, 8, state.rewind);
  $("rewind").hidden = !state.rewind;
  $("rewind").textContent = state.rewind ? rewindSummary(state.rewind) : "";
  const list = $("rounds");
  list.textContent = "";
  for (const round of state.rounds) {
    const item = document.createElement("li");
    const head = document.createElement("strong");
    head.textContent = "Round " + round.round;
    item.append(head, text(" mood " + round.mood + ", " + (round.change < 0 ? "calmer" : round.change > 0 ? "angrier" : "no change")), document.createElement("br"));
    for (const technique of round.techniques) {
      const span = text(technique.text + ". ");
      span.className = technique.good ? "good" : "bad";
      item.append(span);
    }
    list.append(item);
  }
}
function setStatus(message) { $("status").textContent = message; }
if (code || teamMode) {
  $("ask").hidden = true;
  $("view").hidden = false;
  setStatus("Connecting...");
  const source = new EventSource("/live/stream?" + (teamMode ? "team=" + encodeURIComponent(teamToken) : "code=" + code));
  source.addEventListener("snapshot", (event) => {
    const data = JSON.parse(event.data);
    state.startMood = data.startMood;
    state.rounds = data.rounds;
    state.rewind = data.rewind;
    state.outcomeText = data.finished ? data.outcomeText : "";
    setStatus(data.waiting ? "Waiting for the next call..." : data.finished ? data.outcomeText + (data.rewindMayFollow ? " Waiting for the rewind..." : "") : "The shift is running.");
    draw();
    // A finished shift gets no "end" event: the server closes the stream after this snapshot. Without this the
    // browser would reconnect every few seconds for as long as the tab is open.
    if (data.finished && !data.rewindMayFollow && !teamMode) source.close();
  });
  source.addEventListener("round", (event) => { state.rounds.push(JSON.parse(event.data)); setStatus("The shift is running."); draw(); });
  source.addEventListener("end", (event) => {
    const data = JSON.parse(event.data);
    state.outcomeText = data.outcomeText;
    setStatus(data.rewindMayFollow ? data.outcomeText + " Waiting for the rewind..." : data.outcomeText);
    if (!teamMode && !data.rewindMayFollow) source.close();
  });
  // No rewind will follow: drop the waiting text; the server closes the stream for a code.
  source.addEventListener("rewind_settled", () => { setStatus(state.outcomeText); if (!teamMode) source.close(); });
  // The server closes the stream for a code after this event. Without close() the browser would reconnect.
  source.addEventListener("rewind", (event) => {
    state.rewind = JSON.parse(event.data);
    setStatus(state.outcomeText);
    draw();
    if (!teamMode) source.close();
  });
  source.onerror = () => { if (source.readyState === 2) setStatus("This shift code is unknown or has expired, or there are too many viewers. Try again in a minute."); };
}`;
  return layout("Live shift", body, { script });
}
