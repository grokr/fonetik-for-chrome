// Analyzes fixes the user typed in, one at a time, each in a fresh worker (see tuner-worker.js).
// The per-user files each analysis starts from are the ones the previous analysis produced.
let queue = Promise.resolve();

export function analyzeFix(misspelling, fixed, getUserFiles) {
  const run = queue.then(() => new Promise((resolve) => {
    const worker = new Worker(new URL('./tuner-worker.js', import.meta.url), { type: 'module' });
    const done = (result) => { worker.terminate(); resolve(result); };
    worker.onmessage = ({ data }) => done(data);
    worker.onerror = (e) => done({ error: e.message || 'tuner worker failed' });
    worker.postMessage({ misspelling, fixed, userFiles: getUserFiles() });
  }));
  queue = run.then(() => {}, () => {});
  return run;
}
