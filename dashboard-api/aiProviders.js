'use strict';

/**
 * Pluggable AI Provider Registry & Unified Completion Client for Perf-Delta.
 *
 * Supports 4 wire-format adapters:
 *   - 'openai-compatible' (OpenAI, Azure OpenAI, Groq, OpenRouter, Mistral, DeepSeek, LiteLLM, vLLM, Ollama, LM Studio)
 *   - 'anthropic'         (Anthropic Claude Messages API)
 *   - 'gemini'            (Google Gemini generateContent API)
 *   - 'amplify'           (Planit Amplify Enterprise Completion API)
 *
 * Zero external dependencies — uses Node's built-in fetch & AbortSignal.
 */

const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const DEFAULT_AMPLIFY_URL = 'https://amplify.planittesting.com/external/api/completion';
const DEFAULT_AMPLIFY_MODEL = '19b89d52-23cf-463d-a5bb-c2896a0f8661';
const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-20250514';

const VALID_FORMATS = new Set(['openai-compatible', 'anthropic', 'gemini', 'amplify']);
const VALID_AUTH_TYPES = new Set(['bearer', 'api-key', 'x-api-key', 'x-goog-api-key', 'token', 'custom', 'none']);

const BUILTIN_PROVIDERS = {
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    subtitle: 'gemini-2.5-flash / pro',
    format: 'gemini',
    url: DEFAULT_GEMINI_URL,
    modelId: DEFAULT_GEMINI_MODEL,
    authType: 'x-goog-api-key',
    authHeader: 'x-goog-api-key',
    envVar: 'GEMINI_API_KEY',
    isBuiltin: true,
  },
  amplify: {
    id: 'amplify',
    name: 'Planit Amplify',
    subtitle: 'Enterprise Completion API',
    format: 'amplify',
    url: DEFAULT_AMPLIFY_URL,
    modelId: DEFAULT_AMPLIFY_MODEL,
    authType: 'token',
    authHeader: 'token',
    envVar: '',
    isBuiltin: true,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    subtitle: 'GPT-4o / o-series',
    format: 'openai-compatible',
    url: DEFAULT_OPENAI_URL,
    modelId: DEFAULT_OPENAI_MODEL,
    authType: 'bearer',
    authHeader: 'Authorization',
    envVar: 'OPENAI_API_KEY',
    isBuiltin: true,
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    subtitle: 'Claude Sonnet / Haiku',
    format: 'anthropic',
    url: DEFAULT_ANTHROPIC_URL,
    modelId: DEFAULT_ANTHROPIC_MODEL,
    authType: 'x-api-key',
    authHeader: 'x-api-key',
    envVar: 'ANTHROPIC_API_KEY',
    isBuiltin: true,
  },
};

function sanitizeProviderId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function defaultAuthForFormat(format) {
  if (format === 'gemini') return { authType: 'x-goog-api-key', authHeader: 'x-goog-api-key' };
  if (format === 'amplify') return { authType: 'token', authHeader: 'token' };
  if (format === 'anthropic') return { authType: 'x-api-key', authHeader: 'x-api-key' };
  return { authType: 'bearer', authHeader: 'Authorization' };
}

function normalizeFormat(raw) {
  const f = String(raw || '').trim().toLowerCase();
  return VALID_FORMATS.has(f) ? f : 'openai-compatible';
}

function normalizeAuthType(raw, format) {
  const a = String(raw || '').trim().toLowerCase();
  if (VALID_AUTH_TYPES.has(a)) return a;
  return defaultAuthForFormat(format).authType;
}

function defaultHeaderForAuthType(authType, customHeader) {
  const cleanCustom = String(customHeader || '').trim().replace(/[\r\n:]/g, '');
  if (authType === 'bearer') return 'Authorization';
  if (authType === 'api-key') return 'api-key';
  if (authType === 'x-api-key') return 'x-api-key';
  if (authType === 'x-goog-api-key') return 'x-goog-api-key';
  if (authType === 'token') return 'token';
  if (authType === 'none') return '';
  return cleanCustom || 'Authorization';
}

function resolveAiProviders(cfg) {
  const legacyUrl = String(cfg?.ai_url || '').trim();
  const legacyModel = String(cfg?.ai_model_id || '').trim();
  const legacyIsGemini = /generativelanguage\.googleapis\.com/i.test(legacyUrl);

  const rawMap = cfg?.ai_providers && typeof cfg.ai_providers === 'object' ? cfg.ai_providers : {};
  const providers = {};

  // 1. Built-in presets merged with saved overrides
  for (const [id, preset] of Object.entries(BUILTIN_PROVIDERS)) {
    const saved = rawMap[id] && typeof rawMap[id] === 'object' ? rawMap[id] : {};
    let fallbackUrl = preset.url;
    let fallbackModel = preset.modelId;
    if (id === 'gemini' && legacyIsGemini) {
      if (legacyUrl) fallbackUrl = legacyUrl;
      if (legacyModel) fallbackModel = legacyModel;
    } else if (id === 'amplify' && !legacyIsGemini) {
      if (legacyUrl) fallbackUrl = legacyUrl;
      if (legacyModel) fallbackModel = legacyModel;
    }

    const format = preset.format;
    const authType = normalizeAuthType(saved.auth_type || saved.authType || preset.authType, format);
    const authHeader = defaultHeaderForAuthType(authType, saved.auth_header || saved.authHeader || preset.authHeader);

    providers[id] = {
      id,
      name: String(saved.name || preset.name).trim() || preset.name,
      subtitle: preset.subtitle,
      format,
      url: String(saved.url || fallbackUrl).trim() || fallbackUrl,
      modelId: String(saved.model_id || saved.modelId || fallbackModel).trim() || fallbackModel,
      authType,
      authHeader,
      envVar: preset.envVar,
      isBuiltin: true,
    };
  }

  // 2. Custom user-defined providers
  for (const [rawKey, entry] of Object.entries(rawMap)) {
    const id = sanitizeProviderId(rawKey);
    if (!id || BUILTIN_PROVIDERS[id] || !entry || typeof entry !== 'object') continue;
    const format = normalizeFormat(entry.format);
    const authType = normalizeAuthType(entry.auth_type || entry.authType, format);
    const authHeader = defaultHeaderForAuthType(authType, entry.auth_header || entry.authHeader);
    providers[id] = {
      id,
      name: String(entry.name || id).trim() || id,
      subtitle: format === 'openai-compatible'
        ? 'OpenAI-Compatible API'
        : format === 'anthropic'
        ? 'Anthropic Messages API'
        : format === 'gemini'
        ? 'Gemini API'
        : 'Amplify API',
      format,
      url: String(entry.url || '').trim(),
      modelId: String(entry.model_id || entry.modelId || '').trim(),
      authType,
      authHeader,
      envVar: '',
      isBuiltin: false,
    };
  }

  const explicit = sanitizeProviderId(cfg?.ai_provider);
  const provider =
    explicit && providers[explicit]
      ? explicit
      : legacyIsGemini
      ? 'gemini'
      : 'amplify';

  const active = providers[provider];

  return {
    provider,
    active,
    providers,
    url: active.url,
    modelId: active.modelId,
  };
}

function getStoredSecretForProvider(providerId, sec) {
  const id = sanitizeProviderId(providerId);
  const mapKey = sec?.ai_provider_keys && typeof sec.ai_provider_keys === 'object'
    ? String(sec.ai_provider_keys[id] || '').trim()
    : '';
  if (mapKey) return mapKey;
  if (id === 'gemini') return String(sec?.gemini_api_key || '').trim();
  if (id === 'amplify') return String(sec?.amplify_token || '').trim();
  return '';
}

function getEnvSecretForProvider(providerId) {
  const preset = BUILTIN_PROVIDERS[sanitizeProviderId(providerId)];
  if (!preset || !preset.envVar) return '';
  return String(process.env[preset.envVar] || '').trim();
}

function resolveProviderApiKey(providerId, sec, explicitKey = '') {
  const explicit = String(explicitKey || '').trim();
  if (explicit) return explicit;
  const stored = getStoredSecretForProvider(providerId, sec);
  if (stored) return stored;
  return getEnvSecretForProvider(providerId);
}

function buildAuthHeaders(provider, apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  const authType = normalizeAuthType(provider.authType, provider.format);
  if (authType === 'none' || !apiKey) return headers;

  if (authType === 'bearer') {
    headers.Authorization = /^bearer\s+/i.test(apiKey) ? apiKey : `Bearer ${apiKey}`;
  } else if (authType === 'api-key') {
    headers['api-key'] = apiKey;
  } else if (authType === 'x-api-key') {
    headers['x-api-key'] = apiKey;
  } else if (authType === 'x-goog-api-key') {
    headers['x-goog-api-key'] = apiKey;
  } else if (authType === 'token') {
    headers.accept = '*/*';
    headers.token = apiKey;
  } else if (authType === 'custom') {
    const hdr = defaultHeaderForAuthType('custom', provider.authHeader);
    if (hdr) headers[hdr] = apiKey;
  }
  return headers;
}

function buildProviderRequest({ provider, apiKey, prompt, temperature = 0.25, maxOutputTokens = 1024 }) {
  const format = normalizeFormat(provider.format);
  const rawUrl = String(provider.url || '').trim();
  const modelId = String(provider.modelId || '').trim();
  const headers = buildAuthHeaders(provider, apiKey);

  if (format === 'gemini') {
    const endpoint = rawUrl.includes(':generateContent')
      ? rawUrl.replace('{model}', modelId)
      : `${rawUrl.replace(/\/+$/, '')}/${modelId}:generateContent`;
    const generationConfig = { temperature };
    if (maxOutputTokens) generationConfig.maxOutputTokens = maxOutputTokens;
    return {
      endpoint,
      headers,
      body: {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig,
      },
    };
  }

  if (format === 'amplify') {
    return {
      endpoint: rawUrl,
      headers,
      body: {
        model_id: modelId,
        messages: [{ role: 'user', content: prompt }],
        parameters: { temperature },
      },
    };
  }

  if (format === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    return {
      endpoint: rawUrl,
      headers,
      body: {
        model: modelId,
        max_tokens: maxOutputTokens || 1024,
        temperature,
        messages: [{ role: 'user', content: prompt }],
      },
    };
  }

  // Default: openai-compatible
  const body = {
    model: modelId,
    messages: [{ role: 'user', content: prompt }],
    temperature,
  };
  if (maxOutputTokens) body.max_tokens = maxOutputTokens;
  return {
    endpoint: rawUrl,
    headers,
    body,
  };
}

function extractProviderText(format, data) {
  const f = normalizeFormat(format);
  if (f === 'gemini') {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
      .filter((p) => p && !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim();
  }
  if (f === 'amplify') {
    return String(data?.assistant_resp || '').trim();
  }
  if (f === 'anthropic') {
    if (Array.isArray(data?.content)) {
      return data.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
    }
    return '';
  }
  // openai-compatible (also gracefully handles reasoning/content arrays)
  const msg = data?.choices?.[0]?.message;
  if (typeof msg?.content === 'string') return msg.content.trim();
  if (Array.isArray(msg?.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('\n')
      .trim();
  }
  return String(data?.choices?.[0]?.text || data?.output_text || '').trim();
}

async function invokeAiCompletion({
  provider,
  apiKey,
  prompt,
  temperature = 0.25,
  maxOutputTokens = 1024,
  timeoutMs = 35000,
}) {
  const reqSpec = buildProviderRequest({ provider, apiKey, prompt, temperature, maxOutputTokens });
  const resp = await fetch(reqSpec.endpoint, {
    method: 'POST',
    headers: reqSpec.headers,
    body: JSON.stringify(reqSpec.body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      text: '',
      reason: `${provider.name || provider.id} returned HTTP ${resp.status}. Check your API key/token, endpoint URL, and model ID.`,
    };
  }

  let data = null;
  try {
    data = await resp.json();
  } catch {
    return {
      ok: false,
      status: resp.status,
      text: '',
      reason: `${provider.name || provider.id} returned a non-JSON response.`,
    };
  }

  const text = extractProviderText(provider.format, data);
  return {
    ok: true,
    status: resp.status,
    text,
    reason: '',
  };
}

/**
 * Strips LLM chain-of-thought preambles, short title-cased thinking headers,
 * and aborted first drafts when a reasoning model restarts the summary.
 */
function sanitizeAiSummaryText(rawInput, vars = {}) {
  let rawText = String(rawInput || '')
    .replace(/<(?:think|thinking|reasoning)>[\s\S]*?<\/(?:think|thinking|reasoning)>/gi, '')
    .trim();

  if (!rawText) return '';

  const reasoningRe =
    /\b(I'm|I’m|I will|I'll|I’ll|I've|I’ve|I need to|I should|I see that|I can|I'd|I’d|Let me|Now,\s*let's|Now,\s*let’s|let's get that final|let’s get that final|Planning for|Drafting|Deciding on|Formatting|Creating a|Thinking)\b/i;

  const hrSections = rawText.split(/\r?\n\s*---+\s*\r?\n/);
  if (hrSections.length > 1) {
    while (hrSections.length > 1 && reasoningRe.test(hrSections[0])) {
      hrSections.shift();
    }
    rawText = hrSections.join('\n\n').trim();
  }

  const paraBlocks = rawText.split(/\r?\n\s*\r?\n/);
  if (paraBlocks.length > 1) {
    let lastReasoningIdx = -1;
    for (let i = 0; i < paraBlocks.length - 1; i++) {
      if (reasoningRe.test(paraBlocks[i])) {
        lastReasoningIdx = i;
      }
    }
    if (lastReasoningIdx >= 0) {
      rawText = paraBlocks.slice(lastReasoningIdx + 1).join('\n\n').trim();
    }
  }

  // Strip standalone short title-cased meta-headers emitted at the top of reasoning outputs
  // (e.g., "Summarizing performance and next steps", "Analyzing test results").
  const lines = rawText.split(/\r?\n/);
  while (lines.length > 1) {
    const first = lines[0].trim();
    if (!first) {
      lines.shift();
      continue;
    }
    if (
      /^(?:[*_#]+\s*)?(?:Summariz|Summaris|Analyz|Analys|Outlin|Prepar|Writ|Structur|Draft|Review|Finaliz|Finalis)(?:ing|e)\b[^.!?]{0,90}$/i.test(
        first
      )
    ) {
      lines.shift();
      continue;
    }
    break;
  }
  rawText = lines.join('\n').trim();

  // Detect aborted/partial first drafts when the model restarts the full summary
  // (indicated by repeated section headings or repeated Paragraph-1 run-opening lines).
  const candidateLines = rawText.split(/\r?\n/);
  const headingRe = /^(?:[-*•]\s*)?[*_#]*\s*(What Improved|What Held Steady|What to Watch)\s*[:*_\s]*$/i;
  const headingCounts = new Map();
  let hasDuplicateHeading = false;
  for (const ln of candidateLines) {
    const m = ln.trim().match(headingRe);
    if (m) {
      const key = m[1].toLowerCase();
      const next = (headingCounts.get(key) || 0) + 1;
      headingCounts.set(key, next);
      if (next > 1) hasDuplicateHeading = true;
    }
  }

  const escapedTestType = String(vars.test_type || '')
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedDate = String(vars.run_date || '')
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openingRe =
    escapedTestType && escapedDate
      ? new RegExp(`^The\\s+[*_]*${escapedTestType}[*_]*\\s+run\\s+on\\s+[*_]*${escapedDate}[*_]*\\b`, 'i')
      : /^The\s+.{3,80}\s+run\s+on\s+[*_]*\d{4}-\d{2}-\d{2}[*_]*\b/i;

  const openingLineIndices = [];
  for (let i = 0; i < candidateLines.length; i++) {
    const trimmed = candidateLines[i].trim();
    if (trimmed && openingRe.test(trimmed)) {
      openingLineIndices.push(i);
    }
  }

  if (openingLineIndices.length > 1 || (hasDuplicateHeading && openingLineIndices.length >= 1)) {
    const lastOpenIdx = openingLineIndices[openingLineIndices.length - 1];
    if (lastOpenIdx > 0) {
      rawText = candidateLines.slice(lastOpenIdx).join('\n').trim();
    }
  }

  return rawText;
}

export {
  DEFAULT_GEMINI_URL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_AMPLIFY_URL,
  DEFAULT_AMPLIFY_MODEL,
  DEFAULT_OPENAI_URL,
  DEFAULT_OPENAI_MODEL,
  DEFAULT_ANTHROPIC_URL,
  DEFAULT_ANTHROPIC_MODEL,
  BUILTIN_PROVIDERS,
  VALID_FORMATS,
  VALID_AUTH_TYPES,
  sanitizeProviderId,
  normalizeFormat,
  normalizeAuthType,
  defaultHeaderForAuthType,
  resolveAiProviders,
  getStoredSecretForProvider,
  getEnvSecretForProvider,
  resolveProviderApiKey,
  buildProviderRequest,
  extractProviderText,
  invokeAiCompletion,
  sanitizeAiSummaryText,
};
