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
        name: kind === 'id' ? 'ID card copy' : 'Photo collage',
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
    .forEach((button) => {
      button.onclick = () => {
        button.closest('dialog').close();
        create(button.dataset.project);
      };
    });

  function choose(slot) {
    destination = { doc: active(), slot };
    input.multiple = destination.doc.project.kind === 'collage';
    input.value = '';
    input.click();
  }
  byId('addPhotos').onclick = () => choose(0);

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
    byId('projectHeading').textContent = id ? 'Card sides' : 'Photos';
    byId('addPhotos').hidden = id;
    byId('addPhotos').parentElement.hidden = id;
    const duplex = doc.settings.duplex === '2-sided';
    const sheets = Math.ceil(doc.pageCount / (duplex ? 2 : 1));
    byId('photoGridLabel').firstChild.textContent = id ? 'Placement ' : duplex ? 'Photos per side ' : 'Photos per sheet ';
    byId('photoLayoutOptions').hidden = !p.items.some(Boolean);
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
        : PhotoLayout.counts.map((n) => [n, n + (duplex ? ' per side' : ' per sheet')]),
      id ? (p.stacked ? 'stacked' : 'beside') : p.count,
    );
    grid.onchange = () => {
      if (id) p.stacked = grid.value === 'stacked';
      else p.count = Number(grid.value);
      refresh();
    };
    const gridFill = byId('collageGridFill');
    byId('collageFillField').hidden = !PhotoLayout.hasEmptyCells(p);
    gridFill.value = p.gridFill || '';
    gridFill.onchange = () => {
      p.gridFill = gridFill.value;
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
        : p.items.length + ' photos · ' + sheets + (sheets === 1 ? ' sheet' : ' sheets') + ' per copy';
    const list = byId('photoItems');
    const editor = byId('photoActions');
    const index = p.selectedIndex;
    const selected = p.items[index];
    list.classList.toggle('id-slots', id);
    list.replaceChildren();
    editor.replaceChildren();
    editor.hidden = !selected;

    const selectPhoto = (i) => {
      p.selectedIndex = i === index ? undefined : i;
      refresh();
      list.querySelectorAll('button')[i]?.focus();
    };
    const entries = id ? [p.items[0], p.items[1]] : p.items;
    entries.forEach((item, i) => {
      const label = id ? (i === 0 ? 'Front' : 'Back') : `Photo ${i + 1}`;
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'photo-tile';
      if (item) {
        const thumbnail = PhotoCrop.scaled(item.image, 120);
        thumbnail.style.transform = `rotate(${item.turn * 90}deg)`;
        tile.append(thumbnail);
        tile.setAttribute('aria-pressed', String(i === index));
        tile.onclick = () => selectPhoto(i);
      } else {
        tile.onclick = () => choose(i);
      }
      const caption = document.createElement('span');
      caption.textContent = item ? label : i === 0 ? 'Add front' : 'Add back (optional)';
      tile.append(caption);
      list.append(tile);
    });
    if (!selected) return;

    const actions = document.createElement('div');
    actions.className = 'photo-item-actions';
    const action = (label, fn) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm btn-secondary';
      button.textContent = label;
      button.onclick = fn;
      actions.append(button);
    };
    if (!id && p.items.length > 1) {
      const label = document.createElement('label');
      label.textContent = `Move photo ${index + 1} to position`;
      const position = document.createElement('select');
      selectOptions(position, p.items.map((_, i) => [i, `Position ${i + 1}`]), index);
      position.onchange = () => {
        const target = Number(position.value);
        p.items.splice(index, 1);
        p.items.splice(target, 0, selected);
        p.selectedIndex = target;
        refresh();
        list.querySelectorAll('button')[target]?.focus();
      };
      label.append(position);
      editor.append(label);
    }
    editor.append(actions);
    action('Crop', () => PhotoCrop.edit(selected, refresh));
    action('Rotate', () => {
      selected.turn = (selected.turn + 1) % 4;
      refresh();
    });
    if (id) action('Replace', () => choose(index));
    action('Remove', () => {
      if (id) delete p.items[index];
      else p.items.splice(index, 1);
      p.selectedIndex = undefined;
      refresh();
    });
    if (!id && p.fill) {
      for (const [axis, label] of [['panX', 'Horizontal position'], ['panY', 'Vertical position']]) {
        const control = document.createElement('input');
        control.type = 'range';
        control.min = '-1';
        control.max = '1';
        control.step = '.05';
        control.value = selected[axis];
        control.onchange = () => {
          selected[axis] = Number(control.value);
          refresh();
        };
        const wrap = document.createElement('label');
        wrap.textContent = label;
        wrap.append(control);
        editor.append(wrap);
      }
    }
  }
  return { render, fits };
}
