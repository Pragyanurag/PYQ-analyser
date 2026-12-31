/**
 * scripts/ingest-to-supabase.js
 * Reliable out-of-Vercel PDF/ZIP ingestion script for `public.pyq_catalog`.
 *
 * Reads seeded entries from Supabase `pyq_catalog`, downloads with realistic
 * browser headers, unpacks `.zip` archives in memory via `jszip`, validates
 * (`%PDF-` magic bytes, >= 100 KB, >= 4 pages), uploads directly to the
 * `pyq-papers` Storage bucket, and marks rows `verified`.
 *
 * Env vars:
 *   SUPABASE_URL               (required unless DRY_RUN=1 with mock?)
 *   SUPABASE_SERVICE_ROLE_KEY  (required)
 *   DRY_RUN=1                  (optional: preview only, no Storage/DB writes)
 *   LIMIT=30                   (optional: max rows to process per run, default 50)
 *   SUBJECT=Chemistry          (optional: case-insensitive filter)
 *   YEAR=2024                  (optional: exact year filter)
 *   RETRY_ALL=1                (optional: include 'manual_needed' and 'failed')
 */

const JSZip = require("jszip");

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const DRY_RUN = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
const RETRY_ALL = process.env.RETRY_ALL === "1" || process.env.RETRY_ALL === "true";
const LIMIT = Math.min(Math.max(parseInt(process.env.LIMIT || "50", 10) || 50, 1), 500);
const SUBJECT_FILTER = (process.env.SUBJECT || "").trim();
const YEAR_FILTER = (process.env.YEAR || "").trim();

const PAPERS_BUCKET = "pyq-papers";
const MIN_PDF_BYTES = 100 * 1024; // 100 KB
const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MIN_PDF_PAGES = 4;
const FETCH_TIMEOUT_MS = 25_000;

function hasPdfMagicBytes(bytes) {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d    // -
  );
}

function hasZipMagicBytes(bytes) {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 && // P
    bytes[1] === 0x4b && // K
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

/**
 * Lightweight page counter from raw PDF bytes (zero native dependencies).
 * Counts `/Type /Page` (excluding `/Type /Pages`) and falls back to `/Count N`.
 */
function estimatePdfPages(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageMatches && pageMatches.length > 0) {
    return pageMatches.length;
  }
  const countMatches = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => parseInt(m[1], 10));
  if (countMatches.length > 0) {
    return Math.max(...countMatches);
  }
  return 0;
}

async function extractFirstPdfFromZip(zipBytes) {
  const zip = await JSZip.loadAsync(zipBytes);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && !n.includes("__MACOSX"));
  const ordered = [
    ...names.filter((n) => n.toLowerCase().endsWith(".pdf")),
    ...names.filter((n) => !n.toLowerCase().endsWith(".pdf")),
  ];
  for (const name of ordered) {
    const entryBytes = await zip.files[name].async("uint8array");
    if (hasPdfMagicBytes(entryBytes)) {
      return { bytes: entryBytes, entryName: name };
    }
  }
  return null;
}

function buildStoragePath(row) {
  const exam = row.exam === "jee_main" ? "jee_main" : "cbse_12";
  const slugSub = String(row.subject || "paper")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "paper";
  const slugSet = row.shift_or_set
    ? `-${String(row.shift_or_set).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`
    : "";
  return `${exam}/${slugSub}-${row.year}${slugSet}.pdf`;
}

function getBrowserHeaders(sourceUrl) {
  let referer = "https://www.cbse.gov.in/cbsenew/question-paper.html";
  try {
    const parsed = new URL(sourceUrl);
    if (parsed.hostname.includes("cbseacademic")) {
      referer = "https://cbseacademic.nic.in/sqp_archive.html";
    } else if (parsed.hostname.includes("nta")) {
      referer = "https://nta.ac.in/";
    } else {
      referer = `${parsed.protocol}//${parsed.hostname}/`;
    }
  } catch {
    // Keep default referer
  }

  return {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    Accept: "application/pdf,application/zip,application/octet-stream;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: referer,
    Connection: "keep-alive",
  };
}

async function fetchCatalogRows() {
  const statuses = RETRY_ALL ? "(seeded,manual_needed,failed)" : "(seeded)";
  const params = new URLSearchParams({
    status: `in.${statuses}`,
    source_url: "not.is.null",
    select: "id,exam,subject,year,shift_or_set,source_url,storage_path,status",
    order: "year.desc",
    limit: String(LIMIT),
  });
  if (SUBJECT_FILTER) params.set("subject", `ilike.*${SUBJECT_FILTER}*`);
  if (YEAR_FILTER) params.set("year", `eq.${YEAR_FILTER}`);

  const res = await fetch(`${SUPABASE_URL}/rest/v1/pyq_catalog?${params.toString()}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
    },
  });

  if (!res.ok) {
    throw new Error(`Failed to fetch pyq_catalog (${res.status}): ${(await res.text()).slice(0, 250)}`);
  }
  return await res.json();
}

async function updateCatalogRow(id, patch) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/pyq_catalog?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    console.warn(`  [warn] DB patch failed for ${id}: ${res.status}`);
  }
}

async function uploadPdfToStorage(storagePath, pdfBytes) {
  const safePath = encodeURIComponent(storagePath).replace(/%2F/g, "/");
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/${PAPERS_BUCKET}/${safePath}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/pdf",
      "x-upsert": "true",
    },
    body: Buffer.from(pdfBytes),
  });
  if (!res.ok) {
    throw new Error(`Storage upload failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
}

async function downloadFile(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Download timeout")), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: getBrowserHeaders(url),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0) throw new Error("Empty response body");
    if (arrayBuf.byteLength > MAX_PDF_BYTES) throw new Error("File exceeds 25 MB limit");
    return {
      bytes: new Uint8Array(arrayBuf),
      contentType: String(res.headers.get("content-type") || "").toLowerCase(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    console.error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
    process.exit(1);
  }

  console.log(`Fetching up to ${LIMIT} row(s) from pyq_catalog (DRY_RUN=${DRY_RUN}, RETRY_ALL=${RETRY_ALL})...`);
  const rows = await fetchCatalogRows();
  console.log(`Found ${rows.length} candidate row(s).`);

  if (rows.length === 0) {
    console.log("Nothing to ingest.");
    return;
  }

  let verified = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const label = `[${i + 1}/${rows.length}] ${row.exam} | ${row.subject} | ${row.year}${row.shift_or_set ? ` (${row.shift_or_set})` : ""}`;
    const storagePath = buildStoragePath(row);

    if (DRY_RUN) {
      console.log(`${label}\n   DRY_RUN -> would download ${row.source_url}\n   DRY_RUN -> would upload to ${PAPERS_BUCKET}/${storagePath}`);
      skipped++;
      continue;
    }

    try {
      console.log(`${label}\n   Downloading: ${row.source_url}`);
      const { bytes, contentType } = await downloadFile(row.source_url);

      let pdfBytes = null;
      const isZip =
        row.source_url.toLowerCase().includes(".zip") ||
        contentType.includes("zip") ||
        hasZipMagicBytes(bytes);

      if (hasPdfMagicBytes(bytes)) {
        pdfBytes = bytes;
      } else if (isZip && hasZipMagicBytes(bytes)) {
        const extracted = await extractFirstPdfFromZip(bytes);
        if (extracted) {
          console.log(`   Unpacked ZIP entry: ${extracted.entryName}`);
          pdfBytes = extracted.bytes;
        }
      }

      if (!pdfBytes) {
        console.warn(`   SKIP (not a valid PDF / ZIP): ${row.source_url}`);
        await updateCatalogRow(row.id, { status: "manual_needed" });
        failed++;
        continue;
      }

      if (pdfBytes.byteLength < MIN_PDF_BYTES) {
        console.warn(`   SKIP (too small: ${(pdfBytes.byteLength / 1024).toFixed(1)} KB < 100 KB)`);
        await updateCatalogRow(row.id, { status: "manual_needed" });
        failed++;
        continue;
      }

      const pages = estimatePdfPages(pdfBytes);
      if (pages > 0 && pages < MIN_PDF_PAGES) {
        console.warn(`   SKIP (too few pages: ${pages} < ${MIN_PDF_PAGES})`);
        await updateCatalogRow(row.id, { status: "manual_needed" });
        failed++;
        continue;
      }

      await uploadPdfToStorage(storagePath, pdfBytes);
      await updateCatalogRow(row.id, { storage_path: storagePath, status: "verified" });
      console.log(`   VERIFIED -> ${PAPERS_BUCKET}/${storagePath} (${(pdfBytes.byteLength / 1024).toFixed(0)} KB, ~${pages || "?"} pages)`);
      verified++;
    } catch (err) {
      console.warn(`   ERROR: ${err?.message || err}`);
      await updateCatalogRow(row.id, { status: "manual_needed" });
      failed++;
    }
  }

  console.log(`\nSummary: verified=${verified}, failed/manual_needed=${failed}, dry_run_preview=${skipped}`);
}

main().catch((err) => {
  console.error("ingest-to-supabase failed:", err);
  process.exit(1);
});
