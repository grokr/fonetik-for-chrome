# Third-party data and code

The MIT license in [LICENSE](LICENSE) covers the code of Fonetik for Chrome and of the [Fonetik](https://github.com/grokr/Fonetik) engine. Some
files also contain or derive from the work of others:

| File | What | Terms |
|---|---|---|
| `engine/spellr.js`, `engine/spellr.wasm` | runtime and library code added by [Emscripten](https://emscripten.org) | MIT / University of Illinois; its C library musl is MIT, its C++ library is Apache 2.0 with LLVM exceptions |
| `engine/spellr.data`: dictionary | Webster's Second International (1934) as shipped with macOS, with words added by hand | |
| `engine/spellr.data`: word frequencies; `src/offscreen/fallback-words.txt` | derived from the word counts of [norvig.com/ngrams](https://norvig.com/ngrams/) (from the Google Web Trillion Word Corpus) | the page states no license for the data |
| `engine/spellr.data`: counts of word pairs and triples | from norvig.com/ngrams and from sentences by the contributors of [Tatoeba](https://tatoeba.org) | Norvig: none stated; Tatoeba: [CC BY 2.0 FR](https://creativecommons.org/licenses/by/2.0/fr/); changed: only counts are kept |
| `engine/spellr.data`: costs of letter slips, weights | statistics of the [GitHub Typo Corpus](https://github.com/mhagiwara/github-typo-corpus) (Hagiwara and Mita) and of the misspelling lists of Birkbeck and Holbrook (collected by Roger Mitton), GNU Aspell and Wikipedia | no license confirmed for the lists; no texts or word pairs are included |
