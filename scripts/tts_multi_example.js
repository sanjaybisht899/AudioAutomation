import 'dotenv/config';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';

async function main() {
  if (!API_KEY) {
    console.error('Missing GEMINI_API_KEY');
    process.exit(1);
  }

  const prompt = `TTS the following conversation between Joe and Jane:\nJoe: How's it going today Jane?\nJane: Not too bad, how about you?`;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
  const output = path.join(__dirname, 'multi_speaker.wav');

  const payload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        multiSpeakerVoiceConfig: {
          speakerVoiceConfigs: [
            { speaker: 'Joe', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
            { speaker: 'Jane', voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } },
          ],
        },
      },
    },
  };

  const resp = await axios.post(url, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-goog-api-key': API_KEY,
    },
  });

  const data = resp.data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!data) {
    console.error('No audio data in response');
    process.exit(1);
  }
  const audioBuffer = Buffer.from(data, 'base64');
  fs.writeFileSync(path.join(__dirname, 'out.pcm'), audioBuffer);
  console.log('Wrote out.pcm (16-bit PCM @ 24kHz mono). Convert with ffmpeg:');
  console.log('ffmpeg -f s16le -ar 24000 -ac 1 -i out.pcm multi_speaker.wav');
}

main().catch((e) => {
  console.error(e.response?.data || e.message);
  process.exit(1);
});


