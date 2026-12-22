import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { chromium } from 'playwright';

const apiPort = 5183;
const appPort = 5182;
const apiUrl = `http://127.0.0.1:${apiPort}`;
const appUrl = `http://127.0.0.1:${appPort}`;
const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
let api, vite, browser;

async function waitFor(url) {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url)).ok) return; } catch {} await delay(250); }
  throw new Error(`Server did not start at ${url}`);
}
async function paddedPdf(targetBytes) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.drawText(`Valid PDF payload ${targetBytes}`, { x: 24, y: 360, font, size: 12 });
  const base = Buffer.from(await doc.save());
  const pdf = Buffer.alloc(targetBytes, 0x20);
  base.copy(pdf);
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 1);
  return pdf;
}
async function measureBrowserHeap(page, action) {
  let running = true, peakBytes = 0;
  const monitor = (async () => {
    while (running) {
      try { peakBytes = Math.max(peakBytes, await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0)); } catch {}
      await delay(25);
    }
  })();
  const started = performance.now();
  try { return { value: await action(), elapsedMs: performance.now() - started, peakHeapBytes: peakBytes }; }
  finally { running = false; await monitor; }
}

test('large valid PDF upload, preview, process and download sizes', { timeout: 600000 }, async t => {
  if (!requireChrome()) { t.skip(`Chrome not found at ${chrome}`); return; }
  api = spawn(process.execPath, ['server/server.js'], { env: { ...process.env, PORT: String(apiPort), MAX_FILE_SIZE: String(50 * 1024 * 1024) }, stdio: 'ignore', windowsHide: true });
  vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(appPort)], { env: { ...process.env, PDFMASTER_API_TARGET: apiUrl }, stdio: 'ignore', windowsHide: true });
  const temp = await mkdtemp(join(tmpdir(), 'pdfmaster-large-'));
  try {
    await waitFor(`${apiUrl}/api/health`); await waitFor(appUrl);
    browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const metrics = [];
    for (const [mib, target] of [[10, 10_000_000], [25, 25_000_000], [50, 50_000_000]]) {
      const pdf = await paddedPdf(target);
      const filename = `${mib}mb-valid.pdf`;
      const sourcePath = join(temp, filename);
      await writeFile(sourcePath, pdf);
      await page.goto(`${appUrl}/tools/metadata`);
      const uploadMeasurement = await measureBrowserHeap(page, () => page.locator('.drop-zone input').setInputFiles(sourcePath));
      const previewMeasurement = await measureBrowserHeap(page, () => page.locator('.preview-thumb img').first().waitFor({ state: 'attached', timeout: 120000 }));
      const uploadMs = uploadMeasurement.elapsedMs;
      const previewMs = previewMeasurement.elapsedMs;
      const heapAfterPreview = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);

      const processingMeasurement = await measureBrowserHeap(page, async () => {
        await page.getByRole('button', { name: 'Continue with Edit PDF Metadata' }).click();
        await page.locator('.result-card').waitFor({ timeout: 120000 });
      });
      const processingMs = processingMeasurement.elapsedMs;
      const heapAfterProcess = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
      const downloadStarted = performance.now();
      const downloadPromise = page.waitForEvent('download');
      await page.locator('.result-card a[download]').click();
      const download = await downloadPromise;
      const downloadPath = join(temp, download.suggestedFilename());
      await download.saveAs(downloadPath);
      const downloadedBytes = (await stat(downloadPath)).size;
      const downloadMs = performance.now() - downloadStarted;
      metrics.push({ mib, uploadMs: Math.round(uploadMs), previewMs: Math.round(previewMs), firstPageMs: Math.round(previewMs), processingMs: Math.round(processingMs), sampledPeakHeapBytes: Math.max(uploadMeasurement.peakHeapBytes, previewMeasurement.peakHeapBytes, processingMeasurement.peakHeapBytes), heapAfterPreview, heapAfterProcess, downloadMs: Math.round(downloadMs), downloadedBytes });
      await rm(downloadPath, { force: true });
      pdf.fill(0); await rm(sourcePath, { force: true });
    }

    const fifty = await paddedPdf(50 * 1024 * 1024);
    const apiForm = new FormData();
    apiForm.append('files', new Blob([fifty], { type: 'application/pdf' }), 'backend-50mb.pdf');
    apiForm.append('options', JSON.stringify({ password: 'large-file-qa' }));
    const backendStarted = performance.now();
    const backendResponse = await fetch(`${apiUrl}/api/process/protect`, { method: 'POST', body: apiForm });
    assert.equal(backendResponse.status, 200, backendResponse.statusText);
    const backendDownload = await backendResponse.arrayBuffer();
    metrics.push({ mib: 50, backendUploadMs: Number(backendResponse.headers.get('x-pdfmaster-upload-ms')), backendTotalMs: Math.round(performance.now() - backendStarted), processorMaxRssKb: Number(backendResponse.headers.get('x-pdfmaster-processor-max-rss-kb')), backendMaxRssKb: Number(backendResponse.headers.get('x-pdfmaster-node-max-rss-kb')), downloadedBytes: backendDownload.byteLength });

    const hundred = await paddedPdf(100_000_000);
    await page.goto(`${appUrl}/tools/metadata`);
    const hundredPath = join(temp, '100mb-valid.pdf');
    await writeFile(hundredPath, hundred);
    const hundredUpload = await measureBrowserHeap(page, () => page.locator('.drop-zone input').setInputFiles(hundredPath));
    await page.getByText(/exceeds the 50 MB file limit/).waitFor();
    assert.equal(await page.locator('.preview-page').count(), 0, 'oversized file must be rejected before PDF preview parsing');
    const rejected = new FormData();
    rejected.append('files', new Blob([hundred], { type: 'application/pdf' }), 'backend-100mb.pdf');
    rejected.append('options', JSON.stringify({ password: 'large-file-qa' }));
    const rejectedUploadStarted = performance.now();
    const rejectedResponse = await fetch(`${apiUrl}/api/process/protect`, { method: 'POST', body: rejected });
    assert.equal(rejectedResponse.status, 413, 'backend must reject a file over its configured cap');
    const uploadResidue = (await readdir('server/uploads')).filter(name => name !== '.gitkeep');
    assert.deepEqual(uploadResidue, [], 'server must remove uploaded temp files after success and upload errors');
    metrics.push({ mb: 100, browserUploadMs: Math.round(hundredUpload.elapsedMs), sampledPeakHeapBytes: hundredUpload.peakHeapBytes, browserRejectedBeforePreview: true, backendStatus: rejectedResponse.status, backendRejectedMs: Math.round(performance.now() - rejectedUploadStarted) });
    hundred.fill(0); fifty.fill(0);
    console.log(`Large-file measurements: ${JSON.stringify(metrics)}`);
  } finally {
    await browser?.close();
    vite?.kill(); api?.kill();
    await rm(temp, { recursive: true, force: true });
  }
});
function requireChrome() { return existsSync(chrome); }

