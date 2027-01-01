// Client-side Gemini API helper (BYOK stored strictly in local device storage)

const API_KEY_STORAGE = 'gemini_api_key';
const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';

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
    }
  } catch {
    // Ignore storage errors
  }
}

export function hasGeminiApiKey() {
  return getGeminiApiKey().length > 0;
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
 * Downscales high-res iPhone photos (HEIC/JPEG/PNG) on-device to a crisp ~1600px JPEG
 * so uploads are fast (~250 KB) and light on free-tier token limits.
 * @returns {Promise<{ base64: string, mimeType: string }>}
 */
export async function prepareImageForGemini(file, maxEdge = 1600, quality = 0.84) {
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
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const commaIdx = dataUrl.indexOf(',');
    return {
      base64: dataUrl.slice(commaIdx + 1),
      mimeType: 'image/jpeg'
    };
  } catch {
    // Fallback: send raw file bytes if browser cannot canvas-decode format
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

/**
 * Calls Gemini 2.5 Flash directly from the browser using the locally stored API key.
 */
export async function generateWithGemini({
  prompt,
  imageBase64 = null,
  mimeType = 'image/jpeg',
  temperature = 0.4
}) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('NO_API_KEY');
  }

  const parts = [];
  if (imageBase64) {
    parts.push({
      inline_data: {
        mime_type: mimeType,
        data: imageBase64
      }
    });
  }
  parts.push({ text: prompt });

  let response;
  try {
    response = await fetch(GEMINI_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature }
      })
    });
  } catch {
    throw new Error('Network error — check your internet connection');
  }

  if (!response.ok) {
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      throw new Error('Invalid Gemini API key — tap the key icon on the menu');
    }
    if (response.status === 429) {
      throw new Error('Free-tier rate limit reached — wait ~30s and try again');
    }
    throw new Error(`Gemini API error (${response.status})`);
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
