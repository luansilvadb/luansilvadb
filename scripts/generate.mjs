// Generates dashboard/dashboard-{dark,light}.svg from the token owner's GitHub activity.
// No dependencies. Env: GH_TOKEN (required), TIMEZONE (IANA, default UTC), OUT_DIR (default dashboard),
// README (default README.md; set to "" to skip the cache-busting rewrite).
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const TOKEN = process.env.GH_TOKEN;
const TZ = process.env.TIMEZONE || "UTC";
const OUT_DIR = process.env.OUT_DIR || "dashboard";
if (!TOKEN) throw new Error("GH_TOKEN is not set (in Actions: add the DASHBOARD_TOKEN repository secret)");

const DAY = 86_400_000;
const now = new Date();

async function gql(query, variables = {}) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { authorization: `bearer ${TOKEN}`, "content-type": "application/json", "user-agent": "profile-dashboard" },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && !body.errors) return body.data;
    if (attempt >= 3 || (res.status < 500 && res.status !== 0)) {
      throw new Error(`GraphQL ${res.status}: ${JSON.stringify(body.errors ?? body).slice(0, 500)}`);
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
}

// ---------- time helpers ----------
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const partsFmt = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "2-digit", hourCycle: "h23" });
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WEEKDAY_LONG = { Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday", Sun: "Sunday" };
function localSlot(date) {
  const p = Object.fromEntries(partsFmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { day: WEEKDAYS.indexOf(p.weekday), hour: Number(p.hour) % 24 };
}
const fmtDate = (d, opts) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...opts }).format(d);
const fromYmd = (s) => new Date(`${s}T00:00:00Z`);
const shortDay = (s) => fmtDate(fromYmd(s), { month: "short", day: "numeric" });
const n = (x) => x.toLocaleString("en-US");

// ---------- data ----------
async function fetchData() {
  const { viewer } = await gql(`{ viewer { id login name createdAt } }`);

  // Contribution calendar, one call per year (API limit: 1 year per range).
  const days = new Map();
  let total = 0;
  const startYear = new Date(viewer.createdAt).getUTCFullYear();
  for (let y = startYear; y <= now.getUTCFullYear(); y++) {
    const from = new Date(Math.max(Date.UTC(y, 0, 1), new Date(viewer.createdAt).getTime()));
    const to = new Date(Math.min(Date.UTC(y, 11, 31, 23, 59, 59), now.getTime()));
    const d = await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } } } } }`,
      { from: from.toISOString(), to: to.toISOString() },
    );
    const cal = d.viewer.contributionsCollection.contributionCalendar;
    total += cal.totalContributions;
    for (const w of cal.weeks) for (const day of w.contributionDays) days.set(day.date, day.contributionCount);
  }

  // Last 7 days.
  const week = (
    await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        totalCommitContributions totalPullRequestContributions totalPullRequestReviewContributions
        totalIssueContributions restrictedContributionsCount
        commitContributionsByRepository(maxRepositories: 10) {
          repository { name isPrivate } contributions { totalCount } } } } }`,
      { from: new Date(now - 7 * DAY).toISOString(), to: now.toISOString() },
    )
  ).viewer.contributionsCollection;

  // Owned, non-fork repos (private ones too when the token can read them).
  const since = new Date(now - 365 * DAY);
  const owned = (
    await gql(`{ viewer { repositories(first: 100, ownerAffiliations: OWNER, isFork: false) { nodes {
      name isPrivate pushedAt owner { login }
      languages(first: 10, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name color } } } } } } }`)
  ).viewer.repositories.nodes;
  const seesPrivate = owned.some((r) => r.isPrivate);

  // Repos to scan: owned repos pushed in the last 12 months, plus other people's repos with
  // public contributions. (Per-repo contribution lists hide private repos from fine-grained
  // tokens, so commit history is read directly.)
  const yearContribRepos = (
    await gql(
      `query($from: DateTime!, $to: DateTime!) { viewer { contributionsCollection(from: $from, to: $to) {
        commitContributionsByRepository(maxRepositories: 100) { repository { owner { login } name isPrivate } } } } }`,
      { from: since.toISOString(), to: now.toISOString() },
    )
  ).viewer.contributionsCollection.commitContributionsByRepository.map((r) => r.repository);
  const scan = new Map();
  for (const r of [...owned.filter((r) => new Date(r.pushedAt) >= since), ...yearContribRepos])
    scan.set(`${r.owner.login}/${r.name}`, { owner: r.owner.login, name: r.name, isPrivate: r.isPrivate });

  // Commit history (default branch, authored by the viewer).
  const commits = [];
  for (const repo of scan.values()) {
    let after = null;
    for (let page = 0; page < 30; page++) {
      let d;
      try {
        d = await gql(
          `query($owner: String!, $name: String!, $since: GitTimestamp!, $author: ID!, $after: String) {
            repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
              history(first: 100, since: $since, author: { id: $author }, after: $after) {
                pageInfo { hasNextPage endCursor } nodes { authoredDate } } } } } } }`,
          { owner: repo.owner, name: repo.name, since: since.toISOString(), author: viewer.id, after },
        );
      } catch (err) {
        // A repo deleted, renamed or out of the token's reach must not sink the whole run.
        if (!String(err.message).includes("NOT_FOUND")) throw err;
        console.warn(`skipped ${repo.owner}/${repo.name}: not found`);
        break;
      }
      const h = d.repository?.defaultBranchRef?.target?.history;
      if (!h) break;
      for (const c of h.nodes) commits.push({ at: new Date(c.authoredDate), repo: repo.name, priv: repo.isPrivate });
      if (!h.pageInfo.hasNextPage) break;
      after = h.pageInfo.endCursor;
    }
  }

  // Languages across owned repos (bytes).
  const langs = new Map();
  for (const r of owned)
    for (const e of r.languages.edges) {
      const cur = langs.get(e.node.name) ?? { name: e.node.name, color: e.node.color ?? "#8b949e", size: 0 };
      cur.size += e.size;
      langs.set(e.node.name, cur);
    }

  // This week: from commit history when private repos are readable, else from contributions.
  const weekStart = new Date(now - 7 * DAY);
  let weekView;
  if (seesPrivate) {
    const per = new Map();
    for (const c of commits)
      if (c.at >= weekStart) {
        const cur = per.get(c.repo) ?? { name: c.repo, priv: c.priv, count: 0 };
        cur.count++;
        per.set(c.repo, cur);
      }
    const repos = [...per.values()].sort((a, b) => b.count - a.count);
    weekView = { commits: repos.reduce((a, r) => a + r.count, 0), repos, hidden: 0 };
  } else {
    const repos = week.commitContributionsByRepository
      .map((r) => ({ name: r.repository.name, priv: r.repository.isPrivate, count: r.contributions.totalCount }))
      .sort((a, b) => b.count - a.count);
    weekView = { commits: week.totalCommitContributions, repos, hidden: week.restrictedContributionsCount };
  }
  weekView.prs = week.totalPullRequestContributions;

  return { viewer, days, total, week: weekView, commitTimes: commits.map((c) => c.at), langs: [...langs.values()], seesPrivate };
}

// ---------- derived numbers ----------
function streaks(days) {
  const today = ymd(now);
  const dates = [...days.keys()].filter((d) => d <= today).sort();
  let best = { len: 0, start: null, end: null };
  let run = { len: 0, start: null };
  let prev = null;
  for (const d of dates) {
    const active = days.get(d) > 0;
    const consecutive = prev && fromYmd(d) - fromYmd(prev) === DAY;
    if (active) {
      run = consecutive && run.len > 0 ? { len: run.len + 1, start: run.start } : { len: 1, start: d };
      if (run.len > best.len) best = { len: run.len, start: run.start, end: d };
    } else run = { len: 0, start: null };
    prev = d;
  }
  // Current streak: counts back from today; a quiet today does not break it yet.
  let cur = 0;
  let cursor = fromYmd(today);
  if (!(days.get(today) > 0)) cursor = new Date(cursor - DAY);
  while (days.get(cursor.toISOString().slice(0, 10)) > 0) {
    cur++;
    cursor = new Date(cursor - DAY);
  }
  return { current: cur, best };
}

function weeklySeries(days, weeks = 52) {
  const today = fromYmd(ymd(now));
  const out = [];
  for (let w = weeks - 1; w >= 0; w--) {
    let sum = 0;
    for (let i = 0; i < 7; i++) sum += days.get(new Date(today - (w * 7 + i) * DAY).toISOString().slice(0, 10)) ?? 0;
    out.push(sum);
  }
  return out;
}

function rhythm(commitTimes) {
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const t of commitTimes) {
    const { day, hour } = localSlot(t);
    if (day >= 0) grid[day][hour]++;
  }
  const byDay = grid.map((row) => row.reduce((a, b) => a + b, 0));
  const byHour = Array.from({ length: 24 }, (_, h) => grid.reduce((a, row) => a + row[h], 0));
  const peakDay = byDay.indexOf(Math.max(...byDay));
  let peakStart = 0;
  let peakSum = -1;
  for (let h = 0; h < 24; h++) {
    const s = byHour[h] + byHour[(h + 1) % 24] + byHour[(h + 2) % 24];
    if (s > peakSum) [peakSum, peakStart] = [s, h];
  }
  const night = [22, 23, 0, 1, 2, 3, 4].reduce((a, h) => a + byHour[h], 0);
  const total = commitTimes.length;
  return { grid, total, peakDay, peakStart, nightShare: total ? night / total : 0 };
}

// ---------- rendering ----------
const THEMES = {
  dark: {
    card: "#161b22", border: "#30363d", text: "#e6edf3", muted: "#8b949e", faint: "#21262d",
    accent: "#3fb950", heat: ["#21262d", "#0e4429", "#006d32", "#26a641", "#39d353"],
  },
  light: {
    card: "#f6f8fa", border: "#d0d7de", text: "#1f2328", muted: "#59636e", faint: "#e6e9ed",
    accent: "#1a7f37", heat: ["#e6e9ed", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
  },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`;

function render(data, theme) {
  const t = THEMES[theme];
  const W = 840;
  const { viewer, days, total, week, commitTimes, langs } = data;
  const st = streaks(days);
  const series = weeklySeries(days);
  const rh = rhythm(commitTimes);
  const firstDay = [...days.keys()].sort().find((d) => days.get(d) > 0);
  const since = firstDay ? fmtDate(fromYmd(firstDay), { month: "short", year: "numeric" }) : "";
  const sinceYear = firstDay ? firstDay.slice(0, 4) : "";
  const name = viewer.name || viewer.login;
  const updated = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" }).format(now);
  const activeWeek = week.commits + week.prs + week.hidden > 0;
  const weekRepos = week.repos.slice(0, 5);

  const parts = [];
  const card = (x, y, w, h, _order, body) =>
    parts.push(`<g><rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${h - 1}" rx="12" fill="${t.card}" stroke="${t.border}"/>${body}</g>`);
  const label = (x, y, s) => `<text x="${x}" y="${y}" class="label">${esc(s)}</text>`;

  // Header
  const pillText = activeWeek ? "active this week" : "quiet this week";
  card(0, 0, W, 96, 0, `
    <text x="28" y="46" class="name">${esc(name)}</text>
    <text x="28" y="72" class="sub">Software engineer since ${esc(sinceYear)} · across stacks</text>
    <circle cx="${W - 150}" cy="40" r="4" fill="${activeWeek ? t.accent : t.muted}"/>
    ${activeWeek ? `<circle cx="${W - 150}" cy="40" r="4" fill="${t.accent}" class="pulse"/>` : ""}
    <text x="${W - 140}" y="44" class="sub">${pillText}</text>
    <text x="${W - 28}" y="72" class="small" text-anchor="end">updated ${esc(updated)}</text>`);

  // Stat tiles
  const tw = (W - 32) / 3;
  const tile = (i, title, big, unit, sub, extra = "") => {
    const x = i * (tw + 16);
    card(x, 112, tw, 120, 80 + i * 60, `
      ${label(x + 22, 140, title)}
      <text x="${x + 22}" y="184" class="big">${esc(big)}<tspan class="unit" dx="6">${esc(unit)}</tspan></text>
      <text x="${x + 22}" y="212" class="small">${esc(sub)}</text>${extra}`);
  };
  const weekSub = [
    `${n(week.prs)} PR${week.prs === 1 ? "" : "s"}`,
    `${n(week.repos.length)} repo${week.repos.length === 1 ? "" : "s"}`,
  ];
  if (week.hidden) weekSub.push(`+${n(week.hidden)} private`);
  tile(0, "THIS WEEK", n(week.commits), week.commits === 1 ? "commit" : "commits", weekSub.join(" · "));
  const bestSub = st.best.len ? `best ${st.best.len} · ${shortDay(st.best.start)} – ${shortDay(st.best.end)}, ${st.best.end.slice(0, 4)}` : "";
  tile(1, "STREAK", n(st.current), st.current === 1 ? "day" : "days", bestSub);

  // Contributions tile with 52-week sparkline
  {
    const x = 2 * (tw + 16);
    const sw = 100, sx = x + tw - 22 - sw, sy = 154, sh = 32;
    const max = Math.max(1, ...series);
    const pts = series.map((v, i) => [sx + (i * sw) / (series.length - 1), sy + sh - (v / max) * sh]);
    const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)} ${py.toFixed(1)}`).join(" ");
    const area = `${line} L${(sx + sw).toFixed(1)} ${sy + sh} L${sx} ${sy + sh} Z`;
    card(x, 112, tw, 120, 200, `
      ${label(x + 22, 140, "CONTRIBUTIONS")}
      <path d="${area}" fill="${t.accent}" opacity=".12"/>
      <path d="${line}" fill="none" stroke="${t.accent}" stroke-width="1.5" stroke-linejoin="round"/>
      <text x="${x + 22}" y="184" class="big">${n(total)}</text>
      <text x="${x + 22}" y="212" class="small">since ${esc(since)} · 52-week trend</text>`);
  }

  // Right now (repos in the last 7 days)
  const half = (W - 16) / 2;
  {
    const y0 = 248, h = 196;
    const max = Math.max(1, ...weekRepos.map((r) => r.count));
    const barX = 200, barW = half - barX - 70;
    let rows = "";
    weekRepos.forEach((r, i) => {
      const y = y0 + 70 + i * 26;
      const w = Math.max(4, (r.count / max) * barW);
      rows += `
        <text x="22" y="${y}" class="repo">${esc(r.name.length > 20 ? r.name.slice(0, 19) + "…" : r.name)}</text>
        ${r.priv ? `<text x="${barX - 12}" y="${y}" class="tag" text-anchor="end">private</text>` : ""}
        <rect x="${barX}" y="${y - 10}" width="${barW}" height="8" rx="4" fill="${t.faint}"/>
        <rect x="${barX}" y="${y - 10}" width="${w.toFixed(1)}" height="8" rx="4" fill="${t.accent}"/>
        <text x="${half - 22}" y="${y}" class="num" text-anchor="end">${n(r.count)}</text>`;
    });
    if (!weekRepos.length) rows = `<text x="22" y="${y0 + 74}" class="sub">No commits in the last 7 days.</text>`;
    card(0, y0, half, h, 260, `${label(22, y0 + 32, "RIGHT NOW · LAST 7 DAYS")}${rows}`);
  }

  // Languages
  {
    const x0 = half + 16, y0 = 248, h = 196;
    const sum = langs.reduce((a, l) => a + l.size, 0) || 1;
    const sorted = [...langs].sort((a, b) => b.size - a.size);
    const top = sorted.slice(0, 6);
    const rest = sorted.slice(6).reduce((a, l) => a + l.size, 0);
    if (rest > 0) top.push({ name: "Other", color: t.muted, size: rest });
    const bx = x0 + 22, bw = half - 44;
    let cx = bx;
    let segs = "";
    top.forEach((l) => {
      const w = (l.size / sum) * bw;
      segs += `<rect x="${cx.toFixed(1)}" y="${y0 + 52}" width="${Math.max(0, w - 2).toFixed(1)}" height="10" fill="${l.color}"/>`;
      cx += w;
    });
    let legend = "";
    top.forEach((l, i) => {
      const col = i % 2, row = Math.floor(i / 2);
      const lx = bx + col * (bw / 2), ly = y0 + 96 + row * 26;
      legend += `<circle cx="${lx + 5}" cy="${ly - 4}" r="5" fill="${l.color}"/>
        <text x="${lx + 18}" y="${ly}" class="repo">${esc(l.name)}</text>
        <text x="${lx + bw / 2 - 16}" y="${ly}" class="num" text-anchor="end">${((l.size / sum) * 100).toFixed(1)}%</text>`;
    });
    card(x0, y0, half, h, 320, `${label(bx, y0 + 32, "LANGUAGES · ALL REPOS")}
      <clipPath id="lb-${theme}"><rect x="${bx}" y="${y0 + 52}" width="${bw}" height="10" rx="5"/></clipPath>
      <g clip-path="url(#lb-${theme})">${segs}</g>${legend}`);
  }

  // Rhythm heatmap
  {
    const y0 = 460, h = 236;
    const gx = 70, cell = 28, gap = 3, ch = 18;
    const max = Math.max(1, ...rh.grid.flat());
    let cells = "";
    rh.grid.forEach((row, d) => {
      const cy = y0 + 58 + d * (ch + gap);
      cells += `<text x="${gx - 12}" y="${cy + 13}" class="small" text-anchor="end">${WEEKDAYS[d]}</text>`;
      row.forEach((v, hr) => {
        const lvl = v === 0 ? 0 : Math.min(4, 1 + Math.floor((v / max) * 3.999));
        cells += `<rect x="${gx + hr * (cell + gap)}" y="${cy}" width="${cell}" height="${ch}" rx="3" fill="${t.heat[lvl]}"${v === max && v > 0 ? ' class="glow"' : ""}><title>${WEEKDAYS[d]} ${hr}h: ${v} commits</title></rect>`;
      });
    });
    for (const hr of [0, 6, 12, 18, 23]) {
      cells += `<text x="${gx + hr * (cell + gap) + cell / 2}" y="${y0 + 58 + 7 * (ch + gap) + 14}" class="small" text-anchor="middle">${String(hr).padStart(2, "0")}h</text>`;
    }
    const pe = (rh.peakStart + 3) % 24;
    const summary = rh.total
      ? `busiest day ${WEEKDAY_LONG[WEEKDAYS[rh.peakDay]]} · busiest hours ${String(rh.peakStart).padStart(2, "0")}h–${String(pe).padStart(2, "0")}h · ${Math.round(rh.nightShare * 100)}% at night (22h–05h) · ${n(rh.total)} commits`
      : "no commits in the last 12 months";
    card(0, y0, W, h, 380, `${label(22, y0 + 32, "RHYTHM · LAST 12 MONTHS")}
      <text x="${W - 22}" y="${y0 + 32}" class="small" text-anchor="end">${esc(summary)}</text>${cells}`);
  }

  const H = 696;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(name)} — GitHub activity dashboard">
<style>
  text { font-family: ${FONT}; fill: ${t.text}; }
  .name { font-size: 26px; font-weight: 600; letter-spacing: -0.3px; }
  .sub { font-size: 14px; fill: ${t.muted}; }
  .small { font-size: 12px; fill: ${t.muted}; }
  .label { font-size: 11px; font-weight: 600; letter-spacing: 1.2px; fill: ${t.muted}; }
  .big { font-size: 38px; font-weight: 600; letter-spacing: -1px; font-family: ${MONO}; }
  .unit { font-size: 15px; font-weight: 400; letter-spacing: 0; fill: ${t.muted}; font-family: ${FONT}; }
  .repo { font-size: 13px; font-family: ${MONO}; }
  .num { font-size: 12px; font-family: ${MONO}; fill: ${t.muted}; }
  .tag { font-size: 10px; fill: ${t.muted}; letter-spacing: .5px; }
  /* Only loops whose first frame shows everything: frozen renderers never hide content. */
  .pulse { transform-box: fill-box; transform-origin: center; animation: pulse 2s ease-out infinite; }
  .glow { animation: glow 2.4s ease-in-out infinite; }
  @keyframes pulse { from { opacity: .6; transform: scale(1); } to { opacity: 0; transform: scale(3); } }
  @keyframes glow { 0%, 100% { opacity: 1; } 50% { opacity: .55; } }
  @media (prefers-reduced-motion: reduce) { .pulse, .glow { animation: none; } }
</style>
${parts.join("\n")}
</svg>
`;
}

const data = await fetchData();
await mkdir(OUT_DIR, { recursive: true });
const svgs = {};
for (const theme of ["dark", "light"]) {
  svgs[theme] = render(data, theme);
  await writeFile(join(OUT_DIR, `dashboard-${theme}.svg`), svgs[theme]);
}

// Image URLs never change, so browsers keep showing a cached copy. Stamp them with a
// content hash in the README: every new dashboard gets a new URL.
const README = process.env.README ?? "README.md";
if (README) {
  const md = await readFile(README, "utf8");
  const next = md.replace(/dashboard-(dark|light)\.svg(\?v=[0-9a-f]+)?/g, (_, theme) => {
    const v = createHash("sha256").update(svgs[theme]).digest("hex").slice(0, 10);
    return `dashboard-${theme}.svg?v=${v}`;
  });
  if (next !== md) await writeFile(README, next);
}
const st = streaks(data.days);
console.log(
  JSON.stringify({
    login: data.viewer.login,
    totalContributions: data.total,
    seesPrivate: data.seesPrivate,
    week: {
      commits: data.week.commits,
      prs: data.week.prs,
      hiddenPrivate: data.week.hidden,
      repos: data.week.repos.map((r) => `${r.name}${r.priv ? " (private)" : ""}:${r.count}`),
    },
    streak: { current: st.current, best: st.best },
    rhythmCommits: data.commitTimes.length,
    languages: data.langs.length,
  }),
);
