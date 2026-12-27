// Stand-in engine used until the WebAssembly build exists: the 18,000 most frequent English words
// (Norvig's web counts; deeper ranks contain common misspellings such as "recieve") and Damerau-Levenshtein distance up to 2, ranked by distance then frequency.
// Same interface as the Fonetik engine: check(word) -> {word, correct, suggestions:[{w, s}]}.

function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

export async function createFallbackEngine() {
  const text = await (await fetch(chrome.runtime.getURL('src/offscreen/fallback-words.txt'))).text();
  const words = text.split('\n').filter(Boolean);
  const rank = new Map(words.map((w, i) => [w, i]));
  const learned = new Map();
  return {
    kind: 'stand-in (JavaScript, until the WebAssembly engine is built)',
    check(word) {
      if (rank.has(word)) return { word, correct: true };
      const found = [];
      if (learned.has(word)) found.push({ w: learned.get(word), d: -1 });
      for (const w of words) {
        const d = distance(word, w, 2);
        if (d <= 2 && w !== learned.get(word)) found.push({ w, d });
      }
      found.sort((x, y) => x.d - y.d || rank.get(x.w) - rank.get(y.w));
      return { word, correct: false, suggestions: found.slice(0, 8).map(({ w, d }) => ({ w, s: 100 - 30 * Math.max(d, 0) })) };
    },
    learn(miss, fix) { learned.set(miss, fix); return true; },
  };
}
