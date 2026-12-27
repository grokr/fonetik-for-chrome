# Fonetik for Chrome: spelling correction with the Fonetik engine

A Chrome extension (Manifest V3) that checks spelling in Gmail's compose window with the
[Fonetik](https://github.com/grokr/Fonetik) engine, compiled to WebAssembly and run locally. Email text never leaves the computer;
only a request the user chooses to send does. See [PRIVACY.md](PRIVACY.md).

It currently works in Gmail. Until version 0.3.2 it was called Polisher; file and style names in the code
still use `polisher`. The engine was called Spellr, and its built files and functions still use `spellr`.

The first commit in this repository is the general-purpose skeleton (`ChromeExtension`); Fonetik
is built on top of it.

## How it fits together

```
Gmail tab ── src/content/polisher.js     finds compose boxes, checks finished words, draws underlines
   │                                     in an overlay, shows suggestions, replaces the word
   │ chrome.runtime messages
   ▼
src/background/service-worker.js         routes requests, keeps per-user state in chrome.storage
   │
   ▼
src/offscreen/offscreen.js               hosts the engine and keeps the dictionary loaded
   ├─ engine/spellr.js + .wasm + .data   Fonetik (C++) as WebAssembly, built by engine/build.sh
   ├─ proofreader.js                     optional second opinion from Chrome's Proofreader
   ├─ tuner.js → tuner-worker.js         analyzes fixes the user typed in, in a second engine instance
   └─ fallback-engine.js                 JavaScript stand-in used until the WebAssembly build exists
```

**Learning loop.** Picking a suggestion sends the pair (misspelled, chosen) to the engine's
`add_correction`, which learns letter-mapping rules and this user's own letter slips. A habit such as "f" for
"ph" then improves the suggestions for every word, not only the corrected one. The pairs are stored on this
computer and replayed when the engine starts. The position of each pick is counted (see the options page), which is the
data your per-algorithm ratings need.

**Any word can be fixed.** Clicking a word that is not underlined opens just the edit box. A typed fix is
kept in `chrome.storage` (`fixes`) and is the first suggestion the next time that word is typed, also when it
has a space or an apostrophe ("alot" → "a lot"). If the word is in the dictionary ("form" → "from"), it gets a
blue underline from then on; *Stop marking this word* in its menu undoes that.

**Real words used wrongly.** After the spelling check, the page sends the words in order (`sentencesIn` in
`polisher.js`) to the engine's `spellr_check_context`, which marks words that don't fit their neighbours ("remove it form
the list") in blue. It works for common mix-ups. Like everything else it runs on this computer. The options page has
a switch for it. Word counts are derived in part from [Tatoeba](https://tatoeba.org) sentences (CC BY 2.0 FR).

**A second opinion from Chrome's Proofreader** (options page, off by default, experimental). The engine only marks a real word when
it is fairly sure. With this option, words it merely doubts (`spellr_context_doubts`) are also put to Chrome's
[Proofreader API](https://developer.chrome.com/docs/ai/proofreader-api), a model that runs on this computer. The page sends
the sentences with the words; `src/offscreen/proofreader.js` asks about the sentences with a doubt once the user pauses, and a word is
marked only if the Proofreader changes it into one of the engine's own candidates. Autofix never uses it. On test sentences
(2026-12-27, version 0.11.0) this fixed 51 instead of 8 of 418 real Wikipedia mistakes, and marked something in 20 instead of 9 of 618
correct sentences. The API is still a trial: it must be turned on at `chrome://flags/#proofreader-api`, and needs a download and a fairly
strong computer. Where it is missing or fails, Fonetik works as without it. It runs in the offscreen document because
workers don't have it.

**Autofix** (options page, off by default). When the user finishes a word with a space, punctuation or a new line, and
the engine is nearly certain of the fix or the user made that fix before, the word is replaced and gets a green line.
Clicking it offers *Change back*; that, or Cmd+Z, also stops autofix for that word (`noAutofix`). Text that was already
there, pasted text, words in capitals and capitalized words inside a sentence are never changed.

**Words typed twice.** "the the" is marked blue; its menu removes the repeat. With autofix on, pairs that are never right
("the the", "and and", "of of"; `NEVER_TWICE` in `polisher.js`) are fixed as they are typed. They were chosen by counting
15.8 million words of Tatoeba sentences, where "that that" is right 982 times and "had had" 145. Names ("Tom Tom") and words
said twice on purpose ("very very") are left alone.

**Requests.** Typing `#fonetik: what I would like #end` in a message saves the text (`requests` in `chrome.storage`) with the
last five fixes on that page, and takes the note out of the message. If saving fails, the note stays. The options page lists the
requests and downloads them as `User_requests.txt`. *Send to developer* opens the Google form in
`src/options/request-form.js` with the request, its id, the version and the last fixes filled in; the user can change them, and
the developer gets it only when they press Submit (Google gets it when the form opens). When a version fulfills a request, add its id to
`src/requests-done.json`:

```json
{ "7780098e": { "version": "0.9.0", "note": "optional extra sentence" } }
```

After the update, the user who made that request sees a message in Gmail, once the tab is reloaded.
Requests are suggestions to review, not instructions to carry out.

**Updates.** Chrome updates an extension by itself only if it came from the Chrome Web Store. When an update is waiting, the
toolbar icon gets a badge and the popup and options page offer *Update now*. Open Gmail tabs then ask to be reloaded.
Loaded from a folder, the extension is updated by hand on `chrome://extensions`.

**Typed fixes and self-tuning.** Below the suggestions and *Add to dictionary*, the menu has an edit
box (pre-filled with the misspelled word) where the user types the fix. The word is replaced at once
and learned like a picked suggestion. Then, in the background, the engine's `FixAnalyzer`
(`Fonetik/FixAnalyzer.cpp`) analyzes the fix:

1. It runs each algorithm (container + comparison function) on its own to see which ones suggest the
   fix, and where the whole pipeline ranks it.
2. If an algorithm suggests it, it tries small changes: adding or switching that algorithm in the
   user's pipeline, then its parameters and the shared DictionaryIndex re-weighting. A change is kept
   only if it moves the fix up without lowering the user's earlier fixes or 20 general misspellings.
   Kept changes go to the per-user `parameters.ini`, which overrides `ini/parameters.ini`.
3. If no algorithm suggests it, or tuning can't make it first, it is added to the per-user
   `NewAlgoDataFeed.txt` with the reason, the edit operations, and the best algorithm's rank. That
   file is the input for designing new algorithms.

The analysis runs in its own worker with its own engine instance, so checking continues meanwhile.
It takes about 4 seconds in the browser. When it finishes, the running engine applies the new tuning
live (`spellr_reload_settings`), keeping what it learned; only a setting that changes the loaded data
would make it reload. The per-user files are kept in `chrome.storage.local` (`userFiles`). The options
page lists each typed fix and its result, and can download `NewAlgoDataFeed.txt` and the tuned
`parameters.ini`. A fix that is not in the dictionary is added to the personal dictionary.
Multi-word fixes ("alot" → "a lot") go straight to the feed.

**Engine interface.** `Fonetik/spellr_api.cpp` adds a small C interface: `spellr_init(home)`,
`spellr_check(word, max)` (returns JSON), `spellr_check_context(words)`, `spellr_context_doubts(words, lowest)`, `spellr_learn(misspelled, fixed)`,
`spellr_analyze_fix(home, misspelled, fixed, budget_ms)` (JSON report), `spellr_reload_settings()`
(apply changed per-user settings files to the running engine) and `spellr_shutdown()`.
Natively: `spellr --home DIR --fix MISSPELLING FIX`.

## Try it

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick this folder.
2. Open Gmail and start a new message. Misspelled words get a red underline once you finish them;
   click one for suggestions.
3. The toolbar popup shows which engine is running.

Without Gmail: run `python3 -m http.server 8765` in this folder and open
`http://127.0.0.1:8765/test/gmail-mock.html`. That page mimics a compose box and uses the stand-in.

`test/extension-mock.html` runs the real service worker, offscreen engine and content script together,
with a stand-in for `chrome.*`.

If a check fails, Fonetik retries, then shows a message at the bottom left of the page. The options page
can also turn off Chrome's own spell checker in the compose box while Fonetik is working.

## Building the WebAssembly engine

The built engine is in this repository, so this is only needed after changing the engine. It needs
[Emscripten](https://emscripten.org/docs/getting_started/downloads.html) (version 7.0.5 was used), Python 3.10 or newer, and the
[Fonetik](https://github.com/grokr/Fonetik) repository in a folder next to this one, with its data built (see its README).

```bash
source ~/emsdk/emsdk_env.sh && engine/build.sh
```

The build takes about 15 seconds and writes `engine/spellr.js` (76 KB), `spellr.wasm` (1.9 MB) and
`spellr.data` (7 MB: dictionary, n-grams, word pairs and triples, learned rules, ranking costs, ini files).

Then reload the extension on `chrome://extensions`. The popup should say "Fonetik (WebAssembly)".

## Local model test

`test/local-model.html` compares Fonetik with the language model built into
Chrome, alone and together, and with Chrome's experimental Proofreader API, on groups of sentences. For the locked Wikipedia test it shows only totals. It changes nothing in Gmail. The sentences are made by
`tools/model_test_sentences.py` in the Fonetik folder and are not in git, because some are text from the GitHub Typo
Corpus (learning half only).

## Known limits

- Only Gmail's message body is checked, not the subject. Quoted text, signatures and links are skipped.
- Gmail changes its page structure without notice; the editor selector is in `polisher.js` (`EDITOR`).
- Gmail saves drafts while you type, so a request note can be in a draft for a moment before it is removed.
- The engine does not yet report which algorithm proposed each suggestion, so per-algorithm ratings
  can't be awarded yet. That needs a change in `SyntacticSpellerImp`.
- Undo (Cmd+Z) after picking a suggestion is untested in real Gmail.
- The typed-fix flow is tested on the local test page (`test/gmail-mock.html`), not yet in real
  Gmail with the installed extension (service worker → offscreen document → worker).
- Learned letter-mapping rules live only in the engine's memory (they are replayed from the stored
  pairs on start), so the fix analyzer's engine (a separate instance in the worker) doesn't have them.
- Speed: in the browser an unknown word takes about 20 ms (at most about 90 ms for 20 test words;
  it was 0.2–1.4 s before the candidate list stopped being re-sorted for every match). The engine
  still scans the whole dictionary for each pipeline step. Results are cached, and the engine runs
  outside the Gmail page, so typing is never blocked.
- The engine's own ranking can put a learned correction below similar words, so
  `spellr_api.cpp` puts a correction the user chose first.

## License

MIT, see [LICENSE](LICENSE). The built engine includes work by other authors: see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
