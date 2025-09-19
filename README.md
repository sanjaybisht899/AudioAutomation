;# Gemini Audio Backend Starter

Minimal Node.js/Express backend to generate audio using Google Gemini.

## Prerequisites
- Node.js >= 18.17
- A Gemini API key

## Setup
1. Create a `.env` file:

```
GEMINI_API_KEY=your_key_here
# Optional: choose a TTS-capable model when available to you
GEMINI_TTS_MODEL=gemini-2.0-flash-exp
PORT=3000
```

2. Install dependencies:

```
npm install
```

3. Start the server:

```
npm run dev
```

Test health:

```
curl http://localhost:3000/health
```

## Generate text (proxy example)
```
curl -s http://localhost:3000/api/generate-text \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Explain how AI works in a few words"}' | jq
```

## Generate audio
Single-speaker endpoint returns WAV bytes. Save to file:

```
curl -s http://localhost:3000/api/tts/single \
  -H "Content-Type: application/json" \
  -d '{"text":"Say cheerfully: Have a wonderful day!","voiceName":"Kore"}' \
  --output single.wav
```

Multi-speaker endpoint:

```
curl -s http://localhost:3000/api/tts/multi \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "TTS the following conversation between Joe and Jane:\nJoe: How\'s it going today Jane?\nJane: Not too bad, how about you?",
    "speakers": [
      {"speaker":"Joe","voiceName":"Kore"},
      {"speaker":"Jane","voiceName":"Puck"}
    ]
  }' \
  --output multi.wav
```

## Example scripts
- Text:
```
npm run text:example -- "Explain how AI works in a few words"
```
- TTS to file:
```
npm run tts:example -- "Hello from Gemini TTS"
```
 - Multi-speaker to file:
```
npm run tts:multi
```

## Notes
- TTS request fields can vary between preview and GA models. Adjust `GEMINI_TTS_MODEL`, `speechConfig`, and `generationConfig` to match your access and the latest docs.
- Never commit your `.env`.
