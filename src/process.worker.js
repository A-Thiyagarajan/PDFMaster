import { processFiles } from './process.js';

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ type: 'progress', stage: 'Preparing document' });
    const result = await processFiles(data.id, data.files, data.options);
    self.postMessage({ type: 'progress', stage: 'Packaging output' });
    const blob = await fetch(result.url).then(response => response.blob());
    URL.revokeObjectURL(result.url);
    const { url, ...metadata } = result;
    self.postMessage({ type: 'complete', result: { ...metadata, blob } });
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message || 'Background processing failed.' });
  }
};
