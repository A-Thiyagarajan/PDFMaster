import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PDFDocument } from 'pdf-lib';

const pythonCommand = process.platform === 'win32' ? 'py' : 'python3';
const pythonArgs = process.platform === 'win32' ? ['-3', 'server/python_service.py'] : ['server/python_service.py'];
const pythonPort = 8160, nodePort = 5160;
const python = spawn(pythonCommand, pythonArgs, { env: { ...process.env, PORT: String(pythonPort) }, stdio: 'ignore' });
const api = spawn(process.execPath, ['server/server.js'], { env: { ...process.env, PORT: String(nodePort), PYTHON_SERVICE_URL: `http://127.0.0.1:${pythonPort}`, CLIENT_ORIGIN: 'http://localhost:5173' }, stdio: 'ignore' });
const stop = child => { if (child && child.exitCode === null) child.kill(); };
async function pollHealth(url) {
  for (let i = 0; i < 30; i++) {
    try { const response = await fetch(url); if (response.ok) return response; } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`Service did not become healthy: ${url}`);
}
try {
  await pollHealth(`http://127.0.0.1:${pythonPort}/healthz`);
  const health = await pollHealth(`http://127.0.0.1:${nodePort}/api/health`);
  const report = await health.json();
  if (report.status !== 'ok' || report.python?.service !== 'pdfmaster-python') throw new Error('Node health did not confirm Python availability.');
  const pdf = await PDFDocument.create(); pdf.addPage([300, 300]);
  const form = new FormData(); form.append('files', new Blob([await pdf.save()], { type: 'application/pdf' }), 'deployment-smoke.pdf'); form.append('options', '{}');
  const response = await fetch(`http://127.0.0.1:${nodePort}/api/process/repair`, { method: 'POST', body: form, headers: { Origin: 'http://localhost:5173' } });
  const output = new Uint8Array(await response.arrayBuffer());
  if (!response.ok || new TextDecoder().decode(output.slice(0, 5)) !== '%PDF-') throw new Error(`End-to-end repair failed (${response.status}): ${new TextDecoder().decode(output)}`);
  if (response.headers.get('access-control-allow-origin') !== 'http://localhost:5173') throw new Error('Expected CORS allow-origin header was not returned.');
  console.log(JSON.stringify({ nodeHealth: report.status, pythonHealth: report.python.service, processStatus: response.status, outputBytes: output.length, corsOrigin: response.headers.get('access-control-allow-origin') }));
} finally {
  stop(api); stop(python);
  await Promise.all([api, python].map(async child => { if (child.exitCode === null) await once(child, 'exit').catch(() => {}); }));
}
