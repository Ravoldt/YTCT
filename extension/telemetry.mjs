// Dynamic response-driven telemetry collector for Ask (both cloud and local LLMs).
// Captures canonical metrics AND dynamically discovers any extra scalar fields returned
// by providers so unexpected telemetry (e.g. cloud tok/s, queue time, audio tokens) is never lost.

import {
  estimatePromptCost, extractCacheReadTokens, extractCacheWriteTokens, formatMoney,
} from './pricing.mjs';
import { formatContextLabel, isCloudManagedProvider, providerSpecFor } from './llm-config.mjs';

export const DEFAULT_TELEMETRY_PINS = Object.freeze(['context', 'cost', 'web_search']);

const CANONICAL_LABELS = Object.freeze({
  model: { label: 'Model', shortLabel: 'Model' },
  context: { label: 'Context window', shortLabel: 'Context' },
  vram: { label: 'GPU VRAM', shortLabel: 'VRAM' },
  input_tokens: { label: 'Input tokens', shortLabel: 'Input' },
  cache_read: { label: 'Prompt cache hit', shortLabel: 'Cache hit' },
  cache_write: { label: 'Prompt cache write', shortLabel: 'Cache write' },
  output_tokens: { label: 'Output tokens', shortLabel: 'Output' },
  reasoning_tokens: { label: 'Reasoning tokens', shortLabel: 'Reasoning' },
  total_tokens: { label: 'Total tokens', shortLabel: 'Total tok' },
  cost: { label: 'Est. prompt cost', shortLabel: 'Cost' },
  video_cost: { label: 'Est. video cost', shortLabel: 'Video' },
  speed: { label: 'Generation speed', shortLabel: 'Speed' },
  prompt_time: { label: 'Prompt eval time', shortLabel: 'Prompt' },
  load_time: { label: 'Model load time', shortLabel: 'Load' },
  queue_time: { label: 'Queue time', shortLabel: 'Queue' },
  total_time: { label: 'Total time', shortLabel: 'Total' },
  web_search: { label: 'Web search', shortLabel: 'Search' },
  tools_called: { label: 'Tools called', shortLabel: 'Tools' },
  web_sources: { label: 'Web searches & links', shortLabel: 'Sources' },
  service_tier: { label: 'Service tier', shortLabel: 'Tier' },
  finish_reason: { label: 'Finish reason', shortLabel: 'Finish' },
});

function fmtCompactTokens(n) {
  const v = Math.floor(Number(n) || 0);
  if (v >= 1000000) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 10000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return v.toLocaleString();
}

function fmtSeconds(sec) {
  const v = Number(sec);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 0.01) return Math.round(v * 1000) + ' ms';
  if (v < 10) return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '') + ' s';
  return v.toFixed(1).replace(/\.0$/, '') + ' s';
}

function safeWebUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./i, ''); } catch { return ''; }
}

function humanizeKey(key) {
  const clean = String(key || '')
    .replace(/^(prompt_tokens_details|completion_tokens_details|input_tokens_details|output_tokens_details)\./i, '')
    .replace(/[._-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  if (!clean) return 'Metric';
  return clean[0].toUpperCase() + clean.slice(1);
}

function formatDynamicValue(key, value) {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string') return value.trim().slice(0, 60);
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  const k = key.toLowerCase();
  if (k.endsWith('_duration') && n >= 1e5) return fmtSeconds(n / 1e9);
  if (k.endsWith('_ms') || k.endsWith('ms')) return fmtSeconds(n / 1000);
  if (k.endsWith('_time') || k.endsWith('_seconds') || k.endsWith('_sec')) return fmtSeconds(n);
  if (k.includes('per_second') || k.includes('tok_s') || k.includes('tokens_per_s')) return n.toFixed(1) + ' tok/s';
  if (k.includes('cost') || k.includes('price') || k.includes('usd')) return formatMoney(n);
  if (Number.isInteger(n)) return n.toLocaleString();
  return Number(n.toFixed(3)).toString();
}

// Keys already represented by canonical structured items (or non-telemetry structural fields).
const HANDLED_KEYS = new Set([
  'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens', 'response_tokens', 'total_tokens',
  'prompt_eval_count', 'eval_count', 'prompt_eval_duration', 'eval_duration', 'total_duration',
  'load_duration', 'done', 'done_reason', 'model', 'created_at', 'message', 'choices', 'id',
  'object', 'created', 'context', 'finish_reason', 'service_tier', 'system_fingerprint',
  'cost', 'total_cost', 'num_sources_used',
  'cache_read_input_tokens', 'cache_creation_input_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens',
  'prompt_tokens_details.cached_tokens', 'prompt_tokens_details.cache_write_tokens',
  'completion_tokens_details.reasoning_tokens', 'output_tokens_details.reasoning_tokens',
  'reasoning_tokens',
  'server_tool_use.tool_search', 'server_tool_use.tool_fetch', 'server_tool_use.tool_image_search',
  'prompt_time', 'completion_time', 'total_time', 'queue_time',
  'predicted_per_second', 'tokens_per_second', 'prompt_ms', 'predicted_ms',
  'predicted_n', 'prompt_n', 'cache_n',
]);

function manualContextHint(profile, activeCtx = 0) {
  if (!profile || isCloudManagedProvider(profile.provider)) return '';
  const modelMax = Math.floor(Number(profile.maxContext) || 0);
  if (modelMax > 0 && activeCtx > 0 && activeCtx < modelMax) {
    return `Context limit is set manually in Settings → LLM (model max: ${formatContextLabel(modelMax)}).`;
  }
  return 'Context limit is set manually in Settings → LLM and may be lower than this model’s full limit.';
}

export function normalizeSourcesAndTools(raw = {}) {
  const queries = [];
  const querySet = new Set();
  const addQuery = (q) => {
    const clean = String(q || '').trim().slice(0, 200);
    if (clean && !querySet.has(clean.toLowerCase())) {
      querySet.add(clean.toLowerCase());
      queries.push(clean);
    }
  };

  const sources = [];
  const urlSet = new Set();
  const addSource = (rawUrl, rawTitle = '') => {
    const url = safeWebUrl(rawUrl);
    if (!url || urlSet.has(url)) return;
    urlSet.add(url);
    const rawHost = hostOf(url);
    const cleanTitle = String(rawTitle || '').trim().slice(0, 140);
    // Gemini Google Search grounding wraps URLs in vertexaisearch redirect hosts; prefer the clean title/domain.
    const host = rawHost === 'vertexaisearch.cloud.google.com' && cleanTitle ? cleanTitle : rawHost;
    const title = cleanTitle || rawHost || url;
    sources.push({ url, title, host });
  };

  const tools = [];
  const toolSet = new Set();
  const addTool = (name) => {
    const clean = String(name || '').trim().slice(0, 80);
    if (clean && !toolSet.has(clean.toLowerCase())) {
      toolSet.add(clean.toLowerCase());
      tools.push(clean);
    }
  };

  for (const q of raw.queries || []) addQuery(q);
  for (const s of raw.sources || []) {
    if (typeof s === 'string') addSource(s);
    else if (s && typeof s === 'object') addSource(s.url || s.uri || s.link, s.title || s.name);
  }
  for (const t of raw.tools || []) addTool(t);

  const webSearchUsed = !!(raw.webSearchUsed || queries.length || sources.length
    || tools.some((t) => /search|web|browse/i.test(t)));

  return {
    webSearchUsed,
    queries: queries.slice(0, 12),
    sources: sources.slice(0, 20),
    tools: tools.slice(0, 16),
  };
}

export function buildTelemetryReport({
  profile = null,
  response = null,
  contextWindow = 0,
  resident = null,
  pricingEntry = null,
  allowWebSearch = false,
  videoCost = null,
  now = Date.now(),
} = {}) {
  if (!response) return { model: profile?.model || '', items: [] };

  const spec = providerSpecFor(profile);
  const rawUsage = (response.rawUsage && typeof response.rawUsage === 'object')
    ? response.rawUsage
    : (response.usage && typeof response.usage === 'object' ? response.usage : {});
  const rawMetrics = (response.metrics && typeof response.metrics === 'object') ? response.metrics : {};
  const rawTimings = (response.rawTimings && typeof response.rawTimings === 'object') ? response.rawTimings : {};

  const items = [];
  const push = (item) => {
    if (item && item.key && item.value !== '' && item.value !== undefined && item.value !== null) {
      items.push(item);
    }
  };

  const modelId = String(response.model || rawMetrics.model || profile?.model || '').trim();
  if (modelId) {
    const shortModel = modelId.includes('/') ? modelId.split('/').pop() : modelId;
    push({ key: 'model', label: 'Model', shortLabel: 'Model', value: modelId, shortValue: shortModel });
  }

  const promptTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? rawMetrics.prompt_eval_count) || 0;
  const billedOutputTokens = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? rawMetrics.eval_count) || 0;
  const reasoningTokens = Number(
    rawUsage.completion_tokens_details?.reasoning_tokens
    ?? rawUsage.output_tokens_details?.reasoning_tokens
    ?? rawUsage.reasoning_tokens
    ?? 0,
  ) || 0;
  const hasExplicitResponseTokens = rawUsage.response_tokens !== undefined && rawUsage.response_tokens !== null;
  const responseOutputTokens = hasExplicitResponseTokens
    ? Math.max(0, Number(rawUsage.response_tokens) || 0)
    : (billedOutputTokens > 0 && reasoningTokens > 0 && billedOutputTokens >= reasoningTokens
      ? billedOutputTokens - reasoningTokens
      : billedOutputTokens);
  const reportedTotalTokens = Number(rawUsage.total_tokens) || 0;
  const totalTokens = reportedTotalTokens > 0
    ? reportedTotalTokens
    : (promptTokens > 0 || billedOutputTokens > 0
      ? promptTokens + Math.max(billedOutputTokens, responseOutputTokens + reasoningTokens)
      : 0);
  const maxCtx = Math.floor(Number(resident?.context_length || contextWindow || 0)) || 0;
  const ctxHint = manualContextHint(profile, maxCtx);

  if (maxCtx > 0 || promptTokens > 0) {
    const pct = maxCtx > 0 && promptTokens > 0 ? Math.min(100, Math.round((promptTokens / maxCtx) * 100)) : null;
    const sentStr = promptTokens > 0 ? fmtCompactTokens(promptTokens) : '—';
    const availStr = maxCtx > 0 ? formatContextLabel(maxCtx) : '—';
    push({
      key: 'context',
      label: 'Context window',
      shortLabel: 'Context',
      value: maxCtx > 0 && promptTokens > 0
        ? `${sentStr} / ${availStr} (${pct}%)`
        : maxCtx > 0 ? availStr : sentStr,
      shortValue: maxCtx > 0 && promptTokens > 0 ? `${sentStr} / ${availStr}` : availStr,
      ...(ctxHint ? { hint: ctxHint } : {}),
    });
  }

  // Local Ollama VRAM (only when reported by /api/ps)
  if (Number.isFinite(resident?.size_vram) && resident.size_vram > 0) {
    const vramGiB = (resident.size_vram / 1073741824).toFixed(1);
    const totalGiB = resident.size > 0 ? (resident.size / 1073741824).toFixed(1) : '';
    const pct = resident.size > 0 ? Math.round((resident.size_vram / resident.size) * 100) : null;
    push({
      key: 'vram',
      label: 'GPU VRAM',
      shortLabel: 'VRAM',
      value: totalGiB ? `${vramGiB} / ${totalGiB} GiB${pct !== null ? ` (${pct}%)` : ''}` : `${vramGiB} GiB`,
      shortValue: `${vramGiB} GiB`,
    });
  }

  if (promptTokens > 0) {
    push({
      key: 'input_tokens',
      label: 'Input tokens',
      shortLabel: 'Input',
      value: promptTokens.toLocaleString(),
      shortValue: fmtCompactTokens(promptTokens),
    });
  }

  const cacheRead = extractCacheReadTokens(rawUsage, rawTimings, promptTokens);
  if (cacheRead > 0) {
    const pct = promptTokens > 0 ? ` (${Math.round((cacheRead / promptTokens) * 100)}%)` : '';
    push({
      key: 'cache_read',
      label: 'Prompt cache hit',
      shortLabel: 'Cache hit',
      value: cacheRead.toLocaleString() + pct,
      shortValue: fmtCompactTokens(cacheRead) + pct,
      tone: 'accent',
    });
  }

  const cacheWrite = extractCacheWriteTokens(rawUsage);
  if (cacheWrite > 0) {
    push({
      key: 'cache_write',
      label: 'Prompt cache write',
      shortLabel: 'Cache write',
      value: cacheWrite.toLocaleString(),
      shortValue: fmtCompactTokens(cacheWrite),
    });
  }

  if (responseOutputTokens > 0) {
    const maxOut = Number(pricingEntry?.maxOutputTokens || profile?.maxOutputTokens || 0) || 0;
    push({
      key: 'output_tokens',
      label: 'Output tokens',
      shortLabel: 'Output',
      value: maxOut > 0 ? `${responseOutputTokens.toLocaleString()} / ${formatContextLabel(maxOut)} max` : responseOutputTokens.toLocaleString(),
      shortValue: fmtCompactTokens(responseOutputTokens),
    });
  }

  if (reasoningTokens > 0) {
    push({
      key: 'reasoning_tokens',
      label: 'Reasoning tokens',
      shortLabel: 'Reasoning',
      value: reasoningTokens.toLocaleString(),
      shortValue: fmtCompactTokens(reasoningTokens),
    });
  }

  if (totalTokens > 0) {
    push({
      key: 'total_tokens',
      label: 'Total tokens',
      shortLabel: 'Total tok',
      value: totalTokens.toLocaleString(),
      shortValue: fmtCompactTokens(totalTokens),
    });
  }

  // Tools & web search info from actual response
  const toolsData = normalizeSourcesAndTools(response.toolsInfo || {});
  const serverToolUse = rawUsage.server_tool_use && typeof rawUsage.server_tool_use === 'object' ? rawUsage.server_tool_use : null;
  const serverSearchCount = serverToolUse
    ? (Math.floor(Number(serverToolUse.tool_search) || 0)
      + Math.floor(Number(serverToolUse.tool_fetch) || 0)
      + Math.floor(Number(serverToolUse.tool_image_search) || 0))
    : 0;
  const searchCount = Math.max(
    toolsData.queries.length,
    Number(rawUsage.num_sources_used) || 0,
    serverSearchCount,
  ) || (toolsData.webSearchUsed ? 1 : 0);

  // Cloud cost estimation (only for non-local providers; bills response + reasoning at output rate)
  let costEstimate = null;
  if (profile && !spec.local) {
    const costInfo = estimatePromptCost({
      profile,
      usage: { ...rawUsage, prompt_tokens: promptTokens, completion_tokens: billedOutputTokens },
      timings: rawTimings,
      webSearchCount: toolsData.webSearchUsed ? searchCount : 0,
      catalogEntry: pricingEntry,
      serviceTier: response.serviceTier || '',
      now,
    });
    costEstimate = costInfo;
    if (costInfo) {
      const formatted = formatMoney(costInfo.total);
      const videoTotal = Number(videoCost?.total) || 0;
      const videoPrompts = Math.floor(Number(videoCost?.prompts) || 0);
      const detail = videoPrompts > 1 && videoTotal > 0
        ? `${costInfo.detail} · Video total ${formatMoney(videoTotal)} (${videoPrompts} prompts)`
        : costInfo.detail;
      push({
        key: 'cost',
        label: 'Est. prompt cost',
        shortLabel: 'Cost',
        value: formatted,
        shortValue: formatted,
        tone: 'accent',
        detail,
      });
      if (videoPrompts > 1 && videoTotal > 0) {
        const vFormatted = formatMoney(videoTotal);
        push({
          key: 'video_cost',
          label: 'Est. video cost',
          shortLabel: 'Video',
          value: `${vFormatted} (${videoPrompts} prompts)`,
          shortValue: vFormatted,
          tone: 'muted',
        });
      }
    }
  }

  const clientTimings = (response.clientTimings && typeof response.clientTimings === 'object') ? response.clientTimings : null;

  // Generation speed (server-reported first, then client-measured stream rate)
  let tokPerSec = 0;
  let speedDetail = '';
  if (rawMetrics.eval_duration > 0 && rawMetrics.eval_count > 0) {
    tokPerSec = (rawMetrics.eval_count * 1e9) / rawMetrics.eval_duration;
  } else if (Number(rawTimings.predicted_per_second) > 0) {
    tokPerSec = Number(rawTimings.predicted_per_second);
  } else if (Number(rawUsage.tokens_per_second) > 0) {
    tokPerSec = Number(rawUsage.tokens_per_second);
  } else if (Number(rawUsage.completion_time) > 0 && billedOutputTokens > 0) {
    tokPerSec = billedOutputTokens / Number(rawUsage.completion_time);
  } else if (responseOutputTokens > 1 && Number(clientTimings?.contentSec) >= 0.05) {
    tokPerSec = responseOutputTokens / Number(clientTimings.contentSec);
    speedDetail = 'Measured output stream rate';
  } else if (responseOutputTokens > 1 && Number(clientTimings?.generationSec) >= 0.05) {
    tokPerSec = responseOutputTokens / Number(clientTimings.generationSec);
    speedDetail = 'Measured stream rate';
  } else if (billedOutputTokens > 1 && Number(clientTimings?.generationSec) >= 0.05) {
    tokPerSec = billedOutputTokens / Number(clientTimings.generationSec);
    speedDetail = 'Measured stream rate';
  }
  if (tokPerSec > 0) {
    const s = tokPerSec.toFixed(1) + ' tok/s';
    push({
      key: 'speed',
      label: 'Generation speed',
      shortLabel: 'Speed',
      value: s,
      shortValue: s,
      tone: 'accent',
      ...(speedDetail ? { detail: speedDetail } : {}),
    });
  }

  // Prompt eval time (server-reported first, then client-measured time to first token)
  let promptSec = 0;
  let promptDetail = '';
  if (rawMetrics.prompt_eval_duration > 0) promptSec = rawMetrics.prompt_eval_duration / 1e9;
  else if (Number(rawUsage.prompt_time) > 0) promptSec = Number(rawUsage.prompt_time);
  else if (Number(rawTimings.prompt_ms) > 0) promptSec = Number(rawTimings.prompt_ms) / 1000;
  else if (Number(clientTimings?.promptSec) > 0) {
    promptSec = Number(clientTimings.promptSec);
    promptDetail = 'Measured time to first token';
  }
  if (promptSec > 0) {
    const s = fmtSeconds(promptSec);
    push({
      key: 'prompt_time',
      label: 'Prompt eval time',
      shortLabel: 'Prompt',
      value: s,
      shortValue: s,
      ...(promptDetail ? { detail: promptDetail } : {}),
    });
  }

  // Model load duration (Ollama)
  if (rawMetrics.load_duration > 0) {
    const s = fmtSeconds(rawMetrics.load_duration / 1e9);
    push({ key: 'load_time', label: 'Model load time', shortLabel: 'Load', value: s, shortValue: s });
  }

  // Queue time (Groq / cloud queues)
  if (Number(rawUsage.queue_time) > 0) {
    const s = fmtSeconds(Number(rawUsage.queue_time));
    push({ key: 'queue_time', label: 'Queue time', shortLabel: 'Queue', value: s, shortValue: s });
  }

  // Total duration (server-reported first, then client-measured end-to-end)
  let totalSec = 0;
  let totalDetail = '';
  if (rawMetrics.total_duration > 0) totalSec = rawMetrics.total_duration / 1e9;
  else if (Number(rawUsage.total_time) > 0) totalSec = Number(rawUsage.total_time);
  else if (Number(rawTimings.predicted_ms) > 0 && Number(rawTimings.prompt_ms) >= 0) {
    totalSec = (Number(rawTimings.predicted_ms) + Number(rawTimings.prompt_ms)) / 1000;
  } else if (Number(clientTimings?.totalSec) > 0) {
    totalSec = Number(clientTimings.totalSec);
    totalDetail = 'Measured end-to-end';
  }
  if (totalSec > 0) {
    const s = fmtSeconds(totalSec);
    push({
      key: 'total_time',
      label: 'Total time',
      shortLabel: 'Total',
      value: s,
      shortValue: s,
      ...(totalDetail ? { detail: totalDetail } : {}),
    });
  }

  // Web search / tools rows (only when used, or when search-capable provider ran with search enabled/disabled)
  if (toolsData.webSearchUsed) {
    const qSuffix = toolsData.queries.length
      ? ` (${toolsData.queries.length} ${toolsData.queries.length === 1 ? 'query' : 'queries'})`
      : serverSearchCount > 0
        ? ` (${serverSearchCount} ${serverSearchCount === 1 ? 'call' : 'calls'})`
        : '';
    const shortVal = toolsData.queries.length
      ? `Used · ${toolsData.queries.length}`
      : serverSearchCount > 0
        ? `Used · ${serverSearchCount}`
        : 'Used';
    push({
      key: 'web_search',
      label: 'Web search',
      shortLabel: 'Search',
      value: 'Used' + qSuffix,
      shortValue: shortVal,
      tone: 'accent',
    });
  } else if (spec.webSearchCapable || pricingEntry?.supportsWebSearch) {
    push({
      key: 'web_search',
      label: 'Web search',
      shortLabel: 'Search',
      value: allowWebSearch ? 'Not used' : 'Off',
      shortValue: allowWebSearch ? 'Not used' : 'Off',
      tone: 'muted',
    });
  }

  if (toolsData.tools.length) {
    const list = toolsData.tools.join(', ');
    push({
      key: 'tools_called',
      label: 'Tools called',
      shortLabel: 'Tools',
      value: list,
      shortValue: toolsData.tools.length > 1 ? `${toolsData.tools[0]} +${toolsData.tools.length - 1}` : toolsData.tools[0],
    });
  }

  if (toolsData.sources.length || toolsData.queries.length) {
    const countLabel = toolsData.sources.length
      ? `${toolsData.sources.length} ${toolsData.sources.length === 1 ? 'link' : 'links'}`
      : `${toolsData.queries.length} ${toolsData.queries.length === 1 ? 'query' : 'queries'}`;
    push({
      key: 'web_sources',
      label: 'Web searches & links',
      shortLabel: 'Sources',
      value: countLabel,
      shortValue: countLabel,
      tone: 'accent',
      queries: toolsData.queries,
      sources: toolsData.sources,
    });
  } else if (spec.webSearchCapable || pricingEntry?.supportsWebSearch || toolsData.webSearchUsed) {
    const stateText = toolsData.webSearchUsed ? 'None returned' : (allowWebSearch ? 'None' : 'Off');
    push({
      key: 'web_sources',
      label: 'Web searches & links',
      shortLabel: 'Sources',
      value: stateText,
      shortValue: stateText,
      tone: 'muted',
    });
  }

  if (typeof response.serviceTier === 'string' && response.serviceTier.trim()) {
    push({
      key: 'service_tier',
      label: 'Service tier',
      shortLabel: 'Tier',
      value: response.serviceTier.trim(),
      shortValue: response.serviceTier.trim(),
      tone: 'muted',
    });
  }

  const finish = String(response.finish || rawMetrics.done_reason || '').trim();
  if (finish) {
    push({ key: 'finish_reason', label: 'Finish reason', shortLabel: 'Finish', value: finish, shortValue: finish, tone: 'muted' });
  }

  // Dynamic capture of ANY unexpected/extra scalar telemetry fields from usage/timings/metrics!
  const extraSources = [
    { obj: rawUsage, prefix: '' },
    { obj: rawTimings, prefix: '' },
    { obj: rawMetrics, prefix: '' },
  ];
  const seenExtra = new Set();
  let extraCount = 0;
  const inspectExtra = (obj, pathPrefix = '', depth = 0) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 1) return;
    for (const [k, v] of Object.entries(obj)) {
      if (extraCount >= 24) return;
      if (v === null || v === undefined || v === '') continue;
      const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;
      const lowerKey = fullKey.toLowerCase();
      if (HANDLED_KEYS.has(lowerKey) || HANDLED_KEYS.has(k.toLowerCase())) continue;
      if (typeof v === 'object' && !Array.isArray(v)) {
        inspectExtra(v, fullKey, depth + 1);
        continue;
      }
      if (Array.isArray(v)) continue;
      if (typeof v === 'number' && v === 0) continue; // skip zero-valued unused counters like audio_tokens: 0
      const canonical = 'extra:' + lowerKey;
      if (seenExtra.has(canonical)) continue;
      const formatted = formatDynamicValue(fullKey, v);
      if (!formatted) continue;
      seenExtra.add(canonical);
      extraCount++;
      const label = humanizeKey(fullKey);
      push({
        key: canonical,
        label,
        shortLabel: label.length > 16 ? label.slice(0, 15) + '…' : label,
        value: formatted,
        shortValue: formatted,
      });
    }
  };
  for (const src of extraSources) inspectExtra(src.obj, src.prefix, 0);

  return {
    model: modelId,
    items,
    live: true,
    costInfo: costEstimate,
    promptTokens,
    outputTokens: billedOutputTokens,
    responseOutputTokens,
    reasoningTokens,
    totalTokens,
    cacheReadTokens: cacheRead,
  };
}

function hasPath(obj, ...paths) {
  if (!obj || typeof obj !== 'object') return false;
  for (const path of paths) {
    let cur = obj;
    let ok = true;
    for (const seg of path.split('.')) {
      if (cur && typeof cur === 'object' && Object.hasOwn(cur, seg) && cur[seg] !== undefined && cur[seg] !== null) {
        cur = cur[seg];
      } else {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// Builds pre-prompt telemetry from a cached Test probe (or known Ollama schema) using
// real static metadata (Model, available Context) and '—' placeholders for per-prompt metrics.
export function buildPrePromptTelemetry({
  profile = null,
  contextWindow = 0,
  pricingEntry = null,
  cachedProbe = null,
  allowWebSearch = false,
} = {}) {
  if (!profile) return { model: '', items: [], live: false, tested: false };
  const spec = providerSpecFor(profile);
  const sample = cachedProbe?.sampleResponse || null;
  const tested = !!(cachedProbe && (sample || cachedProbe.kind === 'ollama'));
  const modelId = String(sample?.model || profile.model || '').trim();
  const shortModel = modelId.includes('/') ? modelId.split('/').pop() : modelId;
  const maxCtx = Math.floor(Number(contextWindow || profile.maxContext || pricingEntry?.maxInputTokens || 0)) || 0;
  const availStr = maxCtx > 0 ? formatContextLabel(maxCtx) : '—';
  const ctxHint = manualContextHint(profile, maxCtx);

  if (!tested) {
    return { model: modelId, items: [], live: false, tested: false };
  }

  const items = [];
  const seen = new Set();
  const add = (item) => {
    if (!item?.key || seen.has(item.key)) return;
    seen.add(item.key);
    items.push(item);
  };
  const placeholder = (key, extra = {}) => {
    const meta = CANONICAL_LABELS[key] || { label: humanizeKey(key.replace(/^extra:/, '')), shortLabel: humanizeKey(key.replace(/^extra:/, '')) };
    add({
      key,
      label: extra.label || meta.label,
      shortLabel: extra.shortLabel || meta.shortLabel,
      value: extra.value ?? '—',
      shortValue: extra.shortValue ?? '—',
      tone: extra.tone ?? 'muted',
      placeholder: extra.placeholder ?? true,
      ...(extra.detail ? { detail: extra.detail } : {}),
    });
  };

  if (modelId) {
    add({ key: 'model', label: 'Model', shortLabel: 'Model', value: modelId, shortValue: shortModel, placeholder: false });
  }
  if (maxCtx > 0) {
    add({
      key: 'context',
      label: 'Context window',
      shortLabel: 'Context',
      value: `— / ${availStr}`,
      shortValue: `— / ${availStr}`,
      tone: 'muted',
      placeholder: true,
      ...(ctxHint ? { hint: ctxHint } : {}),
    });
  }

  if (cachedProbe.kind === 'ollama' || profile.provider === 'ollama') {
    placeholder('vram');
    placeholder('input_tokens');
    placeholder('output_tokens');
    placeholder('total_tokens');
    placeholder('speed');
    placeholder('prompt_time');
    placeholder('load_time');
    placeholder('total_time');
    placeholder('finish_reason');
    return { model: modelId, items, live: false, tested: true, testedAt: cachedProbe.testedAt || 0 };
  }

  const rawUsage = (sample?.rawUsage && typeof sample.rawUsage === 'object')
    ? sample.rawUsage
    : (sample?.usage && typeof sample.usage === 'object' ? sample.usage : {});
  const rawTimings = (sample?.rawTimings && typeof sample.rawTimings === 'object') ? sample.rawTimings : {};

  if (hasPath(rawUsage, 'prompt_tokens', 'input_tokens')) placeholder('input_tokens');
  if (hasPath(rawUsage, 'prompt_tokens_details.cached_tokens', 'cache_read_input_tokens', 'prompt_cache_hit_tokens')
    || hasPath(rawTimings, 'cache_n')
    || (pricingEntry?.cacheReadPerToken > 0)) {
    placeholder('cache_read');
  }
  if (hasPath(rawUsage, 'cache_creation_input_tokens', 'prompt_tokens_details.cache_write_tokens')
    || (pricingEntry?.cacheWritePerToken > 0)) {
    placeholder('cache_write');
  }
  if (hasPath(rawUsage, 'completion_tokens', 'output_tokens')) placeholder('output_tokens');
  if (hasPath(rawUsage, 'completion_tokens_details.reasoning_tokens', 'output_tokens_details.reasoning_tokens', 'reasoning_tokens')
    || pricingEntry?.supportsReasoning
    || profile.thinkingCapabilities?.supported === true) {
    placeholder('reasoning_tokens');
  }
  if (hasPath(rawUsage, 'total_tokens', 'prompt_tokens', 'input_tokens', 'completion_tokens', 'output_tokens')) {
    placeholder('total_tokens');
  }

  if (!spec.local) {
    const hasRates = profile.pricingMode === 'custom'
      ? (profile.pricing?.input > 0 || profile.pricing?.output > 0)
      : !!(pricingEntry?.inputPerToken || pricingEntry?.outputPerToken || hasPath(rawUsage, 'cost', 'total_cost'));
    placeholder('cost', {
      detail: hasRates ? 'Awaiting first prompt' : 'Set rates in Settings → LLM',
    });
  }

  // Client-side timing guarantees speed, prompt_time, and total_time on every streamed answer.
  placeholder('speed');
  placeholder('prompt_time');
  if (hasPath(rawUsage, 'queue_time')) placeholder('queue_time');
  placeholder('total_time');

  if (spec.webSearchCapable || pricingEntry?.supportsWebSearch) {
    add({
      key: 'web_search',
      label: 'Web search',
      shortLabel: 'Search',
      value: allowWebSearch ? 'Ready' : 'Off',
      shortValue: allowWebSearch ? 'Ready' : 'Off',
      tone: 'muted',
      placeholder: true,
    });
    add({
      key: 'web_sources',
      label: 'Web searches & links',
      shortLabel: 'Sources',
      value: allowWebSearch ? '—' : 'Off',
      shortValue: allowWebSearch ? '—' : 'Off',
      tone: 'muted',
      placeholder: true,
    });
  }
  if (typeof sample?.serviceTier === 'string' && sample.serviceTier.trim()) {
    add({
      key: 'service_tier',
      label: 'Service tier',
      shortLabel: 'Tier',
      value: sample.serviceTier.trim(),
      shortValue: sample.serviceTier.trim(),
      tone: 'muted',
      placeholder: false,
    });
  }
  if (sample?.finish) placeholder('finish_reason');

  // Preserve any extra provider-specific scalar keys returned by the test response.
  const inspectProbe = (obj, pathPrefix = '', depth = 0) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 1) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined || v === '') continue;
      const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;
      const lowerKey = fullKey.toLowerCase();
      if (HANDLED_KEYS.has(lowerKey) || HANDLED_KEYS.has(k.toLowerCase())) continue;
      if (typeof v === 'object' && !Array.isArray(v)) {
        inspectProbe(v, fullKey, depth + 1);
        continue;
      }
      if (Array.isArray(v)) continue;
      const label = humanizeKey(fullKey);
      placeholder('extra:' + lowerKey, {
        label,
        shortLabel: label.length > 16 ? label.slice(0, 15) + '…' : label,
      });
    }
  };
  inspectProbe(rawUsage, '', 0);
  inspectProbe(rawTimings, '', 0);

  return { model: modelId, items, live: false, tested: true, testedAt: cachedProbe.testedAt || 0 };
}

// Builds placeholder pinned-strip items when >=1 item is pinned even before Test or a prompt runs.
export function buildPinnedPreviewItems({
  pins = [],
  report = null,
  profile = null,
  contextWindow = 0,
} = {}) {
  const pinList = [...pins];
  if (!pinList.length || !profile) return [];
  const spec = providerSpecFor(profile);
  const byKey = new Map((report?.items || []).map((item) => [item.key, item]));
  const maxCtx = Math.floor(Number(contextWindow || profile.maxContext || 0)) || 0;
  const availStr = maxCtx > 0 ? formatContextLabel(maxCtx) : '—';
  const ctxHint = manualContextHint(profile, maxCtx);
  const out = [];
  for (const key of pinList) {
    if (byKey.has(key)) {
      out.push(byKey.get(key));
      continue;
    }
    // Never render unavailable metrics once a live response or cached Test schema exists for this profile.
    if (report?.live || report?.tested) continue;
    // Before Test/prompt, only show universally-applicable pre-prompt placeholders for this profile.
    if (key === 'context') {
      out.push({
        key: 'context',
        label: 'Context window',
        shortLabel: 'Context',
        value: maxCtx > 0 ? `— / ${availStr}` : '—',
        shortValue: maxCtx > 0 ? `— / ${availStr}` : '—',
        tone: 'muted',
        placeholder: true,
        ...(ctxHint ? { hint: ctxHint } : {}),
      });
    } else if (key === 'cost' && !spec.local) {
      out.push({
        key: 'cost',
        label: 'Est. prompt cost',
        shortLabel: 'Cost',
        value: '—',
        shortValue: '—',
        tone: 'muted',
        placeholder: true,
      });
    } else if (key === 'web_search' && !spec.local && spec.webSearchCapable) {
      const stateText = profile.allowWebSearch ? 'Ready' : 'Off';
      out.push({
        key: 'web_search',
        label: 'Web search',
        shortLabel: 'Search',
        value: stateText,
        shortValue: stateText,
        tone: 'muted',
        placeholder: true,
      });
    } else if (key === 'web_sources' && !spec.local && spec.webSearchCapable) {
      const stateText = profile.allowWebSearch ? '—' : 'Off';
      out.push({
        key: 'web_sources',
        label: 'Web searches & links',
        shortLabel: 'Sources',
        value: stateText,
        shortValue: stateText,
        tone: 'muted',
        placeholder: true,
      });
    } else if (key === 'model' && profile.model) {
      const shortModel = profile.model.includes('/') ? profile.model.split('/').pop() : profile.model;
      out.push({ key: 'model', label: 'Model', shortLabel: 'Model', value: profile.model, shortValue: shortModel });
    } else if (key === 'prompt_time' || key === 'total_time' || key === 'speed') {
      const meta = CANONICAL_LABELS[key];
      out.push({
        key,
        label: meta.label,
        shortLabel: meta.shortLabel,
        value: '—',
        shortValue: '—',
        tone: 'muted',
        placeholder: true,
      });
    }
  }
  return out;
}
