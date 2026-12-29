window.PhotoLayout = (() => {
  const grids = {
    1: [1, 1],
    2: [1, 2],
    3: [1, 3],
    4: [2, 2],
    6: [2, 3],
    8: [2, 4],
    9: [3, 3],
    12: [3, 4],
  };
  const counts = Object.keys(grids).map(Number);
  const grid = (count) => grids[count] ?? grids[1];
  const hasEmptyCells = (project) => project?.kind === 'collage' &&
    project.items.length > 0 && project.items.length % project.count !== 0;
  const mm = 72 / 25.4;
  function draw(project, dimensions, index, scale, color) {
    const { width, height } = dimensions;
    const canvas = PhotoCrop.canvas(width * scale, height * scale),
      ctx = canvas.getContext('2d');
    ctx.scale(canvas.width / width, canvas.height / height);
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    const id = project.kind === 'id';
    const [portraitCols, portraitRows] = grid(project.count);
    const [columns, rows] = id ? (project.stacked ? [1, 2] : [2, 1])
      : width > height ? [portraitRows, portraitCols] : [portraitCols, portraitRows];
    const margin = 18,
      gap = 8;
    const cellWidth = (width - 2 * margin - (columns - 1) * gap) / columns;
    const cellHeight = (height - 2 * margin - (rows - 1) * gap) / rows;
    const entries = id
      ? project.items
      : project.items.slice(index * project.count, (index + 1) * project.count);
    if (!id && entries.length && project.gridFill === 'repeat') {
      const occupied = entries.length;
      for (let i = occupied; i < project.count; i++) {
        entries.push(project.items[(i - occupied) % project.items.length]);
      }
    }
    entries.forEach((item, i) => {
      if (!item) return;
      const factor = project.large ? 1.15 : 1;
      const w = id ? 85.6 * mm * factor : cellWidth,
        h = id ? 53.98 * mm * factor : cellHeight;
      const x = id
        ? (width - (columns * w + (columns - 1) * gap)) / 2 + (i % columns) * (w + gap)
        : margin + (i % columns) * (w + gap);
      const y = id
        ? margin + Math.floor(i / columns) * (h + gap)
        : margin + Math.floor(i / columns) * (h + gap);
      const img = item.image,
        turned = item.turn % 2 === 1;
      const iw = turned ? img.height : img.width,
        ih = turned ? img.width : img.height;
      const fill = !id && project.fill;
      const zoom = (fill ? Math.max : Math.min)(w / iw, h / ih);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();
      if (!color) ctx.filter = 'grayscale(1)';
      ctx.translate(
        x + w / 2 + (fill ? ((iw * zoom - w) * item.panX) / 2 : 0),
        y + h / 2 + (fill ? ((ih * zoom - h) * item.panY) / 2 : 0),
      );
      ctx.rotate((item.turn * Math.PI) / 2);
      ctx.drawImage(
        img,
        (-img.width * zoom) / 2,
        (-img.height * zoom) / 2,
        img.width * zoom,
        img.height * zoom,
      );
      ctx.restore();
      if (!id && project.lines) {
        ctx.strokeStyle = '#888';
        ctx.lineWidth = 0.4;
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(x, y, w, h);
      }
    });
    return canvas;
  }
  async function pdf(doc, paper) {
    const dimensions = doc.settings.orientation === 'landscape'
      ? { width: paper.height, height: paper.width } : paper;
    const pdf = await PDFLib.PDFDocument.create();
    for (let i = 0; i < doc.pageCount; i++) {
      const canvas = draw(doc.project, dimensions, i, 300 / 72, doc.settings.color);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
      if (!blob) throw Error('Could not prepare the print image.');
      const image = await pdf.embedJpg(await blob.arrayBuffer());
      pdf
        .addPage([dimensions.width, dimensions.height])
        .drawImage(image, { x: 0, y: 0, ...dimensions });
      canvas.width = canvas.height = 1;
    }
    return new File([await pdf.save()], doc.file.name, { type: 'application/pdf' });
  }
  return { counts, grid, hasEmptyCells, draw, pdf };
})();
