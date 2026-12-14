(() => {
  const fields = document.getElementById('fields'), form = document.getElementById('answers');
  const notice = document.getElementById('notice'), submit = document.getElementById('submit');
  const groups = new Map(), cards = new Map(), targets = new Map(), labels = [];
  const otherInputs = new Map();
  const layout = new Set('p div span h1 h2 h3 h4 ul ol li pre code blockquote table thead tbody tr th td strong em b i br label fieldset legend optgroup option'.split(' '));
  const ignore = new Set(['script', 'style', 'template', 'button', 'link', 'iframe', 'object', 'embed', 'base', 'title', 'meta', 'audio', 'video']);
  const inputTypes = new Set('checkbox radio text number range date datetime-local time email url tel search color month week'.split(' '));
  let count = 0;
  function copy(source, parent, depth = 0) {
    if (++count > 8192 || depth > 64) throw new Error();
    if (source.nodeType === Node.TEXT_NODE) { parent.append(document.createTextNode(source.data)); return; }
    if (source.nodeType !== Node.ELEMENT_NODE) return;
    const tag = source.localName;
    if (ignore.has(tag)) return;
    if (tag === 'img' || tag === 'svg') { parent.append(document.createTextNode(source.getAttribute('alt') || '[Image not displayed]')); return; }
    if (tag === 'booldeck') {
      for (const card of source.querySelectorAll('card[name]')) {
        const name = card.getAttribute('name');
        const field = document.createElement('fieldset'), title = document.createElement('legend');
        title.textContent = card.textContent.trim() || name; field.append(title);
        const select = document.createElement('select'); select.setAttribute('aria-label', title.textContent);
        for (const [value, label] of [['', 'Skip'], ['yes', card.getAttribute('yes') || source.getAttribute('yes') || 'Yes'], ['no', card.getAttribute('no') || source.getAttribute('no') || 'No']]) select.add(new Option(label, value));
        field.append(select); parent.append(field); cards.set(name, select);
      }
      return;
    }
    if (tag === 'input' && ['button', 'reset', 'submit', 'image'].includes(source.type)) return;
    if (tag === 'input' && source.type === 'hidden') {
      if (source.name) { const note = document.createElement('small'); note.textContent = `Included by OMP: ${source.name} = ${source.value}`; parent.append(note); }
      return;
    }
    if (tag === 'input' && !inputTypes.has(source.type)) throw new Error();
    const control = tag === 'input' || tag === 'select' || tag === 'textarea';
    const node = control || layout.has(tag) ? document.createElement(tag) : parent;
    if (node !== parent) parent.append(node);
    if (control) {
      if (!source.name) { node.disabled = true; return; }
      let group = groups.get(source.name);
      if (!group) { group = []; groups.set(source.name, group); }
      group.push(node); node.name = `q-${groups.size}-${count}`;
      if (tag === 'input') {
        node.type = source.type;
        if (source.type === 'radio') node.name = group[0].name;
        if (source.type === 'radio' || source.type === 'checkbox') node.value = source.hasAttribute('value') ? source.value : 'on';
        else node.value = source.value;
        node.checked = source.checked;
      } else if (tag === 'textarea') { node.value = source.value; node.rows = 3; }
      else node.multiple = source.multiple;
      node.required = source.required; node.disabled = source.disabled;
      for (const attr of ['min', 'max', 'step', 'placeholder', 'minlength', 'maxlength', 'aria-label']) if (source.hasAttribute(attr)) node.setAttribute(attr, source.getAttribute(attr));
      node.id = `field-${count}`;
      if (source.id) targets.set(source.id, node.id);
      if (!source.getAttribute('aria-label')) node.setAttribute('aria-label', source.labels?.[0]?.textContent.trim() || source.name);
      if (tag !== 'select') return;
    }
    if (tag === 'label' && source.htmlFor) labels.push([node, source.htmlFor]);
    if (tag === 'option') { node.value = source.value; node.defaultSelected = source.defaultSelected; node.disabled = source.disabled; }
    if (tag === 'optgroup') { node.label = source.label; node.disabled = source.disabled; }
    if (tag === 'fieldset') node.disabled = source.disabled;
    for (const child of source.childNodes) copy(child, node, depth + 1);
  }
  function addOtherChoices() {
    for (const [name, nodes] of groups) {
      const radio = nodes[0].type === 'radio';
      if (!(radio || nodes.length > 1 && nodes[0].type === 'checkbox') ||
          nodes.every(node => node.matches(':disabled')) ||
          nodes.some(node => /^\s*other\b/i.test(node.labels?.[0]?.textContent || node.value))) continue;
      const label = document.createElement('label'), other = document.createElement('input');
      other.type = 'text'; other.maxLength = 4096; other.placeholder = 'Other answer';
      label.append('Other ', other);
      const last = nodes.at(-1);
      (last.closest('label') || last).after(label);
      if (radio) {
        other.addEventListener('input', () => { if (other.value.trim()) for (const node of nodes) node.checked = false; });
        for (const node of nodes) node.addEventListener('change', () => { if (node.checked) other.value = ''; });
        other.addEventListener('input', () => { for (const node of nodes) node.required = !other.value.trim() && node.dataset.required === 'true'; });
        for (const node of nodes) node.dataset.required = String(node.required);
      }
      otherInputs.set(name, other);
    }
  }
  document.getElementById('hide').onclick = () => window.question.hide();
  document.getElementById('cancel').onclick = () => window.question.finish(null);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') window.question.finish(null); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (submit.disabled) return;
    const answer = Object.create(null);
    for (const [name, nodes] of groups) {
      const enabled = nodes.filter(node => !node.matches(':disabled'));
      if (!enabled.length) continue;
      const node = enabled[0];
      if (node.type === 'checkbox' || node.type === 'radio') {
        const values = enabled.filter(item => item.checked).map(item => item.value);
        const other = otherInputs.get(name)?.value.trim();
        if (other) values.push(other);
        if (nodes.length > 1 && node.type === 'checkbox') answer[name] = values;
        else if (values.length) answer[name] = values[0];
      } else if (node.tagName === 'SELECT') {
        const values = Array.from(node.selectedOptions).filter(item => !item.matches(':disabled')).map(item => item.value);
        if (node.multiple) answer[name] = values;
        else if (values.length) answer[name] = values[0];
      } else answer[name] = node.value;
    }
    for (const [name, node] of cards) if (node.value) answer[name] = node.value === 'yes';
    if (new TextEncoder().encode(JSON.stringify(answer)).length > 64 * 1024) {
      notice.textContent = 'Your answers exceed 64 KiB. Shorten them and try again.';
      return;
    }
    submit.disabled = true;
    window.question.finish(answer);
  });
  async function open() {
    const html = await window.question.read();
    if (typeof html !== 'string') throw new Error();
    // Template contents stay inert. Never adopt/clone a supplied node or copy an arbitrary attribute.
    const template = document.createElement('template'); template.innerHTML = html;
    const source = template.content.querySelector('form') || template.content;
    for (const child of source.childNodes) copy(child, fields);
    for (const [label, id] of labels) if (targets.has(id)) label.htmlFor = targets.get(id);
    addOtherChoices();
    if ((!groups.size && !cards.size) || groups.size + cards.size > 256) throw new Error();
    submit.disabled = false;
    fields.querySelector('input:enabled, select:enabled, textarea:enabled')?.focus();
  }
  open().catch(() => { fields.replaceChildren(); notice.textContent = 'This question cannot be shown safely. Cancel to return to chat.'; });
})();
