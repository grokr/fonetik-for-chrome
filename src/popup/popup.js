const box = document.getElementById('enabled');
box.checked = (await chrome.storage.local.get('enabled')).enabled ?? true;
box.addEventListener('change', () => chrome.storage.local.set({ enabled: box.checked }));
document.getElementById('options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
const { updateReady } = await chrome.storage.local.get('updateReady');
if (updateReady && updateReady !== chrome.runtime.getManifest().version) {
  document.getElementById('newVersion').textContent = updateReady;
  document.getElementById('update').hidden = false;
  document.getElementById('updateNow').addEventListener('click', () => chrome.runtime.reload());
}
const status = await chrome.runtime.sendMessage({ type: 'status' });
document.getElementById('engine').textContent = status.engine ?? status.error ?? 'unknown';
document.getElementById('learned').textContent = status.learned ?? 0;
document.getElementById('personal').textContent = status.personal ?? 0;
