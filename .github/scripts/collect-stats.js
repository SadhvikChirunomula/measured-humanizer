#!/usr/bin/env node
/**
 * Repository Traffic & Stats Collector
 * Zero-dependency Node.js replacement for third-party Docker stats actions.
 * Uses STATS_TOKEN (PAT) for traffic endpoints and falls back cleanly to
 * GITHUB_TOKEN for public/repository metadata endpoints (avoiding fine-grained
 * PAT 403 errors on /stargazers).
 */

const fs = require("fs");
const path = require("path");
const https = require("https");

/**
 * Perform an authenticated HTTPS GET against the GitHub REST API.
 */
function githubGet(endpointPath, token) {
  return new Promise((resolve, reject) => {
    const headers = {
      "User-Agent": "measured-humanizer-stats-bot",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const req = https.request(
      {
        hostname: "api.github.com",
        path: endpointPath,
        method: "GET",
        headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          let parsed = body;
          try {
            parsed = body ? JSON.parse(body) : {};
          } catch (_) {}
          resolve({ status: res.statusCode, data: parsed });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Try each candidate token in order until one succeeds (HTTP 2xx).
 */
async function fetchWithFallback(endpointPath, tokens) {
  const candidates = tokens.filter(Boolean);
  let lastResult = { status: 0, data: { message: "No token provided" } };

  for (const token of candidates) {
    const res = await githubGet(endpointPath, token);
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, data: res.data };
    }
    lastResult = res;
    if (res.status !== 401 && res.status !== 403) {
      break;
    }
  }

  return {
    ok: false,
    status: lastResult.status,
    message: (lastResult.data && lastResult.data.message) || `HTTP ${lastResult.status}`,
  };
}

/**
 * Parse existing views_clones.csv into a date-keyed map.
 */
function parseTrafficCsv(csvText) {
  const rows = new Map();
  if (!csvText) return rows;

  const lines = csvText.trim().split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const [date, viewsTotal, viewsUnique, clonesTotal, clonesUnique] = line.split(",");
    if (!date) continue;
    rows.set(date, {
      date,
      views_total: Number(viewsTotal) || 0,
      views_unique: Number(viewsUnique) || 0,
      clones_total: Number(clonesTotal) || 0,
      clones_unique: Number(clonesUnique) || 0,
    });
  }
  return rows;
}

/**
 * Merge newly fetched 14-day views and clones arrays into existing CSV map.
 */
function mergeTrafficRows(existingMap, viewsList = [], clonesList = []) {
  const merged = new Map(existingMap);

  const ensureRow = (date) => {
    if (!merged.has(date)) {
      merged.set(date, {
        date,
        views_total: 0,
        views_unique: 0,
        clones_total: 0,
        clones_unique: 0,
      });
    }
    return merged.get(date);
  };

  for (const item of viewsList) {
    const date = String(item.timestamp || "").slice(0, 10);
    if (!date) continue;
    const row = ensureRow(date);
    row.views_total = Math.max(row.views_total, Number(item.count) || 0);
    row.views_unique = Math.max(row.views_unique, Number(item.uniques) || 0);
  }

  for (const item of clonesList) {
    const date = String(item.timestamp || "").slice(0, 10);
    if (!date) continue;
    const row = ensureRow(date);
    row.clones_total = Math.max(row.clones_total, Number(item.count) || 0);
    row.clones_unique = Math.max(row.clones_unique, Number(item.uniques) || 0);
  }

  return Array.from(merged.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function formatTrafficCsv(rows) {
  const header = "date,views_total,views_unique,clones_total,clones_unique";
  const body = rows.map(
    (r) => `${r.date},${r.views_total},${r.views_unique},${r.clones_total},${r.clones_unique}`
  );
  return [header, ...body].join("\n") + "\n";
}

function buildReportMarkdown(repo, meta, rows, referrers, paths) {
  const totals = rows.reduce(
    (acc, r) => {
      acc.views += r.views_total;
      acc.viewsUnique += r.views_unique;
      acc.clones += r.clones_total;
      acc.clonesUnique += r.clones_unique;
      return acc;
    },
    { views: 0, viewsUnique: 0, clones: 0, clonesUnique: 0 }
  );

  const recent = rows.slice(-14).reverse();

  let md = `## GitHub Repository Traffic Stats: \`${repo}\`\n\n`;
  md += `Updated: ${new Date().toISOString()}\n\n`;
  md += `| Metric | Value |\n| :--- | :---: |\n`;
  md += `| **Stars** | ${meta.stars} |\n`;
  md += `| **Forks** | ${meta.forks} |\n`;
  md += `| **Cumulative Views (Recorded)** | ${totals.views} (${totals.viewsUnique} unique daily sum) |\n`;
  md += `| **Cumulative Clones (Recorded)** | ${totals.clones} (${totals.clonesUnique} unique daily sum) |\n\n`;

  if (recent.length > 0) {
    md += `### Recent 14-Day Traffic\n\n`;
    md += `| Date (UTC) | Views | Unique Views | Clones | Unique Clones |\n`;
    md += `| :--- | :---: | :---: | :---: | :---: |\n`;
    for (const r of recent) {
      md += `| ${r.date} | ${r.views_total} | ${r.views_unique} | ${r.clones_total} | ${r.clones_unique} |\n`;
    }
    md += `\n`;
  }

  if (Array.isArray(referrers) && referrers.length > 0) {
    md += `### Top Referrers (14 Days)\n\n| Source | Count | Uniques |\n| :--- | :---: | :---: |\n`;
    for (const ref of referrers.slice(0, 10)) {
      md += `| \`${ref.referrer}\` | ${ref.count} | ${ref.uniques} |\n`;
    }
    md += `\n`;
  }

  if (Array.isArray(paths) && paths.length > 0) {
    md += `### Top Paths (14 Days)\n\n| Path | Views | Uniques |\n| :--- | :---: | :---: |\n`;
    for (const p of paths.slice(0, 10)) {
      md += `| \`${p.path}\` | ${p.count} | ${p.uniques} |\n`;
    }
    md += `\n`;
  }

  return md;
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const statsToken = process.env.STATS_TOKEN || "";
  const githubToken = process.env.GITHUB_TOKEN || "";
  const outDir = process.env.STATS_OUT_DIR || ".";

  if (!repo) {
    console.error("GITHUB_REPOSITORY environment variable is required.");
    process.exit(1);
  }
  if (!statsToken) {
    console.log("STATS_TOKEN is not configured. Skipping traffic collection.");
    process.exit(0);
  }

  // Metadata works with either token (GITHUB_TOKEN always has metadata read).
  const repoRes = await fetchWithFallback(`/repos/${repo}`, [githubToken, statsToken]);
  if (!repoRes.ok) {
    throw new Error(`Failed to fetch repo metadata: ${repoRes.status} ${repoRes.message}`);
  }

  const meta = {
    stars: repoRes.data.stargazers_count || 0,
    forks: repoRes.data.forks_count || 0,
    open_issues: repoRes.data.open_issues_count || 0,
    updated_at: new Date().toISOString(),
  };

  // Traffic endpoints require PAT with Administration: Read (or classic repo scope).
  const viewsRes = await fetchWithFallback(`/repos/${repo}/traffic/views`, [statsToken]);
  const clonesRes = await fetchWithFallback(`/repos/${repo}/traffic/clones`, [statsToken]);

  if (!viewsRes.ok || !clonesRes.ok) {
    const errDetail = !viewsRes.ok ? `views=${viewsRes.status} (${viewsRes.message})` : `clones=${clonesRes.status} (${clonesRes.message})`;
    throw new Error(`Traffic API access failed (${errDetail}). Ensure STATS_TOKEN has Administration: Read permission.`);
  }

  const referrersRes = await fetchWithFallback(`/repos/${repo}/traffic/popular/referrers`, [statsToken]);
  const pathsRes = await fetchWithFallback(`/repos/${repo}/traffic/popular/paths`, [statsToken]);

  const referrers = referrersRes.ok ? referrersRes.data : [];
  const paths = pathsRes.ok ? pathsRes.data : [];

  const trafficDir = path.join(outDir, "traffic");
  fs.mkdirSync(trafficDir, { recursive: true });

  const csvPath = path.join(trafficDir, "views_clones.csv");
  const existingCsv = fs.existsSync(csvPath) ? fs.readFileSync(csvPath, "utf8") : "";
  const mergedRows = mergeTrafficRows(
    parseTrafficCsv(existingCsv),
    viewsRes.data.views || [],
    clonesRes.data.clones || []
  );

  fs.writeFileSync(csvPath, formatTrafficCsv(mergedRows), "utf8");
  fs.writeFileSync(
    path.join(trafficDir, "summary.json"),
    JSON.stringify({ repository: repo, meta, referrers, paths, recent_days: mergedRows.slice(-14) }, null, 2) + "\n",
    "utf8"
  );

  const reportMd = buildReportMarkdown(repo, meta, mergedRows, referrers, paths);
  fs.writeFileSync(path.join(outDir, "README.md"), reportMd, "utf8");

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, reportMd + "\n", "utf8");
  }

  console.log(`Collected ${mergedRows.length} traffic day(s) for ${repo} (stars=${meta.stars}, forks=${meta.forks}).`);
}

module.exports = {
  parseTrafficCsv,
  mergeTrafficRows,
  formatTrafficCsv,
  buildReportMarkdown,
};

if (require.main === module) {
  main().catch((err) => {
    console.error(`[stats-collector] ${err.message}`);
    process.exit(1);
  });
}
