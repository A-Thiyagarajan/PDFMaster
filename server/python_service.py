import json
import os
import subprocess
import sys
import tempfile
from io import BytesIO
from pathlib import Path
from flask import Flask, jsonify, request, send_file

app = Flask(__name__)
app.config['MAX_CONTENT_LENGTH'] = int(os.environ.get('MAX_TOTAL_UPLOAD_SIZE', 100 * 1024 * 1024))
PROCESSOR = Path(__file__).with_name('pdf_processor.py')
ALLOWED = {'protect', 'unlock', 'redact', 'sign', 'forms', 'compress', 'repair'}
MAX_FILE_SIZE = int(os.environ.get('MAX_FILE_SIZE', 50 * 1024 * 1024))
TIMEOUT = int(os.environ.get('PROCESSING_TIMEOUT_SECONDS', '120'))

@app.get('/healthz')
def health():
    return jsonify(status='ok', service='pdfmaster-python')

@app.post('/process/<tool>')
def process(tool):
    if tool not in ALLOWED:
        return jsonify(error='This Python processor is not available.'), 400
    files = request.files.getlist('files')
    if not files:
        return jsonify(error='Choose a file first.'), 400
    with tempfile.TemporaryDirectory(prefix='pdfmaster-') as temp:
        root = Path(temp)
        input_paths = []
        total = 0
        for index, item in enumerate(files):
            safe_name = Path(item.filename or f'input-{index + 1}.pdf').name
            target = root / f'input-{index + 1}{Path(safe_name).suffix.lower()}'
            item.save(target)
            total += target.stat().st_size
            if target.stat().st_size > MAX_FILE_SIZE:
                return jsonify(error=f'File exceeds the {MAX_FILE_SIZE // (1024 * 1024)} MiB limit.'), 413
            input_paths.append(str(target))
        if total > app.config['MAX_CONTENT_LENGTH']:
            return jsonify(error='Combined upload limit exceeded.'), 413
        options_path, output_path = root / 'options.json', root / 'output.pdf'
        try:
            options = json.loads(request.form.get('options', '{}'))
            options_path.write_text(json.dumps(options), encoding='utf-8')
        except (ValueError, TypeError):
            return jsonify(error='Processing options must be valid JSON.'), 400
        command = [sys.executable, str(PROCESSOR), tool, str(options_path), str(output_path), *input_paths]
        try:
            result = subprocess.run(command, capture_output=True, text=True, timeout=TIMEOUT, check=False)
        except subprocess.TimeoutExpired:
            return jsonify(error='Python processing timed out. Try a smaller PDF.'), 504
        try:
            payload = json.loads(result.stdout)
        except (ValueError, TypeError):
            payload = {}
        if result.returncode != 0:
            return jsonify(error=payload.get('error', 'PDF processing failed.')), 422
        if not output_path.is_file():
            return jsonify(error='Processor did not create an output file.'), 500
        response = send_file(BytesIO(output_path.read_bytes()), as_attachment=True, download_name=payload.get('name', 'result.pdf'), mimetype=payload.get('type', 'application/pdf'))
        response.headers['X-PDFMaster-Processor-Max-RSS-KB'] = str(payload.get('max_rss_kb', 0))
        return response

@app.errorhandler(413)
def too_large(_error):
    return jsonify(error='Combined upload limit exceeded.'), 413

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=int(os.environ.get('PORT', '8000')))
