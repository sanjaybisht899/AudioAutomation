import 'dotenv/config';
import express from 'express';
import morgan from 'morgan';
import axios from 'axios';
import path from 'path';
import fs from 'fs';
import { promises as fsp } from 'fs';
import { fileURLToPath } from 'url';
import multer from 'multer';
import XLSX from 'xlsx';
import archiver from 'archiver';

const app = express();
const port = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_TTS_MODEL = (process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts').trim();
const TTS_SAMPLE_RATE = Number(process.env.TTS_SAMPLE_RATE || 24000);
const DEFAULT_TEMPERATURE = (process.env.DEFAULT_TTS_TEMPERATURE !== undefined)
  ? Number(process.env.DEFAULT_TTS_TEMPERATURE) : 0.2;
const DEFAULT_TOP_P = (process.env.DEFAULT_TTS_TOP_P !== undefined)
  ? Number(process.env.DEFAULT_TTS_TOP_P) : 0.95;
const DEFAULT_TOP_K = (process.env.DEFAULT_TTS_TOP_K !== undefined)
  ? Number(process.env.DEFAULT_TTS_TOP_K) : 40;

function pcmToWav(pcmBuffer, options = {}) {
  const numChannels = options.numChannels || 1;
  const sampleRate = options.sampleRate || TTS_SAMPLE_RATE;
  const bitsPerSample = options.bitsPerSample || 16;

  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const wavHeaderSize = 44;
  const dataSize = pcmBuffer.length;
  const buffer = Buffer.alloc(wavHeaderSize + dataSize);

  // RIFF identifier 'RIFF'
  buffer.write('RIFF', 0);
  // RIFF chunk length
  buffer.writeUInt32LE(36 + dataSize, 4);
  // RIFF type 'WAVE'
  buffer.write('WAVE', 8);
  // format chunk identifier 'fmt '
  buffer.write('fmt ', 12);
  // format chunk length
  buffer.writeUInt32LE(16, 16); // PCM
  // sample format (raw)
  buffer.writeUInt16LE(1, 20); // PCM = 1
  // channel count
  buffer.writeUInt16LE(numChannels, 22);
  // sample rate
  buffer.writeUInt32LE(sampleRate, 24);
  // byte rate (sample rate * block align)
  buffer.writeUInt32LE(byteRate, 28);
  // block align (channel count * bytes per sample)
  buffer.writeUInt16LE(blockAlign, 32);
  // bits per sample
  buffer.writeUInt16LE(bitsPerSample, 34);
  // data chunk identifier 'data'
  buffer.write('data', 36);
  // data chunk length
  buffer.writeUInt32LE(dataSize, 40);
  // PCM data
  pcmBuffer.copy(buffer, 44);

  return buffer;
}

function normalizeModelName(input) {
  if (!input) return '';
  let model = String(input).trim();
  if (model.startsWith('models/')) model = model.slice('models/'.length);
  const colon = model.indexOf(':');
  if (colon !== -1) model = model.slice(0, colon);
  return model;
}

app.use(morgan('dev'));
app.use(express.json({ limit: '2mb' }));
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
app.use(express.static(path.join(__dirname, '../public')));
const DOWNLOADS_DIR = path.join(__dirname, '../downloads');

async function ensureDownloadsSetup() {
  try {
    await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });
  } catch {}
}

function sanitizeBaseName(name) {
  return (name || '').toString().replace(/[^a-z0-9_\-]/gi, '_');
}

async function listDownloadedFiles() {
  try {
    const entries = await fsp.readdir(DOWNLOADS_DIR, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .filter((n) => /\.wav$/i.test(n));
  } catch {
    return [];
  }
}

ensureDownloadsSetup();
app.use('/downloads', express.static(DOWNLOADS_DIR));

function extractApiKeys(req) {
  // Prefer array from body.apiKeys; fallback to body.apiKey; fallback to env
  const body = req.body || {};
  let keys = [];
  if (Array.isArray(body.apiKeys)) {
    keys = body.apiKeys.map((k) => String(k)).filter(Boolean);
  } else if (typeof body.apiKeys === 'string') {
    // Could be JSON string or single key
    try {
      const parsed = JSON.parse(body.apiKeys);
      if (Array.isArray(parsed)) keys = parsed.map((k) => String(k)).filter(Boolean);
      else if (parsed) keys = [String(parsed)];
    } catch {
      if (body.apiKeys.trim()) keys = [body.apiKeys.trim()];
    }
  } else if (body.apiKey) {
    keys = [String(body.apiKey)];
  }
  if (!keys.length && GEMINI_API_KEY) keys = [GEMINI_API_KEY];
  return keys;
}

async function postWithFailover(url, payload, apiKeys) {
  let lastError = null;
  const keys = (apiKeys && apiKeys.length) ? apiKeys : (GEMINI_API_KEY ? [GEMINI_API_KEY] : []);
  if (!keys.length) {
    const err = new Error('No API key configured');
    err.status = 500;
    throw err;
  }
  for (const key of keys) {
    try {
      const response = await axios.post(url, payload, {
        headers: {
          'Content-Type': 'application/json',
          'X-goog-api-key': key,
        },
        validateStatus: () => true,
      });
      if (response.status < 400) return response;
      lastError = Object.assign(new Error('API error'), { response });
    } catch (e) {
      lastError = e;
    }
  }
  if (lastError) throw lastError;
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.get('/health', (req, res) => {
  res.json({ ok: true });
});

// List downloaded files (persisted)
app.get('/api/tts/downloaded', async (req, res) => {
  try {
    const files = await listDownloadedFiles();
    res.json({ files });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});

// Generate text (simple pass-through example)
app.post('/api/generate-text', async (req, res) => {
  try {
    const { prompt } = req.body || {};
    const clientKeys = extractApiKeys(req);
    if (!clientKeys.length) return res.status(500).json({ error: 'GEMINI_API_KEY not configured' });
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent`;
    const response = await postWithFailover(url, {
      contents: [
        {
          parts: [{ text: prompt }],
        },
      ],
    }, clientKeys);
    const { data } = response;
    res.json(data);
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});

// Single-speaker TTS - returns WAV bytes from base64 inlineData
app.post('/api/tts/single', async (req, res) => {
  try {
    const { text, voiceName = 'Kore', temperature, topP, topK, seed } = req.body || {};
    const clientKeys = extractApiKeys(req);
    if (!clientKeys.length) return res.status(500).json({ error: 'GEMINI_API_KEY not configured' });
    if (!text) return res.status(400).json({ error: 'Missing text' });

    // Some Gemini TTS preview models use this path; adjust as needed if your account exposes a specific TTS model.
    const modelEnv = normalizeModelName(process.env.GEMINI_TTS_MODEL || GEMINI_TTS_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelEnv)}:generateContent`;

    const payload = {
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        temperature: (temperature ?? DEFAULT_TEMPERATURE),
        topP: (topP ?? DEFAULT_TOP_P),
        topK: (topK ?? DEFAULT_TOP_K),
        ...(seed !== undefined ? { seed } : {}),
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    };

    const response = await postWithFailover(url, payload, clientKeys);

    if (response.status >= 400) {
      return res.status(response.status).json({ error: response.data });
    }

    const data = response.data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!data) return res.status(502).json({ error: 'No audio data in response' });
    const audioBuffer = Buffer.from(data, 'base64');
    const wavBuffer = pcmToWav(audioBuffer);

    const requestedBase = sanitizeBaseName(req.body?.filename || req.body?.audioBase || 'out');
    const filename = `${requestedBase}.wav`;
    try {
      await fsp.writeFile(path.join(DOWNLOADS_DIR, filename), wavBuffer);
    } catch {}

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(wavBuffer);
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});

// Multi-speaker TTS - expects `prompt` and speaker configs
app.post('/api/tts/multi', async (req, res) => {
  try {
    const { prompt, speakers, temperature, topP, topK, seed } = req.body || {};
    const clientKeys = extractApiKeys(req);
    if (!clientKeys.length) return res.status(500).json({ error: 'GEMINI_API_KEY not configured' });
    if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
    if (!Array.isArray(speakers) || speakers.length === 0) return res.status(400).json({ error: 'Missing speakers' });

    const modelEnv = normalizeModelName(process.env.GEMINI_TTS_MODEL || GEMINI_TTS_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelEnv)}:generateContent`;

    const speakerVoiceConfigs = speakers.map((s) => ({
      speaker: s.speaker,
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: s.voiceName },
      },
    }));

    const payload = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        temperature: (temperature ?? DEFAULT_TEMPERATURE),
        topP: (topP ?? DEFAULT_TOP_P),
        topK: (topK ?? DEFAULT_TOP_K),
        ...(seed !== undefined ? { seed } : {}),
        speechConfig: {
          multiSpeakerVoiceConfig: { speakerVoiceConfigs },
        },
      },
    };

    const response = await postWithFailover(url, payload, clientKeys);

    if (response.status >= 400) {
      return res.status(response.status).json({ error: response.data });
    }

    const data = response.data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!data) return res.status(502).json({ error: 'No audio data in response' });
    const audioBuffer = Buffer.from(data, 'base64');
    const wavBuffer = pcmToWav(audioBuffer);

    const requestedBase = sanitizeBaseName(req.body?.filename || req.body?.audioBase || 'out');
    const filename = `${requestedBase}.wav`;
    try {
      await fsp.writeFile(path.join(DOWNLOADS_DIR, filename), wavBuffer);
    } catch {}

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Disposition', `attachment; filename=\"${filename}\"`);
    res.send(wavBuffer);
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});

app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});

// Bulk validate: upload Excel -> returns parsed rows with basic validation
app.post('/api/tts/bulk/validate', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Missing file' });
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'No rows found' });

    const out = [];
    let allValid = true;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const entry = {
        index: i + 1,
        audioBase: (r.audio || r.filename || `row_${i + 1}`).toString(),
        text: String(r.text || ''),
        textPreview: String(r.text || '').slice(0, 80),
        voiceName: String(r.voiceName || r.voice || '').trim() || 'Kore',
        style: String(r.style || '').trim(),
        temperature: r.temperature,
        topP: r.topP,
        topK: r.topK,
        seed: r.seed,
        errors: [],
      };

      if (!String(r.text || '').trim()) entry.errors.push('Missing text');
      const numericFields = ['temperature', 'topP', 'topK', 'seed'];
      for (const f of numericFields) {
        if (r[f] !== '' && r[f] !== undefined && r[f] !== null) {
          const n = Number(r[f]);
          if (Number.isNaN(n)) entry.errors.push(`Invalid ${f}`);
          else entry[f] = n;
        }
      }
      if (entry.topP !== undefined && (entry.topP < 0 || entry.topP > 1)) entry.errors.push('topP must be 0..1');
      if (entry.temperature !== undefined && entry.temperature < 0) entry.errors.push('temperature must be >= 0');
      if (entry.topK !== undefined && entry.topK < 0) entry.errors.push('topK must be >= 0');

      if (entry.errors.length) allValid = false;
      out.push(entry);
    }

    res.json({ valid: allValid, rows: out });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});

// Bulk TTS: upload Excel -> returns zip of PCM files
app.post('/api/tts/bulk', upload.single('file'), async (req, res) => {
  try {
    // Accept apiKeys from form field as JSON or newline string
    const bodyKeys = req.body?.apiKeys;
    let clientKeys = [];
    if (Array.isArray(bodyKeys)) clientKeys = bodyKeys;
    else if (typeof bodyKeys === 'string') {
      try {
        const parsed = JSON.parse(bodyKeys);
        if (Array.isArray(parsed)) clientKeys = parsed;
        else if (parsed) clientKeys = [String(parsed)];
      } catch {
        const split = bodyKeys.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (split.length) clientKeys = split;
      }
    }
    if (!clientKeys.length && GEMINI_API_KEY) clientKeys = [GEMINI_API_KEY];
    if (!clientKeys.length) return res.status(500).json({ error: 'GEMINI_API_KEY not configured' });
    if (!req.file) return res.status(400).json({ error: 'Missing file' });
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: '' });
    if (!Array.isArray(rows) || rows.length === 0) return res.status(400).json({ error: 'No rows found' });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="tts_bulk.zip"');
    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.on('error', (err) => { throw err; });
    archive.pipe(res);

    const modelEnv = normalizeModelName(process.env.GEMINI_TTS_MODEL || GEMINI_TTS_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelEnv)}:generateContent`;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const textRaw = String(r.text || '').trim();
      const style = String(r.style || '').trim();
      const voiceName = String(r.voiceName || r.voice || 'Kore').trim();
      const seed = r.seed !== '' ? Number(r.seed) : undefined;
      const temperature = r.temperature !== '' ? Number(r.temperature) : undefined;
      const topP = r.topP !== '' ? Number(r.topP) : undefined;
      const topK = r.topK !== '' ? Number(r.topK) : undefined;
      if (!textRaw) continue;
      const text = style ? `Say in a ${style} style: ${textRaw}` : textRaw;

      const payload = {
        contents: [{ parts: [{ text }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          temperature: (temperature ?? DEFAULT_TEMPERATURE),
          topP: (topP ?? DEFAULT_TOP_P),
          topK: (topK ?? DEFAULT_TOP_K),
          ...(seed !== undefined ? { seed } : {}),
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName },
            },
          },
        },
      };

      const response = await postWithFailover(url, payload, clientKeys);

      if (response.status >= 400) {
        const errFile = `row_${i + 1}_error.txt`;
        archive.append(JSON.stringify(response.data, null, 2), { name: errFile });
        continue;
      }

      const data = response.data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!data) {
        archive.append('No audio data', { name: `row_${i + 1}_error.txt` });
        continue;
      }
      const audioBuffer = Buffer.from(data, 'base64');
      const wavBuffer = pcmToWav(audioBuffer);
      const baseName = sanitizeBaseName((r.audio || r.filename || `row_${i + 1}`).toString());
      const fileName = `${baseName}.wav`;
      archive.append(wavBuffer, { name: fileName });
      try {
        await fsp.writeFile(path.join(DOWNLOADS_DIR, fileName), wavBuffer);
      } catch {}
    }

    await archive.finalize();
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({ error: err.response?.data || err.message });
  }
});


