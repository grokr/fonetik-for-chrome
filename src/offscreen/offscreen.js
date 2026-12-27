// Hosts the spelling engine. Prefers the Fonetik WebAssembly build in /engine; if it has not been
// built yet, uses a small JavaScript stand-in so the Gmail integration can still be tried.
import { createFallbackEngine } from './fallback-engine.js';
import { createWasmEngine } from './wasm-engine.js';
import { analyzeFix } from './tuner.js';
import { DOUBT, secondOpinion, trial } from './proofreader.js';

let enginePromise = null;
let replayed = false;
let userFiles = null;                          // this user's tuning files; chrome.storage has the saved copy

function getEngine(message) {
  if (userFiles === null && message.userFiles) userFiles = message.userFiles;
  enginePromise ??= createWasmEngine(userFiles ?? {}).catch((e) => {
    console.warn('[Fonetik] WebAssembly engine unavailable, using stand-in:', e.message);
    return createFallbackEngine();
  });
  return enginePromise.then((engine) => {
    if (!replayed && message.learned) {        // teach the engine this user's past corrections
      for (const [miss, fix] of message.learned) {
        // one bad stored correction must not stop the engine from answering
        try { if (/^[a-z]+$/.test(fix)) engine.learn(miss, fix); }
        catch (e) { console.warn('[Fonetik] could not replay', miss, fix, e); }
      }
      replayed = true;
    }
    return engine;
  });
}

const results = new Map();                     // cache: word -> result

async function analyze(misspelling, fixed) {
  const result = await analyzeFix(misspelling, fixed, () => userFiles ?? {});
  if (result.userFiles) {
    userFiles = result.userFiles;
    const engine = await enginePromise;
    if (!engine?.updateUserFiles?.(userFiles)) {
      enginePromise = null;                    // could not apply it live: reload the engine (next request)
      replayed = false;
    }
    results.clear();
  }
  // tell the service worker (it saves the files and the report); it wakes up for this if it was stopped
  chrome.runtime.sendMessage({ type: 'fixAnalyzed', misspelling, fixed, ...result });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  (async () => {
    const engine = await getEngine(message);
    switch (message.type) {
      case 'check': {
        const out = {};
        for (const w of message.words) {
          if (!results.has(w)) results.set(w, engine.check(w));
          out[w] = results.get(w);
        }
        return { results: out };
      }
      case 'context':
        return { issues: engine.checkContext?.(message.words) ?? [] };
      case 'proofread':
        return secondOpinion(engine.contextDoubts?.(message.words, DOUBT) ?? [], message.sentences, message.at, message.ask);
      case 'proofreadTrial':
        return trial();
      case 'learn':
        results.clear();
        return { ok: engine.learn(message.misspelled, message.fixed) };
      case 'analyzeFix':
        if (!engine.canAnalyze) return { ok: false, error: 'needs the WebAssembly engine' };
        analyze(message.misspelled, message.fixed);   // runs in the background
        return { ok: true, queued: true };
      case 'status':
        return { engine: engine.kind };
    }
  })().then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true;
});
