let connection;
let ollamaFrame;
const active = new Map();
const exportStreams = new Map();

function flushExportStreamStrings(stream) {
  if (!stream?.pendingStrings?.length) return;
  stream.blobs.push(new Blob(stream.pendingStrings, { type: stream.mimeType }));
  stream.pendingStrings = [];
  stream.pendingBytes = 0;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function connect() {
  if (connection) return;
  const port = chrome.runtime.connect({ name: 'ytct-offscreen' });
  connection = port;
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (connection === port) connection = null;
    for (const stop of active.values()) stop();
    exportStreams.clear();
  });
  port.onMessage.addListener(({ id, type, payload }) => {
    if (type === 'cancel') return active.get(id)?.();
    const send = (message) => {
      if (connection === port) port.postMessage({ id, ...message });
    };
    try {
      if (type === 'download') {
        download(payload);
        send({ type: 'done' });
      }
      if (type === 'export-stream-start') {
        const streamId = String(payload?.streamId || '');
        if (!streamId) throw new Error('Missing export stream ID.');
        exportStreams.set(streamId, {
          filename: String(payload.filename || 'youtube-comments.md'),
          mimeType: String(payload.mimeType || 'text/markdown;charset=utf-8'),
          pendingStrings: [],
          pendingBytes: 0,
          blobs: [],
        });
        send({ type: 'done' });
      }
      if (type === 'export-stream-chunk') {
        const stream = exportStreams.get(String(payload?.streamId || ''));
        if (!stream) throw new Error('Export stream is not active.');
        const chunkText = typeof payload?.text === 'string' ? payload.text : '';
        if (chunkText) {
          stream.pendingStrings.push(chunkText);
          stream.pendingBytes += chunkText.length;
          // Periodically coalesce string fragments into Blob slices so Chromium can back large exports on disk.
          if (stream.pendingBytes >= 2 * 1024 * 1024) flushExportStreamStrings(stream);
        }
        send({ type: 'done' });
      }
      if (type === 'export-stream-finish') {
        const streamId = String(payload?.streamId || '');
        const stream = exportStreams.get(streamId);
        if (!stream) throw new Error('Export stream is not active.');
        exportStreams.delete(streamId);
        flushExportStreamStrings(stream);
        const blob = new Blob([payload.header || '', ...stream.blobs], { type: stream.mimeType });
        stream.blobs = [];
        triggerBlobDownload(blob, stream.filename);
        send({ type: 'done' });
      }
      if (type === 'export-stream-abort') {
        exportStreams.delete(String(payload?.streamId || ''));
        send({ type: 'done' });
      }
      if (type === 'provider-chat') {
        const worker = new Worker('provider-network.mjs', { type: 'module' });
        const heartbeat = setInterval(() => send({ type: 'working' }), 10000);
        function stop() {
          clearInterval(heartbeat);
          worker.terminate();
          active.delete(id);
        }
        active.set(id, stop);
        worker.onmessage = ({ data }) => {
          if (data.type === 'done' || data.type === 'error') stop();
          send(data);
        };
        worker.onerror = () => {
          stop();
          send({ type: 'error', error: 'The provider worker stopped. Try again.' });
        };
        worker.postMessage(payload);
      }
    } catch (error) {
      active.get(id)?.();
      send({ type: 'error', error: error.message });
    }
  });
}

function download({ entry, format }) {
  if (format === 'json' && !entry.snapshot) throw new Error('Collect the comments to download them as JSON.');
  const content = format === 'json' ? YTCT.buildJson(entry.snapshot) : entry.markdown || YTCT.buildMarkdown(entry.snapshot);
  const url = URL.createObjectURL(new Blob([content], { type: format === 'json' ? 'application/json' : 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = (entry.stem || 'youtube-comments') + (format === 'json' ? '.json' : '.md');
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.tab ||
    (sender.url && sender.url !== chrome.runtime.getURL('background.mjs'))) return;
  if (message?.type === 'ytct-offscreen-wake') {
    connect();
    reply(true);
  }
  if (message?.type === 'ytct-loopback-close') {
    ollamaFrame?.remove();
    ollamaFrame = null;
    reply(true);
    return;
  }
  if (message?.type !== 'ytct-loopback-wake') return;
  if (message.reset && ollamaFrame) {
    ollamaFrame.remove();
    ollamaFrame = null;
  }
  if (!ollamaFrame) {
    ollamaFrame = document.createElement('iframe');
    ollamaFrame.title = 'Local Ollama';
    ollamaFrame.src = 'http://127.0.0.1:11434/';
    document.body.append(ollamaFrame);
  } else {
    ollamaFrame.contentWindow.postMessage({ type: 'ytct-loopback-connect' }, 'http://127.0.0.1:11434');
  }
  reply(true);
});
connect();
