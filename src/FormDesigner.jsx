import { useEffect, useRef, useState } from 'react';
import './form-designer.css';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export default function FormDesigner({ file, fields = [], onChange }) {
  const canvasRef = useRef(null);
  const hostRef = useRef(null);
  const dragRef = useRef(null);
  const toolRef = useRef('text');
  const suppressPaperClick = useRef(false);
  const [pageInfo, setPageInfo] = useState(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [tool, setTool] = useState('text');
  const [selected, setSelected] = useState(null);
  const [message, setMessage] = useState('');
  const key = file ? `pdfmaster-form-layout:${file.name}:${file.size}:${file.lastModified}` : '';

  useEffect(() => {
    let active = true;
    let task;
    (async () => {
      if (!file || !file.type.includes('pdf')) { setPageInfo(null); return; }
      try {
        const pdfjs = await import('pdfjs-dist');
        const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
        const pdf = await task.promise;
        const page = await pdf.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(1.25, 720 / base.width);
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!active || !canvas) return;
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        setPageInfo({ width: base.width, height: base.height, scale, pageCount: pdf.numPages, currentPage: pageNumber });
        page.cleanup();
        await pdf.destroy();
      } catch (error) { if (active) setMessage(`Preview unavailable: ${error.message}`); }
    })();
    return () => { active = false; task?.destroy(); };
  }, [file, pageNumber]);

  const update = next => { onChange(next); if (selected && !next.some(field => field.id === selected)) setSelected(null); };
  const saveLayout = () => {
    try { localStorage.setItem(key, JSON.stringify({ version: 1, fields })); setMessage('Form layout saved on this device.'); }
    catch { setMessage('Could not save the layout in browser storage.'); }
  };
  const loadLayout = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (saved?.version !== 1 || !Array.isArray(saved.fields)) throw new Error();
      update(saved.fields); setMessage(`Loaded ${saved.fields.length} saved field(s).`);
    } catch { setMessage('No valid saved layout was found for this PDF.'); }
  };
  const createAt = event => {
    if (suppressPaperClick.current) { suppressPaperClick.current = false; return; }
    if (event.target !== event.currentTarget && event.target !== canvasRef.current) return;
    if (!pageInfo || !hostRef.current) return;
    const bounds = hostRef.current.getBoundingClientRect();
    const activeTool = hostRef.current.closest('.form-designer')?.dataset.currentTool || toolRef.current;
    const width = activeTool === 'checkbox' ? 22 : 160, height = activeTool === 'checkbox' ? 22 : 26;
    const x = clamp((event.clientX - bounds.left) / pageInfo.scale - width / 2, 0, pageInfo.width - width);
    const top = clamp((event.clientY - bounds.top) / pageInfo.scale - height / 2, 0, pageInfo.height - height);
    const field = { id: crypto.randomUUID(), name: `field_${fields.length + 1}`, type: activeTool, page: pageNumber, x, y: pageInfo.height - top - height, width, height, choices: activeTool === 'radio' || activeTool === 'dropdown' ? ['Option 1', 'Option 2'] : [], required: false };
    update([...fields, field]); setSelected(field.id);
  };
  const startDrag = (event, field, resize = false) => {
    event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
    suppressPaperClick.current = true;
    dragRef.current = { id: field.id, resize, startX: event.clientX, startY: event.clientY, ...field };
  };
  const moveDrag = event => {
    const drag = dragRef.current;
    if (!drag || !pageInfo) return;
    const dx = (event.clientX - drag.startX) / pageInfo.scale;
    const dy = (event.clientY - drag.startY) / pageInfo.scale;
    update(fields.map(field => field.id !== drag.id ? field : drag.resize
      ? { ...field, width: clamp(drag.width + dx, 14, pageInfo.width - drag.x), height: clamp(drag.height - dy, 14, pageInfo.height - drag.y) }
      : { ...field, x: clamp(drag.x + dx, 0, pageInfo.width - field.width), y: clamp(drag.y - dy, 0, pageInfo.height - field.height) }));
  };
  const chosen = fields.find(field => field.id === selected);
  const patchChosen = patch => update(fields.map(field => field.id === selected ? { ...field, ...patch } : field));

  return <section className="form-designer" aria-label="Visual form field designer" data-current-tool={tool} data-active-tool-ref={toolRef.current}>
    <div className="form-designer-head"><strong>Form field layout</strong><div><button type="button" onClick={saveLayout}>Save layout</button><button type="button" onClick={loadLayout}>Load layout</button></div></div>
    <p>Choose a field, then click the page to place it. Drag a field to move it; drag its corner to resize.</p>
    {pageInfo&&pageInfo.pageCount>1&&<div className="form-page-nav"><button type="button" disabled={pageNumber<=1} onClick={()=>setPageNumber(value=>value-1)}>Previous page</button><span>Page {pageNumber} of {pageInfo.pageCount}</span><button type="button" disabled={pageNumber>=pageInfo.pageCount} onClick={()=>setPageNumber(value=>value+1)}>Next page</button></div>}
    <div className="form-designer-tools">{[['text','Text'],['checkbox','Checkbox'],['radio','Radio'],['dropdown','Dropdown']].map(([value,label])=><button type="button" key={value} className={tool===value?'active':''} onClick={()=>{toolRef.current=value;setTool(value)}}>+ {label}</button>)}</div>
    <div className="form-designer-layout"><div className="form-designer-paper-wrap"><div ref={hostRef} className="form-designer-paper" data-ready={pageInfo ? 'true' : 'false'} style={{ width: pageInfo ? pageInfo.width * pageInfo.scale : undefined, height: pageInfo ? pageInfo.height * pageInfo.scale : undefined }} onClick={createAt}>
      <canvas ref={canvasRef}/>{pageInfo && fields.filter(field=>field.page===pageNumber).map(field=><div key={field.id} className={`form-field-overlay ${field.id===selected?'selected':''}`} style={{ left: field.x*pageInfo.scale, top: (pageInfo.height-field.y-field.height)*pageInfo.scale, width: field.width*pageInfo.scale, height: field.height*pageInfo.scale }} onClick={event=>event.stopPropagation()} onPointerDown={event=>{setSelected(field.id);const bounds=event.currentTarget.getBoundingClientRect();startDrag(event,field,event.clientX>=bounds.right-16&&event.clientY>=bounds.bottom-16)}} onPointerMove={moveDrag} onPointerUp={()=>{dragRef.current=null}}><span>{field.name} · {field.type}</span><i className="form-field-resize" aria-hidden="true"/></div>)}
    </div></div>
    {chosen && <aside className="form-field-properties"><strong>Field properties</strong><label>Name<input value={chosen.name} onChange={event=>patchChosen({ name: event.target.value })}/></label><label>Type<select value={chosen.type} onChange={event=>patchChosen({ type: event.target.value })}><option value="text">Text</option><option value="checkbox">Checkbox</option><option value="radio">Radio</option><option value="dropdown">Dropdown</option></select></label><label>Width (pt)<input type="number" min="14" value={Math.round(chosen.width)} onChange={event=>patchChosen({ width: Number(event.target.value) })}/></label><label>Height (pt)<input type="number" min="14" value={Math.round(chosen.height)} onChange={event=>patchChosen({ height: Number(event.target.value) })}/></label>{['radio','dropdown'].includes(chosen.type)&&<label>Choices<input value={(chosen.choices||[]).join(', ')} onChange={event=>patchChosen({ choices: event.target.value.split(',').map(value=>value.trim()).filter(Boolean) })}/></label>}<label className="form-required"><input type="checkbox" checked={!!chosen.required} onChange={event=>patchChosen({ required: event.target.checked })}/> Required</label><button type="button" className="form-delete-field" onClick={()=>update(fields.filter(field=>field.id!==selected))}>Remove field</button></aside>}
    </div>{message&&<small className="form-designer-message" role="status">{message}</small>}
  </section>;
}
