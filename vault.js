/**
 * UNIVERSAL PDF VAULT ENGINE (vault.js)
 * Shared across PYQ Analyzer, Notes Generator, Quiz Generator & Flashcards.
 * Handles: SHA-256 binary hashing, client-side PDF.js text extraction,
 * scanned-PDF detection, and persistent IndexedDB storage.
 */

const UniversalVault = (() => {
  const DB_NAME = 'UniversalStudyPortalVault';
  const DB_VERSION = 1;
  const STORE_NAME = 'documents';

  // 1. Initialize IndexedDB (Stores large extracted PDFs cleanly in browser)
  function openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'sha256' });
          store.createIndex('docType', 'docType', { unique: false });
          store.createIndex('addedAt', 'addedAt', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  // 2. Compute exact SHA-256 fingerprint from file binary (ArrayBuffer)
  async function computeSHA256(arrayBuffer) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // 3. Extract text client-side using PDF.js + detect scanned/image-only PDFs
  async function extractTextFromPDF(arrayBuffer) {
    const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
    const pdf = await loadingTask.promise;
    const totalPages = pdf.numPages;
    let fullText = '';

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      const pageText = textContent.items.map((item) => item.str).join(' ');
      fullText += `\n--- PAGE ${pageNum} ---\n${pageText}`;
    }

    const cleanedText = fullText.replace(/\s+/g, ' ').trim();
    // Heuristic: fewer than ~40 characters per page typically indicates a scanned image PDF
    const avgCharsPerPage = totalPages > 0 ? cleanedText.length / totalPages : 0;
    const isScanned = avgCharsPerPage < 40;

    return {
      text: fullText.trim(),
      cleanLength: cleanedText.length,
      totalPages,
      isScanned
    };
  }

  // 4. Quick client-side regex hint for Year (final confirmation comes from AI/Cache)
  function guessYearFromText(fileName, text) {
    const combined = `${fileName} ${text.slice(0, 1500)}`;
    const match = combined.match(/\b(201[5-9]|202[0-9])\b/);
    return match ? parseInt(match[1], 10) : null;
  }

  // 5. Save or update document in Universal Vault
  async function saveDocument(docRecord) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(docRecord);
      tx.oncomplete = () => resolve(docRecord);
      tx.onerror = () => reject(tx.error);
    });
  }

  // 6. Retrieve a single document by SHA-256 hash
  async function getDocument(sha256) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(sha256);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  // 7. Retrieve all stored documents (usable by PYQ Analyzer, Notes, Quiz & Flashcards)
  async function getAllDocuments(filterType = null) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const docs = req.result || [];
        const filtered = filterType ? docs.filter((d) => d.docType === filterType) : docs;
        filtered.sort((a, b) => b.addedAt - a.addedAt);
        resolve(filtered);
      };
      req.onerror = () => reject(req.error);
    });
  }

  // 8. Delete a document from Vault
  async function deleteDocument(sha256) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(sha256);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  // 9. Main Ingestion Pipeline: Process a File object into the Universal Vault
  async function ingestFile(file, docType = 'PYQ') {
    const arrayBuffer = await file.arrayBuffer();
    const sha256 = await computeSHA256(arrayBuffer);

    // Check if identical file already exists in local Universal Vault
    const existing = await getDocument(sha256);
    if (existing) {
      return { record: existing, status: 'VAULT_HIT' };
    }

    // Extract text client-side via PDF.js
    const extraction = await extractTextFromPDF(arrayBuffer);
    const guessedYear = guessYearFromText(file.name, extraction.text);

    const record = {
      sha256,
      fileName: file.name,
      fileSizeKB: Math.round(file.size / 1024),
      docType, // 'PYQ' | 'NOTES' | 'TEXTBOOK'
      totalPages: extraction.totalPages,
      isScanned: extraction.isScanned,
      extractedText: extraction.text,
      charCount: extraction.cleanLength,
      detectedMeta: {
        subject: 'Pending AI Scan',
        boardOrUni: 'Pending AI Scan',
        year: guessedYear || 'Unknown'
      },
      cachedAnalysis: null, // Populated in Step 2 (Supabase / Gemini)
      addedAt: Date.now()
    };

    await saveDocument(record);
    return { record, status: 'FRESH_EXTRACTED' };
  }

  return {
    ingestFile,
    getDocument,
    getAllDocuments,
    saveDocument,
    deleteDocument
  };
})();