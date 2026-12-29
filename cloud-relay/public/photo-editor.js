// Projects stay local until checkout. Every ID pair owns its front and back.
function createPhotoEditor(state, refresh, showError, paperDimensions, eligible) {
  const byId = (id) => document.getElementById(id);
  const input = byId('photoInput');
  const active = () => state.docs[state.activeIndex];
  let destination = null;

  function create(kind) {
    if (!state.pricing || !state.supportedPaperSizes.length)
      return showError('No paper sizes are currently available.');
    if (state.docs.length >= 10)
      return showError('An order can contain up to 10 documents or layouts.');
    const paperSize = state.supportedPaperSizes[0];
    const settings = {
      paperSize,
      copies: 1,
      duplex: '1-sided',
      orientation: 'portrait',
      pagesPerSheet: 1,
      pageRange: 'all',
      color: false,
    };
    settings.color =
      eligible({ ...settings, color: true }) && (kind === 'collage' || !eligible(settings));
    state.docs.push({
      file: {
        name: kind === 'id' ? 'ID card copy.pdf' : 'Photo collage.pdf',
        type: 'application/pdf',
      },
      settings,
      pageCount: 1,
      project: {
        kind,
        items: [],
        count: 4,
        fill: false,
        lines: false,
        stacked: true,
        large: false,
      },
    });
    state.activeIndex = state.docs.length - 1;
    showError('');
    refresh();
  }
  document
    .querySelectorAll('[data-project]')
    .forEach((b) => (b.onclick = () => create(b.dataset.project)));

  function choose(slot) {
    destination = { doc: active(), slot };
    input.multiple = destination.doc.project.kind === 'collage';
    input.value = '';
    input.click();
  }
  byId('addPhotos').onclick = () => choose(0);
  byId('addCardBack').onclick = () => choose(1);

  input.onchange = async () => {
    const { doc, slot } = destination,
      project = doc.project;
    const files = Array.from(input.files);
    if (!files.length) return;
    try {
      if (
        files.some(
          (f) =>
            !['image/jpeg', 'image/png', 'image/webp'].includes(f.type) ||
            f.size > 25 * 1024 * 1024,
        )
      )
        throw Error('Choose JPG, PNG or WebP images up to 25 MB each.');
      if (project.kind === 'collage' && project.items.length + files.length > 24)
        throw Error('A collage can contain up to 24 photos.');
      const added = [];
      for (const file of files) {
        const url = URL.createObjectURL(file),
          image = new Image();
        try {
          image.src = url;
          await image.decode();
          const original = PhotoCrop.scaled(image, 2400);
          added.push({ name: file.name, original, image: original, turn: 0, panX: 0, panY: 0 });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      if (!state.docs.includes(doc)) return;
      if (project.kind === 'id') project.items[slot] = added[0];
      else project.items.push(...added);
      showError('');
      refresh();
      if (project.kind === 'id' && active() === doc) PhotoCrop.edit(added[0], refresh);
    } catch (err) {
      showError(err.message || 'Could not open image.');
    }
  };

  function selectOptions(select, values, value) {
    select.replaceChildren(...values.map(([v, label]) => new Option(label, String(v))));
    select.value = String(value);
  }
  function fits(doc) {
    if (doc.project?.kind !== 'id') return true;
    const dims = paperDimensions(doc.settings.paperSize);
    const width = ((85.6 * 72) / 25.4) * (doc.project.large ? 1.15 : 1);
    return doc.project.stacked || width * 2 + 8 <= dims.width - 36;
  }
  function render(doc) {
    const p = doc.project;
    byId('photoEditor').hidden = !p;
    if (!p) return;
    const id = p.kind === 'id';
    doc.pageCount = id ? 1 : Math.max(1, Math.ceil(p.items.length / p.count));
    byId('projectHeading').textContent = id ? 'ID card copy' : 'Photo collage';
    byId('addPhotos').textContent = id
      ? p.items[0]
        ? 'Replace front'
        : 'Add front'
      : 'Add photos';
    byId('addCardBack').hidden = !id;
    byId('addCardBack').textContent = p.items[1] ? 'Replace back' : 'Add back (optional)';
    byId('photoFitLabel').hidden = byId('cutLabel').hidden = id;
    byId('idSizeLabel').hidden = !id;
    const grid = byId('photoGrid');
    selectOptions(
      grid,
      id
        ? [
            ['stacked', 'One below the other'],
            ['beside', 'Side by side'],
          ]
        : [1, 2, 3, 4, 6, 8, 9, 12].map((n) => [n, n + ' per sheet']),
      id ? (p.stacked ? 'stacked' : 'beside') : p.count,
    );
    grid.onchange = () => {
      if (id) p.stacked = grid.value === 'stacked';
      else p.count = Number(grid.value);
      refresh();
    };
    const fit = byId('photoFit');
    fit.value = p.fill ? 'fill' : 'fit';
    fit.onchange = () => {
      p.fill = fit.value === 'fill';
      refresh();
    };
    const lines = byId('cutLines');
    lines.checked = p.lines;
    lines.onchange = () => {
      p.lines = lines.checked;
      refresh();
    };
    const size = byId('idSize');
    size.selectedIndex = Number(p.large);
    size.onchange = () => {
      p.large = Boolean(size.selectedIndex);
      refresh();
    };
    byId('projectNote').textContent = !fits(doc)
      ? 'This arrangement exceeds the printable width. Stack the images, choose real size, or select larger paper.'
      : id
        ? 'Front and optional back share one printed face. Real size is 85.6 × 54 mm.'
        : p.items.length + ' photos · ' + doc.pageCount + ' sheet(s) per copy';
    const list = byId('photoItems');
    list.replaceChildren();
    p.items.forEach((item, i) => {
      if (!item) return;
      const row = document.createElement('div');
      row.className = 'photo-item';
      const thumbnail = PhotoCrop.scaled(item.image, 70);
      row.append(thumbnail);
      const name = document.createElement('span');
      name.textContent = id ? (i ? 'Back' : 'Front') : item.name;
      row.append(name);
      const actions = document.createElement('div');
      actions.className = 'photo-item-actions';
      row.append(actions);
      const action = (label, fn) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn btn-sm btn-secondary';
        b.textContent = label;
        b.onclick = fn;
        actions.append(b);
      };
      action('Crop', () => PhotoCrop.edit(item, refresh));
      action('Rotate', () => {
        item.turn = (item.turn + 1) % 4;
        refresh();
      });
      if (!id && i > 0)
        action('Move earlier', () => {
          [p.items[i - 1], p.items[i]] = [item, p.items[i - 1]];
          refresh();
        });
      if (!id && p.fill) {
        for (const [axis, label] of [
          ['panX', 'Horizontal position'],
          ['panY', 'Vertical position'],
        ]) {
          const control = document.createElement('input');
          control.type = 'range';
          control.min = '-1';
          control.max = '1';
          control.step = '.05';
          control.value = item[axis];
          control.setAttribute('aria-label', label + ' for ' + item.name);
          control.onchange = () => {
            item[axis] = Number(control.value);
            refresh();
          };
          const wrap = document.createElement('label');
          wrap.textContent = label;
          wrap.append(control);
          row.append(wrap);
        }
      }
      action('Remove', () => {
        if (id) delete p.items[i];
        else p.items.splice(i, 1);
        refresh();
      });
      list.append(row);
    });
  }
  return { render, fits };
}
