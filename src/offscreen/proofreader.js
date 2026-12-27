// A second opinion on words Fonetik only doubts, from Chrome's Proofreader API: a model on this computer, still a trial in
// Chrome (chrome://flags/#proofreader-api). Of its changes only those are taken that turn a doubted word into one of
// Fonetik's own candidates: on test sentences that keeps most of the good ones and few of the bad ones
// (test/local-model.html compares the ways). The API exists in windows, such as the offscreen document, not in workers.

export const DOUBT = -2.75;       // log-odds from which a word is doubted: about one word in every two correct sentences
export const ENGLISH = { expectedInputLanguages: ['en'] };
const ANSWER_MS = 10000;          // longest wait for one sentence
const IDLE_MS = 5 * 60000;       // then the model is let go, to free its memory
const RETRY_MS = 60000;          // after it could not be started
const REMEMBERED = 500;          // sentences

// The whole text, corrected.
export async function proofread(proofreader, text, timeout, signal) {
  const limit = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  const result = await Promise.race([proofreader.proofread(text),
    new Promise((_, reject) => limit.addEventListener('abort', () => reject(limit.reason)))]);
  // Chrome's documents name the corrected text in two ways; the list of corrections says the same
  const whole = result.correctedInput ?? result.correction;
  if (typeof whole === 'string') return whole;
  if (!Array.isArray(result.corrections)) throw new Error('unknown answer from the Proofreader API');
  return [...result.corrections].sort((a, b) => b.startIndex - a.startIndex)
    .reduce((t, c) => t.slice(0, c.startIndex) + c.correction + t.slice(c.endIndex), text);
}

// ---- comparing the words only, not capitals or punctuation ----
export const coreOf = (raw) => raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/\u2019/g, "'");
const partsOf = (text) => text.split(/\s+/).flatMap((w, i) => coreOf(w) ? [i] : []);      // which part of the text each word of wordsOf is
export const wordsOf = (text) => text.split(/\s+/).map((w) => coreOf(w).toLowerCase()).filter(Boolean);
// [{at, was: [...], now: [...]}]: the differences between two lists of words (longest common part)
export function differences(a, b) {
  const n = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    n[i][j] = a[i] === b[j] ? n[i + 1][j + 1] + 1 : Math.max(n[i + 1][j], n[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue; }
    const d = { at: i, was: [], now: [] };
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && a[i] === b[j]))
      if (j >= b.length || (i < a.length && n[i + 1][j] >= n[i][j + 1])) d.was.push(a[i++]); else d.now.push(b[j++]);
    if (d.was.length === d.now.length) d.was.forEach((w, k) => out.push({ at: d.at + k, was: [w], now: [d.now[k]] }));
    else out.push(d);
  }
  return out;
}
// the Proofreader's changes that `accept` lets through, on top of what Fonetik is sure of: Map part -> new word
export function combine(text, answer, sure, accept) {
  const out = new Map(sure), parts = partsOf(text);
  for (const { at, was, now } of differences(wordsOf(text), wordsOf(answer)))
    if (was.length === 1 && now.length === 1 && /^[a-z']+$/.test(was[0] + now[0]) && accept(parts[at], was[0], now[0])) out.set(parts[at], now[0]);
  return out;
}
// ---- the second opinion ----
let session = null, failedAt = -Infinity, idle = 0, queue = Promise.resolve();
const answers = new Map();       // sentence -> corrected sentence

function start() {
  if (session) return session;
  if (performance.now() - failedAt < RETRY_MS) return Promise.reject(new Error('the Proofreader could not be started a moment ago'));
  return session = (async () => {
    if (!self.Proofreader) throw new Error('this Chrome does not offer the Proofreader here');
    const state = await Proofreader.availability(ENGLISH);
    if (state !== 'available') throw new Error(`the Proofreader is not installed (${state})`);
    return Proofreader.create(ENGLISH);
  })().catch((e) => { session = null; failedAt = performance.now(); throw e; });
}
function stop() {
  const old = session;
  session = null;
  old?.then((s) => s.destroy?.(), () => {});
}

// one sentence at a time; a sentence asked about twice is answered once
function corrected(sentence) {
  const next = queue.then(async () => {
    if (answers.has(sentence)) return answers.get(sentence);
    clearTimeout(idle);
    try {
      const answer = await proofread(await start(), sentence, ANSWER_MS);
      answers.set(sentence, answer);
      if (answers.size > REMEMBERED) answers.delete(answers.keys().next().value);
      return answer;
    } catch (e) { stop(); throw e; }       // it may hang: start anew for the next sentence
    finally { idle = setTimeout(stop, IDLE_MS); }
  });
  queue = next.catch(() => {});
  return next;
}

// doubts:    [{i, word, suggestions: [{w, s}]}] from the engine
// at:        for each word i, [number of its sentence, where it starts in it], or null
// ask:       false: only what is already known, at once
// returns the doubts the Proofreader shares, its word first, and whether there are sentences left to ask about
export async function secondOpinion(doubts, sentences, at, ask) {
  const issues = [];
  let more = false;
  for (const [n, mine] of Map.groupBy(doubts.filter((x) => at[x.i]), (x) => at[x.i][0])) {
    const text = sentences[n];
    if (!answers.has(text) && !ask) { more = true; continue; }
    let answer;
    try { answer = answers.get(text) ?? await corrected(text); }
    catch (e) { console.warn('[Fonetik] Proofreader:', e.message); continue; }     // Fonetik's own marks stay
    const byPart = new Map(mine.map((x) => [text.slice(0, at[x.i][1]).split(/\s+/).length - 1, x]));
    const agreed = combine(text, answer, [], (part, was, now) =>
      byPart.get(part)?.word === was && byPart.get(part).suggestions.some((s) => s.w === now));
    for (const [part, word] of agreed) {
      const x = byPart.get(part);
      issues.push({ ...x, suggestions: [x.suggestions.find((s) => s.w === word), ...x.suggestions.filter((s) => s.w !== word)] });
    }
  }
  return { issues, more };
}

// for the options page: does it work here, in the document that will use it?
export async function trial() {
  failedAt = -Infinity;
  answers.delete(TRIAL);
  return { ok: true, answer: await corrected(TRIAL) };
}
const TRIAL = 'She got a letter form her brother.';
