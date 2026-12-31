// api/catalog.js — Tier 1 pyq_catalog lookup & manual PDF upload registration
// Uses SUPABASE_SERVICE_ROLE_KEY strictly on the backend.

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const PAPERS_BUCKET = "pyq-papers";
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MIN_UPLOAD_BYTES = 50 * 1024;

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function hasPdfMagicBytes(buf) {
  return (
    buf.length >= 5 &&
    buf[0] === 0x25 && // %
    buf[1] === 0x50 && // P
    buf[2] === 0x44 && // D
    buf[3] === 0x46 && // F
    buf[4] === 0x2d    // -
  );
}

async function createSignedUrl(storagePath) {
  const safePath = encodeURIComponent(storagePath).replace(/%2F/g, "/");
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${PAPERS_BUCKET}/${safePath}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ expiresIn: 3600 }),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  return data.signedURL ? `${SUPABASE_URL}/storage/v1${data.signedURL}` : null;
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });

  if (!SUPABASE_URL || !SERVICE_KEY) {
    return res.status(500).json({ ok: false, error: "Supabase credentials not configured on Vercel." });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const action = body.action || "lookup";

  try {
    // 1) Tier 1 lookup in public.pyq_catalog
    if (action === "lookup") {
      const exam = body.exam === "jee_main" ? "jee_main" : "cbse_12";
      const subject = String(body.subject || "").trim();
      const year = Number(body.year) || 0;
      const shiftOrSet = String(body.shift_or_set || "").trim();

      if (!subject || !year) {
        return res.status(400).json({ ok: false, error: "Missing subject or year." });
      }

      const params = new URLSearchParams({
        exam: `eq.${exam}`,
        subject: `ilike.${subject}`,
        year: `eq.${year}`,
        select: "id,exam,subject,year,shift_or_set,source_url,storage_path,status,created_at",
        limit: "10",
      });
      if (shiftOrSet) params.set("shift_or_set", `ilike.${shiftOrSet}`);

      const dbRes = await fetch(`${SUPABASE_URL}/rest/v1/pyq_catalog?${params.toString()}`, {
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
        },
      });

      if (!dbRes.ok) {
        const errText = await dbRes.text();
        return res.status(200).json({
          ok: true,
          found: false,
          verified: false,
          notice: errText.includes("does not exist")
            ? "pyq_catalog table is not migrated yet."
            : "Catalog lookup returned empty.",
        });
      }

      const rows = await dbRes.json();
      const verifiedRow = (rows || []).find((r) => r.status === "verified" && r.storage_path);
      if (verifiedRow) {
        const signedUrl = await createSignedUrl(verifiedRow.storage_path);
        return res.status(200).json({
          ok: true,
          found: true,
          verified: true,
          signed_url: signedUrl,
          record: verifiedRow,
        });
      }

      const seededRow = (rows || []).find((r) => r.source_url) || (rows || [])[0] || null;
      return res.status(200).json({
        ok: true,
        found: Boolean(seededRow),
        verified: false,
        record: seededRow,
      });
    }

    // 2) Manual drag-and-drop upload registration -> upload to pyq-papers + upsert verified
    if (action === "register_manual") {
      const exam = body.exam === "jee_main" ? "jee_main" : "cbse_12";
      const subject = String(body.subject || "").trim();
      const year = Number(body.year) || new Date().getFullYear();
      const shiftOrSet = String(body.shift_or_set || "").trim();
      const pdfBase64 = String(body.pdf_base64 || "");
      const pages = Number(body.pages) || 0;

      if (!subject || !pdfBase64) {
        return res.status(400).json({ ok: false, error: "Missing subject or PDF payload." });
      }

      const cleanBase64 = pdfBase64.replace(/^data:application\/pdf;base64,/i, "");
      const buf = Buffer.from(cleanBase64, "base64");

      if (!hasPdfMagicBytes(buf)) {
        return res.status(400).json({ ok: false, error: "Uploaded file is not a valid PDF (%PDF- header missing)." });
      }
      if (buf.byteLength < MIN_UPLOAD_BYTES) {
        return res.status(400).json({ ok: false, error: "PDF is too small (< 50 KB) — likely a notice or corrupt file." });
      }
      if (buf.byteLength > MAX_UPLOAD_BYTES) {
        return res.status(400).json({ ok: false, error: "PDF exceeds 25 MB safety limit." });
      }
      if (pages > 0 && pages < 2) {
        return res.status(400).json({ ok: false, error: "PDF has fewer than 2 pages — likely not a full question paper." });
      }

      const slugSub = subject.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "paper";
      const slugSet = shiftOrSet ? `-${shiftOrSet.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : "";
      const storagePath = `${exam}/${slugSub}-${year}${slugSet}.pdf`;
      const safePath = encodeURIComponent(storagePath).replace(/%2F/g, "/");

      const uploadRes = await fetch(`${SUPABASE_URL}/storage/v1/object/${PAPERS_BUCKET}/${safePath}`, {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/pdf",
          "x-upsert": "true",
        },
        body: buf,
      });

      if (!uploadRes.ok) {
        const txt = await uploadRes.text();
        return res.status(502).json({ ok: false, error: `Storage upload failed: ${txt.slice(0, 200)}` });
      }

      const upsertRes = await fetch(
        `${SUPABASE_URL}/rest/v1/pyq_catalog?on_conflict=exam,subject,year,shift_or_set`,
        {
          method: "POST",
          headers: {
            apikey: SERVICE_KEY,
            Authorization: `Bearer ${SERVICE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=representation",
          },
          body: JSON.stringify({
            exam,
            subject,
            year,
            shift_or_set: shiftOrSet,
            storage_path: storagePath,
            status: "verified",
          }),
        }
      );

      if (!upsertRes.ok) {
        const txt = await upsertRes.text();
        return res.status(502).json({ ok: false, error: `Catalog update failed: ${txt.slice(0, 200)}` });
      }

      const signedUrl = await createSignedUrl(storagePath);
      return res.status(200).json({
        ok: true,
        storage_path: storagePath,
        signed_url: signedUrl,
        status: "verified",
      });
    }

    return res.status(400).json({ ok: false, error: `Unknown catalog action: ${action}` });
  } catch (err) {
    console.error("catalog handler error:", err?.message || err);
    return res.status(500).json({ ok: false, error: err?.message || "Catalog error" });
  }
}
