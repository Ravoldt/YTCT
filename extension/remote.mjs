// Panel-side client for OpenAI-compatible providers. Credentials are handled in extension background contexts.
import { profileDestination } from './llm-config.mjs';
export function isContextError(message) {
  return /maximum context|context.{0,45}(limit|exceed|overflow|too long)|prompt.{0,45}(too long|exceed)|(?:user\s+)?input.{0,30}(too long|exceed|limit|length)|tokens?\s+exceeds?\s+(?:the\s+)?max/i.test(String(message || ''));
}

export function parseReportedTokenLimit(message) {
  const text = String(message || '');
  const toInt = (raw) => {
    const n = Math.floor(Number(String(raw || '').replace(/,/g, '')));
    return Number.isFinite(n) && n >= 1024 ? n : 0;
  };
  let m = /(\d[\d,]*)\s*tokens?\s+exceeds?\s+(?:the\s+)?max(?:imum)?\s*(?:of\s+)?(\d[\d,]*)\s*tokens?/i.exec(text);
  if (m) {
    const actual = toInt(m[1]);
    const limit = toInt(m[2]);
    if (limit) return { limit, actual };
  }
  m = /maximum context length is\s+(\d[\d,]*)\s*tokens?(?:[\s\S]{0,120}?resulted in\s+(\d[\d,]*)\s*tokens?)?/i.exec(text);
  if (m) {
    const limit = toInt(m[1]);
    const actual = toInt(m[2]);
    if (limit) return { limit, actual };
  }
  m = /(?:prompt|input)[^.\n]{0,40}?(\d[\d,]*)\s*tokens?[^.\n]{0,60}?(?:max(?:imum)?|limit(?:\s+of)?|model with)\s*(\d[\d,]*)\s*tokens?/i.exec(text);
  if (m) {
    const actual = toInt(m[1]);
    const limit = toInt(m[2]);
    if (limit) return { limit, actual };
  }
  m = /(?:exceeds?\s+(?:the\s+)?(?:max(?:imum)?|limit)(?:\s+of)?|max(?:imum)?\s+(?:input|context|prompt)?\s*(?:length|limit)?\s*(?:is|of)?)\s*(\d[\d,]*)\s*tokens?/i.exec(text);
  if (m) {
    const limit = toInt(m[1]);
    if (limit) return { limit, actual: 0 };
  }
  return null;
}

export function messageTokens(messages) {
  return (messages || []).reduce((total, message) => total + YTCT.estimatedTokens(String(message?.content || '')), 0);
}

function streamRemote(payload, signal, onUpdate) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    let settled = false;
    let content = '';
    let thinkingText = '';
    let thinking = false;
    let usage = null;
    let finish = '';
    let port;
    const timer = setTimeout(() => settleError(new Error('The model took too long to respond.')), 15 * 60000);
    function clean() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      try { port.disconnect(); } catch {}
    }
    function settleError(error) {
      if (settled) return;
      settled = true;
      clean();
      reject(error);
    }
    function settle(value) {
      if (settled) return;
      settled = true;
      clean();
      resolve(value);
    }
    function abort() {
      settleError(signal.reason || new Error('Question stopped.'));
    }
    try {
      port = chrome.runtime.connect({ name: 'ytct-llm-chat' });
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    port.onMessage.addListener((message) => {
      if (settled) return;
      if (message?.type === 'update') {
        content = typeof message.content === 'string' ? message.content : content;
        thinkingText = typeof message.thinkingText === 'string' ? message.thinkingText : thinkingText;
        thinking = !!message.thinking;
        usage = message.usage || usage;
        try { onUpdate({ content, thinking, thinkingText, usage }); } catch (error) { settleError(error); }
      } else if (message?.type === 'done') {
        content = typeof message.content === 'string' ? message.content : content;
        thinkingText = typeof message.thinkingText === 'string' ? message.thinkingText : thinkingText;
        thinking = !!message.thinking;
        usage = message.usage || usage;
        finish = message.finish || '';
        settle({
          content,
          thinking,
          thinkingText,
          usage,
          rawUsage: message.rawUsage || null,
          rawTimings: message.rawTimings || null,
          clientTimings: message.clientTimings || null,
          model: message.model || '',
          serviceTier: message.serviceTier || '',
          toolsInfo: message.toolsInfo || null,
          fallbackNote: typeof message.fallbackNote === 'string' ? message.fallbackNote : '',
          finish,
        });
      } else if (message?.type === 'error') {
        settleError(new Error(message.error || 'The model request failed.'));
      }
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (!settled) settleError(new Error('The model connection closed before an answer arrived.'));
    });
    try {
      port.postMessage({ type: 'start', ...payload });
    } catch (error) {
      settleError(error);
    }
  });
}

export async function askRemote(session, history, question, settings, profile, onChange, signal, transport = streamRemote) {
  let effectiveContext = Math.max(1024, Math.floor(Number(session.contextWindow) || 32768));
  let budgetScale = 1;
  let contextRetries = 0;
  let thinking = profile.thinking || 'default';
  let retriedThinking = false;
  for (;;) {
    const activeSession = effectiveContext === session.contextWindow
      ? session
      : { ...session, contextWindow: effectiveContext };
    const context = YTCT.buildAiContext(activeSession, history, question, settings, budgetScale);
    // Ollama accepts inline images; OpenAI-compatible chat requests get text only.
    const messages = context.messages.map((message) => ({ role: message.role, content: message.content }));
    let visible = false;
    let result;
    try {
      result = await transport({
        profileId: profile.id,
        destination: profileDestination(profile),
        messages,
        thinking,
        maxOutputTokens: Number(session.maxOutputTokens) || Number(profile.maxOutputTokens) || 0,
        contextWindow: effectiveContext,
      }, signal, (update) => {
        if (String(update.content || '').trim()) visible = true;
        onChange({ content: update.content, thinking: update.thinking, thinkingText: update.thinkingText || '', usage: update.usage, links: context.links });
      });
    } catch (error) {
      signal.throwIfAborted();
      if (visible || contextRetries >= 2 || !isContextError(error.message)) throw error;
      contextRetries++;
      const reported = parseReportedTokenLimit(error.message);
      const sentEstimated = messageTokens(messages);
      if (reported?.limit >= 1024) {
        effectiveContext = Math.min(effectiveContext, reported.limit);
        if (reported.actual > reported.limit && sentEstimated > 0) {
          const estPerActual = sentEstimated / reported.actual;
          budgetScale = Math.max(0.25, Math.min(0.95, Number((estPerActual * 0.95).toFixed(3))));
        } else {
          budgetScale = contextRetries === 1 ? 0.9 : 0.65;
        }
        onChange({ status: 'Retrying to fit ' + reported.limit.toLocaleString() + '-token limit…' });
      } else if (sentEstimated > 0 && sentEstimated < effectiveContext * 0.6) {
        effectiveContext = Math.max(2048, Math.floor(sentEstimated * 0.85));
        budgetScale = 0.85;
        onChange({ status: 'Retrying with less source text…' });
      } else {
        budgetScale = Number((budgetScale * 0.65).toFixed(3));
        onChange({ status: 'Retrying with less source text…' });
      }
      continue;
    }
    if (result.content.trim()) {
      return {
        content: result.content,
        thinking: result.thinking,
        thinkingText: result.thinkingText || '',
        usage: result.usage,
        rawUsage: result.rawUsage,
        rawTimings: result.rawTimings,
        clientTimings: result.clientTimings,
        model: result.model,
        serviceTier: result.serviceTier,
        toolsInfo: result.toolsInfo,
        fallbackNote: result.fallbackNote || '',
        finish: result.finish,
        metrics: {
          done_reason: result.finish,
          prompt_eval_count: result.usage?.prompt_tokens,
          eval_count: result.usage?.completion_tokens,
        },
        context,
      };
    }
    if (!retriedThinking && (result.thinking || thinking !== 'off')) {
      retriedThinking = true;
      thinking = 'off';
      onChange({ status: 'Thinking used the response budget. Retrying with thinking off…' });
      continue;
    }
    throw new Error('The model returned no answer text. Check the model name and try again.');
  }
}
