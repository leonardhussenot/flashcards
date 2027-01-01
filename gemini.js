// Client-side Gemini API helper (BYOK stored strictly in local device storage)
// Uses 'gemini-flash-lite-latest' + minimal thinking for ultra-low latency,
// with automatic ListModels self-healing if any model ID ever returns 404.

const API_KEY_STORAGE = 'gemini_api_key';
const MODEL_CACHE_STORAGE = 'gemini_fast_model_v2';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MODEL = 'gemini-flash-lite-latest';

const EXCLUDED_MODEL_KEYWORDS = [
  'tts',
  'imagen',
  'image-generation',
  '-image',
  'veo',
  'embedding',
  'aqa',
  'audio',
  'live',
  'robotics',
  'computer-use',
  'thinking-exp'
];

export function getGeminiApiKey() {
  try {
    return (localStorage.getItem(API_KEY_STORAGE) || '').trim();
  } catch {
    return '';
  }
}

export function setGeminiApiKey(key) {
  try {
    const cleaned = String(key || '').trim();
    if (cleaned) {
      localStorage.setItem(API_KEY_STORAGE, cleaned);
    } else {
      localStorage.removeItem(API_KEY_STORAGE);
      localStorage.removeItem(MODEL_CACHE_STORAGE);
    }
  } catch {
    // Ignore storage errors
  }
}

export function hasGeminiApiKey() {
  return getGeminiApiKey().length > 0;
}

function getCachedModel() {
  try {
    return (localStorage.getItem(MODEL_CACHE_STORAGE) || '').trim() || DEFAULT_MODEL;
  } catch {
    return DEFAULT_MODEL;
  }
}

function setCachedModel(modelId) {
  try {
    if (modelId) {
      localStorage.setItem(MODEL_CACHE_STORAGE, modelId);
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Ranks available ListModels entries to pick the fastest multimodal Flash-Lite
 * (or standard Flash fallback) model.
 */
export function pickBestFlashModel(modelsList, failedModel = '') {
  if (!Array.isArray(modelsList)) return null;

  const candidates = [];
  for (const m of modelsList) {
    const rawName = String(m?.name || '');
    const id = rawName.replace(/^models\//, '');
    if (!id || id === failedModel) continue;

    const methods = m?.supportedGenerationMethods || [];
    if (!methods.includes('generateContent')) continue;
    if (!id.startsWith('gemini-')) continue;

    const lower = id.toLowerCase();
    if (EXCLUDED_MODEL_KEYWORDS.some((kw) => lower.includes(kw))) continue;

    const verMatch = lower.match(/^gemini-(\d+(?:\.\d+)?)/);
    const version = verMatch ? parseFloat(verMatch[1]) : 0;

    const isFlash = lower.includes('flash');
    const isLite = lower.includes('lite');
    const isPreview = lower.includes('preview') || lower.includes('exp');
    const isLiteLatestAlias = lower === 'gemini-flash-lite-latest';
    const isFlashLatestAlias = lower === 'gemini-flash-latest';

    // Prefer Flash-Lite first for speed & high free-tier quota, then standard Flash
    let score = 0;
    if (isFlash && isLite) score += 1200;
    else if (isFlash) score += 950;
    else score += 300;

    if (isLiteLatestAlias) score += 160;
    else if (isFlashLatestAlias) score += 120;
    if (!isPreview) score += 80;
    score += version * 20;

    candidates.push({ id, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length > 0 ? candidates[0].id : null;
}

async function discoverActiveModel(apiKey, failedModel = '') {
  const res = await fetch(`${API_BASE}/models?pageSize=100`, {
    method: 'GET',
    headers: { 'x-goog-api-key': apiKey }
  });
  if (!res.ok) return null;
  const data = await res.json();
  return pickBestFlashModel(data?.models || [], failedModel);
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.readAsDataURL(file);
  });
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image decode failed'));
    img.src = url;
  });
}

/**
 * Downscales high-res iPhone photos (HEIC/JPEG/PNG) on-device to a razor-sharp
 * ~2048px JPEG (~350-480 KB, aligned with Gemini's 768px OCR tiling) using high-quality resampling.
 */
export async function prepareImageForGemini(file, maxEdge = 2048, quality = 0.88) {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('Invalid image dimensions');

    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const commaIdx = dataUrl.indexOf(',');
    return {
      base64: dataUrl.slice(commaIdx + 1),
      mimeType: 'image/jpeg'
    };
  } catch {
    const rawDataUrl = await readFileAsDataUrl(file);
    const commaIdx = rawDataUrl.indexOf(',');
    if (commaIdx === -1) {
      throw new Error('Could not encode image');
    }
    return {
      base64: rawDataUrl.slice(commaIdx + 1),
      mimeType: file.type || 'image/jpeg'
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function sendGenerateRequest(
  apiKey,
  modelId,
  parts,
  temperature,
  { thinkingMode = 'minimal', highResMedia = false } = {}
) {
  const generationConfig = { temperature };
  if (thinkingMode === 'minimal') {
    generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  }
  if (highResMedia) {
    generationConfig.mediaResolution = 'MEDIA_RESOLUTION_HIGH';
  }

  return fetch(`${API_BASE}/models/${encodeURIComponent(modelId)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig
    })
  });
}

/**
 * Calls Gemini Flash-Lite directly from the browser with minimal thinking overhead.
 * Automatically falls back if thinkingLevel isn't supported or if a model ID returns 404.
 */
export async function generateWithGemini({
  prompt,
  images = [],
  imageBase64 = null,
  mimeType = 'image/jpeg',
  temperature = 0.4
}) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('NO_API_KEY');
  }

  const parts = [];
  for (const img of images) {
    if (img && img.base64) {
      parts.push({
        inline_data: {
          mime_type: img.mimeType || 'image/jpeg',
          data: img.base64
        }
      });
    }
  }
  if (imageBase64) {
    parts.push({
      inline_data: {
        mime_type: mimeType,
        data: imageBase64
      }
    });
  }
  parts.push({ text: prompt });

  const hasImages = parts.some((p) => Boolean(p.inline_data));
  const reqOpts = { thinkingMode: 'minimal', highResMedia: hasImages };

  let modelId = getCachedModel();
  let response;

  try {
    response = await sendGenerateRequest(apiKey, modelId, parts, temperature, reqOpts);

    // Self-heal if model ID was retired (404 Not Found)
    if (response.status === 404) {
      const discovered = await discoverActiveModel(apiKey, modelId);
      if (discovered) {
        modelId = discovered;
        setCachedModel(discovered);
        response = await sendGenerateRequest(apiKey, modelId, parts, temperature, reqOpts);
      }
    }

    // Fallback if a model variant rejects thinkingLevel or mediaResolution (400 Bad Request)
    if (response.status === 400) {
      const clone = response.clone();
      const errJson = await clone.json().catch(() => null);
      const msg = String(errJson?.error?.message || '').toLowerCase();
      if (msg.includes('thinking') || msg.includes('media')) {
        response = await sendGenerateRequest(apiKey, modelId, parts, temperature, {
          thinkingMode: msg.includes('thinking') ? 'none' : 'minimal',
          highResMedia: msg.includes('media') ? false : hasImages
        });
      }
    }
  } catch {
    throw new Error('Network error — check your internet connection');
  }

  if (!response.ok) {
    let apiMsg = '';
    try {
      const errBody = await response.json();
      apiMsg = errBody?.error?.message || '';
    } catch {
      // Ignore non-JSON error body
    }

    if (response.status === 401 || response.status === 403 || apiMsg.toLowerCase().includes('api key')) {
      throw new Error('Invalid Gemini API key — check the key icon on the menu');
    }
    if (response.status === 429) {
      throw new Error('Free-tier rate limit reached — wait ~30s and try again');
    }
    throw new Error(
      apiMsg
        ? `Gemini error (${response.status}): ${apiMsg.slice(0, 90)}`
        : `Gemini API error (${response.status})`
    );
  }

  const data = await response.json();
  const outParts = data?.candidates?.[0]?.content?.parts || [];
  const text = outParts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();

  if (!text) {
    throw new Error('Gemini returned an empty response');
  }

  return text;
}
