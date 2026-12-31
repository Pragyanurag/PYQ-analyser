/**
 * scripts/seed-cbse-catalog.js
 * Lightweight Node script using `cheerio` (no headless browser) to parse:
 *   - https://www.cbse.gov.in/cbsenew/question-paper.html
 *   - https://cbseacademic.nic.in/sqp_archive.html
 *
 * Extracts direct .pdf and .zip links and upserts them into Supabase `public.pyq_catalog`
 * with status = 'seeded'.
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/seed-cbse-catalog.js
 *   (Optional) DRY_RUN=1 node scripts/seed-cbse-catalog.js
 */

const cheerio = require("cheerio");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";

const SOURCES = [
  { url: "https://www.cbse.gov.in/cbsenew/question-paper.html", kind: "pyq" },
  { url: "https://cbseacademic.nic.in/sqp_archive.html", kind: "sqp" },
];

const SUBJECT_PATTERNS = [
  { name: "Chemistry", re: /\bchem(?:istry)?\b/i },
  { name: "Physics", re: /\bphys(?:ics)?\b/i },
  { name: "Mathematics", re: /\bmath(?:ematics|s)?\b/i },
  { name: "Biology", re: /\bbio(?:logy)?\b/i },
  { name: "English", re: /\benglish\b/i },
  { name: "Computer Science", re: /\b(?:computer\s*science|cs\b)\b/i },
  { name: "Accountancy", re: /\baccount(?:ancy|s)?\b/i },
  { name: "Business Studies", re: /\bbusiness\s*stud(?:ies)?\b/i },
  { name: "Economics", re: /\beconomics?\b/i },
  { name: "History", re: /\bhistory\b/i },
  { name: "Geography", re: /\bgeography\b/i },
  { name: "Political Science", re: /\bpolitical\s*science\b/i },
];

function inferSubject(label, href) {
  const hay = `${label} ${href}`;
  for (const s of SUBJECT_PATTERNS) {
    if (s.re.test(hay)) return s.name;
  }
  const clean = label.replace(/\b(20\d{2}|class\s*12|xii|sqp|pdf|zip)\b/gi, "").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 60) : "General";
}

function inferYear(label, href, contextYear) {
  const combined = `${label} ${href}`;
  const m = combined.match(/\b(20(?:1[5-9]|2[0-9]|30))\b/);
  if (m) return parseInt(m[1], 10);
  if (contextYear) return contextYear;
  return new Date().getFullYear();
}

function inferShiftOrSet(label, href, kind) {
  const hay = `${label} ${href}`;
  const setMatch = hay.match(/\b(set[\s_-]*[1-5a-z]|56[-_]\d[-_]\d|55[-_]\d[-_]\d|65[-_]\d[-_]\d|57[-_]\d[-_]\d)\b/i);
  if (setMatch) return setMatch[1].replace(/\s+/g, "_").toLowerCase();
  if (kind === "sqp") return "sqp";
  return "";
}

function isClass12Candidate(label, href, contextText) {
  const hay = `${label} ${href} ${contextText}`.toLowerCase();
  if (/\b(class\s*x\b|class\s*10\b|secondary\b)/i.test(hay) && !/\b(xii|12)\b/i.test(hay)) {
    return false;
  }
  return true;
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; PYQCatalogSeeder/1.0)",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return await res.text();
}

async function parseSource(source) {
  const html = await fetchHtml(source.url);
  const $ = cheerio.load(html);
  const records = [];
  const seen = new Set();

  let currentYear = null;

  $("h1, h2, h3, h4, strong, th, tr, a").each((_, el) => {
    const tag = (el.tagName || "").toLowerCase();
    const text = $(el).text().replace(/\s+/g, " ").trim();

    if (tag !== "a") {
      const ym = text.match(/\b(20(?:1[5-9]|2[0-9]|30))\b/);
      if (ym && text.length < 80) currentYear = parseInt(ym[1], 10);
      return;
    }

    const rawHref = ($(el).attr("href") || "").trim();
    if (!rawHref) return;
    if (!/\.(pdf|zip)(?:$|[?#])/i.test(rawHref)) return;

    let absUrl;
    try {
      absUrl = new URL(rawHref, source.url).toString();
    } catch {
      return;
    }

    const rowContext = $(el).closest("tr, li, p, div").text().replace(/\s+/g, " ").trim().slice(0, 200);
    const label = text || rowContext || absUrl.split("/").pop();
    if (!isClass12Candidate(label, absUrl, rowContext)) return;

    const subject = inferSubject(label, absUrl);
    const year = inferYear(label, absUrl, currentYear);
    let shiftOrSet = inferShiftOrSet(label, absUrl, source.kind);

    // Ensure uniqueness for multiple unnamed links in the same year/subject
    let key = `cbse_12::${subject.toLowerCase()}::${year}::${shiftOrSet}`;
    if (seen.has(key)) {
      const fname = absUrl.split("/").pop().replace(/[^a-zA-Z0-9._-]/g, "_").toLowerCase().slice(0, 40);
      shiftOrSet = shiftOrSet ? `${shiftOrSet}_${fname}` : fname;
      key = `cbse_12::${subject.toLowerCase()}::${year}::${shiftOrSet}`;
    }
    if (seen.has(key)) return;
    seen.add(key);

    records.push({
      exam: "cbse_12",
      subject,
      year,
      shift_or_set: shiftOrSet,
      source_url: absUrl,
      status: "seeded",
    });
  });

  return records;
}

async function upsertBatch(rows) {
  const CHUNK_SIZE = 100;
  let inserted = 0;

  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/pyq_catalog?on_conflict=exam,subject,year,shift_or_set`,
      {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=minimal",
        },
        body: JSON.stringify(chunk),
      }
    );

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Supabase upsert error (${res.status}): ${errText.slice(0, 300)}`);
    }
    inserted += chunk.length;
  }

  return inserted;
}

async function main() {
  const allRows = [];
  for (const src of SOURCES) {
    try {
      console.log(`Scanning ${src.url}...`);
      const rows = await parseSource(src);
      console.log(`  Found ${rows.length} candidate .pdf/.zip link(s).`);
      allRows.push(...rows);
    } catch (err) {
      console.warn(`  Warning: skipped ${src.url} (${err.message})`);
    }
  }

  // Deduplicate across sources
  const dedupedMap = new Map();
  for (const r of allRows) {
    const k = `${r.exam}::${r.subject.toLowerCase()}::${r.year}::${r.shift_or_set}`;
    if (!dedupedMap.has(k)) dedupedMap.set(k, r);
  }
  const finalRows = Array.from(dedupedMap.values());
  console.log(`Total unique catalog entries: ${finalRows.length}`);

  if (DRY_RUN) {
    console.log("DRY_RUN=1 — sample rows:", JSON.stringify(finalRows.slice(0, 5), null, 2));
    return;
  }

  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Set them or run with DRY_RUN=1.");
    process.exit(1);
  }

  if (finalRows.length === 0) {
    console.log("No rows to upsert.");
    return;
  }

  const count = await upsertBatch(finalRows);
  console.log(`Done! Upserted ${count} row(s) into public.pyq_catalog (status='seeded').`);
}

main().catch((err) => {
  console.error("seed-cbse-catalog failed:", err);
  process.exit(1);
});
