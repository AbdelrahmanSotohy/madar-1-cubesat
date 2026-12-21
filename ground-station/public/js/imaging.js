/*
 * MADAR-1 detection verification pipeline (runs in the browser).
 *
 *   capture + reference  →  grayscale 160×120  →  brightness normalisation  →  blur
 *   →  |difference|  →  threshold  →  morphological open  →  connected components
 *   →  regions  →  bearing of each region vs radar target bearing  →  verdict
 *
 * Verdicts:
 *   CONFIRMED   motion region found and it lines up with a radar target (within tolerance)
 *   MOTION      motion region found, but no radar target inside the camera FOV to match
 *   REJECTED    no significant change between frames → radar alert not supported by imagery
 *   OUT OF FOV  radar targets lie outside the camera field of view, so imagery cannot confirm them
 */
(function () {
  const W = 160, H = 120;

  function toGray(src) {
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    const out = new Float32Array(W * H);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) out[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return out;
  }
  function mean(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  function blur(a) { // 3×3 box blur, twice
    let src = a;
    for (let pass = 0; pass < 2; pass++) {
      const o = new Float32Array(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        let s = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) { const yy = y + dy; if (yy < 0 || yy >= H) continue; for (let dx = -1; dx <= 1; dx++) { const xx = x + dx; if (xx < 0 || xx >= W) continue; s += src[yy * W + xx]; n++; } }
        o[y * W + x] = s / n;
      }
      src = o;
    }
    return src;
  }
  function morph(mask, erode) {
    const o = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = erode ? 1 : 0;
      for (let dy = -1; dy <= 1 && (erode ? v : !v); dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        const m = xx < 0 || yy < 0 || xx >= W || yy >= H ? 0 : mask[yy * W + xx];
        if (erode && !m) { v = 0; break; } if (!erode && m) { v = 1; break; }
      }
      o[y * W + x] = v;
    }
    return o;
  }
  function components(mask, minArea) {
    const lab = new Int32Array(W * H); let id = 0; const blobs = [];
    const stack = [];
    for (let i = 0; i < W * H; i++) {
      if (!mask[i] || lab[i]) continue;
      id++; let area = 0, x0 = W, y0 = H, x1 = 0, y1 = 0, sx = 0, sy = 0;
      stack.push(i); lab[i] = id;
      while (stack.length) {
        const p = stack.pop(); const x = p % W, y = (p / W) | 0;
        area++; sx += x; sy += y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        const nb = [p - 1, p + 1, p - W, p + W];
        for (let k = 0; k < 4; k++) {
          const q = nb[k]; if (q < 0 || q >= W * H) continue;
          if (k === 0 && x === 0) continue; if (k === 1 && x === W - 1) continue;
          if (mask[q] && !lab[q]) { lab[q] = id; stack.push(q); }
        }
      }
      if (area >= minArea) blobs.push({ area, x0, y0, x1, y1, cx: sx / area, cy: sy / area });
    }
    blobs.sort((a, b) => b.area - a.area);
    return blobs;
  }

  /**
   * @param {CanvasImageSource} img capture
   * @param {CanvasImageSource|null} ref reference frame
   * @param {{thr:number,minArea:number,hfov:number,targets:Array<{x,y,v}>}} o
   */
  function analyze(img, ref, o) {
    const t0 = performance.now();
    const opt = Object.assign({ thr: 28, minArea: 30, hfov: 66, targets: [], tol: 12 }, o || {});
    if (!ref) return { verdict: 'pending', reason: 'No reference frame available — upload one to verify.', ms: 0 };
    let a = toGray(img), b = toGray(ref);
    const ma = mean(a), mb = mean(b);
    for (let i = 0; i < a.length; i++) b[i] += ma - mb; // cancel global illumination change
    a = blur(a); b = blur(b);
    const diff = new Float32Array(W * H); let mask = new Uint8Array(W * H);
    for (let i = 0; i < diff.length; i++) { diff[i] = Math.abs(a[i] - b[i]); mask[i] = diff[i] > opt.thr ? 1 : 0; }
    mask = morph(morph(mask, true), false); // opening removes speckle noise
    let changed = 0; for (let i = 0; i < mask.length; i++) changed += mask[i];
    const blobs = components(mask, opt.minArea).slice(0, 6);
    // bearing of every region (deg, + to the right) using a pinhole camera model
    const f = (W / 2) / Math.tan((opt.hfov * Math.PI / 180) / 2);
    blobs.forEach((bl) => { bl.bearing = Math.atan((bl.cx - W / 2) / f) * 180 / Math.PI; });
    const tg = (opt.targets || []).map((t) => ({ ...t, bearing: Math.atan2(t.x, t.y) * 180 / Math.PI, range: Math.hypot(t.x, t.y) / 1000 }));
    const inFov = tg.filter((t) => Math.abs(t.bearing) <= opt.hfov / 2 + 2);
    let matched = 0;
    inFov.forEach((t) => {
      let best = null;
      blobs.forEach((bl) => { const d = Math.abs(bl.bearing - t.bearing); if (!best || d < best.d) best = { d, bl }; });
      t.match = best && best.d <= opt.tol ? best : null; if (t.match) { matched++; t.match.bl.matched = true; }
    });
    const agreement = inFov.length ? matched / inFov.length : null;
    let verdict;
    if (!blobs.length) verdict = tg.length && !inFov.length ? 'outfov' : 'rejected';
    else if (matched > 0) verdict = 'confirmed';
    else verdict = 'motion';
    const score = blobs.length ? Math.min(1, (blobs[0].area / (W * H)) * 25) * 0.5 + (agreement ?? 0.4) * 0.5 : 0;
    return { verdict, blobs, diff, mask, changed: changed / (W * H), targets: tg, inFov: inFov.length, matched, agreement, score, W, H, ms: performance.now() - t0, hfov: opt.hfov };
  }

  function drawDiff(canvas, res) {
    canvas.width = res.W; canvas.height = res.H;
    const g = canvas.getContext('2d'); const im = g.createImageData(res.W, res.H);
    for (let i = 0; i < res.diff.length; i++) {
      const v = Math.min(255, res.diff[i] * 3); const m = res.mask[i];
      im.data[i * 4] = m ? 255 : v * 0.35; im.data[i * 4 + 1] = m ? 181 : v * 0.3; im.data[i * 4 + 2] = m ? 71 : v * 0.6; im.data[i * 4 + 3] = 255;
    }
    g.putImageData(im, 0, 0);
  }
  function drawOverlay(canvas, img, res) {
    const w = img.naturalWidth || img.width || 320, h = img.naturalHeight || img.height || 240;
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext('2d'); g.drawImage(img, 0, 0, w, h);
    if (!res || !res.blobs) return;
    const sx = w / res.W, sy = h / res.H; const lw = Math.max(2, w / 160);
    // radar bearings as vertical guide lines
    const f = (res.W / 2) / Math.tan((res.hfov * Math.PI / 180) / 2);
    (res.targets || []).forEach((t, i) => {
      if (Math.abs(t.bearing) > res.hfov / 2 + 2) return;
      const x = (res.W / 2 + Math.tan(t.bearing * Math.PI / 180) * f) * sx;
      g.strokeStyle = '#3fd488'; g.setLineDash([6 * lw / 2, 5 * lw / 2]); g.lineWidth = lw * 0.8;
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); g.setLineDash([]);
      g.fillStyle = '#3fd488'; g.font = `${Math.round(11 * lw / 2)}px JetBrains Mono, monospace`; g.fillText(`R${i + 1} ${t.bearing.toFixed(0)}°`, x + 4, 14 * lw / 2);
    });
    res.blobs.forEach((b, i) => {
      g.strokeStyle = b.matched ? '#3fd488' : '#ffb547'; g.lineWidth = lw;
      g.strokeRect(b.x0 * sx, b.y0 * sy, (b.x1 - b.x0 + 1) * sx, (b.y1 - b.y0 + 1) * sy);
      g.fillStyle = b.matched ? '#3fd488' : '#ffb547'; g.font = `600 ${Math.round(11 * lw / 2)}px JetBrains Mono, monospace`;
      g.fillText(`M${i + 1}`, b.x0 * sx + 3, Math.max(12, b.y0 * sy - 4));
    });
  }

  /* ----- synthetic frames for simulator events (deterministic per event id) ----- */
  function seeded(str) { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 100000) / 100000; }; }
  function synth(eventId, targets, hfov) {
    const w = 320, h = 240; const rnd = seeded(eventId);
    const scene = () => {
      const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
      const sky = g.createLinearGradient(0, 0, 0, h * 0.45); sky.addColorStop(0, '#5b6b86'); sky.addColorStop(1, '#a9b3bf');
      g.fillStyle = sky; g.fillRect(0, 0, w, h * 0.45);
      const gr = g.createLinearGradient(0, h * 0.45, 0, h); gr.addColorStop(0, '#6f6a5b'); gr.addColorStop(1, '#3d3a31'); g.fillStyle = gr; g.fillRect(0, h * 0.45, w, h);
      const r = seeded(eventId + 'bg');
      for (let i = 0; i < 7; i++) { const bw = 20 + r() * 40, bh = 20 + r() * 50, bx = r() * w; g.fillStyle = `hsl(${200 + r() * 40},10%,${30 + r() * 20}%)`; g.fillRect(bx, h * 0.45 - bh, bw, bh); }
      g.strokeStyle = '#8a8574'; g.lineWidth = 3; g.beginPath(); g.moveTo(0, h * 0.72); g.lineTo(w, h * 0.66); g.stroke();
      g.fillStyle = '#ffffff55'; g.font = '10px monospace'; g.fillText('MADAR-1 CAM · SIMULATED FRAME', 6, h - 6);
      return c;
    };
    const noise = (c) => { const g = c.getContext('2d'); const im = g.getImageData(0, 0, w, h); for (let i = 0; i < im.data.length; i += 4) { const n = (rnd() - 0.5) * 14; im.data[i] += n; im.data[i + 1] += n; im.data[i + 2] += n; } g.putImageData(im, 0, 0); };
    const ref = scene(); const img = scene();
    const f = (w / 2) / Math.tan(((hfov || 66) * Math.PI / 180) / 2);
    const g = img.getContext('2d');
    (targets || []).forEach((t) => {
      const bearing = Math.atan2(t.x, t.y); if (Math.abs(bearing * 180 / Math.PI) > (hfov || 66) / 2 + 2) return;
      const x = w / 2 + Math.tan(bearing) * f; const range = Math.max(0.6, Math.hypot(t.x, t.y) / 1000);
      // ~1.2 m wide object: pixels = width / (2·range·tan(hfov/2)) · image width
      const s = (1.2 / (2 * range * Math.tan(((hfov || 66) * Math.PI / 180) / 2))) * w; const y = h * 0.45 + 60 / range;
      g.fillStyle = `hsl(${rnd() * 360},60%,${rnd() < 0.5 ? 18 : 82}%)`; g.fillRect(x - s * 0.5, y - s * 0.45, s, s * 0.45);
      g.fillStyle = '#1a1a1a'; g.beginPath(); g.arc(x - s * 0.3, y, s * 0.09, 0, 7); g.arc(x + s * 0.3, y, s * 0.09, 0, 7); g.fill();
    });
    g.fillStyle = '#ffffff55'; g.font = '10px monospace'; // keep watermark identical
    noise(ref); noise(img);
    return { img, ref };
  }

  window.Imaging = { analyze, drawDiff, drawOverlay, synth, W, H };
})();
