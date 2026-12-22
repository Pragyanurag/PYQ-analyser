// api/analyse-pyq.js — Vercel Serverless Function
// Handles PYQ extraction, listing saved papers, detailed report + clustering,
// on-demand answer generation + caching, and Gemini -> Groq failover.

const crypto = require("crypto");

const GEMINI_KEY = process.env.GEMINI_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GROQ_KEY = process.env.GROQ_API_KEY;

const GROQ_API_URL = "ht" + "tps://api.groq.com/openai/v1/chat/completions";
const GEMINI_BASE_URL = "ht" + "tps://generativelanguage.googleapis.com/v1beta/models/";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function hashQuestion(text, subject = "") {
  return crypto
    .createHash("sha256")
    .update(`${subject.trim().toLowerCase()}::${text.trim().toLowerCase()}`)
    .digest("hex");
}

function parseModelJson(raw) {
  if (!raw || typeof raw !== "string") {
    throw new HttpError(502, "Model returned empty response");
  }
  let cleaned = raw.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new HttpError(502, `Invalid JSON from model: ${cleaned.slice(0, 180)}`);
  }
}

async function fetchWithRetry(url, options, maxRetries = 2) {
  let lastRes = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok || (res.status !== 503 && res.status !== 429)) {
        return res;
      }
      lastRes = res;
      if (attempt < maxRetries) {
        const delay = 1000 * Math.pow(2, attempt);
        await new Promise((r) => setTimeout(r, delay));
      }
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new HttpError(502, "Network request failed");
}

async function supabaseFetch(path, options = {}) {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    throw new HttpError(500, "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not configured on Vercel");
  }
  const url = `${SUPABASE_URL.replace(/\/+$/, "")}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new HttpError(500, `DB error (${res.status}): ${text.slice(0, 300)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function callGroq(prompt, schema) {
  if (!GROQ_KEY) throw new HttpError(502, "GROQ_API_KEY not configured on Vercel");
  const models = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
  let lastErr = "Groq request failed";

  for (const m of models) {
    const res = await fetchWithRetry(
      GROQ_API_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${GROQ_KEY}`,
        },
        body: JSON.stringify({
          model: m,
          messages: [
            {
              role: "system",
              content: `Return ONLY valid JSON matching this schema: ${JSON.stringify(schema)}. No markdown, no extra text.`,
            },
            { role: "user", content: prompt },
          ],
          response_format: { type: "json_object" },
          temperature: 0.2,
        }),
      },
      2
    );

    if (!res.ok) {
      lastErr = `Groq ${res.status} (${m}): ${(await res.text()).slice(0, 200)}`;
      if (res.status === 503 || res.status === 429 || res.status === 404) continue;
      throw new HttpError(502, lastErr);
    }

    const json = await res.json();
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new HttpError(502, `Empty Groq response (${m})`);
    return { data: parseModelJson(content), truncated: false };
  }

  throw new HttpError(502, lastErr);
}

async function callGemini({ model, prompt, schema, maxOutputTokens = 8192, thinkingLevel = "low" }) {
  if (!GEMINI_KEY && !GROQ_KEY) {
    throw new HttpError(500, "Neither GEMINI_API_KEY nor GROQ_API_KEY is configured on Vercel");
  }

  let lastError = "Gemini request failed";

  if (GEMINI_KEY) {
    const modelsToTry = [
      ...new Set([
        model || "gemini-flash-lite-latest",
        "gemini-3.5-flash-lite",
        "gemini-3.6-flash",
        "gemini-flash-lite-latest",
      ]),
    ];

    for (const m of modelsToTry) {
      const url = `${GEMINI_BASE_URL}${m}:generateContent`;
      const res = await fetchWithRetry(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": GEMINI_KEY,
          },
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
        },
        2
      );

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
      if (!text) {
        throw new HttpError(502, `Empty Gemini response (finishReason=${cand?.finishReason})`);
      }
      return { data: parseModelJson(text), truncated: false };
    }
  }

  if (GROQ_KEY) {
    console.warn(`Gemini unavailable (${lastError}), falling back to Groq...`);
    return await callGroq(prompt, schema);
  }

  throw new HttpError(502, lastError);
}

// ---------- Schemas ----------
const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    paper: {
      type: "object",
      properties: {
        subject: { type: "string" },
        exam_year: { type: "integer" },
        board_or_exam: { type: "string" },
        total_marks: { type: "integer" },
      },
      required: ["subject"],
    },
    questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          q_no: { type: "string" },
          section: { type: "string" },
          marks: { type: "number" },
          type: { type: "string" },
          chapter: { type: "string" },
          topic: { type: "string" },
          text: { type: "string" },
          sub_parts: { type: "array", items: { type: "string" } },
          difficulty: { type: "string" },
        },
        required: ["text"],
      },
    },
  },
  required: ["paper", "questions"],
};

const CLUSTER_SCHEMA = {
  type: "object",
  properties: {
    executive_summary: { type: "string" },
    key_formulas_or_concepts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          chapter: { type: "string" },
          expression_or_rule: { type: "string" },
          frequency: { type: "integer" },
        },
        required: ["name", "expression_or_rule"],
      },
    },
    student_tips: {
      type: "array",
      items: { type: "string" },
    },
    clusters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          chapter: { type: "string" },
          sub_topics: { type: "array", items: { type: "string" } },
          frequency: { type: "integer" },
          years_appeared: { type: "array", items: { type: "string" } },
          importance: { type: "string" },
          examiner_trap: { type: "string" },
          representative_question: { type: "string" },
          question_indices: { type: "array", items: { type: "integer" } },
        },
        required: ["topic", "frequency", "representative_question"],
      },
    },
  },
  required: ["clusters"],
};

const ANSWERS_SCHEMA = {
  type: "object",
  properties: {
    answers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          q_no: { type: "string" },
          question: { type: "string" },
          answer: { type: "string" },
          key_points: { type: "array", items: { type: "string" } },
        },
        required: ["question", "answer"],
      },
    },
  },
  required: ["answers"],
};

// ---------- Route Handler ----------
export default async function handler(req, res) {
  setCors(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST only" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const action = body.action || "extract";

    // 0) LIST SAVED PAPERS (Cloud Supabase)
    if (action === "list") {
      const rows = await supabaseFetch(
        `/rest/v1/cached_papers?select=sha256_hash,file_name,subject,exam_year&order=exam_year.desc`
      );
      return res.status(200).json({ papers: rows || [] });
    }

    // 0b) FETCH ONE SAVED PAPER BY HASH
    if (action === "get_paper") {
      const { sha256_hash } = body;
      if (!sha256_hash) throw new HttpError(400, "Missing sha256_hash");
      const rows = await supabaseFetch(
        `/rest/v1/cached_papers?sha256_hash=eq.${encodeURIComponent(sha256_hash)}&select=sha256_hash,file_name,extracted_json`
      );
      if (!rows || rows.length === 0) throw new HttpError(404, "Paper not found in Supabase");
      return res.status(200).json(rows[0]);
    }

    // 1) EXTRACT
    if (action === "extract") {
      const { sha256_hash, filename, file_name, raw_text, text, model } = body;
      const paperName = file_name || filename || "paper.pdf";
      const paperText = raw_text || text || "";

      if (sha256_hash) {
        const cached = await supabaseFetch(
          `/rest/v1/cached_papers?sha256_hash=eq.${encodeURIComponent(sha256_hash)}&select=extracted_json`
        );
        if (cached && cached.length > 0 && cached[0].extracted_json) {
          return res.status(200).json({ cached: true, ...cached[0].extracted_json });
        }
      }

      if (!paperText.trim()) {
        throw new HttpError(400, "Missing paper text for extraction");
      }

      const prompt = `Extract all exam paper metadata and every question accurately from this previous-year question paper (${paperName}). Preserve numerical values, formulas, units, and sub-parts.\n\n${paperText}`;

      const result = await callGemini({
        model,
        prompt,
        schema: EXTRACT_SCHEMA,
        maxOutputTokens: 8192,
        thinkingLevel: "low",
      });

      if (sha256_hash && result.data) {
        const paper = result.data.paper || {};
        await supabaseFetch(`/rest/v1/cached_papers?on_conflict=sha256_hash`, {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify({
            sha256_hash,
            file_name: paperName || null,
            subject: paper.subject || null,
            exam_year: paper.exam_year || null,
            extracted_json: result.data,
          }),
        });
      }

      return res.status(200).json({ cached: false, ...result.data });
    }

    // 2) CLUSTER + DETAILED REPORT (compact payload for Groq 8,000 TPM limit)
    if (action === "cluster") {
      const { questions, subject, model } = body;
      if (!Array.isArray(questions) || questions.length === 0) {
        throw new HttpError(400, "Missing questions array for clustering");
      }

      const compactQuestions = questions.slice(0, 180).map((q, idx) => ({
        i: q.index ?? idx,
        c: String(q.chapter || "General").slice(0, 30),
        m: q.marks || 0,
        y: q.year || "",
        t: String(q.text || "").slice(0, 120),
      }));

      const prompt = `Analyze these ${subject || "exam"} previous-year questions and produce a DETAILED EXAM INTELLIGENCE REPORT:
1. executive_summary: A concise 3-4 sentence overview of the exam pattern, highest-weightage units, and repeated trends.
2. key_formulas_or_concepts: Top 8-12 most repeated formulas (for Physics/Maths) OR named reactions/reagents/key rules/exceptions (for Chemistry/Biology), with chapter, expression_or_rule, and frequency count.
3. student_tips: 5-7 specific, actionable exam preparation tips and high-ROI study order based strictly on these papers (where students lose marks, what to master first).
4. clusters: Group repeated questions into high-yield topic clusters. Include specific sub_topics inside each cluster, frequency count, years_appeared, importance (High/Medium/Low), a short examiner_trap note, representative_question, and question_indices.

Questions:\n${JSON.stringify(compactQuestions)}`;

      const result = await callGemini({
        model,
        prompt,
        schema: CLUSTER_SCHEMA,
        maxOutputTokens: 8192,
        thinkingLevel: "low",
      });

      return res.status(200).json(result.data);
    }

    // 3) ANSWERS (with optional Supabase cache lookup/save)
    if (action === "answers") {
      const { questions, subject, model } = body;
      if (!Array.isArray(questions) || questions.length === 0) {
        throw new HttpError(400, "Missing questions array for answers");
      }

      if (questions.length === 1) {
        const qItem = questions[0];
        const qText = typeof qItem === "string" ? qItem : qItem.text || qItem.question || "";
        const qHash = hashQuestion(qText, subject || "");

        try {
          const cached = await supabaseFetch(
            `/rest/v1/cached_answers?question_hash=eq.${encodeURIComponent(qHash)}&select=answer_json`
          );
          if (cached && cached.length > 0 && cached[0].answer_json) {
            return res.status(200).json({ cached: true, answers: [cached[0].answer_json] });
          }
        } catch {
          // Table might not exist yet; continue without breaking
        }

        const prompt = `Write a concise, accurate, step-by-step exam-ready solution and key points for this ${subject || "exam"} question.\n\nQuestion:\n${qText}`;
        const result = await callGemini({
          model,
          prompt,
          schema: ANSWERS_SCHEMA,
          maxOutputTokens: 2048,
          thinkingLevel: "low",
        });

        const ansObj = result.data?.answers?.[0];
        if (ansObj) {
          try {
            await supabaseFetch(`/rest/v1/cached_answers?on_conflict=question_hash`, {
              method: "POST",
              headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
              body: JSON.stringify({
                question_hash: qHash,
                subject: subject || null,
                question_text: qText.slice(0, 1000),
                answer_json: ansObj,
              }),
            });
          } catch {
            // Non-blocking if cached_answers table isn't created yet
          }
        }

        return res.status(200).json({ cached: false, ...(result.data || { answers: [] }) });
      }

      const prompt = `Write concise, accurate, step-by-step exam-ready solutions and key points for these ${subject || "exam"} questions.\n\nQuestions:\n${JSON.stringify(questions)}`;
      const result = await callGemini({
        model,
        prompt,
        schema: ANSWERS_SCHEMA,
        maxOutputTokens: 8192,
        thinkingLevel: "low",
      });

      return res.status(200).json(result.data);
    }

    throw new HttpError(400, `Unknown action: ${action}`);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    console.error("analyse-pyq error:", err);
    return res.status(status).json({ error: err.message || "Internal server error" });
  }
}
