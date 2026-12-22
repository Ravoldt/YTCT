import { normalizeLlmConfig, originPattern, profileDestination } from './llm-config.mjs';

const el = id => document.getElementById(id);
const { llmConfig, mobileAccess } = await chrome.storage.local.get(['llmConfig', 'mobileAccess']);
const config = normalizeLlmConfig(llmConfig);
const rows = [];
const connected = !!mobileAccess?.enabled;
el('pair').hidden = connected;
el('code').required = !connected;
el('disconnect').hidden = !connected;
el('save').textContent = connected ? 'Save profiles' : 'Connect';
if (connected) {
  const show = async () => { el('status').textContent = (await chrome.storage.session.get('mobileStatus')).mobileStatus || 'Connecting…'; };
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session' && changes.mobileStatus) show(); });
  await show();
}
for (const p of config.profiles) {
  if (!p.model || !originPattern(p)) continue;
  const destination = profileDestination(p);
  const tools = !!p.allowWebSearch;
  const prior = mobileAccess?.profiles?.find(row => row.destination === destination && row.tools === tools);
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !!prior;
  const text = document.createElement('span');
  text.textContent = p.label || p.model;
  const detail = document.createElement('small');
  detail.textContent = p.model + ' · ' + p.endpoint + (tools ? ' · Web search and tools allowed' : '');
  text.append(detail);
  label.append(input, text);
  el('profiles').append(label);
  rows.push({ input, grant: prior || { destination, tools, id: crypto.randomUUID() }, origin: originPattern(p) });
}
if (!rows.length) {
  el('profiles').textContent = 'Save an LLM profile in the YTCT side panel first, then reload this page.';
  el('save').disabled = true;
}

async function pair(code) {
  const socket = new WebSocket('ws://127.0.0.1:47821/worker');
  const result = Promise.withResolvers();
  const fail = () => result.reject(new Error('Cannot reach the PC helper. Start it and try again.'));
  const timer = setTimeout(fail, 7000);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'pair', code }));
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.token) result.resolve(message.token);
    else result.reject(new Error(message.message || 'Pairing failed.'));
  };
  socket.onclose = fail;
  try { return await result.promise; }
  finally { clearTimeout(timer); socket.close(); }
}
el('access').addEventListener('submit', async event => {
  event.preventDefault();
  const selected = rows.filter(row => row.input.checked);
  el('save').disabled = true;
  el('error').textContent = '';
  try {
    if (!selected.length) throw new Error('Choose at least one profile.');
    const origins = [...new Set(selected.map(row => row.origin))];
    if (!await chrome.permissions.request({ origins })) throw new Error('Allow network access to the selected models.');
    const token = connected ? mobileAccess.token : await pair(el('code').value.trim());
    await chrome.storage.local.set({ mobileAccess: { enabled: true, token, profiles: selected.map(row => row.grant) } });
    location.reload();
  } catch (error) { el('error').textContent = error.message; }
  finally { el('save').disabled = false; }
});
el('disconnect').addEventListener('click', async () => {
  await chrome.storage.local.set({ mobileAccess: { enabled: false } });
  location.reload();
});
