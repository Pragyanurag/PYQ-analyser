// analyzer.js — Drop-in 4-step adapter for the upgraded analyse-pyq Edge Function
(function (global) {
  async function callFn(endpoint, anonKey, action, payload) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${anonKey}`,
        apikey: anonKey,
      },
      body: JSON.stringify({ action, ...payload }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Backend Error (${res.status}): ${data.error || JSON.stringify(data)}`);
    }
    return data;
  }

  function mapTier(tier) {
    if (tier === 'HIGH') return 'PASS_40';
    if (tier === 'MEDIUM') return 'DISTINCTION_80';
    return 'TOPPER_95';
  }

  function findCredentials(config = {}) {
    let endpoint = config.endpoint || config.url || config.functionUrl || config.supabaseUrl || '';
    let anonKey = config.anonKey || config.key || config.supabaseKey || '';

    // 1. Auto-detect from any localStorage key
    if (!endpoint || !anonKey) {
      for (let i = 0; i < localStorage.length; i++) {
        const val = (localStorage.getItem(localStorage.key(i)) || '').trim();
        if (!endpoint && val.includes('/functions/v1/')) endpoint = val;
        if (!anonKey && val.startsWith('eyJ')) anonKey = val;
      }
    }

    // 2. Fallback: read directly from the input boxes on the page
    if (!endpoint || !anonKey) {
      document.querySelectorAll('input').forEach((inp) => {
        const val = (inp.value || '').trim();
        if (!endpoint && val.includes('/functions/v1/')) endpoint = val;
        if (!anonKey && val.startsWith('eyJ')) anonKey = val;
      });
    }

    return { endpoint, anonKey };
  }

  async function analyze(papers, configOrProgress = {}, maybeProgress) {
    let config = {};
    let onProgress = () => {};

    if (typeof configOrProgress === 'function') {
      onProgress = configOrProgress;
    } else if (configOrProgress && typeof configOrProgress === 'object') {
      config = configOrProgress;
      if (typeof maybeProgress === 'function') onProgress = maybeProgress;
    }

    const { endpoint, anonKey } = findCredentials(config);

    if (!endpoint || !anonKey) {
      throw new Error('Missing Supabase URL or Anon Key. Paste both in Supabase Config and click Save Connection.');
    }
    if (!Array.isArray(papers) || papers.length === 0) {
      throw new Error('No papers found in the Vault to analyze.');
    }

    const sha256s = papers.map((p) => p.sha256);

    // 1. Check which papers are already cached in Supabase
    onProgress('Checking global paper cache...');
    const { cached = [] } = await callFn(endpoint, anonKey, 'check', { sha256s });
    const cachedSet = new Set(cached);

    // 2. Extract uncached papers ONE BY ONE (prevents 546 WORKER_RESOURCE_LIMIT)
    const readyHashes = [...cachedSet];
    const failures = [];

    for (let i = 0; i < papers.length; i++) {
      const p = papers[i];
      if (cachedSet.has(p.sha256)) {
        onProgress(`Cache hit (${i + 1}/${papers.length}): ${p.fileName}`);
        continue;
      }

      onProgress(`Extracting paper ${i + 1}/${papers.length}: ${p.fileName}...`);
      try {
        await callFn(endpoint, anonKey, 'extract', {
          sha256: p.sha256,
          fileName: p.fileName,
          text: p.extractedText || p.text || '',
        });
        readyHashes.push(p.sha256);
      } catch (err) {
        console.error(`Extraction failed for ${p.fileName}:`, err);
        failures.push({ fileName: p.fileName, error: err.message });
      }
    }

    if (readyHashes.length === 0) {
      throw new Error(
        `All papers failed extraction: ${failures.map((f) => `${f.fileName}: ${f.error}`).join('; ')}`
      );
    }

    // 3. Cluster all questions across cached papers
    onProgress(`Clustering concepts across ${readyHashes.length} paper(s)...`);
    const analysis = await callFn(endpoint, anonKey, 'cluster', { sha256s: readyHashes });

    const enrichedClusters = (analysis.clusters || []).map((c) => ({
      ...c,
      questions: (c.question_ids || []).map((id) => analysis.questions[id]).filter(Boolean),
    }));

    // 4. Generate model answers in small batches of 3 clusters
    const BATCH_SIZE = 3;
    const answersById = {};
    for (let i = 0; i < enrichedClusters.length; i += BATCH_SIZE) {
      const batch = enrichedClusters.slice(i, i + BATCH_SIZE);
      onProgress(
        `Writing model answers (${Math.min(i + BATCH_SIZE, enrichedClusters.length)}/${enrichedClusters.length})...`
      );

      const payload = batch.map((c) => ({
        cluster_id: c.cluster_id,
        title: c.title,
        chapter: c.chapter,
        questions: c.questions.map((q) => ({ text: q.text, marks: q.marks })),
      }));

      const { answers = [] } = await callFn(endpoint, anonKey, 'answers', { clusters: payload });
      for (const a of answers) {
        answersById[a.cluster_id] = a;
      }
    }

    // 5. Map response into the exact structure index.html expects
    const yearsSet = new Set();
    const question_clusters = enrichedClusters.map((c) => {
      const ans = answersById[c.cluster_id] || { steps: [], final_answer: '' };
      const years = [...new Set(c.questions.map((q) => q.year).filter(Boolean))].sort();
      years.forEach((y) => yearsSet.add(y));

      const marksList = c.questions.map((q) => q.marks).filter((m) => typeof m === 'number');
      const typicalMarks = marksList.length ? Math.max(...marksList) : 3;

      return {
        cluster_id: c.cluster_id,
        chapter: c.chapter,
        master_topic: c.title,
        target_score_tier: mapTier(c.tier),
        frequency_count: c.questions.length,
        typical_marks: typicalMarks,
        years_asked: years,
        twisted_variations: c.questions.map((q) => ({
          year: q.year || 'N/A',
          marks: q.marks || typicalMarks,
          exact_question: q.text,
        })),
        examiner_trap: 'Verify units, sign conventions, and show intermediate formula steps.',
        model_answer: {
          steps: ans.steps || [],
          marking_scheme_breakdown: ans.final_answer
            ? `Final Answer: ${ans.final_answer}`
            : 'Step-wise marking applies.',
          key_formula_latex: ans.final_answer || '',
        },
        portal_seeds: {
          flashcard: {
            front: c.title,
            back: ans.final_answer || (ans.steps && ans.steps[0]) || 'Review steps above.',
          },
        },
      };
    });

    onProgress('Analysis complete!');

    return {
      papers_metadata: papers.map((p) => ({
        fileName: p.fileName,
        sha256: p.sha256,
        cacheStatus: cachedSet.has(p.sha256) ? 'GLOBAL_CACHE_HIT' : 'FRESH_EXTRACTION',
      })),
      batch_metadata: {
        subject: 'Analyzed Papers',
        board_or_university: 'Universal PYQ',
        years_analyzed: [...yearsSet].sort(),
      },
      question_clusters,
      chapter_roi: analysis.chapter_roi || [],
      predicted_mock: analysis.predicted_mock || [],
      failures,
    };
  }

  global.PYQAnalyzer = {
    analyze,
    analyzeBatch: analyze,
    runAnalysis: analyze,
  };
})(window);
