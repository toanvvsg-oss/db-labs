'use strict';

globalThis.btreeDemo = (() => {
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const leafCapacity = 4;
  const rootCapacity = 5;
  const sampleKeys = [25, 50, 60];
  let instance = 0;

  function el(tag, className, text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function svgEl(parent, tag, attributes, text = '') {
    const node = document.createElementNS(svgNamespace, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.textContent = text;
    parent.append(node);
    return node;
  }

  return function btreeDemo() {
    const section = el('section', 'btree-demo');
    section.dataset.btree = '';
    const title = el('h2', 'btree-title', 'Try a leaf split');
    const intro = el('p', 'btree-copy', 'Each leaf holds four keys. Step through the insertion of 25, then try 50 and 60.');
    const form = el('form', 'btree-controls');
    form.noValidate = true;
    const field = el('div', 'btree-field');
    const label = el('label', 'btree-label', 'Key to insert');
    const input = el('input', 'btree-key');
    input.id = 'btree-key-' + ++instance;
    input.type = 'number';
    input.min = '-999';
    input.max = '999';
    input.step = '1';
    input.required = true;
    label.htmlFor = input.id;
    field.append(label, input);
    const step = el('button', 'btree-step', 'Step');
    step.type = 'submit';
    const reset = el('button', 'btree-reset', 'Reset');
    reset.type = 'button';
    const scan = el('button', 'btree-scan', 'Scan 20–30');
    scan.type = 'button';
    form.append(field, step, reset, scan);

    const canvas = el('div', 'btree-canvas');
    const svg = svgEl(canvas, 'svg', { role: 'img' });
    const description = el('p', 'btree-status');
    description.id = 'btree-status-' + instance;
    description.setAttribute('role', 'status');
    description.setAttribute('aria-atomic', 'true');
    input.setAttribute('aria-describedby', description.id);
    const bounds = el('p', 'btree-copy btree-bounds', 'This model stops at five leaves, where the next leaf split would also split the parent.');

    let leaves;
    let pending;
    let scanned;
    let phase;

    function parentKeys() {
      return leaves.slice(1).map(leaf => leaf[0]).filter((key, i) => pending?.stage !== 'parent' || i !== pending.index);
    }

    function route(key) {
      return leaves.reduce((index, leaf, i) => i > 0 && key >= leaf[0] ? i : index, 0);
    }

    function render(message) {
      section.dataset.phase = phase;
      input.readOnly = !!pending;
      scan.disabled = !!pending;
      const keys = parentKeys();
      svg.replaceChildren();
      svg.setAttribute('viewBox', '0 0 300 ' + (80 + leaves.length * 74));
      svg.setAttribute('aria-label', 'B-tree with ' + leaves.length + (leaves.length === 1 ? ' leaf' : ' leaves'));
      svgEl(svg, 'desc', {}, 'Parent separators: ' + (keys.join(', ') || 'none') + '. ' + leaves.map((leaf, index) => 'Leaf ' + (index + 1) + ': ' + leaf.join(', ')).join('. ') + '.');

      const bottom = 105 + (leaves.length - 1) * 74;
      svgEl(svg, 'path', { d: 'M145 63H20V' + bottom, class: 'btree-branch' });
      svgEl(svg, 'rect', { x: 37, y: 10, width: 226, height: 53, rx: 8, class: 'btree-parent' + (phase === 'route' ? ' btree-highlight' : '') });
      svgEl(svg, 'text', { x: 52, y: 30, class: 'btree-heading' }, 'Parent separators');
      svgEl(svg, 'text', { x: 52, y: 50, class: 'btree-value' }, keys.length ? keys.join('   ·   ') : 'None');

      for (const [i, leaf] of leaves.entries()) {
        const y = 80 + i * 74;
        const pendingLink = pending?.stage === 'parent' && i === pending.index + 1;
        const active = scanned?.includes(i) || pending?.index === i || pendingLink;
        if (!pendingLink) svgEl(svg, 'path', { d: 'M20 ' + (y + 25) + 'H37', class: 'btree-branch' });
        svgEl(svg, 'rect', { x: 37, y, width: 226, height: 60, rx: 7, class: 'btree-leaf' + (active ? ' btree-highlight' : '') });
        svgEl(svg, 'text', { x: 49, y: y + 17, class: 'btree-heading' }, 'Leaf ' + (i + 1) + ' · ' + (leaf.length > leafCapacity ? 'overflow (5 keys)' : pendingLink ? 'new right leaf' : leaf.length + ' / 4 keys'));
        for (const [slot, key] of leaf.entries()) {
          const x = 49 + slot * 41;
          const highlighted = key === pending?.key || (scanned?.includes(i) && key >= 20 && key <= 30);
          svgEl(svg, 'rect', { x, y: y + 25, width: 38, height: 25, rx: 4, class: 'btree-slot' + (highlighted ? ' btree-slot-active' : '') });
          svgEl(svg, 'text', { x: x + 19, y: y + 42, class: 'btree-value', 'text-anchor': 'middle' }, String(key));
        }
        if (i < leaves.length - 1) {
          const edge = y + 61;
          svgEl(svg, 'path', { d: 'M230 ' + edge + 'v12m-4 -4 4 4 4 -4', class: 'btree-sibling' });
        }
      }
      description.textContent = message;
    }

    function complete() {
      pending = null;
      const unused = sampleKeys.find(key => !leaves.some(leaf => leaf.includes(key)));
      input.value = unused === undefined ? '' : String(unused);
    }

    function start() {
      const key = input.valueAsNumber;
      input.removeAttribute('aria-invalid');
      if (!Number.isInteger(key) || key < -999 || key > 999) {
        input.setAttribute('aria-invalid', 'true');
        description.textContent = 'Enter a whole number from −999 to 999.';
        return;
      }
      const index = route(key);
      const leaf = leaves[index];
      if (leaf.includes(key)) {
        input.setAttribute('aria-invalid', 'true');
        description.textContent = 'Key ' + key + ' is already in leaf ' + (index + 1) + '. Try another.';
        return;
      }
      if (leaf.length === leafCapacity && leaves.length === rootCapacity) {
        description.textContent = 'Inserting here would split the parent. Try a leaf with a free slot, or reset.';
        return;
      }

      scanned = null;
      leaf.push(key);
      leaf.sort((left, right) => left - right);
      if (leaf.length <= leafCapacity) {
        phase = 'insert';
        complete();
        render('Inserted ' + key + ' in leaf ' + (index + 1) + '. It still fits.');
        return;
      }
      phase = 'overflow';
      pending = { stage: 'split', key, index };
      render('Inserted ' + key + ' in leaf ' + (index + 1) + '. Five keys overflow its four slots. Step to split this leaf.');
    }

    function next() {
      if (!pending) {
        start();
        return;
      }
      if (pending.stage === 'split') {
        const leaf = leaves[pending.index];
        const right = leaf.splice(2);
        leaves.splice(pending.index + 1, 0, right);
        pending.stage = 'parent';
        phase = 'split';
        render('Left [' + leaf.join(', ') + '], right [' + right.join(', ') + ']. Step to add separator ' + right[0] + ' and the new downlink.');
        return;
      }
      const separator = leaves[pending.index + 1][0];
      phase = 'route';
      complete();
      render('The parent now separates at ' + separator + '. Keys at or above ' + separator + ' take the new right branch until the next separator.');
    }

    function resetTree() {
      leaves = [[10, 20, 30, 40]];
      pending = null;
      scanned = null;
      phase = 'initial';
      input.removeAttribute('aria-invalid');
      input.value = String(sampleKeys[0]);
      render('The parent points to a full leaf containing 10, 20, 30 and 40.');
    }

    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      next();
    });
    reset.addEventListener('click', resetTree);
    scan.addEventListener('click', () => {
      const start = route(20);
      const end = route(30);
      scanned = Array.from({ length: end - start + 1 }, (_, index) => start + index);
      const matches = scanned.flatMap(index => leaves[index]).filter(key => key >= 20 && key <= 30);
      phase = 'scan';
      render('Scan visited ' + scanned.map(index => 'leaf ' + (index + 1)).join(' → ') + '. Returned keys: ' + matches.join(', ') + '.');
    });

    section.append(title, intro, form, canvas, description, bounds);
    resetTree();
    return section;
  };
})();
