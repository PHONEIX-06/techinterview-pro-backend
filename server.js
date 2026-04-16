const express = require('express');
const cors    = require('cors');
const fetch   = require('node-fetch');
require('dotenv').config();

// AWS SDK
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app  = express();
const PORT = process.env.PORT || 3001;

// ── AWS S3 Client ──────────────────────────────────────────────────────────
const s3 = new S3Client({
  region: process.env.AWS_REGION || 'ap-south-1',
  credentials: {
    accessKeyId:     process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});
const BUCKET = process.env.AWS_S3_BUCKET || 'techinterview-pro-recordings';

// ── Middleware ─────────────────────────────────────────────────────────────
app.use(cors({ origin: '*', methods: ['GET','POST','OPTIONS'], allowedHeaders: ['Content-Type'] }));
app.use(express.json({ limit: '100mb' })); // large for video uploads

const GEMINI_KEY    = process.env.GEMINI_API_KEY;
const GEMINI_MODELS = [
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent',
  'https://generativelanguage.googleapis.com/v1/models/gemini-1.5-flash:generateContent',
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent',
];

// ── Health ─────────────────────────────────────────────────────────────────
app.get('/',       (req, res) => res.json({ status: 'ok', service: 'TechInterview Pro Backend' }));
app.get('/health', (req, res) => res.json({
  status: 'ok',
  gemini: !!GEMINI_KEY,
  aws:    !!(process.env.AWS_ACCESS_KEY_ID),
  timestamp: new Date().toISOString(),
}));

// ── Gemini AI Proxy ────────────────────────────────────────────────────────
app.post('/api/gemini', async (req, res) => {
  const { prompt } = req.body;
  if (!prompt)      return res.status(400).json({ error: 'prompt is required' });
  if (!GEMINI_KEY)  return res.status(500).json({ error: 'GEMINI_API_KEY not set' });

  for (const endpoint of GEMINI_MODELS) {
    try {
      const response = await fetch(`${endpoint}?key=${GEMINI_KEY}`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 1024 },
        }),
      });
      const modelName = endpoint.split('/models/')[1].split(':')[0];
      if (response.status === 404 || response.status === 400) continue;
      const data = await response.json();
      if (!response.ok) {
        const msg = data?.error?.message || '';
        if (msg.includes('quota') || msg.includes('RESOURCE_EXHAUSTED'))
          return res.status(429).json({ error: 'Quota exceeded. Wait 1 minute.' });
        continue;
      }
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) return res.json({ text, model: modelName });
    } catch {}
  }
  return res.status(503).json({ error: 'All Gemini models failed' });
});

// ── Piston Code Execution ──────────────────────────────────────────────────
app.post('/api/execute', async (req, res) => {
  const { language, filename, code } = req.body;
  if (!language || !code) return res.status(400).json({ error: 'language and code required' });

  const pistonLang = language === 'cpp' ? 'c++' : language;
  try {
    let version = '*';
    try {
      const rtRes = await fetch('https://emkc.org/api/v2/piston/runtimes');
      if (rtRes.ok) {
        const runtimes = await rtRes.json();
        const rt = runtimes.find(r => r.language === pistonLang);
        if (rt) version = rt.version;
      }
    } catch {}

    const response = await fetch('https://emkc.org/api/v2/piston/execute', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: pistonLang, version,
        files: [{ name: filename || 'main', content: code }],
      }),
    });
    if (!response.ok) {
      const err = await response.text();
      return res.status(500).json({ error: `Piston: ${err}` });
    }
    return res.json(await response.json());
  } catch (err) {
    return res.status(503).json({ error: `Execution failed: ${err.message}` });
  }
});

// ── AWS S3: Get presigned upload URL ───────────────────────────────────────
// Frontend calls this to get a URL, then uploads directly to S3
app.post('/api/recording/upload-url', async (req, res) => {
  const { filename, contentType = 'video/webm', sessionId } = req.body;
  if (!filename) return res.status(400).json({ error: 'filename is required' });

  const key = `recordings/${sessionId || Date.now()}/${filename}`;

  try {
    const command = new PutObjectCommand({
      Bucket:      BUCKET,
      Key:         key,
      ContentType: contentType,
    });
    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 3600 }); // 1 hour
    const publicUrl = `https://${BUCKET}.s3.${process.env.AWS_REGION || 'ap-south-1'}.amazonaws.com/${key}`;

    console.log(`[S3] Upload URL created for: ${key}`);
    return res.json({ uploadUrl, publicUrl, key });
  } catch (err) {
    console.error('[S3] Upload URL error:', err.message);
    return res.status(500).json({ error: `S3 error: ${err.message}` });
  }
});

// ── AWS S3: Get presigned download URL ────────────────────────────────────
app.post('/api/recording/download-url', async (req, res) => {
  const { key } = req.body;
  if (!key) return res.status(400).json({ error: 'key is required' });

  try {
    const command = new GetObjectCommand({ Bucket: BUCKET, Key: key });
    const downloadUrl = await getSignedUrl(s3, command, { expiresIn: 86400 }); // 24 hours
    return res.json({ downloadUrl });
  } catch (err) {
    return res.status(500).json({ error: `S3 error: ${err.message}` });
  }
});

// ── AWS S3: List recordings ────────────────────────────────────────────────
app.get('/api/recording/list', async (req, res) => {
  const { ListObjectsV2Command } = require('@aws-sdk/client-s3');
  try {
    const command = new ListObjectsV2Command({
      Bucket: BUCKET,
      Prefix: 'recordings/',
    });
    const data = await s3.send(command);
    const recordings = (data.Contents || []).map(obj => ({
      key:          obj.Key,
      filename:     obj.Key.split('/').pop(),
      size:         obj.Size,
      lastModified: obj.LastModified,
      url: `https://${BUCKET}.s3.${process.env.AWS_REGION || 'ap-south-1'}.amazonaws.com/${obj.Key}`,
    }));
    return res.json({ recordings });
  } catch (err) {
    return res.status(500).json({ error: `S3 error: ${err.message}` });
  }
});

app.listen(PORT, () => {
  console.log(`\n✅ TechInterview Pro Backend — port ${PORT}`);
  console.log(`   Gemini: ${GEMINI_KEY         ? '✓' : '✗ missing'}`);
  console.log(`   AWS S3: ${process.env.AWS_ACCESS_KEY_ID ? '✓' : '✗ missing'}\n`);
});
