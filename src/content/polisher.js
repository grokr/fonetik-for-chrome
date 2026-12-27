// Fonetik content script for Gmail.
// Finds compose editors, checks finished words with the engine, draws underlines in an overlay
// (Gmail's own HTML is never changed), and shows suggestions when an underlined word is clicked.
// Picking a suggestion replaces the word through execCommand('insertText'), so Gmail's undo works,
// and teaches the engine the correction. Below the suggestions, an edit box lets the user type the
// fix themself; the engine then analyzes it (which algorithm could have found it) and tunes itself.
// Optionally Chrome's own Proofreader is asked about words the engine only doubts, once the user pauses.
// With autofix on, a word just typed is replaced when the fix is nearly certain, and marked green.
// Clicking any other word opens just the edit box, for misspellings the engine does not catch.
// A word typed twice ("the the") is marked, and with autofix on replaced when it is never right.
// "#fonetik: what I would like #end" typed in a message is saved as a request and removed from the message.
(() => {
  const EDITOR = 'div[contenteditable="true"][role="textbox"], div[g_editable="true"]';
  const WORD = /[A-Za-z]+(?:'[A-Za-z]+)*/g;
  const MAX_WORDS = 600;              // per editor scan
  const DEBOUNCE_MS = 450;
  const PAUSE_MS = 700;               // after a check, before Chrome's Proofreader is asked
  const BATCH = 12;                   // words per request, so underlines appear as results come in
  const RETRY_MS = [1000, 3000, 8000]; // after a failed check

  const state = new WeakMap();        // editor -> { timer, issues, results, context, run, failures }
  const editors = new Set();
  const ignored = new Set();          // "Ignore" for this page
  let menu = null;

  const overlay = document.createElement('div');
  overlay.className = 'polisher-overlay';
  document.documentElement.appendChild(overlay);

  const send = (message) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage(message, (r) => resolve(chrome.runtime.lastError ? {} : r ?? {})); }
    catch { resolve({}); }            // extension reloaded: this page's script is orphaned
  });

  // false once the extension was reloaded or removed: this page's script is orphaned
  const alive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  // After an update this page still runs the old script, which no longer works: say so once, not only when a check fails.
  const watch = setInterval(() => {
    if (alive()) return;
    clearInterval(watch);
    if (editors.size) notify('Fonetik was updated or reloaded. Reload this Gmail tab to use it.');
  }, 5000);

  // ---- finding editors -------------------------------------------------------------------
  function attach(editor) {
    if (editors.has(editor)) return;
    editors.add(editor);
    state.set(editor, { timer: 0, issues: [], results: {}, context: [], proofread: [], autofixed: [], run: 0, failures: 0 });
    editor.addEventListener('input', (e) => { onInput(editor, e); schedule(editor); });
    editor.addEventListener('click', (e) => onClick(editor, e));
    editor.addEventListener('keydown', closeMenu);
    schedule(editor);
  }
  const scanForEditors = () => document.querySelectorAll(EDITOR).forEach(attach);
  let mo = 0;
  new MutationObserver(() => { clearTimeout(mo); mo = setTimeout(() => {
    for (const e of editors) if (!e.isConnected) editors.delete(e);
    scanForEditors(); render();
  }, 200); }).observe(document.body, { childList: true, subtree: true });
  scanForEditors();

  function schedule(editor) {
    const s = state.get(editor);
    clearTimeout(s.timer);
    s.timer = setTimeout(() => scan(editor), DEBOUNCE_MS);
    render();                         // move/hide underlines while typing
  }

  // ---- checking ------------------------------------------------------------------------------
  // all: also words that are not checked automatically (one letter, all capitals, still being typed)
  function wordsIn(editor, all = false) {
    const found = [];
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.parentElement.closest('.gmail_quote, blockquote, .gmail_signature, a')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    const sel = window.getSelection();
    for (let node; (node = walker.nextNode()) && found.length < MAX_WORDS;) {
      for (const m of node.data.matchAll(WORD)) {
        const word = m[0], start = m.index, end = start + word.length;
        if (!all && (word.length < 2 || word === word.toUpperCase())) continue;
        const next = node.data[end];
        // skip the word being typed: caret at its end and nothing after it yet
        if (!all && sel.focusNode === node && sel.focusOffset === end && next === undefined) continue;
        // part of a URL, email address or file name ("example.com", "a@b", "v2"); a sentence's final period is fine
        if (/^([0-9_@/]|\.[A-Za-z0-9])/.test(node.data.slice(end, end + 2)) ||
            /([0-9_@/#]|[A-Za-z0-9]\.)$/.test(node.data.slice(Math.max(0, start - 2), start))) continue;
        found.push({ node, start, end, word, key: word.toLowerCase() });
      }
    }
    return found;
  }

  // ---- words typed twice -----------------------------------------------------------------------
  // Doubled at most once in 15.8 million words of Tatoeba's everyday sentences: safe to fix without asking.
  // "to to", "it it", "in in" are sometimes right ("the lengths he'd gone to to win"), so they are only marked.
  const NEVER_TWICE = new Set(('the a an and of or but if with from by as be are were been have has not '
    + 'i we they she our your their its').split(' '));
  // said twice on purpose: "very very good", "ha ha", "no no"
  const OFTEN_TWICE = new Set(('very really so no yes yeah ha hee heh ho hey bye blah yada knock long far many much more '
    + 'too please love now there never again chop wakey yum bling tut choo night cha hear').split(' '));
  let noAutofix = new Set();           // words and pairs ("the the") the user wants left alone

  const twice = (key) => `${key} ${key}`;
  function isDouble(a, b) {
    return !!a && !!b && a.node === b.node && a.key === b.key && /^\s+$/.test(a.node.data.slice(a.end, b.start))
      && (b.word === b.key || b.word === 'I')                 // "Tom Tom" is a name
      && (b.key.length > 1 || b.key === 'a' || b.key === 'i')
      && !OFTEN_TWICE.has(b.key) && !noAutofix.has(twice(b.key)) && !ignored.has(twice(b.key));
  }

  function doublesIn(editor) {
    const sel = window.getSelection();
    const words = wordsIn(editor, true);
    return words.filter((w, i) => isDouble(words[i - 1], w)
        && !(sel.focusNode === w.node && sel.focusOffset === w.end && w.node.data[w.end] === undefined))   // "the the|me"
      .map((w) => ({ ...w, text: w.node.data, known: true, twice: true, suggestions: [] }));
  }

  function removeRepeat(editor, issue) {
    editor.focus();
    const found = relocate(editor, issue);
    const words = wordsIn(editor, true);
    const i = found ? words.findIndex((w) => w.node === found.node && w.start === found.start) : -1;
    if (i < 1 || !isDouble(words[i - 1], words[i])) return;
    const r = document.createRange();
    r.setStart(found.node, words[i - 1].start);
    r.setEnd(found.node, words[i].end);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand('insertText', false, words[i - 1].word);
    remember(twice(issue.key), issue.key);
    schedule(editor);
  }

  // The text as the engine's context check reads it: words in order, '.' for a break, '*' for anything that is
  // not a plain word. A capital inside a sentence stays: probably a name. places[i] = where word i is.
  // lines: the text as it is; line and offset of a place say where the word stands in it.
  // The same rules as tokens() in Fonetik's tools/context_corpus.py.
  const TEXT_BLOCK = 'div, p, li, td, th, h1, h2, h3, h4, blockquote, pre';
  function sentencesIn(editor) {
    const words = ['.'], places = [null], lines = [''];
    const add = (word, place = null) => { if (word !== '.' || words.at(-1) !== '.') { words.push(word); places.push(place); } };
    const sel = window.getSelection();
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: (n) => n.nodeType === 1 && n.matches('.gmail_quote, blockquote, .gmail_signature')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    let block = null, open = false;      // open: the text so far ends without a space or punctuation
    for (let node; (node = walker.nextNode()) && words.length < 2 * MAX_WORDS;) {
      if (node.nodeType === 1) { if (node.matches('br')) { add('.'); lines.push(''); open = false; } continue; }
      const parent = node.parentElement.closest(TEXT_BLOCK);
      if (parent !== block) { add('.'); lines.push(''); open = false; }
      block = parent;
      const line = lines.length - 1, before = lines[line].length;
      lines[line] += node.data.replaceAll('\u00a0', ' ');
      const link = node.parentElement.closest('a');
      for (const m of node.data.matchAll(/\S+/g)) {
        const raw = m[0], core = raw.replace(/^[\W_]+|[\W_]+$/g, '');
        if (open && m.index === 0) {     // a word continued in the next piece of text ("he<b>llo</b>")
          words[words.length - 1] = '*'; places[places.length - 1] = null;
        } else if (!core) add('.');
        else {
          if (/^[("[]/.test(raw)) add('.');
          const start = m.index + raw.indexOf(core), end = start + core.length;
          const typing = sel.focusNode === node && sel.focusOffset === end && end === node.data.length;
          const straight = core.replace('\u2019', "'");
          if (link || typing || !/^[A-Za-z][a-z]*('[a-z]+)?$/.test(straight)) add('*');
          else add(words.at(-1) === '.' || straight.length === 1 ? straight.toLowerCase() : straight, { node, start, end, word: core, line, offset: before + start });
        }
        if (/[.,;:!?)"\]]$/.test(raw)) add('.');
        open = m.index + raw.length === node.data.length;
      }
      if (/^\s*$/.test(node.data.slice(-1))) open = false;
    }
    if (words.at(-1) !== '.') add('*');  // the sentence is not finished: its next word is unknown
    add('.');
    return { words, places, lines };
  }

  // The sentences of those lines, and for each word [number of its sentence, where it starts in it]
  function sentencesOf(lines, places) {
    const sentences = [], starts = [];   // starts: [line, offset] of each sentence
    lines.forEach((text, line) => {
      let from = 0;
      const add = (to) => {
        const piece = text.slice(from, to);
        if (piece.trim()) { sentences.push(piece.trim()); starts.push([line, from + piece.search(/\S/)]); }
        from = to;
      };
      for (const m of text.matchAll(/[.!?]["')\]\u201d\u2019]*\s+(?=[^\sa-z])/g)) add(m.index + m[0].length);
      add(text.length);
    });
    const at = places.map((p) => {
      const n = p ? starts.findLastIndex(([line, offset]) => line === p.line && offset <= p.offset) : -1;
      return n < 0 ? null : [n, p.offset - starts[n][1]];
    });
    return { sentences, at };
  }

  async function scanContext(editor, run, show) {
    const s = state.get(editor);
    const { words, places, lines } = sentencesIn(editor);
    const texts = places.map((p) => p?.node.data);
    const reply = words.length > 3 ? await send({ type: 'context', words }) : { issues: [] };
    if (run !== s.run || !reply.issues) return;
    const issuesOf = (list) => list.filter((x) => places[x.i]).map((x) => ({
      ...places[x.i], key: x.word, text: texts[x.i], known: true, context: true, suggestions: x.suggestions }));
    s.context = issuesOf(reply.issues);
    if (!proofread || words.length <= 3) { s.proofread = []; return; }
    // what the Proofreader said before is shown at once; it is asked about new sentences when the user pauses
    const second = async (ask) => {
      const { issues, more } = await send({ type: 'proofread', words, ...sentencesOf(lines, places), ask });
      if (run !== s.run || !issues) return false;     // an error: Fonetik's own marks stay
      s.proofread = issuesOf(issues);
      return more;
    };
    if (await second(false) && run === s.run) {
      clearTimeout(s.timer);
      s.timer = setTimeout(async () => { await second(true); if (run === s.run) show(); }, PAUSE_MS);
    }
  }

  async function scan(editor) {
    const words = wordsIn(editor).filter((w) => !ignored.has(w.key));
    const unique = [...new Set(words.map((w) => w.key))];
    const s = state.get(editor);
    const run = ++s.run;
    const doubles = doublesIn(editor);
    const show = () => {
      s.issues = words
        .filter((w) => w.node.isConnected && s.results[w.key]?.correct === false && s.results[w.key].fix !== w.word)
        .map((w) => ({ ...w, text: w.node.data, known: s.results[w.key].known, suggestions: s.results[w.key].suggestions ?? [] }));
      const marked = (x) => s.issues.some((i) => i.node === x.node && i.start === x.start);
      if (working) s.issues.push(...doubles.filter((x) => rangeOf(x) && !marked(x)));
      // the Proofreader's first: where both mark a word, its choice comes first in the menu
      for (const list of [s.proofread, s.context]) s.issues.push(...list.filter((x) => !ignored.has(x.key) && rangeOf(x) && !marked(x)));
      render();
    };
    s.results = Object.fromEntries(unique.filter((k) => s.results[k]).map((k) => [k, s.results[k]]));
    show();                           // what is already known; the rest follows batch by batch
    for (let i = 0; i < unique.length; i += BATCH) {
      const batch = unique.slice(i, i + BATCH);
      const reply = await send({ type: 'check', words: batch });
      if (run !== s.run) return;      // the text changed: a newer scan has taken over
      if (!reply.results) return checkFailed(editor, reply.error);
      s.failures = 0;
      for (const k of batch) if (reply.results[k]) s.results[k] = reply.results[k]; else delete s.results[k];
      working = !reply.off;           // off: Fonetik is switched off
      applyNative();
      show();
    }
    await scanContext(editor, run, show);
    if (run === s.run) show();
  }

  function checkFailed(editor, error) {
    const s = state.get(editor);
    working = false;
    applyNative();
    if (!alive()) return notify('Fonetik was updated or reloaded. Reload this Gmail tab to use it.');
    const wait = RETRY_MS[s.failures++];
    if (wait) { clearTimeout(s.timer); s.timer = setTimeout(() => scan(editor), wait); }
    else { s.failures = 0; notify(`Fonetik's engine is not answering${error ? ` (${error})` : ''}. Reload Fonetik in chrome://extensions, then this tab.`); }
  }

  // ---- autofix -------------------------------------------------------------------------------
  // Only for a word the user has just finished typing, never for text that was already there or pasted.
  let autofix = false, fixing = false;

  function onInput(editor, e) {
    if (fixing) return;
    const s = state.get(editor);
    if (/^insert(Text|CompositionText|ReplacementText)$/.test(e.inputType)) saveRequest(editor);
    if (e.inputType === 'historyUndo') {          // Cmd+Z brought the typed word back: leave it alone from now on
      const back = s.autofixed.find((x) => x.node.isConnected && x.node.data.startsWith(x.original, x.start));
      if (back) {
        keepAsTyped(editor, back);
        // undo leaves the word selected, so the next letter would overwrite it: put the cursor back
        const { at, offset } = back.caret;
        if (!window.getSelection().isCollapsed && at.isConnected) window.getSelection().collapse(at, Math.min(offset, at.length ?? at.childNodes.length));
      }
    } else if (autofix && !e.isComposing && ((e.inputType === 'insertText' && /^[\s.,;:!?)]$/.test(e.data ?? ''))
               || e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak')) fixLastWord(editor);
  }

  function keepAsTyped(editor, x) {
    const s = state.get(editor);
    s.autofixed = s.autofixed.filter((y) => y !== x);
    return send({ type: 'noAutofix', word: x.keep ?? x.original.toLowerCase() });
  }

  async function fixLastWord(editor) {
    const sel = window.getSelection();
    if (!sel.isCollapsed || !sel.focusNode || !editor.contains(sel.focusNode)) return;
    const caret = document.createRange();
    caret.setStart(editor, 0);
    caret.setEnd(sel.focusNode, sel.focusOffset);
    const typed = wordsIn(editor, true).filter((w) => caret.comparePoint(w.node, w.end) <= 0), last = typed.at(-1);
    // it must be the word right before the space, punctuation or new line just typed
    if (!last || !/^[\s.,;:!?)]?$/.test(last.node.data.slice(last.end, last.node === sel.focusNode ? sel.focusOffset : undefined))) return;
    if (OPEN_NOTE.test(flatten(editor, caret).text)) return;      // a request may quote mistakes
    const { node, start, word, key } = last;
    const first = typed.at(-2);
    if (working && NEVER_TWICE.has(key) && isDouble(first, last)) {
      await new Promise((r) => setTimeout(r));                    // let the editor finish handling this key
      const original = node.data.slice(first.start, last.end);
      if (autofix && node.isConnected && isDouble(first, last) && !/[A-Za-z']/.test(node.data[last.end] ?? ''))
        autoReplace(editor, node, first.start, original, first.word, twice(key));
      return;
    }
    if (word.length < 2 || word === word.toUpperCase()) return;
    // a capital inside a sentence is probably a name
    if (word[0] !== word[0].toLowerCase() && !/(^|[.!?]["')]*\s+)$/.test(node.data.slice(0, start).trimStart())) return;
    const { results } = await send({ type: 'check', words: [key] });
    const fix = results?.[key]?.auto;
    if (!fix || !autofix || ignored.has(key) || !node.isConnected || !node.data.startsWith(word, start)
        || /[A-Za-z']/.test(node.data[start + word.length] ?? '')) return;
    autoReplace(editor, node, start, word, fix === fix.toLowerCase() ? matchCase(word, fix) : fix, key);
  }

  // keep: what to leave alone from now on if the user changes it back
  function autoReplace(editor, node, start, original, text, keep) {
    const end = start + original.length;
    const now = window.getSelection(), at = now.focusNode, offset = now.focusOffset;
    if (!now.isCollapsed || !at || !editor.contains(at) || (at === node && offset > start && offset <= end)) return;
    const r = document.createRange();
    r.setStart(node, start);
    r.setEnd(node, end);
    fixing = true;
    now.removeAllRanges();
    now.addRange(r);
    const done = document.execCommand('insertText', false, text);     // so that Cmd+Z works
    fixing = false;
    if (at.isConnected) now.collapse(at, at === node && offset > start ? Math.min(offset + text.length - original.length, node.data.length) : offset);
    if (done && node.isConnected && node.data.startsWith(text, start)) {
      state.get(editor).autofixed.push({ node, start, end: start + text.length, word: text, original, keep, key: text.toLowerCase(), auto: true, caret: { at, offset } });
      remember(original, text);
    }
    schedule(editor);
  }

  // the automatic fixes that still stand where they were made
  function standing(s) {
    s.autofixed = s.autofixed.filter((x) => x.node.isConnected);
    return s.autofixed.filter((x) => x.node.data.startsWith(x.word, x.start)).map((x) => Object.assign(x, { text: x.node.data }));
  }

  // ---- requests to the developer ---------------------------------------------------------------
  // "#fonetik: replace words typed twice #end" is saved the moment #end is typed, then taken out of the message.
  const NOTE = /#fonetik\b:?((?:(?!#fonetik\b)[\s\S])*?)#end$/i;
  const OPEN_NOTE = /#fonetik\b(?![\s\S]*#end)/i;
  const recent = [];                   // the last fixes on this page: "that last fix was wrong" then makes sense
  const remember = (from, to) => { recent.push([from, to]); if (recent.length > 5) recent.shift(); };

  // The editor's own text (no quoted mail) with line breaks, up to the end of `before` if given.
  // pieces: where each text node starts in it.
  function flatten(editor, before = null) {
    let text = '';
    const pieces = [];
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: (n) => n.nodeType === 1 && n.matches('.gmail_quote, blockquote, .gmail_signature')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let node; (node = walker.nextNode());) {
      if (before && before.comparePoint(node, 0) > 0) break;
      if (node.nodeType === 1) { if (text && node.matches(`br, ${TEXT_BLOCK}`)) text += '\n'; continue; }
      pieces.push({ node, at: text.length });
      text += before && node === before.endContainer ? node.data.slice(0, before.endOffset) : node.data;
    }
    return { text, pieces };
  }

  async function saveRequest(editor) {
    const s = state.get(editor), sel = window.getSelection();
    if (s.saving || !sel.isCollapsed || sel.focusNode?.nodeType !== 3 || !editor.contains(sel.focusNode)
        || !/d$/i.test(sel.focusNode.data.slice(0, sel.focusOffset))) return;
    const before = document.createRange();
    before.setStart(editor, 0);
    before.setEnd(sel.focusNode, sel.focusOffset);
    const m = NOTE.exec(flatten(editor, before).text);
    const text = m?.[1].replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
    if (!text) return;
    s.saving = true;
    const reply = await send({ type: 'request', text, fixes: [...recent] });
    s.saving = false;
    if (!reply.ok) return notify(alive() ? 'Fonetik could not save your request. It is still in your message.'
      : 'Fonetik was updated or reloaded. Your request is still in your message: reload this Gmail tab and try again.');
    notify(removeNote(editor, m[0]) ? 'Request saved. You can send it to the developer from Fonetik\'s options page.'
      : 'Request saved, but Fonetik could not take it out of your message. Please delete it before sending.');
  }

  function removeNote(editor, note) {
    const { text, pieces } = flatten(editor);
    const from = text.lastIndexOf(note), to = from + note.length;
    if (from < 0) return false;
    const first = pieces.findLast((p) => p.at <= from), last = pieces.findLast((p) => p.at < to);
    const r = document.createRange();
    r.setStart(first.node, from - first.at);
    r.setEnd(last.node, to - last.at);
    // the user may have typed on: keep their place, counted in characters (the browser can replace text nodes)
    const sel = window.getSelection(), here = document.createRange();
    let place = to;
    if (sel.focusNode && editor.contains(sel.focusNode)) {
      here.setStart(editor, 0);
      here.setEnd(sel.focusNode, sel.focusOffset);
      place = flatten(editor, here).text.length;
    }
    fixing = true;
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand('delete');    // so that Cmd+Z works
    fixing = false;
    const after = flatten(editor);
    const goal = place >= to ? place - note.length : Math.min(place, from);
    const piece = place === to ? null : after.pieces.findLast((x) => x.at <= goal);   // at its end: already there
    if (piece) sel.collapse(piece.node, Math.min(goal - piece.at, piece.node.data.length));
    schedule(editor);
    return !after.text.includes(note);
  }

  // Requests that this version fulfills: stays until the user closes it.
  function showNews(requests = []) {
    document.querySelector('.polisher-news')?.remove();
    const news = requests.filter((r) => r.doneIn && !r.seen);
    if (!news.length) return;
    const box = document.createElement('div');
    box.className = 'polisher-notice polisher-news';
    box.setAttribute('role', 'status');
    for (const r of news) {
      const p = document.createElement('p');
      p.textContent = `You asked: \u201c${r.text.length > 120 ? `${r.text.slice(0, 117)}...` : r.text}\u201d It's in Fonetik ${r.doneIn}.${r.note ? ` ${r.note}` : ''}`;
      box.appendChild(p);
    }
    const close = document.createElement('button');
    close.textContent = 'OK';
    close.addEventListener('click', () => { box.remove(); send({ type: 'requestsSeen', ids: news.map((r) => r.id) }); });
    box.appendChild(close);
    document.documentElement.appendChild(box);
  }

  // ---- Chrome's own spell checker --------------------------------------------------------------
  // Optional (off by default): hide it in compose boxes, but only while Fonetik itself is answering,
  // so the user is never left without a spell checker. Gmail's own suggestions are a Gmail setting.
  let hideNative = false, working = false, proofread = false;
  const original = new WeakMap();     // editor -> its spellcheck attribute before Fonetik changed it
  function applyNative() {
    for (const editor of editors) {
      if (hideNative && working) {
        if (!original.has(editor)) original.set(editor, editor.getAttribute('spellcheck'));
        if (editor.getAttribute('spellcheck') !== 'false') editor.setAttribute('spellcheck', 'false');
      } else if (original.has(editor)) {
        const was = original.get(editor);
        if (was === null) editor.removeAttribute('spellcheck'); else editor.setAttribute('spellcheck', was);
        original.delete(editor);
      }
    }
  }
  chrome.storage?.local.get({ hideNative: false, proofread: false, autofix: false, noAutofix: [], requests: [] }).then((s) => {
    hideNative = s.hideNative; proofread = s.proofread; autofix = s.autofix; noAutofix = new Set(s.noAutofix);
    applyNative(); showNews(s.requests);
    if (proofread) editors.forEach(schedule);        // the first check may have been before this
  });
  chrome.storage?.onChanged.addListener((changes) => {
    if (changes.hideNative) { hideNative = !!changes.hideNative.newValue; applyNative(); }
    if (changes.proofread) proofread = !!changes.proofread.newValue;
    if (changes.autofix) autofix = !!changes.autofix.newValue;
    if (changes.noAutofix) noAutofix = new Set(changes.noAutofix.newValue);
    if (changes.requests) showNews(changes.requests.newValue);
    if (changes.enabled || changes.context || changes.proofread || changes.noAutofix) editors.forEach(schedule);
  });

  // ---- drawing -------------------------------------------------------------------------------
  function rangeOf(issue) {
    if (!issue.node.isConnected || issue.node.data !== issue.text) return null;   // text changed
    const r = document.createRange();
    r.setStart(issue.node, issue.start);
    r.setEnd(issue.node, issue.end);
    return r;
  }

  // Gmail may redraw its text while the menu is open, which replaces the text nodes. Find the same word again:
  // the same occurrence of it, if that many are left.
  function relocate(editor, issue) {
    if (rangeOf(issue)) return issue;
    const same = wordsIn(editor, true).filter((w) => w.word === issue.word);
    const w = same[Math.min(issue.nth ?? 0, same.length - 1)];
    return w ? { ...issue, ...w, text: w.node.data } : null;
  }

  function render() {
    overlay.replaceChildren();
    for (const editor of editors) {
      const box = editor.getBoundingClientRect();
      for (const issue of [...state.get(editor).issues, ...standing(state.get(editor))]) {
        const r = rangeOf(issue);
        if (!r) continue;
        for (const rect of r.getClientRects()) {
          if (rect.bottom < box.top || rect.top > box.bottom) continue;        // scrolled out of view
          const line = document.createElement('div');
          line.className = issue.auto ? 'polisher-underline polisher-autofixed' : issue.known ? 'polisher-underline polisher-known' : 'polisher-underline';
          line.style.left = `${rect.left + scrollX}px`;
          line.style.top = `${rect.bottom + scrollY - 2}px`;
          line.style.width = `${rect.width}px`;
          overlay.appendChild(line);
        }
      }
    }
  }
  addEventListener('scroll', () => { render(); closeMenu(); }, true);
  addEventListener('resize', render);

  // ---- suggestions menu ----------------------------------------------------------------------
  function onClick(editor, e) {
    closeMenu();
    const caret = document.caretRangeFromPoint(e.clientX, e.clientY);
    if (!caret) return;
    const s = state.get(editor);
    const clicked = (i) => i.node === caret.startContainer && caret.startOffset >= i.start && caret.startOffset <= i.end
      && [...(rangeOf(i)?.getClientRects() ?? [])].some((r) =>     // not the empty space beside or below the text
        e.clientX >= r.left - 2 && e.clientX <= r.right + 2 && e.clientY >= r.top - 2 && e.clientY <= r.bottom + 4);
    const issue = s.issues.find(clicked) ?? standing(s).find(clicked);
    if (issue) return showMenu(editor, issue);
    // any other word: just the edit box. Not while selecting text, or while Fonetik is off or not answering
    if (!working || !window.getSelection().isCollapsed) return;
    const word = wordsIn(editor, true).map((w) => ({ ...w, text: w.node.data })).find(clicked);
    if (!word) return;
    const r = s.results[word.key];
    // marked before the last change to the text, and not rescanned yet: the usual menu
    const marked = r?.correct === false && r.fix !== word.word && !ignored.has(word.key);
    showMenu(editor, { ...word, unmarked: !marked, known: r?.known ?? r?.correct === true, suggestions: marked ? r.suggestions ?? [] : [] });
  }

  // The fix to remember: "Teh" -> "The" is also right for "teh", but "jon" -> "John" and "im" -> "I'm" keep their capitals.
  function withoutSentenceCase(original, fix) {
    if (/^I\b/.test(fix)) return fix;
    if (original.length > 1 && original === original.toUpperCase() && fix === fix.toUpperCase()) return fix.toLowerCase();
    const lower = fix[0].toLowerCase() + fix.slice(1);
    return original[0] !== original[0].toLowerCase() && lower === lower.toLowerCase() ? lower : fix;
  }

  function matchCase(original, fix) {
    return original[0] === original[0].toUpperCase() ? fix[0].toUpperCase() + fix.slice(1) : fix;
  }

  function showMenu(editor, issue) {
    const rect = rangeOf(issue).getBoundingClientRect();
    issue.nth = wordsIn(editor, true).filter((w) => w.word === issue.word)
      .findIndex((w) => w.node === issue.node && w.start === issue.start);
    if (issue.nth < 0) issue.nth = 0;
    menu = document.createElement('div');
    menu.className = 'polisher-menu';
    menu.style.left = `${rect.left + scrollX}px`;
    menu.style.top = `${rect.bottom + scrollY + 4}px`;
    const item = (label, cls, action) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.className = cls;
      b.addEventListener('mousedown', (e) => { e.preventDefault(); action(); closeMenu(); });
      menu.appendChild(b);
    };
    if (issue.auto) item(`Change back to "${issue.original}"`, 'polisher-suggestion', async () => {
      const kept = keepAsTyped(editor, issue);
      fixing = true;
      insert(editor, issue, issue.original);
      fixing = false;
      await kept;
      schedule(editor);
    });
    if (issue.twice) {
      item(`Remove the repeated "${issue.word}"`, 'polisher-suggestion', () => removeRepeat(editor, issue));
      item('Ignore', 'polisher-action polisher-separator', () => { ignored.add(twice(issue.key)); scan(editor); });
      item(`Stop marking "${twice(issue.key)}"`, 'polisher-action', async () => { await send({ type: 'noAutofix', word: twice(issue.key) }); scan(editor); });
    }
    const shown = issue.auto || issue.twice ? [] : issue.suggestions.slice(0, 5);
    if (!shown.length && !issue.unmarked && !issue.auto && !issue.twice) item('No suggestions', 'polisher-none', () => {});
    shown.forEach((s, rank) => item(matchCase(issue.word, s.w), 'polisher-suggestion', () => replace(editor, issue, s.w, rank + 1)));
    if (!issue.unmarked && !issue.auto && !issue.twice) {
      item('Ignore', 'polisher-action polisher-separator', () => { ignored.add(issue.key); scan(editor); });
      item(issue.known ? 'Stop marking this word' : 'Add to dictionary', 'polisher-action', async () => { await send({ type: 'addWord', word: issue.key }); scan(editor); });
    }
    if (!issue.twice) menu.appendChild(editBox(editor, issue));
    // keep Gmail from reacting to the menu (it can take the focus back while the user types a fix)
    for (const type of ['focusin', 'focusout', 'mousedown', 'mouseup', 'click'])
      menu.addEventListener(type, (e) => e.stopPropagation());
    document.documentElement.appendChild(menu);
  }

  // Free edit: the user types the correct spelling.
  function editBox(editor, issue) {
    const form = document.createElement('form');
    form.className = 'polisher-edit';
    const input = document.createElement('input');
    Object.assign(input, { type: 'text', value: issue.word, spellcheck: false, autocomplete: 'off',
                           placeholder: 'Type the correct spelling' });
    input.setAttribute('aria-label', 'Correct spelling');
    const ok = document.createElement('button');
    Object.assign(ok, { type: 'submit', textContent: 'Fix', title: 'Replace with what you typed' });
    form.append(input, ok);
    const submit = async () => {
      const typed = input.value.trim().replace(/\s+/g, ' ');
      closeMenu();
      if (!typed || typed === issue.word) { editor.focus(); return; }
      const replaced = insert(editor, issue, typed);
      if (replaced) remember(issue.word, typed);
      ignored.delete(issue.key);
      schedule(editor);
      // the fix is worth learning even if the word could not be replaced
      const reply = await send({ type: 'customFix', misspelled: issue.key, fixed: typed.toLowerCase(),
                                 typed: withoutSentenceCase(issue.word, typed), known: issue.known });
      if (!reply.ok) notify('Fonetik could not save this fix. Reload the Gmail tab and try again.');
      else if (!replaced) notify('Fonetik saved this fix but could not change the text. Please edit the word yourself.');
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    // keep Gmail's keyboard shortcuts out of the box; Escape closes the menu
    for (const type of ['keydown', 'keypress', 'keyup']) input.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === 'keydown' && e.key === 'Escape') { closeMenu(); editor.focus(); }
      // not left to the form: Gmail's own key handling can cancel the browser's submit
      if (type === 'keydown' && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
    });
    return form;
  }

  function notify(text) {
    document.querySelector('.polisher-notice:not(.polisher-news)')?.remove();
    const note = document.createElement('div');
    note.className = 'polisher-notice';
    note.setAttribute('role', 'status');
    note.textContent = text;
    document.documentElement.appendChild(note);
    setTimeout(() => note.remove(), 8000);
  }

  function closeMenu() { menu?.remove(); menu = null; }
  addEventListener('mousedown', (e) => { if (menu && !menu.contains(e.target)) closeMenu(); }, true);

  function insert(editor, issue, text) {
    editor.focus();                   // first: Gmail may redraw the text on focus
    const found = relocate(editor, issue);
    if (!found) return false;
    const r = rangeOf(found);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    // a suggestion, or a fix typed in lower case, takes the original's capital letter
    return document.execCommand('insertText', false, text === text.toLowerCase() ? matchCase(issue.word, text) : text);
  }

  function replace(editor, issue, fix, rank) {
    if (insert(editor, issue, fix)) {
      remember(issue.word, fix);
      send({ type: 'learn', misspelled: issue.key, fixed: fix, rank, known: issue.known });   // the user's choice is a training label
    }
    schedule(editor);
  }
})();
