import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT) || 5000;
const maxFileSize = Number(process.env.MAX_FILE_SIZE) || 50 * 1024 * 1024;
const maxTotalSize = Number(process.env.MAX_TOTAL_UPLOAD_SIZE) || 100 * 1024 * 1024;
const pythonServiceUrl = (process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
const uploadDir = process.env.UPLOAD_DIR || path.join(os.tmpdir(), 'pdfmaster-uploads');
fs.mkdirSync(uploadDir, { recursive: true });
app.disable('x-powered-by');
app.set('trust proxy', 1);
const allowedOrigins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map(value => value.trim()).filter(Boolean);
app.use(cors({ origin(origin, callback) { if (!origin || allowedOrigins.includes(origin)) return callback(null, true); return callback(new Error('Origin is not allowed by CORS.')); }, methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type'], maxAge: 600 }));
app.use(express.json({ limit: '1mb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: true, legacyHeaders: false }));
app.get('/healthz', (_req, res) => res.json({ status: 'ok', service: 'pdfmaster-node' }));
app.get('/api/health', async (_req, res) => {
  try { const response = await fetch(`${pythonServiceUrl}/healthz`, { signal: AbortSignal.timeout(5000) }); if (!response.ok) throw new Error('Python processor health check failed.'); const python = await response.json(); return res.json({ status: 'ok', service: 'pdfmaster-api', python }); }
  catch { return res.status(503).json({ status: 'degraded', service: 'pdfmaster-api', error: 'Python processing service is unavailable.' }); }
});
const upload = multer({ dest: uploadDir, limits: { fileSize: maxFileSize, files: 10, fields: 30, fieldSize: 1024 * 1024 } });
const cleanupUploads = files => Promise.all((files || []).map(file => fs.promises.unlink(file.path).catch(() => {})));
app.post('/api/files/validate', upload.array('files', 10), async (req, res) => { await cleanupUploads(req.files); res.status(501).json({ error: 'Server processing is not enabled for this operation. Use supported browser-side PDF tools.' }); });
app.post('/api/process/:id', upload.array('files', 10), async (req, res) => {
  const files = req.files || [];
  try {
    if (!files.length) return res.status(400).json({ error: 'Choose a file first.' });
    if (files.reduce((total, file) => total + file.size, 0) > maxTotalSize) return res.status(413).json({ error: `Combined upload exceeds the ${Math.round(maxTotalSize / 1024 / 1024)} MiB request limit.` });
    const office = new Map([['word-to-pdf', ['doc', 'docx']], ['excel-to-pdf', ['xls', 'xlsx']], ['powerpoint-to-pdf', ['ppt', 'pptx']], ['html-to-pdf', ['html', 'htm']]]);
    const allowed = new Set(['protect', 'unlock', 'redact', 'sign', 'forms', 'compress', 'repair', ...office.keys()]);
    if (!allowed.has(req.params.id)) return res.status(400).json({ error: 'This processor is not available.' });
    const started = performance.now();
    if (office.has(req.params.id)) {
      const file = files[0];
      const ext = path.extname(file.originalname || '').slice(1).toLowerCase();
      if (files.length !== 1 || !office.get(req.params.id).includes(ext)) return res.status(400).json({ error: 'This conversion requires one supported Office or HTML file.' });
      const job = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfmaster-office-'));
      const input = path.join(job, `input.${ext}`), output = path.join(job, 'input.pdf');
      await fs.promises.copyFile(file.path, input);
      const bin = process.env.LIBREOFFICE_BIN || 'soffice';
      const child = spawn(bin, ['--headless', '--convert-to', 'pdf', '--outdir', job, input], { windowsHide: true });
      let stderr = '';
      const timer = setTimeout(() => child.kill(), Number(process.env.PROCESSING_TIMEOUT_MS) || 120000);
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', () => { clearTimeout(timer); fs.rm(job, { recursive: true, force: true }); if (!res.headersSent) res.status(503).json({ error: 'LibreOffice is unavailable on this Node service.' }); });
      child.on('close', async code => { clearTimeout(timer); if (res.headersSent) return; try { if (code !== 0 || !fs.existsSync(output)) throw new Error(stderr.slice(-300) || 'LibreOffice did not create a PDF.'); const bytes = await fs.promises.readFile(output); if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('LibreOffice output failed PDF validation.'); res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${path.parse(file.originalname).name}.pdf"`); res.setHeader('X-PDFMaster-Upload-Ms', (performance.now() - started).toFixed(1)); res.send(bytes); } catch (error) { res.status(422).json({ error: error.message }); } finally { fs.rm(job, { recursive: true, force: true }, () => {}); } });
      return;
    }
    const form = new FormData();
    for (const file of files) form.append('files', new Blob([await fs.promises.readFile(file.path)], { type: file.mimetype }), file.originalname);
    form.append('options', req.body.options || '{}');
    let response;
    try { response = await fetch(`${pythonServiceUrl}/process/${encodeURIComponent(req.params.id)}`, { method: 'POST', body: form, signal: AbortSignal.timeout(Number(process.env.PROCESSING_TIMEOUT_MS) || 120000) }); }
    catch { return res.status(503).json({ error: 'Python processing service is unavailable or timed out. Check /api/health and try again.' }); }
    const bytes = Buffer.from(await response.arrayBuffer());
    res.setHeader('X-PDFMaster-Upload-Ms', (performance.now() - started).toFixed(1));
    for (const name of ['content-type', 'content-disposition', 'x-pdfmaster-processor-max-rss-kb']) { const value = response.headers.get(name); if (value) res.setHeader(name, value); }
    if (!response.ok) return res.status(response.status).type('application/json').send(bytes);
    res.setHeader('X-PDFMaster-Node-Max-RSS-KB', String(process.resourceUsage().maxRSS));
    return res.send(bytes);
  } catch (error) {
    if (!res.headersSent) return res.status(500).json({ error: 'Request could not be processed.' });
  } finally { await cleanupUploads(files); }
});
app.use((err, req, res, _next) => {
  if (req.files) void cleanupUploads(req.files);
  if (err instanceof multer.MulterError) return res.status(413).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `File exceeds the ${Math.round(maxFileSize / 1024 / 1024)} MiB limit.` : 'Upload limit exceeded.' });
  return res.status(500).json({ error: 'Request could not be processed.' });
});
app.listen(port, () => console.log(`PDFMaster API listening on ${port}`));
