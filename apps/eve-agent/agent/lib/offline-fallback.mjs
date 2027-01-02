/**
 * Runtime mode resolution, optional free-tier cloud LLM configuration, and graceful offline fallback
 * helpers shared between Eve's model layer (`agent/lib/model.ts`) and the Hostinger Node.js 24
 * entrypoint (`hostinger-entry.cjs`). Zero external dependencies.
 */

export const DEFAULT_LOCAL_URL = 'http://127.0.0.1:18090/v1';
export const DEFAULT_LOCAL_MODEL = 'pack-of-pups-exact';

const CLOUD_DEFAULTS = {
  openrouter: {
    url: 'https://openrouter.ai/api/v1',
    model: 'openrouter/free',
  },
  groq: {
    url: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
};

function trimUrl(raw) {
  return raw.trim().replace(/\/+$/, '');
}

function inferCloudDefaultsFromKeyOrUrl(apiKey, explicitUrl) {
  const url = explicitUrl ? trimUrl(explicitUrl) : '';
  if (url) {
    if (/groq\.com/i.test(url)) return { url, model: CLOUD_DEFAULTS.groq.model };
    if (/generativelanguage\.googleapis\.com/i.test(url)) return { url, model: CLOUD_DEFAULTS.gemini.model };
    if (/openrouter\.ai/i.test(url)) return { url, model: CLOUD_DEFAULTS.openrouter.model };
    return { url, model: CLOUD_DEFAULTS.openrouter.model };
  }
  if (/^gsk_/i.test(apiKey)) return CLOUD_DEFAULTS.groq;
  if (/^AIza/.test(apiKey)) return CLOUD_DEFAULTS.gemini;
  return CLOUD_DEFAULTS.openrouter;
}

/**
 * Resolves Eve's runtime mode from environment variables.
 *
 * Precedence:
 * 1. Cloud LLM key slot (`EVE_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`) -> `mode: "cloud"`
 *    (even if `EVE_OFFLINE_FALLBACK=true` was left set, pasting a key immediately activates cloud mode).
 * 2. Explicit `EVE_OFFLINE_FALLBACK=true|1|yes` with no cloud key -> `mode: "offline-fallback"`.
 * 3. Default local Mac mini Model Guard (`EVE_MODEL_URL` / `EVE_BIONIC_URL` / `127.0.0.1:18090/v1`) -> `mode: "local"`.
 */
export function resolveRuntimeConfig(env = process.env) {
  const explicitUrl = env.EVE_MODEL_URL?.trim() || '';
  const legacyUrl = env.EVE_BIONIC_URL?.trim() || '';
  const rawOffline = env.EVE_OFFLINE_FALLBACK?.trim().toLowerCase() || '';
  const offlineExplicit = rawOffline === 'true' || rawOffline === '1' || rawOffline === 'yes';
  const offlineDisabled = rawOffline === 'false' || rawOffline === '0' || rawOffline === 'no';

  const eveKey = env.EVE_API_KEY?.trim() || '';
  const openRouterKey = env.OPENROUTER_API_KEY?.trim() || '';
  const groqKey = env.GROQ_API_KEY?.trim() || '';
  const geminiKey = env.GEMINI_API_KEY?.trim() || '';

  if (eveKey) {
    const inferred = inferCloudDefaultsFromKeyOrUrl(eveKey, explicitUrl);
    return {
      mode: 'cloud',
      provider: 'custom',
      apiKey: eveKey,
      modelUrl: explicitUrl ? trimUrl(explicitUrl) : inferred.url,
      defaultModel: inferred.model,
      offlineExplicit,
      allowUnreachableFallback: false,
    };
  }
  if (openRouterKey) {
    return {
      mode: 'cloud',
      provider: 'openrouter',
      apiKey: openRouterKey,
      modelUrl: explicitUrl ? trimUrl(explicitUrl) : CLOUD_DEFAULTS.openrouter.url,
      defaultModel: CLOUD_DEFAULTS.openrouter.model,
      offlineExplicit,
      allowUnreachableFallback: false,
    };
  }
  if (groqKey) {
    return {
      mode: 'cloud',
      provider: 'groq',
      apiKey: groqKey,
      modelUrl: explicitUrl ? trimUrl(explicitUrl) : CLOUD_DEFAULTS.groq.url,
      defaultModel: CLOUD_DEFAULTS.groq.model,
      offlineExplicit,
      allowUnreachableFallback: false,
    };
  }
  if (geminiKey) {
    return {
      mode: 'cloud',
      provider: 'gemini',
      apiKey: geminiKey,
      modelUrl: explicitUrl ? trimUrl(explicitUrl) : CLOUD_DEFAULTS.gemini.url,
      defaultModel: CLOUD_DEFAULTS.gemini.model,
      offlineExplicit,
      allowUnreachableFallback: false,
    };
  }

  const localUrl = trimUrl(explicitUrl || legacyUrl || DEFAULT_LOCAL_URL);
  if (offlineExplicit) {
    return {
      mode: 'offline-fallback',
      provider: null,
      apiKey: undefined,
      modelUrl: localUrl,
      defaultModel: DEFAULT_LOCAL_MODEL,
      offlineExplicit: true,
      allowUnreachableFallback: true,
    };
  }

  return {
    mode: 'local',
    provider: null,
    apiKey: undefined,
    modelUrl: localUrl,
    defaultModel: DEFAULT_LOCAL_MODEL,
    offlineExplicit: false,
    allowUnreachableFallback: !offlineDisabled,
  };
}

/**
 * Strips the English `[NetBench context]...\n\n` prefix prepended by the web client so language
 * detection inspects only the user's own prompt text.
 */
export function extractUserText(rawMessage) {
  let text = '';
  if (typeof rawMessage === 'string') {
    text = rawMessage;
  } else if (Array.isArray(rawMessage)) {
    text = rawMessage
      .filter((part) => part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[NetBench context]')) {
    const sep = trimmed.indexOf('\n\n');
    return sep >= 0 ? trimmed.slice(sep + 2).trim() : '';
  }
  return trimmed;
}

const SPANISH_DIACRITIC_RE = /[¿¡ñáéíóúü]/i;
const SPANISH_WORD_RE =
  /\b(hola|buenas|gracias|ayuda|ayudame|explica|explicame|arregla|arreglalo|repara|corrige|soluciona|falla|fallo|funciona|puedes|puede|quiero|necesito|crea|crear|construye|hazme|hacer|paquete|paquetes|enrutamiento|subred|interfaz|conectividad|revisa|comprueba|verifica|configura|configuracion|laboratorio|dispositivo|dispositivos|puerta|enlace|problema|estado|porque|como|donde|cual|cuando|quien|tiene|tienen|estan|pero|tambien|ahora|entre|desde|hacia|sobre|todos|todas|este|esta|esto|estos|estas|los|las|una|unos|unas|por|que|para)\b/i;
const ENGLISH_WORD_RE =
  /\b(hello|hi|hey|please|help|explain|fix|repair|why|how|what|where|which|when|who|does|can|could|would|should|broken|failing|fails|failed|working|works|build|create|check|show|device|devices|packet|packets|routing|subnet|gateway|interface|cannot|reach|thanks|thank|pinging|ping)\b/i;

/** Detects Spanish (`es`) vs English (`en`) from the user's text (ignoring `[NetBench context]`). */
export function detectLanguage(rawMessage, acceptLanguage = '') {
  const userText = extractUserText(rawMessage);
  if (userText) {
    if (SPANISH_DIACRITIC_RE.test(userText)) return 'es';
    if (SPANISH_WORD_RE.test(userText)) return 'es';
    if (ENGLISH_WORD_RE.test(userText)) return 'en';
  }
  if (typeof acceptLanguage === 'string' && /^es\b/i.test(acceptLanguage.trim())) return 'es';
  return 'en';
}

const FALLBACK_MESSAGES = {
  es: [
    '**Eve IA está en pausa temporalmente**',
    '',
    'El modelo de IA local de Eve corría en el Mac mini de Cristian, que ya ha sido retirado, por lo que las respuestas del asistente de IA están pausadas por ahora.',
    '',
    '**Todo lo demás en NetBench sigue 100% activo e interactivo:**',
    '- Los 48 laboratorios integrados (modelos, ejercicios, pistas y soluciones oficiales)',
    '- Simulación completa de red, edición de topologías e inspección de paquetes',
    '- Terminales CLI Linux y estilo Cisco por dispositivo, `Check` y `Trace` / diagnóstico',
    '',
    'Eve puede reactivarse en cualquier momento configurando una clave opcional de LLM en la nube (`EVE_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY` u `OPENROUTER_API_KEY`) en el servidor.',
  ].join('\n'),
  en: [
    '**Eve AI is currently paused**',
    '',
    "Eve's local AI model previously ran on Cristian's Mac mini, which has been retired, so AI chat responses are paused for now.",
    '',
    '**Everything else in NetBench is 100% live and interactive:**',
    '- All 48 built-in labs (models, exercises, hints, and official solutions)',
    '- Full discrete-event network simulation, topology editing, and packet inspection',
    '- Per-device Linux and Cisco-like CLI terminals, `Check`, and `Trace` / `Troubleshoot`',
    '',
    'Eve can be re-enabled anytime by configuring an optional cloud LLM API key (`EVE_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`, or `OPENROUTER_API_KEY`) on the server.',
  ].join('\n'),
};

/** Friendly markdown message matching the user's language (`es` or `en`), formatted for `eve-markdown.ts`. */
export function offlineFallbackReply(rawMessage, acceptLanguage = '') {
  const lang = detectLanguage(rawMessage, acceptLanguage);
  return FALLBACK_MESSAGES[lang];
}

/** Extracts the latest user message and stream flag from an OpenAI `/chat/completions` JSON request body. */
export function parseChatCompletionBody(rawBody) {
  if (typeof rawBody !== 'string') return { userMessage: '', stream: false, model: 'offline-fallback' };
  try {
    const parsed = JSON.parse(rawBody);
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    let userMessage = '';
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg && msg.role === 'user') {
        userMessage = msg.content ?? '';
        break;
      }
    }
    return {
      userMessage,
      stream: Boolean(parsed?.stream),
      model: typeof parsed?.model === 'string' && parsed.model ? parsed.model : 'offline-fallback',
    };
  } catch {
    return { userMessage: '', stream: false, model: 'offline-fallback' };
  }
}

/**
 * Builds a valid OpenAI Chat Completions HTTP 200 response (SSE when `stream: true`, JSON otherwise)
 * so `@ai-sdk/openai-compatible` and Eve stream the offline fallback message natively without errors.
 */
export function createSyntheticChatResponse(rawBody, acceptLanguage = '') {
  const { userMessage, stream, model } = parseChatCompletionBody(rawBody);
  const content = offlineFallbackReply(userMessage, acceptLanguage);
  const created = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-offline-${created}`;

  if (stream) {
    const chunk1 = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    };
    const chunk2 = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
    const sse = `data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`;
    return new Response(sse, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  return new Response(
    JSON.stringify({
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    },
  );
}
