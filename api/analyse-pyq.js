// api/analyse-pyq.js — Vercel Serverless Function (Node.js)
// Replaces Supabase Edge Functions to eliminate 546 WORKER_RESOURCE_LIMIT.

const GEMINI_KEY = process.env.GEMINI_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const EXTRACT_MODEL = "gemini-3.5-flash-lite";
const REASON_MODEL = "gemini-3.6-flash";
const SHA_RE = /^[a-f0-9]{64}$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Gemini schemas ----------
const extractSchema = {
  type: "OBJECT",
  properties: {
    paper: {
      type: "OBJECT",
      properties: {
        subject: { type: "STRING", nullable: true },
        board_or_university: { type: "STRING", nullable: true },
        exam_year: { type: "INTEGER", nullable: true },
      },
    },
    questions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          question_no: { type: "STRING" },
          marks: { type: "INTEGER", nullable: true },
          chapter: { type: "STRING" },
          text: { type: "STRING" },
        },
        required: ["question_no", "chapter", "text"],
      },
    },
  },
  required: ["paper", "questions"],
};

const clusterSchema = {
  type: "OBJECT",
  properties: {
    clusters: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          cluster_id: { type: "STRING" },
          title: { type: "STRING" },
          chapter: { type: "STRING" },
          tier: { type: "STRING", enum: ["HIGH", "MEDIUM", "LOW"] },
          question_ids: { type: "ARRAY", items: { type: "STRING" } },
        },
        required: ["cluster_id", "title", "chapter", "tier", "question_ids"],
      },
    },
    predicted_mock: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          based_on_cluster_id: { type: "STRING" },
          chapter: { type: "STRING" },
          marks: { type: "INTEGER" },
          question: { type: "STRING" },
        },
        required: ["based_on_cluster_id", "chapter", "marks", "question"],
      },
    },
  },
  required: ["clusters", "predicted_mock"],
};

const answerSchema = {
  type: "OBJECT",
  properties: {
    answers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          cluster_id: { type: "STRING" },
          steps: { type: "ARRAY", items: { type: "STRING" } },
          final_answer: { type: "STRING" },
        },
        required: ["cluster_id", "steps", "final_answer"],
      },
    },
  },
  required: ["answers"],
};

// ---------- Prompts ----------
const EXTRACT_PROMPT = (text) => `
You are extracting questions from an exam paper. The text was pulled from a PDF, so layout may be broken.
Rules:
- Extract EVERY question and every sub-part such as (a), (b), (i), (ii) as its own item. Do not skip, merge, summarise, or solve anything.
- question_no is the printed label, for example "3(b)(ii)".
- chapter is the syllabus unit the question belongs to. Use the paper's section or unit heading if one exists, otherwise a short, consistent chapter name.
- marks is an integer if printed, otherwise null.
- text is the full question wording. Write maths in LaTeX wrapped in $...$.
- Do not use newline characters inside any string.
- The output must be valid JSON. Every LaTeX backslash must be doubled inside the JSON strings.

PAPER TEXT:
<<<
${text}
>>>`;

const CLUSTER_PROMPT = (list, paperCount) => `
You are analysing ${paperCount} past exam papers. Each line has the form: id | year | chapter | marks | question text.
Tasks:
1. Group questions that test the same underlying concept or method into clusters. Assign EVERY id to exactly one cluster. A question that stands alone is its own cluster.
2. Cover every chapter that appears in the list. Do not drop any chapter.
3. Give each cluster a short title, its chapter, and a tier. Use HIGH if it recurs across most papers or carries high marks, MEDIUM if it appears in some papers, and LOW if it appears only once.
4. predicted_mock: write up to 15 NEW questions in the style of these papers, weighted toward HIGH-tier clusters. Do not copy questions verbatim. Give each one its marks and the cluster_id it is based on.
Return only JSON that matches the schema.

QUESTIONS:
${list}`;

const ANSWER_PROMPT = (payload) => `
You write exam-ready model answers. The input is a JSON array of clusters, and each cluster contains questions from past papers.
For each cluster return:
- steps: an array of short step strings in solving order. One step per array item. Put maths in LaTeX wrapped in $...$.
- final_answer: one concise line with the result.
Rules: no newline characters inside any string. Keep each step under 60 words. The answers must be mathematically correct. If a question is ambiguous, state the assumption as the first step.
The output must be valid JSON. Every LaTeX backslash inside a JSON string must be doubled.

INPUT:
${payload}`;

// ---------- Helpers ----------
function parseModelJson(raw) {
  let s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  s = s.replace(/[\u0000-\u001F]/g, " ");
  s = s.replace(/\\\\|\\(?!["\\/]|u[0-9a-fA-F]{4})/g, (m) => (m === "\\\\" ? m : "\\\\"));
  try {
    return JSON.parse(s);
  } catch (e) {
    throw new HttpError(502, `Model JSON parse failed: ${e.message}`);
  }
}

async function fetchWithRetry(url, init, tries = 2) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, init);
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= tries) return res;
    await new Promise((r) => setTimeout(r, 800 * attempt));
  }
}

async function callGemini({ model, prompt, schema, maxOutputTokens, thinkingLevel }) {
  const modelsToTry = [...new Set([model, "gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-flash-lite-latest"])];
  let lastError = "Gemini request failed";

  for (const m of modelsToTry) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`;
    const res = await fetchWithRetry(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: schema,
          temperature: 0.2,
          maxOutputTokens,
          thinkingConfig: { thinkingLevel },
        },
      }),
    }, 2);

    if (!res.ok) {
      lastError = `Gemini ${res.status} (${m}): ${(await res.text()).slice(0, 200)}`;
      if (res.status === 503 || res.status === 429 || res.status === 404) continue;
      throw new HttpError(502, lastError);
    }

    const json = await res.json();
    const cand = json.candidates?.[0];
    if (cand?.finishReason === "MAX_TOKENS") return { data: null, truncated: true };

    const text = (cand?.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("");
    if (!text) throw new HttpError(502, `Empty Gemini response (finishReason=${cand?.finishReason})`);
    return { data: parseModelJson(text), truncated: false };
  }

  throw new HttpError(502, lastError);
}

async function extractPaper(text, depth = 0) {
  const r = await callGemini({
    model: EXTRACT_MODEL,
    prompt: EXTRACT_PROMPT(text),
    schema: extractSchema,
    maxOutputTokens: 65536,
    thinkingLevel: "MINIMAL",
  });
  if (!r.truncated && r.data) {
    return { meta: r.data.paper ?? {}, questions: r.data.questions ?? [] };
  }
  if (depth >= 3) throw new HttpError(422, "Paper still exceeds output limit after splitting");

  const mid = Math.floor(text.length / 2);
  const nl = text.indexOf("\n", mid);
  const at = nl === -1 ? mid : nl;
  const first = await extractPaper(text.slice(0, at + 800), depth + 1);
  const second = await extractPaper(text.slice(Math.max(0, at - 800)), depth + 1);

  const seen = new Set();
  const merged = [];
  for (const q of [...first.questions, ...second.questions]) {
    const key = q.question_no.trim().toLowerCase() + "|" + q.text.replace(/\s+/g, " ").trim().slice(0, 80).toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(q);
    }
  }
  return { meta: first.meta, questions: merged };
}

// ---------- Supabase REST ----------
const sbHeaders = () => ({ apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` });

async function getCachedRows(hashes) {
  if (!hashes.length) return [];
  const url = `${SUPABASE_URL}/rest/v1/cached_papers?select=*&sha256_hash=in.(${hashes.join(",")})`;
  const res = await fetch(url, { headers: sbHeaders() });
  if (!res.ok) throw new HttpError(500, `DB read failed: ${(await res.text()).slice(0, 300)}`);
  return await res.json();
}

async function upsertPaper(row) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/cached_papers?on_conflict=sha256_hash`, {
    method: "POST",
    headers: {
      ...sbHeaders(),
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new HttpError(500, `DB write failed: ${(await res.text()).slice(0, 300)}`);
}

function validateHashes(v) {
  if (!Array.isArray(v) || v.length === 0 || v.length > 20) {
    throw new HttpError(400, "sha256s must be a non-empty array (max 20)");
  }
  if (v.some((h) => typeof h !== "string" || !SHA_RE.test(h))) {
    throw new HttpError(400, "Invalid sha256 value");
  }
  return v;
}

function computeChapterROI(reg, paperCount) {
  const agg = new Map();
  for (const q of Object.values(reg)) {
    const a = agg.get(q.chapter) ?? { totalMarks: 0, questions: 0, papers: new Set() };
    a.totalMarks += q.marks ?? 0;
    a.questions += 1;
    a.papers.add(q.sha);
    agg.set(q.chapter, a);
  }
  const grandTotal = [...agg.values()].reduce((s, a) => s + a.totalMarks, 0) || 1;
  return [...agg.entries()]
    .map(([chapter, a]) => ({
      chapter,
      questions_seen: a.questions,
      papers_appearing: a.papers.size,
      avg_marks_per_paper: Math.round((a.totalMarks / paperCount) * 10) / 10,
      share_of_marks_pct: Math.round((a.totalMarks / grandTotal) * 1000) / 10,
    }))
    .sort((x, y) => y.avg_marks_per_paper - x.avg_marks_per_paper);
}

// ---------- Actions ----------
async function handleCheck(body) {
  const sha256s = validateHashes(body.sha256s);
  const rows = await getCachedRows(sha256s);
  return { cached: rows.map((r) => r.sha256_hash) };
}

async function handleExtract(body) {
  const { sha256, fileName, text, subject, board_or_university, exam_year } = body;
  validateHashes([sha256]);
  if (typeof text !== "string" || text.length < 200 || text.length > 2_000_000) {
    throw new HttpError(400, "text must be between 200 and 2,000,000 characters");
  }

  const existing = await getCachedRows([sha256]);
  if (existing.length) {
    return { status: "cached", sha256, questionCount: existing[0].extracted_json.questions.length };
  }

  const { meta, questions } = await extractPaper(text);
  if (!questions.length) throw new HttpError(422, "No questions found in this paper");

  await upsertPaper({
    sha256_hash: sha256,
    file_name: fileName,
    subject: subject ?? meta.subject ?? null,
    board_or_university: board_or_university ?? meta.board_or_university ?? null,
    exam_year: exam_year ?? meta.exam_year ?? null,
    extracted_json: { paper: meta, questions },
  });
  return { status: "saved", sha256, questionCount: questions.length };
}

async function handleCluster(body) {
  const sha256s = validateHashes(body.sha256s);
  const rows = await getCachedRows(sha256s);
  if (!rows.length) throw new HttpError(404, "None of these papers are cached yet");

  const reg = {};
  let n = 0;
  for (const row of rows) {
    for (const q of row.extracted_json?.questions ?? []) {
      const id = `Q${++n}`;
      reg[id] = {
        id,
        sha: row.sha256_hash,
        paper: row.file_name,
        year: row.exam_year ?? null,
        chapter: q.chapter,
        marks: q.marks ?? null,
        text: q.text,
      };
    }
  }
  const ids = Object.keys(reg);
  const list = ids
    .map((id) => {
      const q = reg[id];
      return `${id} | ${q.year ?? "?"} | ${q.chapter} | ${q.marks ?? "?"} | ${q.text.replace(/\s+/g, " ").slice(0, 400)}`;
    })
    .join("\n");

  const r = await callGemini({
    model: REASON_MODEL,
    prompt: CLUSTER_PROMPT(list, rows.length),
    schema: clusterSchema,
    maxOutputTokens: 16384,
    thinkingLevel: "MEDIUM",
  });
  if (r.truncated || !r.data) throw new HttpError(422, "Clustering output was truncated. Retry.");

  const assigned = new Set();
  const clusters = (r.data.clusters ?? [])
    .map((c) => {
      const qIds = c.question_ids.filter((id) => reg[id] && !assigned.has(id));
      qIds.forEach((id) => assigned.add(id));
      return { ...c, question_ids: qIds };
    })
    .filter((c) => c.question_ids.length > 0);

  for (const id of ids) {
    if (!assigned.has(id)) {
      clusters.push({
        cluster_id: `S${id}`,
        title: reg[id].text.slice(0, 80),
        chapter: reg[id].chapter,
        tier: "LOW",
        question_ids: [id],
      });
    }
  }

  return {
    paper_count: rows.length,
    questions: reg,
    clusters,
    chapter_roi: computeChapterROI(reg, rows.length),
    predicted_mock: r.data.predicted_mock ?? [],
  };
}

async function handleAnswers(body) {
  const clusters = body.clusters;
  if (!Array.isArray(clusters) || clusters.length === 0 || clusters.length > 4) {
    throw new HttpError(400, "Send 1 to 4 clusters per answers request");
  }
  const payload = clusters.map((c) => ({
    cluster_id: String(c.cluster_id),
    title: String(c.title).slice(0, 200),
    chapter: String(c.chapter).slice(0, 100),
    questions: (c.questions ?? []).slice(0, 10).map((q) => ({
      text: String(q.text).slice(0, 1200),
      marks: q.marks ?? null,
    })),
  }));

  const r = await callGemini({
    model: REASON_MODEL,
    prompt: ANSWER_PROMPT(JSON.stringify(payload)),
    schema: answerSchema,
    maxOutputTokens: 16384,
    thinkingLevel: "LOW",
  });
  if (r.truncated || !r.data) throw new HttpError(422, "Answer batch was truncated. Send fewer clusters.");
  return { answers: r.data.answers ?? [] };
}

// ---------- Vercel Handler ----------
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, apikey");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  try {
    if (!GEMINI_KEY || !SUPABASE_URL || !SERVICE_KEY) {
      throw new HttpError(500, "Missing env vars on Vercel: GEMINI_API_KEY, SUPABASE_URL, or SUPABASE_SERVICE_ROLE_KEY");
    }
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    let result;
    switch (body.action) {
      case "check": result = await handleCheck(body); break;
      case "extract": result = await handleExtract(body); break;
      case "cluster": result = await handleCluster(body); break;
      case "answers": result = await handleAnswers(body); break;
      default: throw new HttpError(400, "Unknown action");
    }
    return res.status(200).json(result);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    console.error(err);
    return res.status(status).json({ error: err.message || String(err) });
  }
}
