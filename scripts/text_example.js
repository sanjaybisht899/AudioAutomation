import 'dotenv/config';
import axios from 'axios';

const API_KEY = process.env.GEMINI_API_KEY || '';

async function main() {
  if (!API_KEY) {
    console.error('Missing GEMINI_API_KEY');
    process.exit(1);
  }
  const prompt = process.argv.slice(2).join(' ') || 'Explain how AI works in a few words';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent`;
  const { data } = await axios.post(
    url,
    {
      contents: [
        {
          parts: [{ text: prompt }],
        },
      ],
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'X-goog-api-key': API_KEY,
      },
    }
  );
  console.log(JSON.stringify(data, null, 2));
}

main().catch((e) => {
  console.error(e.response?.data || e.message);
  process.exit(1);
});


