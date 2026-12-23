window.createPlanReviewCard = function createPlanReviewCard({ root, onAnswer }) {
  const title = root?.querySelector('#plan-review-title');
  const content = root?.querySelector('#plan-review-content');
  const options = root?.querySelector('#plan-review-options');
  const status = root?.querySelector('#plan-review-status');
  if (!root || !title || !content || !options || !status) throw new Error('Plan review card markup is incomplete.');
  const reader = document.getElementById('plan-reader');
  const expand = root.querySelector('#expand-plan-review');
  function collapse() {
    if (reader.open) reader.close();
    if (root.parentNode === reader) reader.before(root);
    expand.textContent = 'Expand plan';
  }
  reader.addEventListener('close', () => { if (!reader.open) collapse(); });
  expand.addEventListener('click', () => {
    if (reader.open) { collapse(); expand.focus(); return; }
    reader.append(root);
    expand.textContent = 'Back to chat';
    reader.showModal();
    expand.focus();
  });
  let current = null, busy = false, feedbackDialog;
  const setStatus = message => { status.textContent = message || ''; };
  const disabled = value => { for (const button of options.querySelectorAll('button')) button.disabled = value || button.dataset.enabled !== 'true'; };
  function render(review) {
    busy = review?.status === 'revising';
    current = review || null;
    if (!review) { collapse(); root.hidden = true; options.replaceChildren(); return; }
    root.hidden = false;
    title.textContent = review.status === 'revising' ? `${review.title} — Revising…` : review.title;
    content.replaceChildren();
    if (window.renderMessageText) window.renderMessageText(content, review.content || '');
    else content.textContent = review.content || '';
    options.replaceChildren();
    for (const option of review.options || []) {
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = option.id === 'refine' ? 'Request changes…' : option.label;
      button.dataset.choice = option.id;
      button.dataset.enabled = String(option.enabled === true);
      button.disabled = option.enabled !== true || review.status === 'revising';
      button.title = [option.reason, option.id === 'save' ? 'Save to OMP’s default plan destination.' : ''].filter(Boolean).join(' ');
      let role;
      if (Array.isArray(option.roleTiers) && option.roleTiers.length) {
        const select = document.createElement('select');
        select.setAttribute('aria-label', `Optional execution role for ${option.label}`);
        const prompt = document.createElement('option'); prompt.value = ''; prompt.textContent = 'Use OMP’s selected role';
        select.append(prompt);
        for (const tier of option.roleTiers) {
          if (typeof tier !== 'string') continue;
          const choice = document.createElement('option'); choice.value = tier; choice.textContent = tier;
          select.append(choice);
        }
        select.disabled = button.disabled;
        select.addEventListener('change', () => { role = select.value || undefined; });
        options.append(select);
      }
      button.addEventListener('click', () => choose(option, role));
      options.append(button);
      if (option.enabled !== true && option.reason) {
        const reason = document.createElement('span');
        reason.className = 'plan-review-reason';
        reason.id = `plan-review-reason-${options.children.length}`;
        reason.textContent = option.reason;
        button.setAttribute('aria-describedby', reason.id);
        options.append(reason);
      }
    }
    setStatus(review.status === 'revising' ? 'The previous plan remains visible while OMP revises it.' :
      review.reopened === true ? 'Plan ready for review. Choose an action to reconnect and continue.' : '');
  }
  function askFeedback() {
    const dialog = document.createElement('dialog');
    dialog.className = 'plan-feedback-dialog';
    const form = document.createElement('form'); form.method = 'dialog';
    const heading = document.createElement('h2'); heading.textContent = 'Request changes';
    const textarea = document.createElement('textarea'); textarea.rows = 6; textarea.maxLength = 20000;
    textarea.setAttribute('aria-label', 'Feedback for the plan');
    const actions = document.createElement('div'); actions.className = 'actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
    const submit = document.createElement('button'); submit.type = 'submit'; submit.textContent = 'Send feedback'; submit.disabled = true;
    textarea.addEventListener('input', () => { submit.disabled = !textarea.value.trim(); });
    cancel.addEventListener('click', () => dialog.close('cancel'));
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!textarea.value.trim()) return;
      dialog.close('submit');
    });
    actions.append(cancel, submit); form.append(heading, textarea, actions); dialog.append(form);
    document.body.append(dialog); feedbackDialog = dialog;
    dialog.addEventListener('close', async () => {
      const value = dialog.returnValue === 'submit' ? textarea.value : null;
      dialog.remove(); feedbackDialog = null;
      if (value !== null && current) await submitAnswer('refine', value);
    }, { once: true });
    dialog.showModal(); textarea.focus();
  }
  async function submitAnswer(choice, feedback, role) {
    if (!current || busy) return;
    const original = { ...current, options: current.options?.map(option => ({ ...option })) || [] };
    busy = true; disabled(true); setStatus(choice === 'refine' ? 'Requesting changes…' : 'Sending your choice to OMP…');
    const reviewId = current.reviewId;
    if (choice === 'refine') render({ ...original, status: 'revising', options: [] });
    try {
      const result = await onAnswer?.({
        reviewId,
        choice,
        ...(original.reopened ? { reopened: true } : {}),
        ...(role ? { role } : {}),
        ...(feedback !== undefined ? { feedback } : {}),
      });
      if (current && current.reviewId !== reviewId) return;
      if (!['resolved', 'uncertain'].includes(result?.status)) {
        busy = false;
        if (current?.reviewId === reviewId) render(original);
        setStatus(result?.message || 'OMP did not accept this choice. Review the current plan and try again.');
      } else if (result.status === 'uncertain') {
        setStatus(result.message || 'The choice could not be confirmed. Wait for the next review before choosing again.');
      } else if (choice === 'save') {
        busy = false;
        if (current?.reviewId === reviewId) render(original);
        setStatus('OMP accepted your Save request. You can still revise or approve this plan.');
      } else if (choice !== 'refine') {
        busy = false;
        render(null);
      } else {
        setStatus('OMP is revising the plan.');
      }
    } catch {
      busy = false;
      if (current?.reviewId === reviewId) render(original);
      setStatus('Could not confirm your choice. Check the current review before trying again.');
    }
  }
  function choose(option, role) {
    if (!current || busy || option.enabled !== true) return;
    if (option.id === 'refine') askFeedback();
    else void submitAnswer(option.id, undefined, role);
  }
  return {
    render,
    clear() { render(null); },
    openFeedback: askFeedback,
    update: render,
    event(update) {
      if (update?.type === 'plan_review_requested' && update.review) { render(update.review); return; }
      if (update?.type === 'plan_review_resolved') {
        if (update.choice === 'save') {
          setStatus('OMP accepted your Save request. You can still revise or approve this plan.');
        } else if (update.choice === 'refine' && current) {
          render({ ...current, status: 'revising', options: [] });
        } else if (current) {
          render(null);
        }
        return;
      }
      if (update?.type === 'plan_review_failed' && current?.reviewId === update.reviewId) {
        render(null);
      }
      if ((update?.type === 'closed' || update?.type === 'bridge-error') && current) {
        busy = true;
        options.replaceChildren();
        setStatus(update.type === 'closed' ? 'The chat disconnected before OMP confirmed the plan result.' : 'The connection to OMP’s plan review is unavailable.');
      }
    },
    destroy() { feedbackDialog?.close('cancel'); render(null); },
  };
};
