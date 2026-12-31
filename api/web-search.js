// api/web-search.js — Backend proxy to central router /api/web-search
// Keeps ROUTER_API_SECRET strictly server-side.

const ROUTER_URL = (process.env.ROUTER_URL || "https://universal-ai-search-router.vercel.app").replace(/\/+$/, "");
const ROUTER_API_SECRET = process.env.ROUTER_API_SECRET || "";

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

export default async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "POST only" });

  if (!ROUTER_API_SECRET) {
    return res.status(500).json({ ok: false, error: "ROUTER_API_SECRET is not configured on Vercel." });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const query = String(body.query || "").trim();
  if (!query) {
    return res.status(400).json({ ok: false, error: "Missing search query." });
  }

  try {
    const upstream = await fetch(`${ROUTER_URL}/api/web-search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ROUTER_API_SECRET}`,
      },
      body: JSON.stringify({
        query,
        mode: body.mode || "pdf",
        maxResults: Math.min(Math.max(Number(body.maxResults) || 6, 1), 12),
        forceRefresh: Boolean(body.forceRefresh),
        includeAnswer: false,
      }),
    });

    if (upstream.status === 503 || upstream.status === 429) {
      return res.status(503).json({
        ok: false,
        results: [],
        direct_pdfs: [],
        landing_pages: [],
        notice: "Web search service is temporarily unavailable. Please try again shortly or upload the PDF manually.",
      });
    }

    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return res.status(upstream.status).json({
        ok: false,
        status: upstream.status,
        results: [],
        direct_pdfs: [],
        landing_pages: [],
        error: data?.error || data?.notice || `Search router returned HTTP ${upstream.status}.`,
        notice: data?.notice || data?.error || `Search router returned HTTP ${upstream.status}.`,
      });
    }
    return res.status(200).json(data);
  } catch (err) {
    console.error("web-search proxy error:", err?.message || err);
    return res.status(503).json({
      ok: false,
      results: [],
      direct_pdfs: [],
      landing_pages: [],
      notice: "Could not reach the search service right now. Please try again later.",
    });
  }
}
