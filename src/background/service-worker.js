// Fonetik background service worker.
// Routes requests from the Gmail content script to the engine, which lives in an offscreen
// document (service workers are stopped when idle; the offscreen document keeps the
// dictionary loaded). Keeps per-user state in chrome.storage.local:
//   enabled   on/off switch
//   hideNative  turn off Chrome's own spell checker in compose boxes (default: off)
//   context   mark real words that do not fit their neighbours ("form" for "from"; default: on)
//   proofread  ask Chrome's local Proofreader about words the context check only doubts (default: off)
//   autofix   replace a finished word without asking when the fix is nearly certain (default: off)
//   noAutofix [word, ...]                 words the user changed back: never fixed automatically again
//   requests  [{id, at, version, text, fixes, doneIn, note, seen}, ...]  what the user asked for with
//                                         "#fonetik: ... #end"; doneIn is set once a version fulfills it
//                                         sentAt: when the user opened the form to send it
//   updateReady  version of a downloaded update that is waiting to be installed
//   learned   [[misspelled, fixed], ...]  corrections the user picked; replayed into the engine
//   fixes     {misspelled: fix}         fixes the user typed in, always the first suggestion; may have
//                                         spaces, apostrophes and capitals, and may be for a dictionary word
//   personal  [word, ...]                 "Add to dictionary"
//   picks     {rank: count}               which suggestion position users pick (for tuning);
//                                         "typed" counts fixes typed into the menu's edit box
//   userFiles {name: text}                the engine's per-user files (users/default/): parameters.ini
//                                         (this user's tuned values), fixes.txt, NewAlgoDataFeed.txt
//   fixReports [report, ...]              the engine's analysis of each typed fix (last 100)

const DEFAULTS = { enabled: true, hideNative: false, context: true, proofread: false, autofix: false, noAutofix: [], requests: [], learned: [], fixes: {}, personal: [], picks: {}, userFiles: {}, fixReports: [] };
const SINGLE_WORD = /^[a-z]+$/;
const OFFSCREEN = 'src/offscreen/offscreen.html';

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  // fixes typed in before version 0.4 are only in the reports
  const fixes = Object.fromEntries((stored.fixReports ?? []).filter((r) => r.misspelling && r.fix && r.misspelling !== r.fix)
    .map((r) => [r.misspelling, r.fix]));
  await chrome.storage.local.set({ ...DEFAULTS, fixes, ...stored });
  await markFulfilled();
  await updateWaiting(null);           // this is the new version
});

// Chrome downloads updates from the Web Store by itself and installs them when Fonetik is idle. Until then the
// toolbar icon has a badge, and the popup and the options page offer "Update now".
chrome.runtime.onUpdateAvailable.addListener(({ version }) => updateWaiting(version));
async function updateWaiting(version) {
  await chrome.storage.local.set({ updateReady: version });
  await chrome.action.setBadgeText({ text: version ? '1' : '' });
}

// src/requests-done.json lists the requests each version fulfills: {"<request id>": {"version": "0.9.0", "note": "..."}}.
// The page then tells the user about their own; nobody has to know who asked.
async function markFulfilled() {
  const done = await (await fetch(chrome.runtime.getURL('src/requests-done.json'))).json();
  const { requests = [] } = await chrome.storage.local.get('requests');
  if (!requests.some((r) => done[r.id] && !r.doneIn)) return;
  await chrome.storage.local.set({ requests: requests.map((r) => done[r.id] && !r.doneIn
    ? { ...r, doneIn: done[r.id].version, note: done[r.id].note, seen: false } : r) });
}

let creating = null;
async function ensureEngine() {
  // while the document is loading it already "exists" but does not listen yet: wait for it
  if (!creating && await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen.createDocument({
    url: OFFSCREEN,
    reasons: ['WORKERS'],
    justification: 'Runs the Fonetik spelling engine (WebAssembly) with its dictionary loaded.',
  });
  try { await creating; } finally { creating = null; }
}

async function engine(request) {
  await ensureEngine();
  const reply = await chrome.runtime.sendMessage({ ...request, target: 'offscreen' });
  if (!reply) throw new Error('the engine did not answer');
  return reply;
}

async function handle(message) {
  const state = await chrome.storage.local.get(DEFAULTS);     // DEFAULTS fills in whatever is not stored yet
  switch (message.type) {
    case 'check': {
      if (!state.enabled) return { results: {}, off: true };
      const personal = new Set(state.personal);
      const words = message.words.filter((w) => !personal.has(w) && SINGLE_WORD.test(w));
      const { results, error } = await engine({ type: 'check', words, learned: state.learned, userFiles: state.userFiles });
      if (!results) return { error: error ?? 'no results' };
      for (const w of personal) if (message.words.includes(w)) results[w] = { correct: true };
      for (const w of message.words) if (Object.hasOwn(state.fixes, w)) {
        const fix = state.fixes[w], others = results[w]?.suggestions ?? [];
        // `known`: a dictionary word, marked only because the user corrected it before
        results[w] = { word: w, correct: false, fix, known: results[w]?.correct === true,
                       suggestions: [{ w: fix, s: 100 }, ...others.filter((s) => s.w !== fix.toLowerCase())] };
      }
      // `auto`: the fix to make without asking. The engine is nearly certain, or the user made this fix before
      if (state.autofix) for (const [w, r] of Object.entries(results)) {
        if (r.correct || r.known || state.noAutofix.includes(w)) continue;
        r.auto = r.fix ?? state.learned.findLast(([miss]) => miss === w)?.[1] ?? (r.certain ? r.suggestions[0].w : undefined);
      }
      return { results };
    }
    case 'context': {                 // real words used wrongly, found from the words around them
      if (!state.enabled || !state.context) return { issues: [] };
      const { issues, error } = await engine({ type: 'context', words: message.words, learned: state.learned, userFiles: state.userFiles });
      if (!issues) return { error: error ?? 'no results' };
      return { issues: issues.filter((x) => !state.personal.includes(x.word)) };
    }
    case 'proofread': {               // the same for words it only doubts, if Chrome's Proofreader shares the doubt
      if (!state.enabled || !state.context || !state.proofread) return { issues: [] };
      const { words, sentences, at, ask } = message;
      const { issues, more, error } = await engine({ type: 'proofread', words, sentences, at, ask, learned: state.learned, userFiles: state.userFiles });
      if (!issues) return { error: error ?? 'no results' };
      return { issues: issues.filter((x) => !state.personal.includes(x.word)), more };
    }
    case 'proofreadTrial':
      return engine({ type: 'proofreadTrial', learned: state.learned, userFiles: state.userFiles });
    case 'learn': {
      const picks = { ...state.picks, [message.rank]: (state.picks[message.rank] ?? 0) + 1 };
      // the latest choice for a word replaces an earlier typed fix
      const fixes = Object.hasOwn(state.fixes, message.misspelled)
        ? { ...state.fixes, [message.misspelled]: message.fixed } : state.fixes;
      if (message.known || !SINGLE_WORD.test(message.fixed) || !SINGLE_WORD.test(message.misspelled)) {
        await chrome.storage.local.set({ picks, fixes });
        return { ok: true };
      }
      const learned = [...state.learned, [message.misspelled, message.fixed]].slice(-2000);
      await chrome.storage.local.set({ learned, picks, fixes });
      await engine({ type: 'learn', misspelled: message.misspelled, fixed: message.fixed,
                     learned: state.learned, userFiles: state.userFiles });
      return { ok: true };
    }
    case 'customFix': {               // the user typed the fix in: learn it, then analyze it in the background
      const { misspelled, fixed, known } = message;
      const fixes = { ...state.fixes, [misspelled]: message.typed ?? fixed };
      if (misspelled !== fixed) delete fixes[fixed];       // the user reversed an earlier fix
      const personal = state.personal.filter((w) => w !== misspelled);
      if (state.noAutofix.includes(misspelled))
        await chrome.storage.local.set({ noAutofix: state.noAutofix.filter((w) => w !== misspelled) });
      const picks = { ...state.picks, typed: (state.picks.typed ?? 0) + 1 };
      if (misspelled === fixed) {     // only capitals changed ("google" -> "Google"): nothing to analyze
        await chrome.storage.local.set({ fixes, picks });
        return { ok: true, analyzing: false };
      }
      // a dictionary word teaches the engine no spelling pattern
      if (!known && SINGLE_WORD.test(fixed) && SINGLE_WORD.test(misspelled)) {
        const learned = [...state.learned, [misspelled, fixed]].slice(-2000);
        await chrome.storage.local.set({ learned, picks, fixes, personal });
        await engine({ type: 'learn', misspelled, fixed, learned: state.learned, userFiles: state.userFiles });
      } else {
        await chrome.storage.local.set({ picks, fixes, personal });
      }
      const queued = await engine({ type: 'analyzeFix', misspelled, fixed, learned: state.learned,
                                    userFiles: state.userFiles }).catch((e) => ({ error: e.message }));
      if (!queued?.queued) {          // no analysis will report back: show why on the options page
        const report = { misspelling: misspelled, fix: fixed, error: queued?.error ?? 'the engine did not answer', at: Date.now() };
        const { fixReports = [] } = await chrome.storage.local.get('fixReports');
        await chrome.storage.local.set({ fixReports: [...fixReports, report].slice(-100) });
      }
      return { ok: true, analyzing: !!queued?.queued };
    }
    case 'fixAnalyzed': {             // from the engine, when an analysis finishes
      const update = {};
      if (message.userFiles) update.userFiles = message.userFiles;
      const report = message.report ?? { misspelling: message.misspelling, fix: message.fixed, error: message.error };
      update.fixReports = [...state.fixReports, { ...report, at: Date.now() }].slice(-100);
      // a word the dictionary does not have: the user just spelled it, so stop underlining it
      if (report.in_dictionary === false && SINGLE_WORD.test(message.fixed))
        update.personal = [...new Set([...state.personal, message.fixed])];
      await chrome.storage.local.set(update);
      return { ok: true };
    }
    case 'noAutofix':                 // the user changed an automatic fix back
      await chrome.storage.local.set({ noAutofix: [...new Set([...state.noAutofix, message.word])] });
      return { ok: true };
    case 'request': {                 // "#fonetik: ... #end" typed in a message
      const request = { id: crypto.randomUUID().slice(0, 8), at: Date.now(), version: chrome.runtime.getManifest().version,
                        text: message.text.slice(0, 2000), fixes: message.fixes ?? [] };
      await chrome.storage.local.set({ requests: [...state.requests, request] });
      return { ok: true };
    }
    case 'requestsSeen':
      await chrome.storage.local.set({ requests: state.requests.map((r) => message.ids.includes(r.id) ? { ...r, seen: true } : r) });
      return { ok: true };
    case 'requestOpened':
      await chrome.storage.local.set({ requests: state.requests.map((r) => r.id === message.id ? { ...r, sentAt: Date.now() } : r) });
      return { ok: true };
    case 'deleteRequest':
      await chrome.storage.local.set({ requests: state.requests.filter((r) => r.id !== message.id) });
      return { ok: true };
    case 'addWord': {                 // the word is right: also forget a fix typed for it
      const { [message.word]: _, ...fixes } = state.fixes;
      await chrome.storage.local.set({ fixes, personal: [...new Set([...state.personal, message.word])] });
      return { ok: true };
    }
    case 'status': {
      const status = await engine({ type: 'status', learned: state.learned, userFiles: state.userFiles });
      return { ...status, enabled: state.enabled, learned: state.learned.length,
               personal: state.personal.length, picks: state.picks };
    }
    case 'forget': {
      await chrome.storage.local.set({ learned: [], noAutofix: [], fixes: {}, personal: [], picks: {}, userFiles: {}, fixReports: [] });
      await chrome.offscreen.closeDocument().catch(() => {});   // engine reloads without them
      return { ok: true };
    }
    default:
      return { error: `unknown request ${message.type}` };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;          // meant for the engine
  handle(message).then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true;                                                 // async response
});
