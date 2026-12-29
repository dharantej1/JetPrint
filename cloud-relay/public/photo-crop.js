// Crop geometry is stored as four clockwise points in normalized image coordinates.
window.PhotoCrop = (() => {
  const full = () => [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  function canvas(width, height) {
    const result = document.createElement('canvas');
    result.width = Math.max(1, Math.round(width));
    result.height = Math.max(1, Math.round(height));
    return result;
  }
  function scaled(image, limit) {
    const scale = Math.min(1, limit / Math.max(image.width, image.height));
    const result = canvas(image.width * scale, image.height * scale);
    result.getContext('2d').drawImage(image, 0, 0, result.width, result.height);
    return result;
  }
  function valid(points) {
    return points.every(([x, y], i) => {
      const [bx, by] = points[(i + 1) % 4],
        [cx, cy] = points[(i + 2) % 4];
      return (bx - x) * (cy - by) - (by - y) * (cx - bx) > 0.003;
    });
  }
  function detect(image) {
    const sample = scaled(image, 320);
    const { width: w, height: h } = sample;
    const { data } = sample.getContext('2d').getImageData(0, 0, w, h);
    // Estimate the background from the perimeter; select the largest connected foreground.
    const border = [[], [], []];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        if (x && y && x < w - 1 && y < h - 1) continue;
        for (let c = 0; c < 3; c++) border[c].push(data[(y * w + x) * 4 + c]);
      }
    const bg = border.map((values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]);
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < mask.length; i++) {
      mask[i] = Number(Math.hypot(...bg.map((v, c) => data[i * 4 + c] - v)) > 65);
    }
    let largest = 0,
      best = null;
    const queue = new Int32Array(w * h);
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      let head = 0,
        tail = 1;
      queue[0] = i;
      mask[i] = 0;
      const extrema = [-Infinity, -Infinity, -Infinity, -Infinity],
        points = [];
      while (head < tail) {
        const index = queue[head++],
          x = index % w,
          y = Math.floor(index / w);
        [-x - y, x - y, x + y, y - x].forEach((score, k) => {
          if (score > extrema[k]) {
            extrema[k] = score;
            points[k] = [x / (w - 1), y / (h - 1)];
          }
        });
        for (const next of [
          x > 0 ? index - 1 : -1,
          x < w - 1 ? index + 1 : -1,
          index - w,
          index + w,
        ]) {
          if (mask[next]) {
            mask[next] = 0;
            queue[tail++] = next;
          }
        }
      }
      if (tail > largest && tail > w * h * 0.12 && tail < w * h * 0.96 && valid(points)) {
        largest = tail;
        best = points;
      }
    }
    return best;
  }
  // Map the unit square into the detected quadrilateral using a projective transform.
  function straighten(image, points) {
    if (image.width < 2 || image.height < 2) return image;
    const src = scaled(image, 2200);
    const [a, b, c, d] = points.map(([x, y]) => [x * (src.width - 1), y * (src.height - 1)]);
    const distance = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]);
    const out = canvas(
      Math.max(distance(a, b), distance(d, c)),
      Math.max(distance(a, d), distance(b, c)),
    );
    const dx1 = b[0] - c[0],
      dx2 = d[0] - c[0],
      dy1 = b[1] - c[1],
      dy2 = d[1] - c[1];
    const sx = a[0] - b[0] + c[0] - d[0],
      sy = a[1] - b[1] + c[1] - d[1];
    const det = dx1 * dy2 - dx2 * dy1,
      g = (sx * dy2 - dx2 * sy) / det,
      h = (dx1 * sy - sx * dy1) / det;
    const pixels = src.getContext('2d').getImageData(0, 0, src.width, src.height).data;
    const ctx = out.getContext('2d'),
      dst = ctx.createImageData(out.width, out.height);
    for (let y = 0; y < out.height; y++)
      for (let x = 0; x < out.width; x++) {
        const u = x / Math.max(1, out.width - 1),
          v = y / Math.max(1, out.height - 1),
          z = 1 + g * u + h * v;
        const px = Math.round(
          (a[0] + (b[0] * (1 + g) - a[0]) * u + (d[0] * (1 + h) - a[0]) * v) / z,
        );
        const py = Math.round(
          (a[1] + (b[1] * (1 + g) - a[1]) * u + (d[1] * (1 + h) - a[1]) * v) / z,
        );
        const offset =
          (Math.min(src.height - 1, Math.max(0, py)) * src.width +
            Math.min(src.width - 1, Math.max(0, px))) *
          4;
        const target = (y * out.width + x) * 4;
        for (let k = 0; k < 4; k++) dst.data[target + k] = pixels[offset + k];
      }
    ctx.putImageData(dst, 0, 0);
    return out;
  }
  function edit(item, changed) {
    const dialog = document.querySelector('#cropDialog'),
      surface = dialog.querySelector('canvas');
    const note = dialog.querySelector('[role=status]');
    const preview = scaled(item.original, 700);
    surface.width = preview.width;
    surface.height = preview.height;
    let points = (item.points || full()).map((p) => p.slice());
    function draw() {
      const ctx = surface.getContext('2d');
      ctx.drawImage(preview, 0, 0);
      ctx.beginPath();
      points.forEach(([x, y], i) =>
        ctx[i ? 'lineTo' : 'moveTo'](x * surface.width, y * surface.height),
      );
      ctx.closePath();
      ctx.strokeStyle = '#2685ff';
      ctx.lineWidth = 4;
      ctx.stroke();
      for (const [x, y] of points) {
        ctx.beginPath();
        ctx.arc(x * surface.width, y * surface.height, 8, 0, Math.PI * 2);
        ctx.fillStyle = 'white';
        ctx.fill();
        ctx.stroke();
      }
    }
    const detectEdges = () => {
      const result = detect(item.original);
      points = result || full();
      note.textContent = result
        ? 'Check the corners before applying.'
        : 'Edges unclear. Drag the corners or use the full photo.';
      draw();
    };
    if (!item.points) detectEdges();
    else {
      note.textContent = 'Drag a corner to adjust the crop.';
      draw();
    }
    const position = (e) => {
      const r = surface.getBoundingClientRect();
      return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map((n) =>
        Math.min(1, Math.max(0, n)),
      );
    };
    let corner = -1;
    surface.onpointerdown = (e) => {
      const [x, y] = position(e);
      const distances = points.map((p) => Math.hypot(p[0] - x, p[1] - y));
      corner = distances.indexOf(Math.min(...distances));
      surface.setPointerCapture(e.pointerId);
    };
    surface.onpointermove = (e) => {
      if (corner < 0) return;
      const next = points.slice();
      next[corner] = position(e);
      if (valid(next)) {
        points = next;
        draw();
      }
    };
    surface.onpointerup = surface.onpointercancel = () => {
      corner = -1;
    };
    dialog.querySelector('[data-auto]').onclick = detectEdges;
    dialog.querySelector('[data-full]').onclick = () => {
      points = full();
      draw();
    };
    dialog.querySelector('[data-apply]').onclick = () => {
      item.points = points;
      item.image = straighten(item.original, points);
      dialog.close();
      changed();
    };
    dialog.querySelector('[data-cancel]').onclick = () => dialog.close();
    dialog.showModal();
  }
  return { canvas, scaled, edit };
})();
