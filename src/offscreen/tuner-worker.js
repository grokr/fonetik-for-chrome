// Runs the engine's FixAnalyzer on a fix the user typed in, in an engine instance of its own, so that
// checking keeps working while it tunes (it runs the engine many times: seconds to a minute).
// In:  {misspelling, fixed, userFiles, budgetMs}   Out: {report, userFiles} or {error}
import { loadSpellr, writeUserFiles, readUserFiles, HOME } from './wasm-engine.js';

self.onmessage = async ({ data }) => {
  try {
    const M = await loadSpellr();
    writeUserFiles(M, data.userFiles);
    const analyze = M.cwrap('spellr_analyze_fix', 'string', ['string', 'string', 'string', 'number']);
    const report = JSON.parse(analyze(HOME, data.misspelling, data.fixed, data.budgetMs ?? 90000));
    self.postMessage({ report, userFiles: readUserFiles(M) });
  } catch (e) {
    self.postMessage({ error: String(e?.message ?? e) });
  }
};
