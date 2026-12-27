// Loads the Fonetik engine built by engine/build.sh (spellr.js + spellr.wasm + spellr.data).
// Works in the offscreen document and in a worker (where chrome.* is not available): the engine
// files are found relative to this module.
export const ENGINE_URL = new URL('../../engine/', import.meta.url).href;
export const HOME = '/spellr';
export const USER_DIR = HOME + '/users/default/';   // per-user files: parameters.ini, fixes.txt, NewAlgoDataFeed.txt

export async function loadSpellr() {
  const { default: createSpellr } = await import(ENGINE_URL + 'spellr.js');
  return createSpellr({ locateFile: (f) => ENGINE_URL + f });
}

// This user's tuning files live in chrome.storage; the engine reads them from its in-memory file system.
export function writeUserFiles(M, files = {}) {
  try { M.FS.mkdir(USER_DIR); } catch { /* exists */ }
  for (const [name, text] of Object.entries(files ?? {})) M.FS.writeFile(USER_DIR + name, text);
}
export function readUserFiles(M) {
  const files = {};
  for (const name of M.FS.readdir(USER_DIR))
    if (name !== '.' && name !== '..') files[name] = M.FS.readFile(USER_DIR + name, { encoding: 'utf8' });
  return files;
}

// check(word) -> {word, correct, suggestions:[{w, s}]}, the same interface as the stand-in.
export async function createWasmEngine(userFiles) {
  const M = await loadSpellr();
  writeUserFiles(M, userFiles);
  const init = M.cwrap('spellr_init', 'number', ['string']);
  const check = M.cwrap('spellr_check', 'string', ['string', 'number']);
  const checkContext = M.cwrap('spellr_check_context', 'string', ['string']);
  const contextDoubts = M.cwrap('spellr_context_doubts', 'string', ['string', 'number']);
  const learn = M.cwrap('spellr_learn', 'number', ['string', 'string']);
  const reload = M.cwrap('spellr_reload_settings', 'number', []);
  if (init(HOME) !== 0) throw new Error('spellr_init failed');
  return {
    kind: 'Fonetik (WebAssembly)',
    canAnalyze: true,
    check: (w) => JSON.parse(check(w, 8)),
    // words in order, '.' = break, '*' = not a plain word -> [{i, word, suggestions:[{w, s}]}]
    checkContext: (words) => JSON.parse(checkContext(words.join(' '))).issues ?? [],
    // the same for every word whose best suggestion scores above `lowest`: to ask the Proofreader about
    contextDoubts: (words, lowest) => JSON.parse(contextDoubts(words.join(' '), lowest)).issues ?? [],
    learn: (miss, fix) => learn(miss, fix) === 0,
    // new tuning from a typed fix, applied to the running engine (learned corrections are kept);
    // false: the engine must be reloaded instead
    updateUserFiles(files) {
      writeUserFiles(M, files);
      return reload() >= 0;
    },
  };
}
