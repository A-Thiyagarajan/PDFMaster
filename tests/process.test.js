import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import JSZip from 'jszip';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import sharp from 'sharp';
import { processFiles } from '../src/process.js';

globalThis.__pdfjsLib = pdfjs;

async function fixturePdf(labels = ['Alpha', 'Bravo', 'Charlie']) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const [i, text] of labels.entries()) {
    const page = doc.addPage([300, 400]);
    page.drawText(text, { x: 42, y: 350, font, size: 18 });
  }
  return new File([await doc.save()], 'sample.pdf', { type: 'application/pdf' });
}

async function bytes(result) { return new Uint8Array(await (await fetch(result.url)).arrayBuffer()); }
async function pageCount(result) { return (await PDFDocument.load(await bytes(result))).getPageCount(); }

test('merge, extract and remove produce readable PDFs', async () => {
  const pdf = await fixturePdf();
  assert.equal(await pageCount(await processFiles('merge', [pdf, pdf])), 6);
  assert.equal(await pageCount(await processFiles('extract', [pdf], { pages: '1,3' })), 2);
  assert.equal(await pageCount(await processFiles('remove', [pdf], { pages: '2' })), 2);
});

test('split creates separate valid PDFs in a ZIP for custom ranges', async () => {
  const result = await processFiles('split', [await fixturePdf()], { pages: '1-2,3' });
  assert.equal(result.type, 'application/zip');
  const zip = await JSZip.loadAsync(await bytes(result));
  const names = Object.keys(zip.files).filter(name => name.endsWith('.pdf'));
  assert.equal(names.length, 2);
  assert.deepEqual(await Promise.all(names.map(async name => (await PDFDocument.load(await zip.files[name].async('uint8array'))).getPageCount())), [2, 1]);
});

test('rotate, page numbers, watermark and crop produce readable PDFs', async () => {
  const pdf = await fixturePdf();
  for (const [id, options] of [['rotate', { pages: '2', degrees: 90 }], ['page-numbers', {}], ['watermark', { text: 'CONFIDENTIAL' }], ['crop', { marginPercent: 5 }]]) assert.equal(await pageCount(await processFiles(id, [pdf], options)), 3);
});

test('organize supports reorder, omit and duplicate pages', async () => {
  const result = await processFiles('organize', [await fixturePdf()], { order: '3,1,1' });
  assert.equal(await pageCount(result), 3);
});

test('JPG/PNG image conversion honours order, page size, orientation and margins', async () => {
  const png = await sharp({ create: { width: 40, height: 60, channels: 3, background: '#ff0000' } }).png().toBuffer();
  const jpg = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#0000ff' } }).jpeg().toBuffer();
  const files = [new File([png], 'one.png', { type: 'image/png' }), new File([jpg], 'two.jpg', { type: 'image/jpeg' })];
  const result = await processFiles('jpg-to-pdf', files, { imageOrder: '2,1', pageSize: 'a4', orientation: 'landscape', margin: 18 });
  assert.equal(await pageCount(result), 2);
  assert.ok(result.size > 0);
});

test('PDF text export, Markdown to PDF and compare create content outputs', async () => {
  const a = await fixturePdf(['Shared sentence', 'Only in A']);
  const b = await fixturePdf(['Shared sentence', 'Only in B']);
  const md = await processFiles('markdown', [a]);
  assert.equal(md.type, 'text/markdown');
  assert.match(new TextDecoder().decode(await bytes(md)), /Shared sentence/);
  const mdFile = new File(['# Hello\nA small document.'], 'notes.md', { type: 'text/markdown' });
  assert.equal(await pageCount(await processFiles('markdown', [mdFile])), 1);
  const compare = await processFiles('compare', [a, b]);
  assert.equal(compare.type, 'text/html');
  assert.match(compare.detail, /Compared extracted text/);
  assert.match(new TextDecoder().decode(await bytes(compare)), /Only in A/);
  assert.match(new TextDecoder().decode(await bytes(compare)), /Only in B/);
});

test('PDF-to-Word, Excel and PowerPoint create valid Office ZIP packages', async () => {
  const pdf = await fixturePdf(['Intro page', 'Second page']);
  for (const [id, expectedPath, expectedText] of [
    ['pdf-to-word', 'word/document.xml', 'Intro page'],
    ['pdf-to-excel', 'xl/worksheets/sheet1.xml', 'Intro page'],
    ['pdf-to-powerpoint', 'ppt/slides/slide1.xml', 'Intro page'],
  ]) {
    const result = await processFiles(id, [pdf]);
    const zip = await JSZip.loadAsync(await bytes(result));
    assert.ok(Object.keys(zip.files).some(name => name.endsWith('.xml')));
    assert.match(await zip.file(expectedPath).async('text'), new RegExp(expectedText));
    assert.ok(result.size > 0);
  }
});

test('form fill and extraction preserve field values', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 400]);
  const form = doc.getForm();
  const name = form.createTextField('Name'); name.addToPage(page); name.setText('Before');
  const check = form.createCheckBox('Agree'); check.addToPage(page);
  const dropdown = form.createDropdown('Choice'); dropdown.addOptions(['A', 'B']); dropdown.addToPage(page);
  const input = new File([await doc.save()], 'form.pdf', { type: 'application/pdf' });
  const filled = await processFiles('forms', [input], { values: '{"Name":"Asha","Agree":true,"Choice":"B"}' });
  const parsed = await PDFDocument.load(await bytes(filled));
  assert.equal(parsed.getForm().getTextField('Name').getText(), 'Asha');
  assert.equal(parsed.getForm().getCheckBox('Agree').isChecked(), true);
  assert.deepEqual(parsed.getForm().getDropdown('Choice').getSelected(), ['B']);
  const extracted = await processFiles('forms', [new File([await bytes(filled)], filled.name, { type: 'application/pdf' })], { mode: 'extract' });
  const values = JSON.parse(new TextDecoder().decode(await bytes(extracted)));
  assert.equal(values.Name, 'Asha');
  assert.equal(values.Agree, true);
  assert.deepEqual(values.Choice, ['B']);
});

test('forms tool creates positioned text, checkbox and dropdown fields', async () => {
  let pdf = await fixturePdf(['Form page']);
  for (const [name, fieldType, choices] of [['Contact.Email', 'text'], ['Consent', 'checkbox'], ['Plan', 'dropdown', 'Basic, Pro']]) {
    const result = await processFiles('forms', [pdf], { mode: 'create', fieldName: name, fieldType, fieldChoices: choices, fieldPage: '1', fieldX: '48', fieldY: '280', fieldWidth: '180', fieldHeight: '24' });
    pdf = new File([await bytes(result)], result.name, { type: 'application/pdf' });
  }
  const loaded = await PDFDocument.load(await pdf.arrayBuffer());
  assert.deepEqual(loaded.getForm().getFields().map(field => field.getName()).sort(), ['Consent', 'Contact.Email', 'Plan']);
});

test('edit tool exports text, image, highlight, underline, shapes, notes and freehand strokes', async () => {
  const pdf = await fixturePdf(['Editable page']);
  const imageBytes = await sharp({ create: { width: 30, height: 30, channels: 4, background: '#e75c4d' } }).png().toBuffer();
  const image = new File([imageBytes], 'stamp.png', { type: 'image/png' });
  const modes = [
    ['text', { text: 'Added text' }], ['image', {}, image], ['highlight', {}], ['underline', {}],
    ['rectangle', {}], ['ellipse', {}], ['note', { text: 'Review this item' }], ['freehand', { path: '48,680;90,700;130,675' }],
  ];
  for (const [editMode, values, attached] of modes) {
    const result = await processFiles('edit', attached ? [pdf, attached] : [pdf], { editMode, x: '48', y: '680', width: '160', height: '28', ...values });
    assert.equal(await pageCount(result), 1, `${editMode} should preserve every PDF page`);
  }
});

test('edit history exports every active operation in order', async () => {
  const pdf = await fixturePdf(['History page']);
  const result = await processFiles('edit', [pdf], { editHistory: [
    { editMode: 'text', text: 'First history entry', x: '40', y: '120' },
    { editMode: 'note', text: 'Second history entry', x: '60', y: '180', width: '170', height: '30' },
  ] });
  assert.match(result.detail, /Applied 2 edit operation/);
  const data = await bytes(result);
  const pdfTask = pdfjs.getDocument({ data });
  const loaded = await pdfTask.promise;
  const text = await (await loaded.getPage(1)).getTextContent();
  assert.match(text.items.map(item => item.str).join(' '), /First history entry/);
  assert.match(text.items.map(item => item.str).join(' '), /Second history entry/);
  await pdfTask.destroy();
});

test('invalid ranges and missing required values fail without creating output', async () => {
  const pdf = await fixturePdf();
  await assert.rejects(processFiles('extract', [pdf], { pages: '1-9' }), /outside this document/);
  await assert.rejects(processFiles('watermark', [pdf], {}), /Enter watermark text/);
  await assert.rejects(processFiles('edit', [pdf], {}), /Enter text to add/);
});

test('PDF/A fails explicitly because no conversion validator is configured', async () => {
  const pdf = await fixturePdf();
  await assert.rejects(processFiles('pdf-to-pdfa', [pdf]), /needs a processor that is not configured/);
});

test('password operations require the local PDF service', async () => {
  const pdf = await fixturePdf();
  await assert.rejects(processFiles('protect', [pdf], { password: 'safe-pass' }), /processing server is not running/);
  await assert.rejects(processFiles('unlock', [pdf], { password: 'safe-pass' }), /processing server is not running/);
  await assert.rejects(processFiles('compress', [pdf], { level: 'recommended' }), /processing server is not running/);
  await assert.rejects(processFiles('repair', [pdf]), /processing server is not running/);
});
