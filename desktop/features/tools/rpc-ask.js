(() => {
  let askOpenedTerminal = false, askSurfaceEpoch = 0, pending, formRequest;
  const stopAsk = document.getElementById('cancel-interactive-ask');
  const notice = document.getElementById('question-notice');
  const answerButton = document.getElementById('answer-pending-question');
  function syncNotice() {
    notice.hidden = !(formRequest || pending);
    stopAsk.hidden = !pending?.id;
    stopAsk.disabled = false;
  }
  async function openPending() {
    if (formRequest && formRequest.generation === owner)
      return window.ompDesktop.reopenQuestion(owner, formRequest.id);
    if (!pending || pending.generation !== owner) return;
    const epoch = askSurfaceEpoch, close = document.getElementById('close-interactive-view');
    if (close.hidden) askOpenedTerminal = true;
    await showInteractiveView();
    if (epoch !== askSurfaceEpoch && !pending && !close.hidden) close.click();
  }
  answerButton.addEventListener('click', openPending);
  window.ompDesktop.onFormState(update => {
    if (update.active) formRequest = update;
    else if (update.id === formRequest?.id) formRequest = undefined;
    syncNotice();
  });
  window.ompDesktop.onConnectionClosed(update => {
    if (formRequest?.generation === update.generation) formRequest = undefined;
    if (pending?.generation === update.generation) {
      pending = undefined;
      ++askSurfaceEpoch;
      askOpenedTerminal = false;
    }
    syncNotice();
  });
  stopAsk.addEventListener('click', async () => {
    if (!pending || owner !== pending.generation) return;
    const request = pending;
    stopAsk.disabled = true;
    try { await window.ompDesktop.cancelInteractiveAsk(request.generation, request.id); }
    finally { if (pending === request) stopAsk.disabled = false; }
  });
  window.ompDesktop.onInteractiveAsk(update => {
    if (!update || update.generation !== owner || typeof update.active !== 'boolean') return;
    const previous = pending;
    pending = update.active ? update : null;
    syncNotice();
    ++askSurfaceEpoch;
    const close = document.getElementById('close-interactive-view');
    if (pending) {
      if (!previous && close.hidden) void openPending();
    } else if (askOpenedTerminal) {
      askOpenedTerminal = false;
      if (!close.hidden) close.click();
    }
  });
  function render(request) {
    if (!request || typeof request.requestId !== 'string' || request.generation !== owner ||
        !Array.isArray(request.questions) || active) {
      if (request?.requestId) void window.ompDesktop.answerAsk(request.requestId, { cancelled: true });
      return;
    }
    active = request;
    questionsNode.replaceChildren();
    request.questions.forEach(question => {
      const fieldset = document.createElement('fieldset');
      if (question.header) {
        const heading = document.createElement('legend');
        heading.textContent = question.header;
        fieldset.append(heading);
      }
      const prompt = document.createElement('p');
      prompt.textContent = question.question;
      fieldset.append(prompt);
      question.options.forEach((option, index) => {
        const row = document.createElement('label');
        const input = document.createElement('input');
        input.type = question.multi ? 'checkbox' : 'radio';
        input.name = `ask-${question.id}`;
        input.value = option.label;
        if (!question.multi && index === question.recommended) input.checked = true;
        const text = document.createElement('span');
        text.textContent = option.label;
        row.append(input, text);
        if (option.description || option.preview) {
          const detail = document.createElement('span');
          detail.className = 'omp-ask-option-detail';
          detail.textContent = [option.description, option.preview].filter(Boolean).join('\n');
          row.append(detail);
        }
        fieldset.append(row);
      });
      const own = document.createElement('label');
      own.className = 'omp-ask-other';
      const caption = document.createElement('span');
      caption.textContent = 'Your answer';
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 10000;
      input.autocomplete = 'off';
      input.setAttribute('aria-label', `Your answer to ${question.question}`);
      if (!question.multi) {
        input.addEventListener('input', () => {
          if (input.value) fieldset.querySelectorAll('input[type="radio"]').forEach(option => { option.checked = false; });
        });
        fieldset.querySelectorAll('input[type="radio"]').forEach(option =>
          option.addEventListener('change', () => { if (option.checked) input.value = ''; }));
      }
      own.append(caption, input);
      fieldset.append(own);
      questionsNode.append(fieldset);
    });
    dialog.showModal();
    (questionsNode.querySelector('input') || cancel).focus();
  }
  const dialog = document.getElementById('omp-ask-dialog');
  const form = dialog.querySelector('form');
  const questionsNode = dialog.querySelector('.omp-ask-questions');
  const cancel = dialog.querySelector('[value="cancel"]');
  let active;

  function finish(result) {
    if (!active) return;
    const current = active;
    active = undefined;
    dialog.close();
    void window.ompDesktop.answerAsk(current.requestId, result);
  }

  function answer() {
    return { answers: active.questions.map((question, index) => {
      const fieldset = questionsNode.children[index];
      const selectedOptions = [...fieldset.querySelectorAll('input[type="checkbox"], input[type="radio"]')]
        .filter(input => input.checked).map(input => input.value);
      const customInput = fieldset.querySelector('input[type="text"]').value;
      return { id: question.id, selectedOptions, ...(customInput.length ? { customInput } : {}) };
    }) };
  }


  form.addEventListener('submit', event => {
    event.preventDefault();
    if (event.submitter?.value === 'submit') finish(answer());
  });
  cancel.addEventListener('click', () => finish({ cancelled: true }));
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish({ cancelled: true }); });
  dialog.addEventListener('close', () => {
    questionsNode.replaceChildren();
    if (active) finish({ cancelled: true });
  });
  window.ompDesktop.onAsk(render);
  window.ompDesktop.onAskCancelled(request => {
    if (!active || request?.requestId !== active.requestId || request.generation !== active.generation) return;
    active = undefined;
    if (dialog.open) dialog.close();
    questionsNode.replaceChildren();
  });
})();
