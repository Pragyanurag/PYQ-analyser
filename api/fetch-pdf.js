// api/fetch-pdf.js — Backend proxy to central router /api/fetch-pdf
// Keeps ROUTER_API_SECRET strictly server-side and updates public.pyq_catalog on success.

const ROUTER_URL = (process.env.ROUTER_URL || "https://universal-ai-search-router.vercel.app").replace(/\/+$/, "");
const ROUTER_API_SECRET = process.env.ROUTER_API_SECRET || "";
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

async function upsertCatalogRow(row) {
  if (!SUPABASE_URL || !SERVICE_KEY) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/pyq_catalog?on_conflict=exam,subject,year,shift_or_set`, {
      method: "POST",
      headers: {
        apikey: SERVICE_KEY,
        Authorization: `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(row),
    });
  } catch (err) {
    console.warn("pyq_catalog update warning:", err?.message || err);
  }
}

async function createSignedUrl(storagePath) {
  if (!SUPABASE_URL || !SERVICE_KEY || !storagePath) return null;
  try {
    const res = await fetch(
      `${SUPABASE_URL}/storage/v1/object/sign/pyq-papers/${encodeURIComponent(storagePath).replace(/%2F/g, "/")}`,
      {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: 3600 }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return data.signedURL ? `${SUPABASE_URL}/storage/v1${data.signedURL}` : null;
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });

  if (!ROUTER_API_SECRET) {
    return res.status(500).json({ ok: false, error: "ROUTER_API_SECRET is not configured on Vercel." });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const url = String(body.url || "").trim();
  const exam = body.exam === "jee_main" ? "jee_main" : "cbse_12";
  const subject = String(body.subject || "").trim();
  const year = Number(body.year) || new Date().getFullYear();
  const shiftOrSet = String(body.shift_or_set || "").trim();
  const filename = String(
    body.filename || `${exam}/${subject.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "paper"}-${year}${shiftOrSet ? `-${shiftOrSet.replace(/[^a-z0-9]+/gi, "-")}` : ""}.pdf`
  ).trim();

  if (!url) {
    return res.status(400).json({ ok: false, error: "Missing PDF URL." });
  }

  try {
    const upstream = await fetch(`${ROUTER_URL}/api/fetch-pdf`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ROUTER_API_SECRET}`,
      },
      body: JSON.stringify({
        url,
        filename,
        expectedYear: year,
        expectedSubject: subject || undefined,
      }),
    });

    if (upstream.status === 503 || upstream.status === 429) {
      return res.status(503).json({
        ok: false,
        reason: "temporarily_unavailable",
        message: "PDF fetcher service is temporarily unavailable. Please open the source link and upload manually.",
      });
    }

    const data = await upstream.json().catch(() => ({ ok: false }));

    if (data && data.ok === true && data.path) {
      if (subject) {
        await upsertCatalogRow({
          exam,
          subject,
          year,
          shift_or_set: shiftOrSet,
          source_url: url,
          storage_path: data.path,
          status: "verified",
        });
      }
      const signedUrl = await createSignedUrl(data.path);
      return res.status(200).json({
        ...data,
        signed_url: signedUrl,
      });
    }

    if (subject) {
      await upsertCatalogRow({
        exam,
        subject,
        year,
        shift_or_set: shiftOrSet,
        source_url: url,
        status: "manual_needed",
      });
    }

    return res.status(200).json({
      ok: false,
      reason: data?.reason || "not_a_pdf_or_blocked",
      url,
    });
  } catch (err) {
    console.error("fetch-pdf proxy error:", err?.message || err);
    return res.status(503).json({
      ok: false,
      reason: "temporarily_unavailable",
      message: "Could not reach the PDF fetcher service. Please try manual upload.",
    });
  }
}
