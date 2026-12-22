import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import JSZip from 'jszip';

const MIME_PDF = 'application/pdf';
const API_BASE_URL = (import.meta.env?.VITE_API_BASE_URL || '/api').replace(/\/$/, '');
const allIndices = count => Array.from({ length: count }, (_, i) => i);

function parseRanges(value, count) {
  if (!value || !String(value).trim()) return allIndices(count);
  const result = new Set();
  for (const token of String(value).split(',')) {
    const m = token.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`Invalid page range: “${token.trim()}”. Use values such as 1, 3-5.`);
    const first = Number(m[1]);
    const last = Number(m[2] || m[1]);
    if (first < 1 || last < first || last > count) throw new Error(`Page range ${token.trim()} is outside this document (1–${count}).`);
    for (let n = first; n <= last; n++) result.add(n - 1);
  }
  return [...result].sort((a, b) => a - b);
}

function rangeGroups(value, count, selected) {
  if (!value || !String(value).trim()) return selected.map(index => [index]);
  return String(value).split(',').map(token => {
    const m = token.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`Invalid split range: “${token.trim()}”.`);
    const first = Number(m[1]);
    const last = Number(m[2] || m[1]);
    if (first < 1 || last < first || last > count) throw new Error(`Split range ${token.trim()} is outside this document (1–${count}).`);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i - 1);
  });
}

function parseOrder(value, count) {
  if (!value || !String(value).trim()) return allIndices(count);
  const result = [];
  for (const token of String(value).split(',')) {
    const m = token.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`Invalid page order entry: “${token.trim()}”.`);
    const first = Number(m[1]), last = Number(m[2] || m[1]);
    if (first < 1 || last < first || last > count) throw new Error(`Page order entry ${token.trim()} is outside this document (1–${count}).`);
    for (let n = first; n <= last; n++) result.push(n - 1);
  }
  if (!result.length) throw new Error('Enter at least one page in the new order.');
  return result;
}

function save(bytes, name, detail, type = MIME_PDF) {
  const blob = new Blob([bytes], { type });
  return { name, detail, size: blob.size, url: URL.createObjectURL(blob), type };
}

function safeBaseName(name) {
  return String(name || 'document').replace(/\.pdf$/i, '').replace(/[^a-z0-9._-]+/gi, '_').replace(/^\.+/, '').slice(0, 80) || 'document';
}

function htmlEscape(value) {
  return String(value || '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function comparisonSnapshot(pdf, number) {
  const page = await pdf.getPage(number);
  const viewport = page.getViewport({ scale: 0.65 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  try {
    await page.render({ canvasContext: context, viewport }).promise;
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const image = canvas.toDataURL('image/jpeg', 0.58);
    return { image, pixels, width: canvas.width, height: canvas.height };
  } finally { page.cleanup(); canvas.width = 0; canvas.height = 0; }
}

function visualDifference(a, b) {
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const sampleStep = 16;
  let changed = 0, total = 0;
  for (let y = 0; y < height; y += sampleStep) for (let x = 0; x < width; x += sampleStep) {
    const ai = (Math.min(y, a.height - 1) * a.width + Math.min(x, a.width - 1)) * 4;
    const bi = (Math.min(y, b.height - 1) * b.width + Math.min(x, b.width - 1)) * 4;
    const av = a.pixels.data, bv = b.pixels.data;
    if (x >= a.width || y >= a.height || x >= b.width || y >= b.height || Math.abs(av[ai] - bv[bi]) + Math.abs(av[ai + 1] - bv[bi + 1]) + Math.abs(av[ai + 2] - bv[bi + 2]) > 54) changed++;
    total++;
  }
  return total ? changed / total : 0;
}

async function read(file) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('Choose a valid file first.');
  return new Uint8Array(await file.arrayBuffer());
}

async function loadPdf(file, options = {}) {
  try { return await PDFDocument.load(await read(file), { ignoreEncryption: false, ...options }); }
  catch { throw new Error(`${file.name || 'This PDF'} could not be opened. It may be damaged or password protected.`); }
}

let pdfJsPromise;
async function pdfJs() {
  if (globalThis.__pdfjsLib) return globalThis.__pdfjsLib;
  pdfJsPromise ||= (async () => {
    const pdfjs = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    globalThis.__pdfjsLib = pdfjs;
    return pdfjs;
  })();
  return pdfJsPromise;
}

async function processOnServer(id, files, options) {
  const body = new FormData();
  for (const file of files) body.append('files', file, file.name);
  body.append('options', JSON.stringify(options));
  let response;
  try { response = await fetch(`${API_BASE_URL}/process/${encodeURIComponent(id)}`, { method: 'POST', body }); }
  catch { throw new Error('The PDF processing server is not running or is unavailable. Check VITE_API_BASE_URL and service health.'); }
  if (!response.ok) {
    let message = 'PDF processing failed.';
    try { message = (await response.json()).error || message; } catch { /* response had no JSON body */ }
    throw new Error(message);
  }
  const blob = await response.blob();
  const disposition = response.headers.get('content-disposition') || '';
  const name = disposition.match(/filename="?([^";]+)"?/i)?.[1] || `${id}-result.pdf`;
  const detail = id === 'compress'
    ? `Original ${(files[0].size / 1024 / 1024).toFixed(2)} MB; compressed ${(blob.size / 1024 / 1024).toFixed(2)} MB (${Math.round((1 - blob.size / files[0].size) * 100)}% smaller). Text and vector page content are preserved.`
    : id === 'repair' ? 'MuPDF recovered and reopened the saved document successfully.' : 'Processing completed by the configured PDF service.';
  return { name, detail, size: blob.size, type: blob.type || MIME_PDF, processorMaxRssKb: Number(response.headers.get('x-pdfmaster-processor-max-rss-kb')) || null, backendMaxRssKb: Number(response.headers.get('x-pdfmaster-node-max-rss-kb')) || null, url: URL.createObjectURL(blob) };
}

async function loadPdfRenderer(file) {
  const task = (await pdfJs()).getDocument({ data: await read(file) });
  try { return { task, pdf: await task.promise }; }
  catch (error) { await task.destroy(); throw error; }
}

async function renderPage(pdf, pageNumber, scale, quality = 0.84) {
  const page = await pdf.getPage(pageNumber);
  let canvas;
  try {
    const viewport = page.getViewport({ scale });
    canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob) throw new Error(`Could not render page ${pageNumber}.`);
    return { blob, width: viewport.width / scale, height: viewport.height / scale };
  } finally { page.cleanup(); if (canvas) { canvas.width = 0; canvas.height = 0; } }
}

async function extractText(file) {
  const task = (await pdfJs()).getDocument({ data: await read(file) });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const lines = new Map();
      for (const item of content.items) {
        const y = Math.round(item.transform?.[5] || 0);
        lines.set(y, [...(lines.get(y) || []), item.str || '']);
      }
      pages.push([...lines.entries()].sort((a, b) => b[0] - a[0]).map(([, parts]) => parts.join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n'));
      page.cleanup();
    }
    return pages;
  } finally { await task.destroy(); }
}

function textToPdf(title, body) {
  return (async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const margin = 48, size = 10, leading = 14, width = 612, height = 792;
    let page = doc.addPage([width, height]), y = height - margin;
    const wrap = text => {
      const lines = [];
      for (const paragraph of String(text).split('\n')) {
        if (!paragraph.trim()) { lines.push(''); continue; }
        let line = '';
        for (const word of paragraph.split(/\s+/)) {
          const candidate = line ? `${line} ${word}` : word;
          if (line && font.widthOfTextAtSize(candidate, size) > width - margin * 2) { lines.push(line); line = word; } else line = candidate;
        }
        if (line) lines.push(line);
      }
      return lines;
    };
    const lines = [`${title}`, '', ...wrap(body)];
    for (const line of lines) {
      if (y < margin + leading) { page = doc.addPage([width, height]); y = height - margin; }
      if (line) page.drawText(line, { x: margin, y, size, font, maxWidth: width - margin * 2 });
      y -= leading;
    }
    return doc.save();
  })();
}

async function officeText(file, id) {
  const name = (file.name || '').toLowerCase();
  if (id === 'html-to-pdf' || name.endsWith('.html') || name.endsWith('.htm')) {
    const source = new TextDecoder().decode(await read(file));
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    parsed.querySelectorAll('script,style,template,iframe,object').forEach(node => node.remove());
    return parsed.body?.innerText || parsed.body?.textContent || '';
  }
  const zip = await JSZip.loadAsync(await read(file));
  const parser = new DOMParser();
  const xml = async path => {
    const entry = zip.file(path);
    return entry ? parser.parseFromString(await entry.async('text'), 'application/xml') : null;
  };
  if (id === 'word-to-pdf' || name.endsWith('.docx')) {
    const tree = await xml('word/document.xml');
    if (!tree) throw new Error('Could not find the Word document content in this DOCX file.');
    return [...tree.getElementsByTagName('w:p')].map(p => [...p.getElementsByTagName('w:t')].map(t => t.textContent).join('')).join('\n');
  }
  if (id === 'powerpoint-to-pdf' || name.endsWith('.pptx')) {
    const paths = Object.keys(zip.files).filter(path => /^ppt\/slides\/slide\d+\.xml$/i.test(path)).sort((a, b) => Number(a.match(/slide(\d+)/i)[1]) - Number(b.match(/slide(\d+)/i)[1]));
    if (!paths.length) throw new Error('No slides were found in this PowerPoint file.');
    const slides = [];
    for (const path of paths) { const tree = await xml(path); slides.push([...tree.getElementsByTagName('a:t')].map(t => t.textContent).join(' ')); }
    return slides.map((text, i) => `Slide ${i + 1}\n${text}`).join('\n\n');
  }
  if (id === 'excel-to-pdf' || name.endsWith('.xlsx')) {
    const sharedXml = await xml('xl/sharedStrings.xml');
    const strings = sharedXml ? [...sharedXml.getElementsByTagName('si')].map(si => [...si.getElementsByTagName('t')].map(t => t.textContent).join('')) : [];
    const sheets = Object.keys(zip.files).filter(path => /^xl\/worksheets\/sheet\d+\.xml$/i.test(path)).sort((a, b) => Number(a.match(/sheet(\d+)/i)[1]) - Number(b.match(/sheet(\d+)/i)[1]));
    const output = [];
    for (const path of sheets) {
      const tree = await xml(path); output.push(`Sheet ${path.match(/sheet(\d+)/i)[1]}`);
      for (const row of tree.getElementsByTagName('row')) {
        const cells = [...row.getElementsByTagName('c')].map(cell => {
          const value = cell.getElementsByTagName('v')[0]?.textContent || [...cell.getElementsByTagName('t')].map(t => t.textContent).join('');
          return cell.getAttribute('t') === 's' ? (strings[Number(value)] || '') : value;
        });
        output.push(cells.join('\t'));
      }
    }
    if (!sheets.length) throw new Error('No worksheets were found in this Excel file.');
    return output.join('\n');
  }
  throw new Error('Use modern DOCX, XLSX, or PPTX files for browser-side text conversion.');
}

async function convertPdfToOffice(file, id) {
  const pages = await extractText(file);
  if (!pages.some(text => text.trim())) throw new Error('No selectable text was found. Scanned PDFs need OCR first.');
  if (id === 'pdf-to-word') {
    const { Document, Packer, Paragraph, HeadingLevel } = await import('docx');
    const paragraphs = pages.flatMap((text, i) => [new Paragraph({ text: `Page ${i + 1}`, heading: HeadingLevel.HEADING_2 }), ...text.split('\n').filter(Boolean).map(line => new Paragraph({ text: line }))]);
    const blob = await Packer.toBlob(new Document({ sections: [{ children: paragraphs }] }));
    return { name: 'document.docx', detail: 'Extracted PDF text into a Word document. Original page layout and images are not preserved.', size: blob.size, type: blob.type, url: URL.createObjectURL(blob) };
  }
  if (id === 'pdf-to-excel') {
    const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    const zip = new JSZip();
    const sheetRecords = pages.map((text, i) => ({ id: i + 1, name: `Page ${i + 1}`.slice(0, 31), rows: text.split('\n') }));
    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheetRecords.map(s => `<Override PartName="/xl/worksheets/sheet${s.id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
    zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetRecords.map(s => `<sheet name="${xml(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`).join('')}</sheets></workbook>`);
    zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetRecords.map(s => `<Relationship Id="rId${s.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${s.id}.xml"/>`).join('')}</Relationships>`);
    for (const sheet of sheetRecords) zip.file(`xl/worksheets/sheet${sheet.id}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheet.rows.map((line, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t xml:space="preserve">${xml(line)}</t></is></c></row>`).join('')}</sheetData></worksheet>`);
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: 'document.xlsx', detail: 'Extracted text into one worksheet per PDF page. Table structure may need review.', size: blob.size, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', url: URL.createObjectURL(blob) };
  }
  if (id === 'pdf-to-powerpoint') {
    const PptxGenJS = (await import('pptxgenjs')).default;
    const pptx = new PptxGenJS(); pptx.layout = 'LAYOUT_WIDE';
    pages.forEach((text, i) => { const slide = pptx.addSlide(); slide.addText(`Page ${i + 1}`, { x: .5, y: .3, w: 12.3, h: .45, fontSize: 18, bold: true }); slide.addText(text || '(No selectable text)', { x: .5, y: .9, w: 12.3, h: 6, fontSize: 12, breakLine: false, valign: 'top', margin: .08, fit: 'shrink' }); });
    const bytes = await pptx.write({ outputType: 'arraybuffer' });
    return save(bytes, 'document.pptx', 'Extracted PDF text into slides. Original page layout and images are not preserved.', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  }
  throw new Error(`Unknown PDF conversion: ${id}`);
}

async function imageToPdf(files, options) {
  const doc = await PDFDocument.create();
  const margin = Math.max(0, Math.min(144, Number(options.margin ?? 24)));
  const paper = options.pageSize || 'fit';
  const orderedFiles = options.imageOrder ? options.imageOrder.split(',').map(value => files[Number(value.trim()) - 1]).filter(Boolean) : files;
  if (!orderedFiles.length) throw new Error('Image order must include at least one valid file number.');
  for (const file of orderedFiles) {
    const bytes = await read(file);
    let image;
    if (file.type === 'image/png' || /\.png$/i.test(file.name)) image = await doc.embedPng(bytes);
    else if (file.type === 'image/jpeg' || /\.(jpe?g)$/i.test(file.name)) image = await doc.embedJpg(bytes);
    else throw new Error(`${file.name} is not a supported JPG or PNG image.`);
    let pageWidth = image.width + margin * 2;
    let pageHeight = image.height + margin * 2;
    if (paper !== 'fit') {
      const sizes = { a4: [595.28, 841.89], letter: [612, 792] };
      [pageWidth, pageHeight] = sizes[paper] || sizes.a4;
      if ((options.orientation || 'portrait') === 'landscape') [pageWidth, pageHeight] = [pageHeight, pageWidth];
    }
    const usableW = Math.max(1, pageWidth - margin * 2);
    const usableH = Math.max(1, pageHeight - margin * 2);
    const scale = Math.min(usableW / image.width, usableH / image.height, 1);
    const width = image.width * scale;
    const height = image.height * scale;
    const page = doc.addPage([pageWidth, pageHeight]);
    page.drawImage(image, { x: (pageWidth - width) / 2, y: (pageHeight - height) / 2, width, height });
  }
  return save(await doc.save(), 'images.pdf', `Converted ${files.length} image(s) to PDF.`);
}

async function splitPdf(file, options) {
  const source = await loadPdf(file);
  const baseName = safeBaseName(file.name);
  const groups = rangeGroups(options.pages, source.getPageCount(), parseRanges(options.pages, source.getPageCount()));
  if (!groups.length) throw new Error('Select at least one page to split.');
  const zip = new JSZip();
  for (let i = 0; i < groups.length; i++) {
    const out = await PDFDocument.create();
    (await out.copyPages(source, groups[i])).forEach(page => out.addPage(page));
    zip.file(`${baseName}-pages-${groups[i][0] + 1}${groups[i].length > 1 ? `-${groups[i].at(-1) + 1}` : ''}.pdf`, await out.save());
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { name: `${baseName}-split.zip`, detail: `Created ${groups.length} separate PDF file(s).`, size: blob.size, url: URL.createObjectURL(blob), type: 'application/zip' };
}

async function imageArchive(file, options) {
  const source = await loadPdf(file);
  const indices = parseRanges(options.pages, source.getPageCount());
  const zip = new JSZip();
  const renderer = await loadPdfRenderer(file);
  try {
    for (const index of indices) {
      const { blob } = await renderPage(renderer.pdf, index + 1, Number(options.scale) || 1.7, 0.9);
      zip.file(`${safeBaseName(file.name)}-page-${index + 1}.jpg`, blob);
    }
    const result = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    return { name: `${safeBaseName(file.name)}-pages.zip`, detail: `Rendered ${indices.length} page(s) as JPEG images.`, size: result.size, url: URL.createObjectURL(result), type: 'application/zip' };
  } finally { await renderer.task.destroy(); }
}

async function ocrPdf(file) {
  const source = await loadPdf(file);
  const out = await PDFDocument.create();
  const font = await out.embedFont(StandardFonts.Helvetica);
  let worker, recognizedWords = 0;
  try {
    const { createWorker } = await import('tesseract.js');
    worker = await createWorker('eng', 1, { langPath: globalThis.location.origin, gzip: false });
    const task = (await pdfJs()).getDocument({ data: await read(file) });
    try {
      const pdf = await task.promise;
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const scale = 1.5;
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        const { data } = await worker.recognize(canvas.toDataURL('image/png'), {}, { blocks: true });
        canvas.width = 0; canvas.height = 0;
        const blockWords = (data.blocks || []).flatMap(block => (block.paragraphs || []).flatMap(paragraph => (paragraph.lines || []).flatMap(line => line.words || [])));
        const words = blockWords.length ? blockWords : data.words?.length ? data.words : (data.lines || []).filter(line => line.text?.trim()).map(line => ({ text: line.text, bbox: line.bbox }));
        recognizedWords += words.length;
        const target = (await out.copyPages(source, [n - 1]))[0];
        const { height } = target.getSize();
        for (const word of words) {
          const text = word.text?.trim();
          if (!text) continue;
          const fontSize = Math.max(3, Math.min(30, (word.bbox.y1 - word.bbox.y0) / scale));
          target.drawText(text, { x: word.bbox.x0 / scale, y: height - word.bbox.y1 / scale, size: fontSize, font, opacity: 0, maxWidth: Math.max(1, (word.bbox.x1 - word.bbox.x0) / scale) });
        }
        out.addPage(target);
        page.cleanup();
      }
    } finally { await task.destroy(); }
  } catch (error) {
    throw new Error(`OCR could not complete. Confirm that public/eng.traineddata is deployed and readable, then try a clearer or smaller scan. ${error?.message || ''}`.trim());
  } finally { await worker?.terminate?.(); }
  if (!recognizedWords) throw new Error('OCR finished but found no readable words. Try a clearer scan or higher contrast input.');
  return save(await out.save(), 'searchable.pdf', `Added ${recognizedWords} searchable English word(s) to ${out.getPageCount()} page(s).`);
}

export async function processFiles(id, files, options = {}) {
  if (!Array.isArray(files) || !files.length) throw new Error('Choose at least one file.');
  if (files.some(file => file.size > 50 * 1024 * 1024)) throw new Error('Each file must be 50 MB or smaller.');

  if (id === 'jpg-to-pdf' || id === 'scan') return imageToPdf(files, options);
  if (id === 'split') return splitPdf(files[0], options);
  if (id === 'pdf-to-jpg') return imageArchive(files[0], options);
  if (['protect', 'unlock', 'compress', 'repair', 'word-to-pdf', 'excel-to-pdf', 'powerpoint-to-pdf', 'html-to-pdf'].includes(id)) return processOnServer(id, files, options);
  if (['pdf-to-word', 'pdf-to-excel', 'pdf-to-powerpoint'].includes(id)) return convertPdfToOffice(files[0], id);

  if (id === 'markdown') {
    if (!/\.pdf$/i.test(files[0].name || '') && files[0].type !== MIME_PDF) {
      const raw = new TextDecoder().decode(await read(files[0]));
      const out = await PDFDocument.create();
      const font = await out.embedFont(StandardFonts.Helvetica);
      const pageWidth = 595.28, pageHeight = 841.89, margin = 46, fontSize = 10, lineHeight = 14;
      const words = raw.replace(/\r/g, '').split(/\s+/);
      let page = out.addPage([pageWidth, pageHeight]), y = pageHeight - margin, line = '';
      const flush = () => { if (line) { page.drawText(line, { x: margin, y, size: fontSize, font, maxWidth: pageWidth - margin * 2 }); y -= lineHeight; line = ''; } };
      for (const word of words) {
        const next = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(next, fontSize) > pageWidth - margin * 2 || y < margin + lineHeight) { flush(); if (y < margin + lineHeight) { page = out.addPage([pageWidth, pageHeight]); y = pageHeight - margin; } }
        line = line ? `${line} ${word}` : word;
      }
      flush();
      return save(await out.save(), 'markdown.pdf', `Converted Markdown text into ${out.getPageCount()} PDF page(s).`);
    }
    const pages = await extractText(files[0]);
    const text = pages.map((page, i) => `## Page ${i + 1}\n\n${page}`).join('\n\n');
    if (!text.trim()) throw new Error('No selectable text was found. Scanned PDFs need OCR first.');
    return save(new TextEncoder().encode(`# ${files[0].name.replace(/\.pdf$/i, '')}\n\n${text}\n`), 'document.md', `Extracted text from ${pages.length} pages.`, 'text/markdown');
  }

  if (id === 'text-extract') {
    const pages = await extractText(files[0]);
    const text = pages.map((value, i) => `Page ${i + 1}\n${value}`).join('\n\n');
    if (!text.trim()) throw new Error('No selectable text was found. Scanned PDFs need OCR first.');
    return save(new TextEncoder().encode(`${text}\n`), 'document.txt', `Extracted text from ${pages.length} pages.`, 'text/plain');
  }

  if (id === 'metadata') {
    const doc = await loadPdf(files[0]);
    if (options.title !== undefined) doc.setTitle(options.title);
    if (options.author !== undefined) doc.setAuthor(options.author);
    if (options.subject !== undefined) doc.setSubject(options.subject);
    if (options.keywords !== undefined) doc.setKeywords(options.keywords.split(',').map(value => value.trim()).filter(Boolean));
    return save(await doc.save(), 'metadata-updated.pdf', 'Updated the PDF document metadata.');
  }

  if (id === 'compare') {
    if (files.length < 2) throw new Error('Choose two PDF files to compare.');
    const [a, b] = await Promise.all(files.slice(0, 2).map(extractText));
    const max = Math.max(a.length, b.length);
    if (typeof document === 'undefined') {
      const rows = Array.from({ length: max }, (_, i) => `<section><h2>Page ${i + 1}</h2><pre>File A: ${htmlEscape(a[i] || '(page missing)')}\n\nFile B: ${htmlEscape(b[i] || '(page missing)')}</pre></section>`).join('');
      const html = `<!doctype html><meta charset="utf-8"><title>PDF text comparison</title><h1>PDF text comparison</h1><p>Visual page rendering requires a browser and was not performed in this environment.</p>${rows}`;
      return save(new TextEncoder().encode(html), 'comparison.html', `Compared extracted text on ${max} pages. Visual analysis requires a browser.`, 'text/html');
    }
    const taskA = (await pdfJs()).getDocument({ data: await read(files[0]) });
    const taskB = (await pdfJs()).getDocument({ data: await read(files[1]) });
    const pdfA = await taskA.promise, pdfB = await taskB.promise;
    const limit = Math.min(max, 20), sections = [];
    try {
      for (let i = 0; i < limit; i++) {
        let kind, visual = 'Page exists in only one file.';
        if (i >= a.length) kind = 'Added in File B';
        else if (i >= b.length) kind = 'Removed from File B';
        else {
          const [snapA, snapB] = await Promise.all([comparisonSnapshot(pdfA, i + 1), comparisonSnapshot(pdfB, i + 1)]);
          const rate = visualDifference(snapA, snapB);
          visual = `${(rate * 100).toFixed(1)}% sampled pixels differ`;
          kind = (a[i] || '') === (b[i] || '') ? (rate > .01 ? 'Visual-only change' : 'No material difference detected') : (rate > .01 ? 'Text and visual changes' : 'Text change');
          sections.push(`<section><h2>Page ${i + 1}: ${kind}</h2><p>Text comparison: ${(a[i] || '') === (b[i] || '') ? 'No text difference detected.' : 'Text differs.'} Visual comparison: ${visual}.</p><div class="pair"><figure><figcaption>${htmlEscape(files[0].name)}</figcaption><img src="${snapA.image}" alt="File A page ${i + 1}"></figure><figure><figcaption>${htmlEscape(files[1].name)}</figcaption><img src="${snapB.image}" alt="File B page ${i + 1}"></figure></div><details><summary>Extracted page text</summary><pre>File A: ${htmlEscape(a[i])}\n\nFile B: ${htmlEscape(b[i])}</pre></details></section>`);
        }
        if (i >= a.length || i >= b.length) sections.push(`<section><h2>Page ${i + 1}: ${kind}</h2><p>${visual}</p></section>`);
      }
    } finally { await Promise.allSettled([taskA.destroy(), taskB.destroy()]); }
    const omitted = max > limit ? `<p class="notice">Visual analysis is limited to the first ${limit} pages. ${max - limit} later page(s) are not shown.</p>` : '';
    const html = `<!doctype html><meta charset="utf-8"><title>PDF comparison</title><style>body{font:15px/1.5 system-ui,sans-serif;color:#172238;max-width:1100px;margin:32px auto;padding:0 18px;background:#f5f7fb}h1{margin-bottom:4px}section{background:white;border:1px solid #dbe2ec;border-radius:12px;padding:18px;margin:18px 0}.pair{display:grid;grid-template-columns:1fr 1fr;gap:14px}figure{margin:0}img{width:100%;height:auto;border:1px solid #dce2e8;background:white}figcaption{font-weight:600;margin:6px 0}pre{white-space:pre-wrap}.notice{background:#fff3d8;padding:12px}@media(max-width:650px){.pair{grid-template-columns:1fr}}</style><h1>PDF comparison</h1><p>Text differences and sampled rendered-page differences are reported separately. Visual pixel sampling is approximate.</p><p>File A: ${htmlEscape(files[0].name)}<br>File B: ${htmlEscape(files[1].name)}</p>${omitted}${sections.join('')}`;
    return save(new TextEncoder().encode(html), 'comparison.html', `Compared extracted text and rendered pages. Side-by-side visual analysis covers ${limit} page(s)${max > limit ? `; ${max - limit} later page(s) omitted` : ''}.`, 'text/html');
  }

  if (id === 'ocr') return ocrPdf(files[0]);
  if (['pdf-to-pdfa'].includes(id)) {
    throw new Error(`${id} needs a processor that is not configured in this installation. No output was created.`);
  }

  const source = await loadPdf(files[0]);
  const count = source.getPageCount();
  const indices = parseRanges(options.pages, count);
  if (!indices.length) throw new Error('Select at least one page.');

  if (id === 'merge') {
    const out = await PDFDocument.create();
    for (const file of files) {
      const doc = await loadPdf(file);
      (await out.copyPages(doc, parseRanges(options.pages, doc.getPageCount()))).forEach(page => out.addPage(page));
    }
    return save(await out.save(), 'merged.pdf', `Merged ${files.length} PDF(s) into ${out.getPageCount()} pages.`);
  }

  if (id === 'extract') {
    const out = await PDFDocument.create();
    (await out.copyPages(source, indices)).forEach(page => out.addPage(page));
    return save(await out.save(), 'extracted-pages.pdf', `Extracted ${indices.length} page(s).`);
  }

  if (id === 'forms') {
    const form = source.getForm();
    if (options.mode === 'create') {
      const definitions = Array.isArray(options.fields) ? options.fields : [{ name: options.fieldName, type: options.fieldType, page: options.fieldPage, x: options.fieldX, y: options.fieldY, width: options.fieldWidth, height: options.fieldHeight, choices: String(options.fieldChoices || '').split(',').map(value => value.trim()).filter(Boolean) }];
      if (!definitions.length) throw new Error('Place at least one field on the page before exporting the form.');
      const names = new Set(form.getFields().map(field => field.getName()));
      for (const definition of definitions) {
        const name = String(definition.name || '').trim(), kind = String(definition.type || 'text');
        const pageNumber = Number(definition.page) || 1, x = Number(definition.x), y = Number(definition.y);
        const width = Number(definition.width), height = Number(definition.height);
        if (!name || !/^[\w.-]{1,80}$/.test(name)) throw new Error('Field names must use letters, numbers, dots, dashes or underscores (up to 80 characters).');
        if (names.has(name)) throw new Error(`A field named ${name} already exists in this PDF.`);
        if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > source.getPageCount()) throw new Error(`Field ${name} refers to a page outside this document.`);
        const page = source.getPage(pageNumber - 1), pageSize = page.getSize();
        if (![x, y, width, height].every(Number.isFinite) || width < 14 || height < 14 || x < 0 || y < 0 || x + width > pageSize.width || y + height > pageSize.height) throw new Error(`Field ${name} has invalid position or size for page ${pageNumber}.`);
        let field;
        if (kind === 'text') field = form.createTextField(name);
        else if (kind === 'checkbox') field = form.createCheckBox(name);
        else if (kind === 'radio') {
          const choices = (Array.isArray(definition.choices) ? definition.choices : []).map(String).map(value => value.trim()).filter(Boolean).slice(0, 20);
          if (choices.length < 2) throw new Error(`Radio field ${name} needs at least two choices.`);
          const radius = Math.min(18, height);
          if (x + choices.length * (radius + 6) > pageSize.width) throw new Error(`Radio field ${name} does not have enough width for its choices.`);
          field = form.createRadioGroup(name);
          choices.forEach((choice, index) => field.addOptionToPage(choice, page, { x: x + index * (radius + 6), y, width: radius, height: radius }));
        } else if (kind === 'dropdown') {
          const choices = (Array.isArray(definition.choices) ? definition.choices : []).map(String).map(value => value.trim()).filter(Boolean).slice(0, 100);
          if (!choices.length) throw new Error(`Dropdown field ${name} needs at least one choice.`);
          field = form.createDropdown(name); field.addOptions(choices); field.addToPage(page, { x, y, width, height });
        } else throw new Error(`Field ${name} has an unsupported type.`);
        if (kind === 'text' || kind === 'checkbox') field.addToPage(page, { x, y, width: kind === 'checkbox' ? Math.min(width, height) : width, height });
        if (definition.required && typeof field.enableRequired === 'function') field.enableRequired();
        names.add(name);
      }
      return save(await source.save(), 'form-fields-added.pdf', `Added ${definitions.length} interactive form field(s).`);
    }
    if (options.mode === 'extract') {
      const fields = {};
      for (const field of form.getFields()) {
        const name = field.getName();
        fields[name] = typeof field.getText === 'function' ? field.getText() : (typeof field.isChecked === 'function' ? field.isChecked() : (typeof field.getSelected === 'function' ? field.getSelected() : null));
      }
      return save(new TextEncoder().encode(JSON.stringify(fields, null, 2)), 'form-fields.json', `Extracted ${Object.keys(fields).length} form field(s).`, 'application/json');
    }
    let values;
    try { values = JSON.parse(options.values || '{}'); } catch { throw new Error('Form values must be valid JSON, for example {"Name":"Asha"}.'); }
    for (const [name, value] of Object.entries(values)) {
      let field;
      try { field = form.getField(name); } catch { throw new Error(`The PDF has no form field named “${name}”.`); }
      if (typeof field.setText === 'function') field.setText(String(value));
      else if (typeof field.check === 'function') value ? field.check() : field.uncheck();
      else if (typeof field.select === 'function') field.select(Array.isArray(value) ? value : String(value));
      else throw new Error(`Field “${name}” cannot be filled with text or a checkbox value.`);
    }
    return save(await source.save(), 'filled-form.pdf', `Filled ${Object.keys(values).length} form field(s).`);
  }

  if (id === 'organize') {
    const order = parseOrder(options.order, count);
    const out = await PDFDocument.create();
    (await out.copyPages(source, order)).forEach(page => out.addPage(page));
    return save(await out.save(), 'organized.pdf', `Exported ${order.length} page(s) in the requested order.`);
  }

  if (id === 'redact') {
    const regions = String(options.regions || '').split(';').map(v => v.trim()).filter(Boolean).map(value => {
      const nums = value.split(',').map(Number);
      if (nums.length !== 5 || nums.some(n => !Number.isFinite(n)) || nums[0] < 1 || nums.slice(1).some(n => n < 0) || nums[3] <= 0 || nums[4] <= 0) throw new Error('Redaction regions use page,x,y,width,height in PDF points, separated by semicolons.');
      return nums;
    });
    if (!regions.length) throw new Error('Add at least one redaction region. No content was changed.');
    const out = await PDFDocument.create();
    const task = (await pdfJs()).getDocument({ data: await read(files[0]) });
    try {
      const pdf = await task.promise;
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n), viewport = page.getViewport({ scale: 2 });
        const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport }).promise;
        for (const [pageNo, x, y, w, h] of regions) if (pageNo === n) { ctx.fillStyle = '#000'; ctx.fillRect(x * 2, viewport.height - (y + h) * 2, w * 2, h * 2); }
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        canvas.width = 0; canvas.height = 0;
        if (!png) throw new Error(`Could not securely render page ${n}.`);
        const embedded = await out.embedPng(new Uint8Array(await png.arrayBuffer()));
        const target = out.addPage([viewport.width / 2, viewport.height / 2]);
        target.drawImage(embedded, { x: 0, y: 0, width: viewport.width / 2, height: viewport.height / 2 });
        page.cleanup();
      }
    } finally { await task.destroy(); }
    return save(await out.save(), 'redacted.pdf', 'Redacted pages were flattened to images; original searchable text and vectors were removed from the output.');
  }

  if (id === 'edit') {
    if (Array.isArray(options.editHistory) && options.editHistory.length) {
      let current = files[0], output;
      for (let index = 0; index < options.editHistory.length; index++) {
        output = await processFiles('edit', [current, ...files.slice(1)], { ...options.editHistory[index], pages: options.editHistory[index].pages || options.pages });
        if (index < options.editHistory.length - 1) {
          const blob = await fetch(output.url).then(response => response.blob());
          URL.revokeObjectURL(output.url);
          current = new File([blob], output.name, { type: MIME_PDF });
        }
      }
      return { ...output, detail: `Applied ${options.editHistory.length} edit operation(s) to the PDF.` };
    }
    const mode = options.editMode || 'text';
    const pages = indices;
    const color = rgb(.95, .2, .15);
    let image = null;
    if (mode === 'image') {
      const file = files.find(candidate => candidate !== files[0] && /^image\/(png|jpeg)$/.test(candidate.type));
      if (!file) throw new Error('Add a PNG or JPEG image as a second file after the PDF.');
      const imageBytes = await read(file);
      image = file.type === 'image/png' ? await source.embedPng(imageBytes) : await source.embedJpg(imageBytes);
    }
    const x = Math.max(0, Number(options.x) || 48), y = Math.max(0, Number(options.y) || 680);
    const width = Math.max(4, Number(options.width) || 180), height = Math.max(4, Number(options.height) || 32);
    for (const index of pages) {
      const page = source.getPage(index), size = page.getSize();
      if (mode === 'text') {
        const text = String(options.text || '').trim();
        if (!text) throw new Error('Enter text to add to the PDF.');
        page.drawText(text, { x, y, size: Math.max(6, Math.min(72, Number(options.fontSize) || 12)), color: rgb(.12, .16, .23), maxWidth: size.width - x - 12 });
      } else if (mode === 'image') {
        page.drawImage(image, { x, y, width, height });
      } else if (mode === 'highlight') {
        page.drawRectangle({ x, y, width, height, color: rgb(1, .86, .2), opacity: .38, borderWidth: 0 });
      } else if (mode === 'underline') {
        page.drawLine({ start: { x, y }, end: { x: x + width, y }, color, thickness: Math.max(1, Number(options.thickness) || 2) });
      } else if (mode === 'rectangle') {
        page.drawRectangle({ x, y, width, height, borderColor: color, borderWidth: Math.max(1, Number(options.thickness) || 2) });
      } else if (mode === 'ellipse') {
        page.drawEllipse({ x: x + width / 2, y: y + height / 2, xScale: width / 2, yScale: height / 2, borderColor: color, borderWidth: Math.max(1, Number(options.thickness) || 2) });
      } else if (mode === 'note') {
        const text = String(options.text || '').trim();
        if (!text) throw new Error('Enter the sticky note text.');
        page.drawRectangle({ x, y, width, height, color: rgb(1, .94, .67), borderColor: rgb(.78, .62, .18), borderWidth: .8 });
        page.drawText(text, { x: x + 5, y: y + 5, size: Math.max(6, Math.min(24, Number(options.fontSize) || 10)), color: rgb(.2, .18, .1), maxWidth: width - 10 });
      } else if (mode === 'freehand') {
        const points = String(options.path || '').split(';').map(part => part.split(',').map(Number)).filter(pair => pair.length === 2 && pair.every(Number.isFinite));
        if (points.length < 2) throw new Error('Enter a freehand path as x,y points separated by semicolons.');
        for (let i = 1; i < points.length; i++) page.drawLine({ start: { x: points[i - 1][0], y: points[i - 1][1] }, end: { x: points[i][0], y: points[i][1] }, color, thickness: Math.max(1, Number(options.thickness) || 2) });
      } else throw new Error('Choose a supported edit type.');
    }
    return save(await source.save(), 'edited.pdf', `Applied ${mode} ${pages.length === 1 ? 'markup' : `to ${pages.length} pages`}.`);
  }
  if (id === 'sign') {
    const text = id === 'sign' ? options.signature : options.text;
    if (!text?.trim() && !options.signatureImage) throw new Error(id === 'sign' ? 'Draw a signature or enter signature text.' : 'Enter text to add to the PDF.');
    const font = text?.trim() ? await source.embedFont(id === 'sign' ? StandardFonts.TimesRomanItalic : StandardFonts.Helvetica) : null;
    let signatureImage;
    if (id === 'sign' && options.signatureImage) {
      const [header, encoded] = options.signatureImage.split(',');
      const data = Uint8Array.from(atob(encoded || ''), char => char.charCodeAt(0));
      if (header?.includes('image/png')) signatureImage = await source.embedPng(data);
      else if (header?.includes('image/jpeg')) signatureImage = await source.embedJpg(data);
      else throw new Error('The drawn signature image is not a supported PNG or JPEG.');
    }
    for (const index of indices) {
      const page = source.getPage(index), { width, height } = page.getSize();
      const x = Math.max(0, Math.min(width - 20, Number(options.x) || 48));
      const y = Math.max(12, Math.min(height - 20, Number(options.y) || (id === 'sign' ? 72 : height - 72)));
      const size = Math.max(6, Math.min(72, Number(options.fontSize) || (id === 'sign' ? 24 : 12)));
      if (text?.trim()) page.drawText(text, { x, y, size, font, color: rgb(.12, .16, .23), maxWidth: width - x - 24 });
      if (signatureImage) { const imageWidth = Math.min(180, width - x - 24); page.drawImage(signatureImage, { x, y: y - 12, width: imageWidth, height: imageWidth * signatureImage.height / signatureImage.width }); }
      if (id === 'sign' && text?.trim()) page.drawLine({ start: { x, y: y - 5 }, end: { x: Math.min(width - 24, x + Math.max(110, font.widthOfTextAtSize(text, size) + 8)), y: y - 5 }, thickness: .7, color: rgb(.12, .16, .23) });
    }
    return save(await source.save(), id === 'sign' ? 'signed.pdf' : 'edited.pdf', id === 'sign' ? `Embedded a visible ${signatureImage ? 'drawn' : 'typed'} signature${text ? ` for ${text}` : ''}.` : `Added text to ${indices.length} page(s).`);
  }

  if (id === 'remove') {
    if (indices.length === count) throw new Error('At least one page must remain.');
    indices.slice().reverse().forEach(index => source.removePage(index));
  } else if (id === 'rotate') {
    for (const index of indices) { const page = source.getPage(index); page.setRotation(degrees((page.getRotation().angle + (Number(options.degrees) || 90)) % 360)); }
  } else if (id === 'page-numbers') {
    const font = await source.embedFont(StandardFonts.Helvetica);
    for (const index of indices) { const page = source.getPage(index), { width, height } = page.getSize(); page.drawText(String((Number(options.start) || 1) + index), { x: width / 2 - 8, y: options.position === 'top' ? height - 24 : 18, size: 11, font, color: rgb(.25, .25, .25) }); }
  } else if (id === 'watermark') {
    if (!options.text?.trim()) throw new Error('Enter watermark text first.');
    const font = await source.embedFont(StandardFonts.Helvetica);
    for (const index of indices) { const page = source.getPage(index), { width, height } = page.getSize(); page.drawText(options.text, { x: width * .15, y: height * .5, size: 36, font, color: rgb(.75, .2, .2), opacity: .28, rotate: degrees(-28) }); }
  } else if (id === 'crop') {
    const margin = Math.max(0, Math.min(40, Number(options.marginPercent ?? 5))) / 100;
    for (const index of indices) { const page = source.getPage(index), { width, height } = page.getSize(); page.setCropBox(width * margin, height * margin, width * (1 - margin * 2), height * (1 - margin * 2)); }
  } else if (id !== 'repair') {
    throw new Error(`Unknown tool: ${id}`);
  }

  const output = await source.save({ useObjectStreams: true });
  const name = id === 'repair' ? 'repaired.pdf' : id === 'remove' ? 'pages-removed.pdf' : id === 'rotate' ? 'rotated.pdf' : id === 'crop' ? 'cropped.pdf' : id === 'watermark' ? 'watermarked.pdf' : id === 'page-numbers' ? 'numbered.pdf' : 'updated.pdf';
  return save(output, name, `${id === 'repair' ? 'Rebuilt' : 'Updated'} PDF with ${source.getPageCount()} page(s).`);
}

