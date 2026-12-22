import { useRef } from 'react';

export default function SignatureCanvas({ onChange }) {
  const canvasRef = useRef(null);
  const drawing = useRef(false);

  const point = (event, canvas) => {
    const bounds = canvas.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) * canvas.width / bounds.width, y: (event.clientY - bounds.top) * canvas.height / bounds.height };
  };
  const finish = () => {
    if (!drawing.current) return;
    drawing.current = false;
    onChange(canvasRef.current.toDataURL('image/png'));
  };

  return <div className="signature-field">
    <span>Draw signature</span>
    <canvas ref={canvasRef} width="360" height="110" aria-label="Draw your signature"
      onPointerDown={event => {
        const canvas = canvasRef.current, context = canvas.getContext('2d'), p = point(event, canvas);
        canvas.setPointerCapture(event.pointerId); drawing.current = true;
        context.strokeStyle = '#26313d'; context.lineWidth = 2.4; context.lineCap = 'round'; context.lineJoin = 'round'; context.beginPath(); context.moveTo(p.x, p.y);
      }}
      onPointerMove={event => {
        if (!drawing.current) return;
        const canvas = canvasRef.current, context = canvas.getContext('2d'), p = point(event, canvas);
        context.lineTo(p.x, p.y); context.stroke();
      }} onPointerUp={finish} onPointerCancel={finish}/>
    <button type="button" onClick={() => { const canvas = canvasRef.current; canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height); onChange(''); }}>Clear</button>
  </div>;
}
