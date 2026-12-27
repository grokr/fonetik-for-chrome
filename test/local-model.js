// Compares Fonetik's context check with Chrome's built-in language model on the sentences of model-sentences.json
// (made by Fonetik's tools/model_test_sentences.py; not in git). Ways to correct a sentence:
//   fonetik  the context check as it is
//   model    the model alone rewrites the whole sentence
//   judge    Fonetik passes on every word it has some doubt about, and the model chooses between its candidates
//   both     as judge, but what Fonetik is sure of is changed without asking
//   proof    Chrome's Proofreader API, if it is turned on
//   agree    what Fonetik is sure of, and those changes of the Proofreader that are among Fonetik's own doubts
//   small    what Fonetik is sure of, and those changes of the Proofreader that turn one word into a similar one
// Of groups marked "locked" the page shows only totals, never a sentence.
// Whichever of the two Chrome tools is installed is tested.
import { loadSpellr, HOME } from '../src/offscreen/wasm-engine.js';
import { DOUBT, ENGLISH, combine, coreOf, differences, proofread, wordsOf } from '../src/offscreen/proofreader.js';

const TIMEOUT = 60000;   // for one answer
const METHODS = { fonetik: 'Fonetik alone', model: 'Model alone', judge: 'Fonetik asks, model decides', both: 'Fonetik when sure, else model', proof: 'Proofreader API',
  agree: 'Proofreader where Fonetik doubts', small: 'Fonetik + small Proofreader changes' };
const LANGUAGE = { expectedInputs: [{ type: 'text', languages: ['en'] }], expectedOutputs: [{ type: 'text', languages: ['en'] }] };
const REWRITE = [
  { role: 'system', content: 'You find real words typed by mistake in place of another word, such as "form" for "from". Reply with the sentence, changing only words that are clearly mistakes. Keep everything else exactly as it is: style, names, code and punctuation. If nothing is wrong, repeat the sentence unchanged. Reply with the sentence only.' },
  { role: 'user', content: 'She got a letter form her brother.' }, { role: 'assistant', content: 'She got a letter from her brother.' },
  { role: 'user', content: 'We usually eat at seven.' }, { role: 'assistant', content: 'We usually eat at seven.' },
];
const CHOOSE = [
  { role: 'system', content: 'One word of a sentence is in [brackets]. It may be a typing mistake for another word. Choose the word the writer meant. Keep the word in brackets unless another choice clearly fits better. Reply with one of the choices.' },
  { role: 'user', content: 'Sentence: She got a letter [form] her brother.\nChoices: form, from' }, { role: 'assistant', content: '"from"' },
  { role: 'user', content: 'Sentence: We usually [eat] at seven.\nChoices: eat, at' }, { role: 'assistant', content: '"eat"' },
];
const $ = (id) => document.getElementById(id);

// ---- Fonetik ----
// The text as the context check reads it (as ContextChecker::split); places[i] = which space-separated part word i is.
export function split(text) {
  const words = ['.'], places = [null];
  const add = (w, at) => { if (w !== '.' || words.at(-1) !== '.') { words.push(w); places.push(at); } };
  text.split(/\s+/).forEach((raw, at) => {
    let core = coreOf(raw);
    if (!core) return raw && add('.', null);
    if (/^[("[]/.test(raw)) add('.', null);
    if (!/^[A-Za-z][a-z]*('[a-z]*)?$/.test(core)) core = '*';
    else if (words.at(-1) === '.' || core.length === 1) core = core.toLowerCase();
    add(core, at);
    if (/[.,;:!?)"\]]$/.test(raw)) add('.', null);
  });
  add('.', null);
  return { words, places };
}

async function fonetik({ contextModel, threshold }) {
  const M = await loadSpellr();
  // the engine marks from DOUBT on; what it would have marked itself is known from the score
  const file = HOME + '/config/contextModel_en.txt';
  M.FS.writeFile(file, contextModel.replace(/^threshold .*$/m, `threshold ${DOUBT}`));
  if (M.cwrap('spellr_init', 'number', ['string'])(HOME) !== 0) throw new Error('the engine did not start');
  const check = M.cwrap('spellr_check_context', 'string', ['string']);
  return (text) => {
    const { words, places } = split(text);
    return JSON.parse(check(words.join(' '))).issues.map(({ i, word, suggestions }) =>
      ({ at: places[i], word, choices: suggestions.map((s) => s.w), sure: suggestions[0].s > threshold }));
  };
}
function replaceWords(text, changes) {            // changes: Map part -> new word
  let at = -1;
  return text.replace(/\S+/g, (raw) => { at++; return changes.has(at) ? raw.replace(/[A-Za-z][A-Za-z'\u2019]*/, () => changes.get(at)) : raw; });
}

// ---- the model ----
async function session(initialPrompts, options = {}) {
  const create = (extra) => LanguageModel.create({ ...LANGUAGE, initialPrompts, ...options, ...extra });
  // the same answer every time; only extensions may set these, and not in every version of Chrome
  try { return await create({ temperature: 0, topK: 1 }); } catch (e) { if (options.signal?.aborted) throw e; return create({}); }
}
async function ask(base, prompt, signal, options = {}) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]);
  const fresh = await base.clone({ signal: limit });       // every sentence on its own, without the ones before
  try { return await fresh.prompt(prompt, { signal: limit, ...options }); } finally { fresh.destroy(); }
}

// ---- scoring: compare the words only, not capitals or punctuation ----
// letters added, left out, changed or swapped
export function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i && j ? 0 : i + j));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
// did `answer` put the right word in, and did it change anything else?
export function score(item, answer) {
  const typed = wordsOf(item.text), mistake = differences(typed, wordsOf(item.right));
  const same = (x, y) => x.at === y.at && x.was.join(' ') === y.was.join(' ') && x.now.join(' ') === y.now.join(' ');
  const touches = (d) => mistake.some((m) => d.at <= m.at + m.was.length - 1 && m.at <= d.at + d.was.length - 1);
  const made = differences(typed, wordsOf(answer));
  return { fixed: mistake.length > 0 && mistake.every((m) => made.some((d) => same(d, m))), harmed: made.some((d) => !touches(d)) };
}

// ---- the test ----
const now = () => performance.now();
const at = (list, share) => list.length ? [...list].sort((x, y) => x - y)[Math.min(list.length - 1, Math.floor(share * list.length))] : NaN;
const seconds = (ms) => Number.isNaN(ms) ? '–' : ms < 1000 ? `${ms.toFixed(ms < 10 ? 1 : 0)} ms` : `${(ms / 1000).toFixed(1)} s`;
const rows = [];                                           // {group, item, answers: {method: text}, scores}
const times = { fonetik: [], model: [], question: [], proof: [] };
const ready = { model: false, proof: false };              // what Chrome has installed
let methods = [];                                          // the ways this run compares
let failed = 0, data = null, stop = null, first = '';

async function test(size, signal) {
  const check = await fonetik(data);
  $('progress').textContent = 'Starting the model…';
  let rewrite, choose, proofreader;                        // the first answers are slower: not measured
  if (ready.model) {
    rewrite = await session(REWRITE, { signal }); choose = await session(CHOOSE, { signal });
    await ask(rewrite, 'It is a nice day.', signal);
    await ask(choose, 'Sentence: It [is] a nice day.\nChoices: is, in', signal);
  }
  if (ready.proof) { proofreader = await Proofreader.create({ ...ENGLISH, signal }); await proofread(proofreader, 'It is a nice day.', TIMEOUT, signal); }
  check('It is a nice day.');
  const attempt = async (work, otherwise) => {             // one failed answer does not end the test
    try { return await work(); } catch (e) { if (signal.aborted) throw e; failed++; console.warn('[Fonetik test]', e); return otherwise; }
  };
  const total = data.groups.reduce((n, g) => n + Math.min(size, g.items.length), 0), longest = Math.min(size, Math.max(...data.groups.map((g) => g.items.length)));
  // one sentence of each group in turn, so that a stopped test is still a fair one
  for (let k = 0; k < longest; k++) for (const group of data.groups) {
    const item = group.items[k];
    if (!item) continue;
    $('progress').textContent = `${rows.length + 1} of ${total}`;
    let t = now();
    const issues = check(item.text); times.fonetik.push(now() - t);
    const sure = new Map(), judge = new Map(), both = new Map();
    for (const x of issues) if (x.sure) sure.set(x.at, x.choices[0]);
    if (ready.model) for (const x of issues) {
      const choices = [x.word, ...x.choices];
      const marked = item.text.split(/\s+/).map((raw, i) => i === x.at ? raw.replace(/[A-Za-z][A-Za-z'\u2019]*/, '[$&]') : raw).join(' ');
      t = now();
      const answer = await attempt(async () => JSON.parse(await ask(choose, `Sentence: ${marked}\nChoices: ${choices.join(', ')}`, signal,
        { responseConstraint: { type: 'string', enum: choices } })), x.word);
      times.question.push(now() - t);
      if (choices.includes(answer) && answer !== x.word) judge.set(x.at, answer);
      if (x.sure) both.set(x.at, x.choices[0]); else if (judge.has(x.at)) both.set(x.at, judge.get(x.at));
    }
    const answers = { fonetik: replaceWords(item.text, sure) };
    if (ready.model) {
      t = now();
      answers.model = (await attempt(() => ask(rewrite, item.text, signal), item.text)).trim(); times.model.push(now() - t);
      answers.judge = replaceWords(item.text, judge); answers.both = replaceWords(item.text, both);
    }
    if (ready.proof) {
      t = now();
      answers.proof = await attempt(() => proofread(proofreader, item.text, TIMEOUT, signal), item.text); times.proof.push(now() - t);
      const doubts = new Map(issues.map((x) => [x.at, x.choices]));
      answers.agree = replaceWords(item.text, combine(item.text, answers.proof, sure, (part, _, word) => doubts.get(part)?.includes(word)));
      answers.small = replaceWords(item.text, combine(item.text, answers.proof, sure, (_, was, word) => distance(was, word) <= 2));
    }
    rows.push({ group: group.name, locked: group.locked, item, answers, scores: Object.fromEntries(Object.entries(answers).map(([m, a]) => [m, score(item, a)])) });
    show();
  }
  for (const x of [rewrite, choose, proofreader]) x?.destroy?.();
}

function summary() {
  return data.groups.map(({ name, items }) => {
    const mine = rows.filter((r) => r.group === name), wrong = items[0].text !== items[0].right;
    const part = (m, what) => `${mine.filter((r) => r.scores[m][what]).length}/${mine.length}`;
    return { name, cells: methods.map((m) => wrong ? `${part(m, 'fixed')} fixed, ${part(m, 'harmed')} harmed` : `${part(m, 'harmed')} harmed`) };
  });
}
const speed = () => [`Fonetik: ${seconds(at(times.fonetik, .5))} for a sentence.`,
  ready.model && `Model alone: ${seconds(at(times.model, .5))} for a sentence (1 in 10 takes over ${seconds(at(times.model, .9))}). ` +
    `Question about one word: ${seconds(at(times.question, .5))} (1 in 10 over ${seconds(at(times.question, .9))}), ${times.question.length} questions for ${rows.length} sentences.`,
  ready.proof && `Proofreader API: ${seconds(at(times.proof, .5))} for a sentence (1 in 10 over ${seconds(at(times.proof, .9))}).`,
  `Failed answers: ${failed}.`].filter(Boolean).join(' ');
const element = (name, text, parent) => { const e = document.createElement(name); if (text !== undefined) e.textContent = text; parent.append(e); return e; };
function line(parent, cells, kind = 'td') { const tr = element('tr', undefined, parent); cells.forEach((c) => element(kind, c, tr)); }

function show() {
  $('results').hidden = false;
  $('table').replaceChildren();
  line($('table'), ['', ...methods.map((m) => METHODS[m])], 'th');
  for (const { name, cells } of summary()) line($('table'), [name, ...cells]);
  $('speed').textContent = speed();
  if (rows.length === 1) { $('answers').replaceChildren(); line($('answers'), ['Typed', 'Right', ...methods.map((m) => METHODS[m])], 'th'); }
  const r = rows.at(-1);
  if (!r.locked) line($('answers'), [r.item.text, r.item.text === r.item.right ? '(correct)' : r.item.right,
    ...methods.map((m) => (r.scores[m].fixed ? '✓ ' : '') + (r.scores[m].harmed ? '✗ ' : '') + (r.answers[m] === r.item.text ? 'unchanged' : r.answers[m]))]);
}

const report = () => [`Fonetik local model test, ${new Date().toISOString().slice(0, 10)}, ${navigator.userAgent.match(/Chrome\/\S+/)?.[0] ?? ''}`,
  ...summary().flatMap(({ name, cells }) => [name, ...methods.map((m, i) => `  ${METHODS[m]}: ${cells[i]}`)]), speed(), first].filter(Boolean).join('\n');

// the two tools of Chrome; each has its own button, status and progress bar on the page
const TOOLS = {
  model: { api: () => self.LanguageModel, options: LANGUAGE, missing: 'This version of Chrome does not offer the model on this page.' },
  proof: { api: () => self.Proofreader, options: ENGLISH, missing: 'Not turned on. Open chrome://flags/#proofreader-api, choose Enabled, restart Chrome and come back.' },
};
async function status(name) {
  const { api, options, missing } = TOOLS[name], button = $(`${name}-download`);
  let state = 'missing';
  if (api()) state = await api().availability(options).catch(() => 'unavailable');
  $(`${name}-state`).textContent = { missing, available: 'Installed.', downloadable: 'Not installed yet.', downloading: 'Chrome is downloading it. Press the button to follow it.' }[state]
    ?? 'Chrome says it cannot be used on this computer.';
  button.disabled = !['downloadable', 'downloading'].includes(state);
  ready[name] = state === 'available';
  if (!stop) $('run').disabled = !data || !(ready.model || ready.proof);
}

for (const [name, { api, options }] of Object.entries(TOOLS)) $(`${name}-download`).onclick = async () => {
  const button = $(`${name}-download`), bar = $(`${name}-bar`), state = $(`${name}-state`);
  button.disabled = true; bar.hidden = false; bar.removeAttribute('value');
  state.textContent = 'Starting the download…';
  try {
    // called straight from the click: Chrome only starts a download when the user asked for it
    const s = await api().create({ ...options, monitor: (m) => m.addEventListener('downloadprogress', (e) => {
      bar.value = e.loaded;
      state.textContent = e.loaded < 1 ? `${Math.round(e.loaded * 100)}% downloaded` : 'Downloaded. Chrome is preparing it, which can take a few minutes…';
    }) });
    s.destroy?.(); await status(name);
  } catch (e) { state.textContent = `The download did not work: ${e.message}`; button.disabled = false; }
  bar.hidden = true;
};
$('run').onclick = async () => {
  rows.length = 0; failed = 0; first = ''; for (const list of Object.values(times)) list.length = 0;
  $('results').hidden = true; $('copied').textContent = ''; $('run').disabled = true; $('stop').hidden = false; stop = new AbortController();
  methods = ['fonetik', ...(ready.model ? ['model', 'judge', 'both'] : []), ...(ready.proof ? ['proof', 'agree', 'small'] : [])];
  for (const name of Object.keys(TOOLS)) $(`${name}-download`).disabled = true;       // what is tested stays the same during a test
  $('progress').textContent = 'Starting Fonetik…';
  try { await test(Number($('size').value) || Infinity, stop.signal); $('progress').textContent = 'Done.'; }
  catch (e) {
    const why = stop.signal.aborted ? 'Stopped' : `Ended by an error: ${e.message}`;
    first = `${why} after ${rows.length} sentences.`; $('progress').textContent = first;
  }
  $('stop').hidden = true; stop = null;
  for (const name of Object.keys(TOOLS)) await status(name);
};
$('stop').onclick = () => stop.abort();
$('copy').onclick = async () => { await navigator.clipboard.writeText(report()); $('copied').textContent = 'Copied.'; };

try { data = await (await fetch('model-sentences.json')).json(); }
catch { $('progress').textContent = 'model-sentences.json is missing: run tools/model_test_sentences.py in the Fonetik folder.'; }
for (const name of Object.keys(TOOLS)) await status(name);
