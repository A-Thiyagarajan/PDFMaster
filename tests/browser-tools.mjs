import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import JSZip from 'jszip';
import sharp from 'sharp';
import { Document, Packer, Paragraph } from 'docx';
import PptxGenJS from 'pptxgenjs';
import { chromium } from 'playwright';
import { allTools } from '../src/data.js';

const chrome = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const productionMode = process.env.PDFMASTER_TEST_MODE === 'production';
const appUrl = productionMode ? 'http://127.0.0.1:5179' : 'http://127.0.0.1:5178';
const harnessUrl = productionMode ? 'http://127.0.0.1:5184' : appUrl;
const apiPort = '5179';
let apiProcess, viteProcess, browser, page;
const processingSamples = [];

async function waitFor(url) {
  for (let i = 0; i < 100; i++) {
    try { const response = await fetch(url); if (response.ok) return; } catch { /* wait for server */ }
    await delay(250);
  }
  throw new Error(`Server did not start at ${url}.`);
}

async function makePdf(labels = ['Secret sample 4812', 'Second sample page']) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const label of labels) { const p = doc.addPage([300, 400]); p.drawText(label, { x: 38, y: 350, font, size: 18 }); }
  return Buffer.from(await doc.save());
}

const encoded = value => Buffer.from(value).toString('base64');
const input = (value, name, type) => ({ bytes: encoded(value), name, type });

async function makeXlsx(text) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function runTool(id, files, options = {}) {
  const result = await page.evaluate(async ({ id, files, options, harnessUrl }) => {
    const { processFiles } = await import(`${harnessUrl}/src/process.js`);
    const inputs = files.map(file => new File([Uint8Array.from(atob(file.bytes), c => c.charCodeAt(0))], file.name, { type: file.type }));
    const started = performance.now();
    const result = await processFiles(id, inputs, options);
    const processingMs = performance.now() - started;
    const blob = await fetch(result.url).then(response => response.arrayBuffer());
    return { name: result.name, detail: result.detail, type: result.type, size: result.size, processingMs, bytes: Array.from(new Uint8Array(blob)) };
  }, { id, files, options, harnessUrl });
  processingSamples.push({ id, ms: Math.round(result.processingMs), bytes: result.size });
  return result;
}

test('Chrome integration: exercise all 33 tool IDs and validate real outputs', { timeout: 240000 }, async t => {
  if (!existsSync(chrome)) { t.skip(`Chrome not found at ${chrome}. Set CHROME_PATH to run browser tests.`); return; }
  apiProcess = spawn(process.execPath, ['server/server.js'], { env: { ...process.env, PORT: apiPort }, stdio: 'ignore', windowsHide: true });
  viteProcess = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', productionMode ? '5184' : '5178'], { env: { ...process.env, PDFMASTER_API_TARGET: `http://127.0.0.1:${apiPort}` }, stdio: 'ignore', windowsHide: true });
  try {
    await waitFor(`http://127.0.0.1:${apiPort}/api/health`);
    await waitFor(appUrl);
    await waitFor(harnessUrl);
    browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') pageErrors.push(message.text()); });
    const navStarted = Date.now();
    await page.goto(appUrl);
    const initialLoadMs = Date.now() - navStarted;
    await page.goto(`${appUrl}/tools`);
    for (const tool of allTools) {
      if (page.url() !== `${appUrl}/tools`) await page.goto(`${appUrl}/tools`);
      await page.locator(`.all-tool-card[href="/tools/${tool.id}"]`).click();
      await page.getByRole('heading', { name: tool.name, exact: true }).waitFor();
    }
    const queueFixture = await makePdf(['Background queue test']);
    if (!productionMode) {
      const workerQueueResult = await page.evaluate(async ({ bytes, harnessUrl }) => {
        const { enqueueProcessing } = await import(`${harnessUrl}/src/process-queue.js`);
        const file = new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], 'queue.pdf', { type: 'application/pdf' });
        const first = enqueueProcessing('merge', [file]);
        const second = enqueueProcessing('merge', [file]);
        const canceled = enqueueProcessing('merge', [file]);
        const cancelMessage = canceled.promise.catch(error => error.message);
        canceled.cancel();
        const [one, two] = await Promise.all([first.promise, second.promise]);
        const cancelError = await cancelMessage;
        const oneBytes = await fetch(one.url).then(response => response.arrayBuffer());
        URL.revokeObjectURL(one.url); URL.revokeObjectURL(two.url);
        return { outputBytes: Array.from(new Uint8Array(oneBytes)), cancelError };
      }, { bytes: encoded(queueFixture), harnessUrl });
      assert.equal((await PDFDocument.load(Buffer.from(workerQueueResult.outputBytes))).getPageCount(), 1);
      assert.equal(workerQueueResult.cancelError, 'Processing canceled.');
    }
    if (productionMode) {
      await page.goto(`${appUrl}/tools/merge`);
      await page.locator('.drop-zone input').setInputFiles([
        { name: 'production-a.pdf', mimeType: 'application/pdf', buffer: queueFixture },
        { name: 'production-b.pdf', mimeType: 'application/pdf', buffer: queueFixture }
      ]);
      await page.getByRole('button', { name: 'Continue with Merge PDF' }).click();
      await page.locator('.result-card').waitFor({ timeout: 30000 });
      assert.match(await page.locator('.result-card small').innerText(), /Merged 2 PDF/);
    }

    const pdfBytes = await makePdf();
    const pdf = input(pdfBytes, 'sample.pdf', 'application/pdf');
    const pdfSingle = input(await makePdf(['Secret sample 4812']), 'single.pdf', 'application/pdf');
    await page.goto(`${appUrl}/tools/edit`);
    const uiImage = await sharp({ create: { width: 40, height: 24, channels: 4, background: '#e75c4d' } }).png().toBuffer();
    await page.locator('.drop-zone input').setInputFiles([
      { name: 'edit-source.pdf', mimeType: 'application/pdf', buffer: pdfBytes },
      { name: 'edit-stamp.png', mimeType: 'image/png', buffer: uiImage },
    ]);
    await page.getByLabel('Edit type').selectOption('image');
    await page.getByRole('button', { name: 'Continue with Edit PDF' }).click();
    await page.locator('.result-card').waitFor({ timeout: 30000 });
    assert.match(await page.locator('.result-card small').innerText(), /Applied image to 2 pages/);
    await page.getByRole('button', { name: 'Start again' }).click();
    await page.getByLabel('Edit type').selectOption('text');
    await page.getByLabel('Text to add').fill('History UI text');
    await page.getByRole('button', { name: 'Add current edit' }).click();
    await page.getByRole('button', { name: 'Undo' }).click();
    assert.match(await page.locator('.edit-history-controls span').innerText(), /^0 edit/);
    await page.getByRole('button', { name: 'Redo' }).click();
    assert.match(await page.locator('.edit-history-controls span').innerText(), /^1 edit/);
    await page.getByRole('button', { name: 'Continue with Edit PDF' }).click();
    await page.locator('.result-card').waitFor({ timeout: 30000 });
    assert.match(await page.locator('.result-card small').innerText(), /Applied 1 edit operation/);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${appUrl}/tools/forms`);
    await page.locator('.drop-zone input').setInputFiles({ name: 'interactive-form.pdf', mimeType: 'application/pdf', buffer: pdfBytes });
    await page.getByLabel('Action').selectOption('create');
    const formPaper = page.locator('.form-designer-paper');
    await formPaper.waitFor({ timeout: 30000 });
    await page.waitForFunction(() => document.querySelector('.form-designer-paper')?.dataset.ready === 'true', null, { timeout: 30000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'mobile form layout should not overflow the viewport');
    await formPaper.click({ position: { x: 100, y: 100 } });
    await page.locator('.form-field-overlay').waitFor();
    await page.getByLabel('Name').fill('CustomerName');
    const fieldBox = await page.locator('.form-field-overlay').boundingBox();
    await page.mouse.move(fieldBox.x + 10, fieldBox.y + 10);
    await page.mouse.down(); await page.mouse.move(fieldBox.x + 30, fieldBox.y + 25); await page.mouse.up();
    const resizeBox = await page.locator('.form-field-overlay').boundingBox();
    await page.mouse.move(resizeBox.x + resizeBox.width - 2, resizeBox.y + resizeBox.height - 2);
    await page.mouse.down(); await page.mouse.move(resizeBox.x + resizeBox.width + 18, resizeBox.y + resizeBox.height + 15); await page.mouse.up();
    assert.equal(await page.locator('.form-field-overlay').count(), 1, 'moving and resizing a field should not create another field');
    await page.getByLabel('Width (pt)').fill('190');
    await page.getByRole('button', { name: '+ Checkbox' }).click();
    await page.waitForFunction(() => { const node = document.querySelector('.form-designer'); return node?.dataset.currentTool === 'checkbox' && node?.dataset.activeToolRef === 'checkbox'; });
    await formPaper.click({ position: { x: 320, y: 350 } });
    await page.waitForFunction(() => document.querySelectorAll('.form-field-overlay').length >= 2);
    assert.match(await page.locator('.form-field-overlay').nth(1).innerText(), /checkbox/);
    await page.getByRole('button', { name: '+ Radio' }).click();
    await page.waitForFunction(() => document.querySelector('.form-designer')?.dataset.currentTool === 'radio');
    await formPaper.click({ position: { x: 280, y: 400 } });
    await page.waitForFunction(() => document.querySelectorAll('.form-field-overlay').length >= 3);
    assert.match(await page.locator('.form-field-overlay').nth(2).innerText(), /radio/);
    await page.getByRole('button', { name: '+ Dropdown' }).click();
    await page.waitForFunction(() => document.querySelector('.form-designer')?.dataset.currentTool === 'dropdown');
    await formPaper.click({ position: { x: 280, y: 450 } });
    await page.waitForFunction(() => document.querySelectorAll('.form-field-overlay').length >= 4);
    assert.match(await page.locator('.form-field-overlay').nth(3).innerText(), /dropdown/);
    assert.equal(await page.locator('.form-field-overlay').count(), 4);
    await page.getByRole('button', { name: 'Save layout' }).click();
    await page.getByRole('button', { name: 'Remove field' }).click();
    assert.equal(await page.locator('.form-field-overlay').count(), 3);
    await page.getByRole('button', { name: 'Load layout' }).click();
    assert.equal(await page.locator('.form-field-overlay').count(), 4);
    await page.getByRole('button', { name: 'Continue with PDF Forms' }).click();
    await page.locator('.result-card').waitFor({ timeout: 30000 });
    const formBytes = await page.locator('.result-card a[download]').evaluate(async link => Array.from(new Uint8Array(await (await fetch(link.href)).arrayBuffer())));
    const exportedForm = await PDFDocument.load(Buffer.from(formBytes));
    const formFields = exportedForm.getForm().getFields();
    assert.deepEqual(formFields.map(field => field.getName()), ['CustomerName', 'field_2', 'field_3', 'field_4']);
    assert.equal(typeof formFields[1].check, 'function');
    assert.equal(typeof formFields[2].addOptionToPage, 'function');
    assert.equal(typeof formFields[3].select, 'function');
    await page.setViewportSize({ width: 1280, height: 900 });

    const simple = async (id, files = [pdf], options = {}) => {
      const result = await runTool(id, files, options);
      assert.ok(result.bytes.length, `${id} output should not be empty`);
      return { ...result, raw: Buffer.from(result.bytes) };
    };
    const readPdfPages = async result => (await PDFDocument.load(result.raw)).getPageCount();

    for (const [id, options, expected] of [
      ['merge', {}, 4], ['remove', { pages: '1' }, 1], ['extract', { pages: '2' }, 1],
      ['repair', {}, 2], ['rotate', { pages: '1', degrees: 90 }, 2], ['page-numbers', {}, 2],
      ['watermark', { text: 'CONFIDENTIAL' }, 2], ['crop', {}, 2], ['edit', { text: 'Edited' }, 2],
      ['sign', { signature: 'Asha Example' }, 2], ['organize', { order: '2,1,1' }, 3],
    ]) assert.equal(await readPdfPages(await simple(id, id === 'merge' ? [pdf, pdf] : [pdf], options)), expected, `${id} page count`);
    const ink = await sharp({ create: { width: 180, height: 55, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    const drawnSignature = await simple('sign', [pdf], { signatureImage: `data:image/png;base64,${ink.toString('base64')}`, pages: '1' });
    assert.equal(await readPdfPages(drawnSignature), 2);

    const split = await simple('split', [pdf], { pages: '1,2' });
    const splitZip = await JSZip.loadAsync(split.raw);
    assert.equal(Object.keys(splitZip.files).filter(name => name.endsWith('.pdf')).length, 2);

    const noisy = randomBytes(900 * 700 * 3);
    const png = await sharp(noisy, { raw: { width: 900, height: 700, channels: 3 } }).png().toBuffer();
    const imageDoc = await PDFDocument.create(); const image = await imageDoc.embedPng(png); const imagePage = imageDoc.addPage([600, 470]); imagePage.drawImage(image, { x: 0, y: 0, width: 600, height: 470 });
    const largePdf = input(await imageDoc.save(), 'image-heavy.pdf', 'application/pdf');
    const compressed = await simple('compress', [largePdf], { level: 'recommended' });
    const largeInputBytes = Buffer.from(largePdf.bytes, 'base64').byteLength;
    assert.ok(compressed.size < largeInputBytes * 3 / 4, 'compression should materially reduce this image-heavy fixture');
    console.log(`Compression sample: ${largeInputBytes} -> ${compressed.size} bytes in ${Math.round(compressed.processingMs)}ms.`);

    for (const id of ['jpg-to-pdf', 'scan']) {
      const result = await simple(id, [input(png, 'page.png', 'image/png'), input(await sharp(png).jpeg().toBuffer(), 'page.jpg', 'image/jpeg')], { pageSize: 'a4', orientation: 'landscape', margin: 18, imageOrder: '2,1' });
      assert.equal(await readPdfPages(result), 2);
    }
    const rendered = await simple('pdf-to-jpg', [pdf]);
    assert.equal(Object.keys((await JSZip.loadAsync(rendered.raw)).files).filter(name => name.endsWith('.jpg')).length, 2);

    const scannedPng = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="400"><rect width="100%" height="100%" fill="white"/><text x="70" y="260" font-family="Arial" font-size="130" font-weight="bold" fill="black">SCANNED 4812</text></svg>')).png().toBuffer();
    const scannedDoc = await PDFDocument.create(); const scannedImage = await scannedDoc.embedPng(scannedPng); const scannedPage = scannedDoc.addPage([600, 200]); scannedPage.drawImage(scannedImage, { x: 0, y: 0, width: 600, height: 200 });
    const scannedFixture = input(await scannedDoc.save(), 'scanned.pdf', 'application/pdf');
    const rasterPixels = await page.evaluate(async bytes => { const pdf = await globalThis.__pdfjsLib.getDocument({ data: Uint8Array.from(atob(bytes), c => c.charCodeAt(0)) }).promise; const p = await pdf.getPage(1); const viewport = p.getViewport({ scale: 1 }); const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height; await p.render({ canvasContext: canvas.getContext('2d'), viewport }).promise; const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; let dark = 0; for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 100 && pixels[i + 1] < 100 && pixels[i + 2] < 100) dark++; return dark; }, scannedFixture.bytes);
    assert.ok(rasterPixels > 1000, `scanned fixture should render visible ink, got ${rasterPixels} dark pixels`);
    let ocr;
    if (productionMode) {
      await page.goto(`${appUrl}/tools/ocr`);
      await page.locator('.drop-zone input').setInputFiles({ name: scannedFixture.name, mimeType: scannedFixture.type, buffer: Buffer.from(scannedFixture.bytes, 'base64') });
      await page.getByRole('button', { name: 'Continue with OCR PDF' }).click();
      await page.locator('.result-card').waitFor({ timeout: 120000 });
      const ocrBytes = await page.evaluate(async () => {
        const response = await fetch(document.querySelector('.result-card a[download]').href);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      });
      ocr = { raw: Buffer.from(ocrBytes) };
    } else ocr = await simple('ocr', [scannedFixture]);
    const ocrDoc = await page.evaluate(async b => { const pdf = await globalThis.__pdfjsLib.getDocument({ data: Uint8Array.from(atob(b), c => c.charCodeAt(0)) }).promise; const p = await pdf.getPage(1); return (await p.getTextContent()).items.map(item => item.str).join(' '); }, encoded(ocr.raw));
    assert.match(ocrDoc, /SCANNED\s+4812/i);

    const redacted = await simple('redact', [pdfSingle], { regions: '1,30,338,230,40' });
    const redactedText = await page.evaluate(async b => { const pdf = await globalThis.__pdfjsLib.getDocument({ data: Uint8Array.from(atob(b), c => c.charCodeAt(0)) }).promise; const p = await pdf.getPage(1); return (await p.getTextContent()).items.map(item => item.str).join(' '); }, encoded(redacted.raw));
    assert.equal(redactedText, '', 'redacted output must not retain searchable source text');

    const md = await simple('markdown', [pdf]); assert.match(md.raw.toString(), /Secret sample/);
    const mdPdf = await simple('markdown', [input('# Notes\nLine one.', 'notes.md', 'text/markdown')]); assert.equal(await readPdfPages(mdPdf), 1);
    const comparison = await simple('compare', [pdf, input(await makePdf(['Secret sample 4812', 'Changed page']), 'other.pdf', 'application/pdf')]); assert.match(comparison.raw.toString(), /Changed page/); assert.match(comparison.raw.toString(), /data:image\/jpeg/); assert.match(comparison.detail, /Side-by-side visual analysis/);

    const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('Word fixture text')] }] }));
    const xlsx = await makeXlsx('Excel fixture text');
    const ppt = new PptxGenJS(); ppt.addSlide().addText('PowerPoint fixture text'); const pptx = await ppt.write({ outputType: 'nodebuffer' });
    const officeInputs = [input(docx, 'sample.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), input(xlsx, 'sample.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), input(pptx, 'sample.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation')];
    for (const [id, file] of [['word-to-pdf', officeInputs[0]], ['excel-to-pdf', officeInputs[1]], ['powerpoint-to-pdf', officeInputs[2]], ['html-to-pdf', input('<h1>HTML fixture</h1><p>Readable text</p>', 'sample.html', 'text/html')]]) {
      try { assert.equal(await readPdfPages(await simple(id, [file])), 1); }
      catch (error) { assert.match(error.message, /LibreOffice is unavailable/i, `${id} must either convert or clearly report the missing engine`); }
    }
    for (const id of ['pdf-to-word', 'pdf-to-excel', 'pdf-to-powerpoint']) assert.ok((await simple(id)).size > 0);

    const formDoc = await PDFDocument.create(); formDoc.addPage([300, 400]); formDoc.getForm().createTextField('Name').setText('');
    const form = input(await formDoc.save(), 'form.pdf', 'application/pdf');
    const filledForm = await simple('forms', [form], { values: '{"Name":"Asha"}' });
    const filledFile = input(filledForm.raw, 'filled.pdf', 'application/pdf');
    const extractedForm = await simple('forms', [filledFile], { mode: 'extract' });
    assert.equal(JSON.parse(extractedForm.raw.toString()).Name, 'Asha');

    const protectedPdf = await simple('protect', [pdf], { password: 'safe-pass-22' });
    assert.equal(protectedPdf.name, 'protected.pdf');
    const unlocked = await simple('unlock', [input(protectedPdf.raw, 'protected.pdf', 'application/pdf')], { password: 'safe-pass-22' });
    assert.equal(await readPdfPages(unlocked), 2);
    await assert.rejects(runTool('unlock', [input(protectedPdf.raw, 'protected.pdf', 'application/pdf')], { password: 'wrong-pass' }), /incorrect/i);

    const extracted = await runTool('text-extract', [pdf]);
    assert.match(Buffer.from(extracted.bytes).toString(), /Secret sample 4812/);
    const metadata = await runTool('metadata', [pdf], { title: 'PDFMaster QA', author: 'Test' });
    assert.equal((await PDFDocument.load(Buffer.from(metadata.bytes))).getTitle(), 'PDFMaster QA');
    await assert.rejects(runTool('pdf-to-pdfa', [pdf]), /not configured/i);
    await assert.rejects(runTool('extract', [pdf], { pages: '1-99' }), /outside this document/i);

    pageErrors.length = 0; // discard expected failed-request diagnostics from negative password/range cases
    const largeDoc = await PDFDocument.create();
    const largeFont = await largeDoc.embedFont(StandardFonts.Helvetica);
    for (let i = 0; i < 300; i++) { const p = largeDoc.addPage([612, 792]); p.drawText('Large preview page ' + (i + 1), { x: 40, y: 740, font: largeFont, size: 12 }); }
    const largeBytes = Buffer.from(await largeDoc.save());
    const previewStart = Date.now();
    await page.goto(`${appUrl}/tools/metadata`);
    await page.locator('.drop-zone input').setInputFiles({ name: '300-pages.pdf', mimeType: 'application/pdf', buffer: largeBytes });
    await page.locator('.preview-thumb img').first().waitFor({ state: 'attached', timeout: 60000 });
    const previewReadyMs = Date.now() - previewStart;
    const renderedDomPages = await page.locator('.preview-page').count();
    assert.equal(renderedDomPages, 60, 'large preview should render a bounded first page batch');
    await page.getByRole('button', { name: 'Load next 60 pages' }).click();
    const nextPageCard = page.locator('.preview-page').nth(60);
    await nextPageCard.scrollIntoViewIfNeeded();
    await nextPageCard.locator('.preview-thumb img').waitFor({ state: 'attached', timeout: 60000 });
    assert.equal(await page.locator('.preview-page').count(), 120, 'loading another batch should expose the next 60 pages');
    assert.deepEqual(pageErrors, [], `browser page errors: ${pageErrors.join('; ')}`);
    console.log(`Performance sample: initial navigation ${initialLoadMs}ms; first thumbnail on 300-page PDF ${previewReadyMs}ms; preview DOM ${renderedDomPages} page cards; PDF bytes ${largeBytes.byteLength}.`);
    console.log(`Measured processing samples: ${JSON.stringify(processingSamples)}`);
  } finally {
    await browser?.close();
    viteProcess?.kill();
    apiProcess?.kill();
  }
});



