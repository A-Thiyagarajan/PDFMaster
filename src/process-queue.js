const workerSafeIds = new Set([
  'merge', 'split', 'remove', 'extract', 'organize', 'rotate', 'page-numbers',
  'watermark', 'crop', 'edit', 'sign', 'forms', 'metadata', 'repair',
  'jpg-to-pdf', 'scan', 'protect', 'unlock'
]);
const MAX_PENDING_JOBS = 4;
const queue = [];
let active = null;
let nextId = 1;

function pump() {
  if (active || !queue.length) return;
  const job = queue.shift();
  active = job;
  let worker;
  try {
    worker = new Worker(new URL('./process.worker.js', import.meta.url), { type: 'module' });
  } catch (error) {
    active = null;
    job.reject(new Error(`Background processing is unavailable: ${error.message}`));
    pump();
    return;
  }
  job.worker = worker;
  worker.onmessage = ({ data }) => {
    if (active !== job) return;
    if (data.type === 'progress') { job.onProgress?.(data.stage); return; }
    if (data.type === 'error') return finish(job, new Error(data.message));
    if (data.type === 'complete') {
      const { blob, ...metadata } = data.result;
      finish(job, null, { ...metadata, url: URL.createObjectURL(blob) });
    }
  };
  worker.onerror = event => finish(job, new Error(event.message || 'Background processing failed.'));
  job.onProgress?.('Processing in background');
  worker.postMessage({ id: job.toolId, files: job.files, options: job.options });
}

function finish(job, error, result) {
  if (active !== job) return;
  job.worker?.terminate();
  active = null;
  if (error) job.reject(error); else job.resolve(result);
  pump();
}

export function supportsBackgroundProcessing(toolId) { return workerSafeIds.has(toolId); }

export function enqueueProcessing(toolId, files, options = {}, onProgress) {
  if (!supportsBackgroundProcessing(toolId)) {
    const promise = import('./process.js').then(({ processFiles }) => {
      onProgress?.('Processing file');
      return processFiles(toolId, files, options);
    });
    return { promise, cancellable: false, cancel: () => false };
  }
  if (queue.length + (active ? 1 : 0) >= MAX_PENDING_JOBS) {
    return { promise: Promise.reject(new Error('The processing queue is full. Wait for a job to finish and try again.')), cancellable: true, cancel: () => false };
  }
  const job = { id: nextId++, toolId, files, options, onProgress, worker: null };
  const promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
  job.promise = promise;
  queue.push(job);
  onProgress?.(`Queued (${queue.length} waiting)`);
  pump();
  return {
    promise,
    cancellable: true,
    cancel() {
      if (active === job) { job.worker?.terminate(); active = null; job.reject(new Error('Processing canceled.')); pump(); return true; }
      const index = queue.indexOf(job);
      if (index < 0) return false;
      queue.splice(index, 1);
      job.reject(new Error('Processing canceled.'));
      return true;
    }
  };
}
