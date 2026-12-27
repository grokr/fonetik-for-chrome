import { formUrl } from './request-form.js';
import { ENGLISH } from '../offscreen/proofreader.js';

const $ = (id) => document.getElementById(id);
const row = (cells) => {
  const tr = document.createElement('tr');
  for (const t of cells) tr.appendChild(Object.assign(document.createElement('td'), { textContent: t }));
  return tr;
};

function describe(r) {
  if (r.error) return `analysis failed: ${r.error}`;
  const changes = (r.changes ?? []).map((c) => `${c.key.split('.').pop()} ${c.from.length > 12 ? '' : c.from + ' → '}${c.to}`).join('; ');
  switch (r.verdict) {
    case 'already_first': return 'already the first suggestion';
    case 'tuned': return `tuned, now first: ${changes}`;
    case 'tuned_partly': return `tuned (now #${r.new_rank}): ${changes}; also added to NewAlgoDataFeed.txt`;
    case 'feed': return `added to NewAlgoDataFeed.txt (${(r.reason ?? '').replaceAll('_', ' ')})`;
    default: return r.verdict ?? '';
  }
}

function download(name, text) {
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// One entry per request: a header line, the request indented, and the user's last fixes before it.
function requestsText(requests) {
  return ['# Fonetik user requests: suggestions from a user, to review for the next version.',
    '# After building one, add its id to src/requests-done.json, so that Fonetik tells the user.',
    ...requests.map((r) => [`\n[${r.id}] ${new Date(r.at).toISOString().slice(0, 10)} Fonetik ${r.version} ${r.doneIn ? `done in ${r.doneIn}` : 'open'}`,
      ...r.text.split('\n').map((l) => `  ${l}`),
      ...(r.fixes?.length ? [`  last fixes: ${r.fixes.map(([a, b]) => `${a} -> ${b}`).join(', ')}`] : [])].join('\n'))].join('\n') + '\n';
}

async function show() {
  const { enabled = true, context = true, proofread = false, autofix = false, hideNative = false, learned = [], personal = [], picks = {}, fixReports = [], userFiles = {}, requests = [], updateReady = null } =
    await chrome.storage.local.get(['enabled', 'context', 'proofread', 'autofix', 'hideNative', 'learned', 'personal', 'picks', 'fixReports', 'userFiles', 'requests', 'updateReady']);
  $('update').hidden = !updateReady || updateReady === chrome.runtime.getManifest().version;
  $('newVersion').textContent = updateReady ?? '';
  $('enabled').checked = enabled;
  $('context').checked = context;
  if (!starting) $('proofread').checked = proofread;
  $('proofread').disabled = starting || !proofread && (!context || !self.Proofreader);
  $('autofix').checked = autofix;
  $('hideNative').checked = hideNative;
  $('picks').textContent = Object.entries(picks).map(([r, n]) => `#${r}: ${n}`).join(', ') || 'none yet';
  $('personal').textContent = personal.join(', ') || 'empty';
  $('learned').tBodies[0].replaceChildren(...learned.slice(-50).reverse().map((pair) => row(pair)));
  $('fixes').tBodies[0].replaceChildren(...fixReports.slice(-50).reverse().map((r) =>
    row([r.misspelling, r.fix, r.pipeline_rank ? `#${r.pipeline_rank}` : '–', describe(r)])));
  $('requests').tBodies[0].replaceChildren(...requests.toReversed().map((r) => {
    const tr = row([new Date(r.at).toLocaleDateString(), r.text, r.doneIn ? `done in ${r.doneIn}` : r.sentAt ? 'form opened' : 'open', '']);
    if (!r.doneIn) {
      const sendIt = Object.assign(document.createElement('button'), { textContent: r.sentAt ? 'Send again' : 'Send to developer' });
      sendIt.addEventListener('click', () => {
        window.open(formUrl(r), '_blank', 'noopener');
        chrome.runtime.sendMessage({ type: 'requestOpened', id: r.id });
      });
      tr.lastChild.append(sendIt, ' ');
    }
    const remove = Object.assign(document.createElement('button'), { textContent: 'Delete' });
    remove.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'deleteRequest', id: r.id }));
    tr.lastChild.append(remove);
    return tr;
  }));
  $('requestFile').disabled = !requests.length;
  const feed = userFiles['NewAlgoDataFeed.txt'] ?? '';
  const entries = feed.split('\n').filter((l) => l && !l.startsWith('#')).length;
  $('feed').disabled = !entries;
  $('params').disabled = !userFiles['parameters.ini'];
  $('files').textContent = `${entries} fix${entries === 1 ? '' : 'es'} in the feed`;
}

// ---- Chrome's Proofreader: a trial, so it has to be turned on in Chrome and may need a download first ----
let starting = false;
const say = (text) => { $('proofreadState').textContent = text; };

// a real question to it, from the hidden page that will use it in Gmail
async function tryProofreader() {
  say('Checking that it works…');
  const { ok, error } = await chrome.runtime.sendMessage({ type: 'proofreadTrial' }).catch((e) => ({ error: e.message })) ?? {};
  say(ok ? 'It works.' : `It does not work now: ${error ?? 'no answer'}. Fonetik goes on without it.`);
  return !!ok;
}

async function startProofreader() {
  starting = true;
  show();
  try {
    const state = await Proofreader.availability(ENGLISH);
    if (state === 'unavailable') { say('Chrome says it cannot be used on this computer.'); return; }
    if (state !== 'available') {         // Chrome downloads it only right after a click
      say('Chrome is downloading it. Keep this page open…');
      $('proofreadBar').hidden = false;
      const s = await Proofreader.create({ ...ENGLISH, monitor: (m) => m.addEventListener('downloadprogress', (e) => { $('proofreadBar').value = e.loaded; }) });
      s.destroy?.();
    }
    if (await tryProofreader()) await chrome.storage.local.set({ proofread: true });
  } catch (e) { say(`It could not be started: ${e.message}`); }
  finally { $('proofreadBar').hidden = true; starting = false; show(); }
}
$('proofread').addEventListener('change', () => {
  if ($('proofread').checked) startProofreader();
  else { say(''); chrome.storage.local.set({ proofread: false }); }
});
if (!self.Proofreader) say('Not turned on in this Chrome. Open chrome://flags/#proofreader-api, choose Enabled, restart Chrome and come back.');
else chrome.storage.local.get('proofread').then((s) => { if (s.proofread) tryProofreader(); });

$('enabled').addEventListener('change', () => chrome.storage.local.set({ enabled: $('enabled').checked }));
$('context').addEventListener('change', () => chrome.storage.local.set({ context: $('context').checked }));
$('autofix').addEventListener('change', () => chrome.storage.local.set({ autofix: $('autofix').checked }));
$('hideNative').addEventListener('change', () => chrome.storage.local.set({ hideNative: $('hideNative').checked }));
$('requestFile').addEventListener('click', async () =>
  download('User_requests.txt', requestsText((await chrome.storage.local.get('requests')).requests ?? [])));
$('feed').addEventListener('click', async () =>
  download('NewAlgoDataFeed.txt', (await chrome.storage.local.get('userFiles')).userFiles?.['NewAlgoDataFeed.txt'] ?? ''));
$('params').addEventListener('click', async () =>
  download('parameters.ini', (await chrome.storage.local.get('userFiles')).userFiles?.['parameters.ini'] ?? ''));
$('forget').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'forget' });
  $('status').textContent = 'Forgotten.';
  show();
});
$('updateNow').addEventListener('click', () => chrome.runtime.reload());
chrome.storage.onChanged.addListener(show);   // analyses finish in the background
show();
