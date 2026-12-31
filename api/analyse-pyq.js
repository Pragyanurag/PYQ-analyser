// api/analyse-pyq.js — Vercel Serverless Function
// Handles PYQ extraction, listing saved papers, detailed report + clustering,
// on-demand answer generation + caching, official syllabus order, deep chapter analysis.
// Routes ALL AI calls through the central router: ${ROUTER_URL}/api/chat.

const crypto = require("crypto");

const ROUTER_URL = (process.env.ROUTER_URL || "https://universal-ai-search-router.vercel.app").replace(/\/+$/, "");
const ROUTER_API_SECRET = process.env.ROUTER_API_SECRET || "";
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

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

function sanitizeJsonBackslashes(raw) {
  return String(raw).replace(/\\(?!["\\/bfnrt]|u[0-9a-fA-F]{4})/g, "\\\\");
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
    try {
      return JSON.parse(sanitizeJsonBackslashes(cleaned));
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start !== -1 && end !== -1 && end > start) {
        const slice = cleaned.slice(start, end + 1);
        try {
          return JSON.parse(slice);
        } catch {
          return JSON.parse(sanitizeJsonBackslashes(slice));
        }
      }
      throw new HttpError(502, `Invalid JSON from model: ${cleaned.slice(0, 180)}`);
    }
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

async function callGemini({ model, prompt, schema, maxOutputTokens = 4096, task = "pyq-analysis", timeoutMs = 25000 }) {
  if (!ROUTER_API_SECRET) {
    throw new HttpError(500, "ROUTER_API_SECRET is not configured on Vercel");
  }

  const systemPrompt = schema
    ? `Return ONLY valid JSON strictly matching this schema: ${JSON.stringify(schema)}. Do not wrap in markdown fences or add extra commentary. Format all mathematical, physics, and chemistry formulas, Greek symbols, subscripts, superscripts, and fractions in standard LaTeX ($...$ inline, $$...$$ display).`
    : "Return ONLY valid JSON with no markdown fences or extra text.";

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${ROUTER_API_SECRET}`,
  };

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(`${ROUTER_URL}/api/chat`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        prompt,
        system: systemPrompt,
        model: model || undefined,
        temperature: 0.2,
        maxTokens: maxOutputTokens,
        task,
        needSearch: false,
      }),
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new HttpError(
        504,
        `AI router timed out after ${Math.round(timeoutMs / 1000)}s for this chunk. Please retry or upload a smaller section.`
      );
    }
    console.error("Central router unreachable:", err?.message || err);
    throw new HttpError(
      503,
      "The AI service is temporarily unavailable. Please wait a moment and try again."
    );
  } finally {
    clearTimeout(timeoutHandle);
  }

  if (res.status === 503 || res.status === 429) {
    throw new HttpError(
      503,
      "The AI service is temporarily busy or unavailable (503). Please try again shortly."
    );
  }

  if (res.status === 401) {
    throw new HttpError(502, "Central router rejected authentication. Check ROUTER_API_SECRET on Vercel.");
  }

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new HttpError(
      res.status >= 500 ? 503 : 502,
      payload.error || `Central router error (${res.status}). Please try again.`
    );
  }

  const content = payload.content;
  if (!content) {
    throw new HttpError(502, "Central router returned an empty AI response.");
  }

  return {
    data: parseModelJson(content),
    truncated: false,
    providerUsed: payload.providerUsed || null,
    modelUsed: payload.modelUsed || null,
  };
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

const SYLLABUS_SCHEMA = {
  type: "object",
  properties: {
    board: { type: "string" },
    class_level: { type: "string" },
    subject: { type: "string" },
    chapters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          unit_order: { type: "integer" },
          unit_label: { type: "string" },
          title: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          keywords: { type: "array", items: { type: "string" } },
        },
        required: ["unit_order", "title"],
      },
    },
  },
  required: ["chapters"],
};

const CHAPTER_ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    overview: { type: "string" },
    weightage_summary: { type: "string" },
    high_frequency_topics: {
      type: "array",
      items: {
        type: "object",
        properties: {
          topic: { type: "string" },
          sub_topics: { type: "array", items: { type: "string" } },
          weightage_note: { type: "string" },
          frequency_label: { type: "string" },
          typical_marks: { type: "string" },
          detailed_analysis: { type: "string" },
          common_traps: { type: "string" },
        },
        required: ["topic", "detailed_analysis"],
      },
    },
    question_patterns: {
      type: "array",
      items: {
        type: "object",
        properties: {
          pattern_type: { type: "string" },
          frequency_share: { type: "string" },
          how_examiner_frames_it: { type: "string" },
          scoring_tip: { type: "string" },
        },
        required: ["pattern_type", "how_examiner_frames_it"],
      },
    },
    formulas_and_laws: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          latex_expression: { type: "string" },
          variables_and_units: { type: "string" },
          conditions_or_exceptions: { type: "string" },
          exam_application: { type: "string" },
        },
        required: ["name", "latex_expression"],
      },
    },
    named_reactions_or_principles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          latex_equation_or_statement: { type: "string" },
          reagents_or_conditions: { type: "string" },
          exam_note: { type: "string" },
        },
        required: ["name", "latex_equation_or_statement"],
      },
    },
    example_questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          marks: { type: "string" },
          question_latex: { type: "string" },
          approach_outline: { type: "string" },
        },
        required: ["question_latex", "approach_outline"],
      },
    },
    study_strategy: {
      type: "array",
      items: { type: "string" },
    },
    examiner_pitfalls: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["overview", "high_frequency_topics", "question_patterns", "formulas_and_laws", "example_questions"],
};

function normalizeKey(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

// ---------- Route Handler ----------
function splitPaperIntoChunks(text, targetChunkSize = 5500) {
  const cleaned = String(text || "").trim();
  if (!cleaned) return [];
  if (cleaned.length <= targetChunkSize + 500) return [cleaned];

  // Prefer splitting on PDF.js page markers (`--- PAGE N ---`) so questions stay intact
  const pageParts = cleaned.split(/(?=--- PAGE \d+ ---)/i).filter((p) => p.trim());
  const chunks = [];

  if (pageParts.length > 1) {
    let current = "";
    for (const part of pageParts) {
      if (part.length > targetChunkSize + 500) {
        if (current.trim()) {
          chunks.push(current.trim());
          current = "";
        }
        // Sub-split an unusually long single page by paragraph/line
        let pos = 0;
        while (pos < part.length) {
          let end = Math.min(pos + targetChunkSize, part.length);
          if (end < part.length) {
            const nl = part.lastIndexOf("\n", end);
            const sp = part.lastIndexOf(" ", end);
            if (nl > pos + targetChunkSize * 0.6) end = nl;
            else if (sp > pos + targetChunkSize * 0.6) end = sp;
          }
          const slice = part.slice(pos, end).trim();
          if (slice) chunks.push(slice);
          pos = end;
        }
        continue;
      }

      if (current && current.length + part.length > targetChunkSize) {
        chunks.push(current.trim());
        current = part;
      } else {
        current = current ? `${current}\n${part}` : part;
      }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
  }

  // Fallback: split plain text on newline/space boundaries
  let pos = 0;
  while (pos < cleaned.length) {
    let end = Math.min(pos + targetChunkSize, cleaned.length);
    if (end < cleaned.length) {
      const nl = cleaned.lastIndexOf("\n", end);
      const sp = cleaned.lastIndexOf(" ", end);
      if (nl > pos + targetChunkSize * 0.6) end = nl;
      else if (sp > pos + targetChunkSize * 0.6) end = sp;
    }
    const slice = cleaned.slice(pos, end).trim();
    if (slice) chunks.push(slice);
    pos = end;
  }
  return chunks;
}

function mergeExtractedResults(chunkResults, fallbackSubject = "General") {
  const mergedPaper = {
    subject: fallbackSubject,
    exam_year: null,
    board_or_exam: "",
    total_marks: null,
  };
  const mergedQuestions = [];
  const seenKeys = new Set();

  for (const res of chunkResults) {
    const p = res?.paper || {};
    if (p.subject && (!mergedPaper.subject || mergedPaper.subject === fallbackSubject)) {
      mergedPaper.subject = p.subject;
    }
    if (p.exam_year && !mergedPaper.exam_year) {
      mergedPaper.exam_year = p.exam_year;
    }
    if (p.board_or_exam && !mergedPaper.board_or_exam) {
      mergedPaper.board_or_exam = p.board_or_exam;
    }
    if (p.total_marks && !mergedPaper.total_marks) {
      mergedPaper.total_marks = p.total_marks;
    }

    const qs = Array.isArray(res?.questions) ? res.questions : [];
    for (const q of qs) {
      const text = String(q?.text || "").trim();
      if (!text) continue;
      const key = `${String(q?.q_no || "").trim().toLowerCase()}::${text.toLowerCase().replace(/\s+/g, " ").slice(0, 70)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      mergedQuestions.push(q);
    }
  }

  return { paper: mergedPaper, questions: mergedQuestions };
}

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

    // 1) EXTRACT (single chunk per invocation — browser drives chunking to avoid 504 timeouts)
    if (action === "extract") {
      const {
        sha256_hash,
        filename,
        file_name,
        raw_text,
        text,
        extractedText,
        model,
        chunk_index,
        chunk_total,
        skip_cache,
      } = body;
      const paperName = file_name || filename || "paper.pdf";
      const paperText = raw_text || text || extractedText || "";
      const isChunked = Boolean(skip_cache) || (Number(chunk_total) > 1);

      if (!isChunked && sha256_hash) {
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

      const partLabel =
        isChunked && chunk_index !== undefined && chunk_total
          ? `part ${Number(chunk_index) + 1} of ${Number(chunk_total)} of `
          : "";

      const singlePrompt = `Extract all exam paper metadata (if visible in this section) and every complete question accurately from ${partLabel}this previous-year question paper (${paperName}).
Rules:
- Put the ACTUAL official syllabus chapter/unit name in "chapter" (e.g., "Solutions", "Electrochemistry", "Biomolecules"), NEVER section headers like "Section A", "Section B", "Section C", "Section D", or "Section E". Put section headers in "section".
- Preserve all numerical values, units, and sub-parts.
- Format all mathematical/physics/chemistry formulas, equations, Greek symbols (e.g., $\\Omega$, $\\Lambda_m$, $\\Delta T_b$, $\\alpha$, $\\beta$), subscripts, superscripts, ions, and fractions using standard LaTeX ($...$ for inline, $$...$$ for display equations).

${paperText.slice(0, 6000)}`;

      const result = await callGemini({
        model,
        prompt: singlePrompt,
        schema: EXTRACT_SCHEMA,
        maxOutputTokens: 4096,
        task: "pyq-extract",
        timeoutMs: 25000,
      });

      if (!result?.data) {
        throw new HttpError(502, "No extractable questions were returned from the central router.");
      }

      if (!isChunked && sha256_hash) {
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

    // 1b) SAVE MERGED PAPER (after frontend finishes sequential chunk extraction)
    if (action === "save_paper") {
      const { sha256_hash, file_name, filename, extracted_json } = body;
      if (!sha256_hash || !extracted_json) {
        throw new HttpError(400, "Missing sha256_hash or extracted_json for save_paper");
      }
      const paper = extracted_json.paper || {};
      await supabaseFetch(`/rest/v1/cached_papers?on_conflict=sha256_hash`, {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          sha256_hash,
          file_name: file_name || filename || "paper.pdf",
          subject: paper.subject || null,
          exam_year: paper.exam_year || null,
          extracted_json,
        }),
      });
      return res.status(200).json({ ok: true, saved: true });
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
2. key_formulas_or_concepts: Top 8-12 most repeated formulas (for Physics/Maths) OR named reactions/reagents/key rules/exceptions (for Chemistry/Biology), with chapter, expression_or_rule, and frequency count. Format ALL formulas, chemical equations, Greek symbols ($\\Omega$, $\\Lambda_m$, $\\Delta$, $\\lambda$, etc.), subscripts, superscripts, and fractions in standard LaTeX ($...$ inline, $$...$$ display).
3. student_tips: 5-7 specific, actionable exam preparation tips and high-ROI study order based strictly on these papers (where students lose marks, what to master first).
4. clusters: Group repeated questions into high-yield topic clusters. Use OFFICIAL chapter/unit names (NEVER "Section A/B/C/D/E"). Include specific sub_topics inside each cluster, frequency count, years_appeared, importance (High/Medium/Low), a short examiner_trap note, representative_question (with LaTeX math/symbols using $...$), and question_indices.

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

        const prompt = `Write a concise, accurate, step-by-step exam-ready solution and key points for this ${subject || "exam"} question. Format ALL formulas, equations, chemical species, Greek symbols ($\\Omega$, $\\Lambda_m$, $\\Delta$, etc.), subscripts, superscripts, and fractions in standard LaTeX ($...$ inline, $$...$$ display).\n\nQuestion:\n${qText}`;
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

      const prompt = `Write concise, accurate, step-by-step exam-ready solutions and key points for these ${subject || "exam"} questions. Format ALL formulas, equations, chemical species, Greek symbols ($\\Omega$, $\\Lambda_m$, $\\Delta$, etc.), subscripts, superscripts, and fractions in standard LaTeX ($...$ inline, $$...$$ display).\n\nQuestions:\n${JSON.stringify(questions)}`;
      const result = await callGemini({
        model,
        prompt,
        schema: ANSWERS_SCHEMA,
        maxOutputTokens: 8192,
        thinkingLevel: "low",
      });

      return res.status(200).json(result.data);
    }

    // 4) OFFICIAL SYLLABUS / CHAPTER ORDER (cached permanently in Supabase public.pyq_syllabi)
    if (action === "syllabus") {
      const board = String(body.board || "CBSE").trim();
      const classLevel = String(body.class_level || "Class 12").trim();
      const subject = String(body.subject || "").trim();
      const model = body.model;

      if (!subject) {
        throw new HttpError(400, "Missing subject for syllabus lookup");
      }

      const syllabusKey = `${normalizeKey(board)}::${normalizeKey(classLevel)}::${normalizeKey(subject)}`;

      try {
        const cached = await supabaseFetch(
          `/rest/v1/pyq_syllabi?syllabus_key=eq.${encodeURIComponent(syllabusKey)}&select=board,class_level,subject,chapters`
        );
        if (cached && cached.length > 0 && Array.isArray(cached[0].chapters) && cached[0].chapters.length > 0) {
          return res.status(200).json({
            cached: true,
            board: cached[0].board,
            class_level: cached[0].class_level,
            subject: cached[0].subject,
            chapters: cached[0].chapters,
          });
        }
      } catch {
        // Table might not exist yet; continue without breaking
      }

      const prompt = `Return the official, authoritative syllabus chapter/unit list in official textbook order for:
- Board/Exam: ${board}
- Class/Level: ${classLevel}
- Subject: ${subject}

For example, for CBSE Class 12 Chemistry, list the 10 current NCERT units in order from Unit 1 (Solutions) through Unit 10 (Biomolecules).
For each chapter provide:
- unit_order (1, 2, 3...)
- unit_label (e.g., "Unit 1")
- title (exact official chapter name)
- aliases (alternate common spellings/abbreviations used in PYQs)
- keywords (10-15 distinctive technical terms, formulas, named reactions, or concepts uniquely associated with this chapter so questions can be accurately mapped).`;

      const result = await callGemini({
        model,
        prompt,
        schema: SYLLABUS_SCHEMA,
        maxOutputTokens: 4096,
        thinkingLevel: "low",
      });

      const chapters = (result.data?.chapters || []).sort(
        (a, b) => (Number(a.unit_order) || 999) - (Number(b.unit_order) || 999)
      );

      if (chapters.length > 0) {
        try {
          await supabaseFetch(`/rest/v1/pyq_syllabi?on_conflict=syllabus_key`, {
            method: "POST",
            headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify({
              board,
              class_level: classLevel,
              subject,
              chapters,
              source: "ai_generated",
            }),
          });
        } catch {
          // Non-blocking if pyq_syllabi table is not created yet
        }
      }

      return res.status(200).json({
        cached: false,
        board,
        class_level: classLevel,
        subject,
        chapters,
      });
    }

    // 5) DEEP CHAPTER-BY-CHAPTER ANALYSIS (cached in Supabase public.pyq_chapter_analyses)
    if (action === "chapter_analysis") {
      const board = String(body.board || "CBSE").trim();
      const classLevel = String(body.class_level || "Class 12").trim();
      const subject = String(body.subject || "Subject").trim();
      const chapterTitle = String(body.chapter_title || "").trim();
      const unitOrder = Number(body.unit_order) || 999;
      const papersSignature = String(body.papers_signature || "default").trim();
      const questions = Array.isArray(body.questions) ? body.questions : [];
      const model = body.model;

      if (!chapterTitle) {
        throw new HttpError(400, "Missing chapter_title for chapter_analysis");
      }

      const chapterKey = normalizeKey(chapterTitle);

      try {
        const cached = await supabaseFetch(
          `/rest/v1/pyq_chapter_analyses?board=eq.${encodeURIComponent(board)}&class_level=eq.${encodeURIComponent(classLevel)}&subject=eq.${encodeURIComponent(subject)}&chapter_key=eq.${encodeURIComponent(chapterKey)}&papers_signature=eq.${encodeURIComponent(papersSignature)}&select=analysis_json,question_count,total_marks`
        );
        if (cached && cached.length > 0 && cached[0].analysis_json && Object.keys(cached[0].analysis_json).length > 0) {
          return res.status(200).json({
            cached: true,
            chapter_title: chapterTitle,
            unit_order: unitOrder,
            analysis: cached[0].analysis_json,
          });
        }
      } catch {
        // Table might not exist yet; continue without breaking
      }

      const compactQs = questions.slice(0, 60).map((q) => ({
        m: Number(q.marks) || 0,
        y: q.year || "",
        t: String(q.text || "").slice(0, 220),
      }));

      const totalMarks = questions.reduce((acc, q) => acc + (Number(q.marks) || 0), 0);

      const prompt = `You are an expert ${board} ${classLevel} ${subject} examiner and textbook author.
Produce a DEEP, COMPREHENSIVE, PRINT-READY Chapter Analysis for:
**Unit ${unitOrder !== 999 ? unitOrder : ""}: ${chapterTitle}** (${board} ${classLevel} ${subject})

Target depth: Rich, detailed, structured study guide (~3 to 6 printed pages of high-signal analysis—NOT a tiny summary, NOT bloated filler).

Based on the syllabus and the ${questions.length} extracted PYQ questions below (totaling ~${totalMarks} marks across uploaded papers):
1. **overview**: Thorough 2–3 paragraph analysis of the unit's conceptual core, exam role, and historical trend.
2. **weightage_summary**: Clear marks distribution summary across 1m/2m/3m/4m/5m sections.
3. **high_frequency_topics**: 5–8 specific topics/sub-topics in this chapter. For each, give sub_topics, weightage_note, frequency_label (e.g., "Very High / Appears Every Year"), typical_marks (e.g., "2–3m numerical / 5m long"), detailed_analysis (thorough paragraph explaining exactly what examiners test and how to answer for full marks), and common_traps.
4. **question_patterns**: Break down the question types (Conceptual, Numerical, Derivation, Reasoning, Direct Definition, Assertion-Reason, Case-Based). Include frequency_share, how_examiner_frames_it, and scoring_tip.
5. **formulas_and_laws**: Complete, accurate list of 6–12 important formulas, laws, and mathematical relationships for this chapter.
   - CRITICAL LaTeX RULE: Write ALL formulas, equations, chemical species, Greek symbols (e.g., $\\Omega$, $\\Lambda_m$, $\\kappa$, $\\Delta T_b$, $\\alpha$, $\\varepsilon^\\circ$, $\\pi$), subscripts ($H_2O$, $E^\\circ_{cell}$), superscripts ($10^{-3}$, $x^2$), and fractions ($\\frac{a}{b}$) in strict LaTeX ($...$ for inline, $$...$$ for display).
   - Provide variables_and_units, conditions_or_exceptions, and exam_application.
6. **named_reactions_or_principles**: 4–8 key named reactions, mechanisms, reagents, or core laws/principles with latex_equation_or_statement (in LaTeX), reagents_or_conditions, and exam_note.
7. **example_questions**: Include STRICTLY 1 to 2 representative / familiar example questions for this chapter (do NOT dump all questions here—most questions belong in Tab 2). Include label, marks, question_latex (with LaTeX), and a clear step-by-step approach_outline.
8. **study_strategy**: 5–6 high-ROI ordered steps to master this chapter.
9. **examiner_pitfalls**: 4–6 exact mistakes where students lose marks (units, signs, missing conditions, wrong states, incomplete equations).

Extracted PYQ Questions for this chapter (${compactQs.length} shown):
${JSON.stringify(compactQs)}`;

      const result = await callGemini({
        model,
        prompt,
        schema: CHAPTER_ANALYSIS_SCHEMA,
        maxOutputTokens: 8192,
        thinkingLevel: "low",
      });

      const analysisData = result.data || {};
      if (Array.isArray(analysisData.example_questions) && analysisData.example_questions.length > 2) {
        analysisData.example_questions = analysisData.example_questions.slice(0, 2);
      }

      if (Object.keys(analysisData).length > 0) {
        try {
          await supabaseFetch(
            `/rest/v1/pyq_chapter_analyses?on_conflict=board,class_level,subject,chapter_key,papers_signature`,
            {
              method: "POST",
              headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
              body: JSON.stringify({
                board,
                class_level: classLevel,
                subject,
                chapter_key: chapterKey,
                chapter_title: chapterTitle,
                unit_order: unitOrder,
                papers_signature: papersSignature,
                analysis_json: analysisData,
                question_count: questions.length,
                total_marks: totalMarks,
              }),
            }
          );
        } catch {
          // Non-blocking if pyq_chapter_analyses table is not created yet
        }
      }

      return res.status(200).json({
        cached: false,
        chapter_title: chapterTitle,
        unit_order: unitOrder,
        analysis: analysisData,
      });
    }

    throw new HttpError(400, `Unknown action: ${action}`);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = (err && err.message) ? String(err.message) : "Internal server error";
    console.error("analyse-pyq error:", err);
    return res.status(status).json({ error: message });
  }
}
