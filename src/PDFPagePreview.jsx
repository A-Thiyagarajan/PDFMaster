import { useEffect, useRef, useState } from 'react';
import { Check, FileText } from 'lucide-react';

const PAGE_BATCH = 60;
let pdfJsPromise;
async function loadPdfJs() {
  pdfJsPromise ||= (async () => {
    const pdfjs = await import('pdfjs-dist');
    const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    return pdfjs;
  })();
  return pdfJsPromise;
}

export default function PDFPagePreview({ file, selected, onToggle, onCount, organizing = false, order, onReorder }) {
  const [pages, setPages] = useState([]), [loading, setLoading] = useState(false), [error, setError] = useState(''), [dragging, setDragging] = useState(null), [limit, setLimit] = useState(PAGE_BATCH);
  const [thumbs, setThumbs] = useState({});
  const refs = useRef(new Map());
  const rendering = useRef(new Set());
  useEffect(() => {
    let cancelled = false, task;
    setPages([]); setThumbs({}); rendering.current.clear(); setLimit(PAGE_BATCH); setError('');
    if (!file || !file.type.includes('pdf')) { onCount(0); return () => { cancelled = true; }; }
    setLoading(true);
    (async () => {
      try {
        const pdfjs = await loadPdfJs();
        if (cancelled) return;
        task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
        const pdf = await task.promise;
        if (cancelled) return;
        onCount(pdf.numPages);
        setPages(Array.from({ length: pdf.numPages }, (_, i) => ({ number: i + 1, pdf })));
      } catch (e) { if (!cancelled) setError(e?.message || 'Could not preview this PDF.'); }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; task?.destroy?.(); };
  }, [file, onCount]);

  useEffect(() => {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const number = Number(entry.target.dataset.page);
        if (rendering.current.has(number)) continue;
        const page = pages.find(item => item.number === number);
        if (!page) continue;
        rendering.current.add(number);
        (async () => {
          try {
            const pdfPage = await page.pdf.getPage(number);
            const viewport = pdfPage.getViewport({ scale: .32 });
            const canvas = document.createElement('canvas');
            canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
            await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
            const src = canvas.toDataURL('image/jpeg', .72);
            pdfPage.cleanup(); canvas.width = 0; canvas.height = 0;
            setThumbs(value => ({ ...value, [number]: src }));
          } catch (e) { rendering.current.delete(number); setError(e?.message || `Could not render page ${number}.`); }
        })();
      }
    }, { rootMargin: '240px' });
    refs.current.forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [pages, limit]);

  const visible = order ? order.split(',').map(Number).map(n => pages.find(p => p.number === n)).filter(Boolean) : pages;
  return <aside className="pdf-preview-panel"><div className="preview-heading"><div><b>Page preview</b><small>{!file ? 'Add a PDF to preview pages' : !file.type.includes('pdf') ? 'This file has no PDF pages' : loading ? 'Preparing PDF preview…' : `${pages.length} page${pages.length === 1 ? '' : 's'}`}</small></div>{pages.length > 0 && <button onClick={() => onToggle('all')}>{selected === null ? 'Select pages' : 'Select all'}</button>}</div>{!file || !file.type.includes('pdf') ? <div className="preview-empty"><FileText size={25}/><span>{file ? 'Page previews are available for PDF files.' : 'Your page thumbnails will appear here.'}</span></div> : <>{loading && <div className="preview-loading">Opening PDF preview…</div>}{error && <div className="preview-error">{error}</div>}<div className="preview-page-grid">{visible.slice(0, limit).map(p => { const active = selected === null || selected.includes(p.number); return <button ref={node => { if (node) refs.current.set(p.number, node); else refs.current.delete(p.number); }} data-page={p.number} key={p.number} className={`preview-page ${active ? 'selected' : ''}`} draggable={organizing} onDragStart={() => setDragging(p.number)} onDragOver={e => organizing && e.preventDefault()} onDrop={e => { if (organizing) { e.preventDefault(); onReorder(dragging, p.number); setDragging(null); } }} onClick={() => onToggle(p.number)} aria-pressed={active}><span className="preview-thumb">{thumbs[p.number] ? <img src={thumbs[p.number]} alt={`Page ${p.number}`} loading="lazy"/> : <span className="thumb-placeholder">Page {p.number}</span>}{active && <i><Check size={12}/></i>}</span><span>Page {p.number}</span></button>; })}</div>{limit < visible.length && <button className="preview-more" onClick={() => setLimit(value => Math.min(value + PAGE_BATCH, visible.length))}>Load next {Math.min(PAGE_BATCH, visible.length - limit)} pages</button>}{pages.length > 0 && <div className="preview-selection">{selected === null ? 'All pages selected' : `${selected.length} of ${pages.length} selected`}</div>}</>}</aside>;
}
