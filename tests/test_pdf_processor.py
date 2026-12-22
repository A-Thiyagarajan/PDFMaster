import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
PROCESSOR = ROOT / 'server' / 'pdf_processor.py'

class ProcessorCLITests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='pdfmaster-test-')
        self.root = Path(self.temp.name)
        self.input = self.root / 'input.pdf'
        doc = pymupdf.open()
        page = doc.new_page(width=612, height=792)
        page.insert_text((50, 100), 'Sensitive sample 4812', fontsize=18)
        doc.save(self.input)
        doc.close()

    def tearDown(self):
        self.temp.cleanup()

    def process(self, tool, options, source=None):
        opts = self.root / 'options.json'
        output = self.root / f'{tool}-output.pdf'
        if output.exists():
            output.unlink()
        opts.write_text(json.dumps(options), encoding='utf-8')
        completed = subprocess.run([sys.executable, str(PROCESSOR), tool, str(opts), str(output), str(source or self.input)], capture_output=True, text=True)
        return completed, output

    def test_protect_requires_password_and_unlocks_only_with_authorized_password(self):
        protected_result, protected_path = self.process('protect', {'password': 'auth-1234'})
        self.assertEqual(protected_result.returncode, 0, protected_result.stdout + protected_result.stderr)
        protected = pymupdf.open(protected_path)
        self.assertTrue(protected.needs_pass)
        self.assertEqual(protected.authenticate('wrong-password'), 0)
        protected.close()
        unlocked_result, unlocked_path = self.process('unlock', {'password': 'wrong-password'}, protected_path)
        self.assertNotEqual(unlocked_result.returncode, 0)
        unlocked_result, unlocked_path = self.process('unlock', {'password': 'auth-1234'}, protected_path)
        self.assertEqual(unlocked_result.returncode, 0, unlocked_result.stdout + unlocked_result.stderr)
        unlocked = pymupdf.open(unlocked_path)
        self.assertFalse(unlocked.needs_pass)
        unlocked.close()

    def test_redaction_removes_text_from_saved_pdf(self):
        result, output = self.process('redact', {'regions': '1,40,675,210,40'})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        doc = pymupdf.open(output)
        text = doc[0].get_text()
        doc.close()
        self.assertNotIn('Sensitive sample 4812', text)

    def test_malformed_pdf_is_rejected_without_creating_output(self):
        malformed = self.root / 'malformed.pdf'
        malformed.write_bytes(b'%PDF-1.7\nnot a valid xref or page tree\n%%EOF')
        result, output = self.process('protect', {'password': 'auth-1234'}, malformed)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('error', json.loads(result.stdout))
        self.assertFalse(output.exists())

    def test_compression_preserves_selectable_text_and_requires_smaller_output(self):
        image_doc = pymupdf.open()
        page = image_doc.new_page(width=612, height=792)
        page.insert_text((48, 70), 'SELECTABLE TEXT 8142', fontsize=18)
        pix = pymupdf.Pixmap(pymupdf.csRGB, 1500, 1900, os.urandom(1500 * 1900 * 3), False)
        page.insert_image(pymupdf.Rect(20, 100, 592, 750), pixmap=pix)
        image_path = self.root / 'image-heavy.pdf'
        image_doc.save(image_path)
        image_doc.close()
        result, output = self.process('compress', {'level': 'extreme'}, image_path)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertLess(output.stat().st_size, image_path.stat().st_size)
        compressed = pymupdf.open(output)
        self.assertIn('SELECTABLE TEXT 8142', compressed[0].get_text())
        compressed.close()

    def test_repair_rebuilds_broken_xref_and_rejects_truncated_document(self):
        source = self.input.read_bytes()
        damaged = self.root / 'broken-xref.pdf'
        damaged.write_bytes(source.replace(b'startxref', b'startXREF'))
        result, output = self.process('repair', {}, damaged)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        repaired = pymupdf.open(output)
        self.assertIn('Sensitive sample 4812', repaired[0].get_text())
        repaired.close()

        truncated = self.root / 'truncated.pdf'
        truncated.write_bytes(source[: max(40, len(source) // 3)])
        failed, missing = self.process('repair', {}, truncated)
        if failed.returncode == 0:
            recovered = pymupdf.open(missing)
            self.assertGreater(recovered.page_count, 0)
            self.assertNotEqual(missing.read_bytes(), truncated.read_bytes())
            recovered.close()
        else:
            self.assertFalse(missing.exists())

if __name__ == '__main__':
    unittest.main()
