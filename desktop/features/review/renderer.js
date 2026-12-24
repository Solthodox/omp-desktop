/* global window, document */
(() => {
  'use strict';
  function createCodeReview({ canOpen, scope, prepare, run }) {
    const nav = document.getElementById('code-review-nav');
    const dialog = document.getElementById('code-review-dialog');
    const radios = [...dialog.querySelectorAll('input[name="code-review-target"]')];
    const branchRow = document.getElementById('code-review-choice-row');
    const branch = document.getElementById('code-review-choice');
    const heading = document.getElementById('code-review-choice-label');
    const location = document.getElementById('code-review-workspace');
    const action = document.getElementById('code-review-action');
    const close = document.getElementById('code-review-close');
    const status = document.getElementById('code-review-status');
    let pending = false, prepared, openingScope;
    const kind = () => radios.find(input => input.checked)?.value;
    function tell(message, failure = false) {
      status.textContent = message;
      status.classList.toggle('error', failure);
    }
    function update() {
      branchRow.hidden = !(prepared && prepared.options.length);
      branch.disabled = pending;
      radios.forEach(input => { input.disabled = pending || Boolean(prepared); });
      close.disabled = pending;
      status.setAttribute('aria-busy', String(pending));
      action.disabled = pending || (prepared && prepared.options.length && !branch.value);
      action.textContent = prepared ? 'Start review' : 'Prepare review';
    }
    function reset() {
      prepared = undefined;
      radios[0].checked = true;
      branch.replaceChildren();
      tell('Choose the changes to review. No model is called until you start.');
      update();
    }
    nav.addEventListener('click', () => {
      if (!canOpen() || dialog.open) return;
      openingScope = scope();
      if (!openingScope) return;
      location.textContent = openingScope;
      reset();
      dialog.showModal();
      radios[0].focus();
    });
    close.addEventListener('click', () => { if (!pending) dialog.close(); });
    dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
    dialog.addEventListener('close', () => {
      if (dialog.open) return; // A rapidly reopened dialog owns its new selection.
      prepared = undefined;
      openingScope = undefined;
      if (!nav.disabled) nav.focus();
      else document.getElementById('stop-prompt')?.focus();
    });
    branch.addEventListener('change', update);
    action.addEventListener('click', async () => {
      if (pending || !dialog.open) return;
      const targetKind = kind();
      pending = true;
      update();
      if (!prepared) {
        tell('Opening a separate OMP chat and checking review targets…');
        try {
          const result = await prepare(targetKind, openingScope);
          if (result?.status !== 'ready') {
            tell(result?.message || 'OMP could not prepare this review. Close and try again.', true);
            return;
          }
          if (!Array.isArray(result.options)) {
            tell('OMP did not return a valid review target list.', true);
            return;
          }
          prepared = result;
          if (targetKind !== 'uncommitted') {
            heading.textContent = targetKind === 'base' ? 'Compare against' : 'Recent commit';
            for (const option of result.options) {
              const element = document.createElement('option');
              element.textContent = option;
              element.value = option;
              branch.append(element);
            }
          }
          tell('Ready. Starting will run the bundled OMP review in this new chat.');
        } catch {
          tell('OMP could not prepare this review. Close and try again.', true);
        } finally {
          pending = false;
          update();
          if (!branchRow.hidden) branch.focus();
          else action.focus();
        }
        return;
      }
      tell('Resolving the selected changes with OMP…');
      try {
        const result = await run(prepared, targetKind, targetKind === 'uncommitted' ? undefined : branch.value);
        if (result?.status === 'admitted' || result?.status === 'uncertain') {
          // The existing chat manages cancellation, streamed work, child
          // results, errors and persisted review history. Never retry here.
          dialog.close();
        } else {
          tell(result?.message || 'OMP did not start the review. Close and choose your target again.', true);
        }
      } catch {
        tell('Could not confirm this review. Check the new chat before trying again.', true);
      } finally {
        pending = false;
        update();
      }
    });
    return { update };
  }
  function renderCodeReviewRequest(content, text) {
    if (typeof text !== 'string' || !/^## Code Review Request\s*\n/m.test(text.slice(0, 64)) ||
        !text.includes('### Distribution Guidelines')) return false;
    const mode = /^### Mode\s*\n+([^\r\n]+)$/m.exec(text.slice(0, 2048))?.[1];
    const changed = /^### Changed Files \(([^\r\n]{1,100})\)/m.exec(text.slice(0, 4096))?.[1];
    if (!mode || !changed) return false;
    const details = document.createElement('details');
    details.className = 'code-review-request';
    const summary = document.createElement('summary');
    const title = document.createElement('strong');
    title.textContent = 'Code review request';
    const description = document.createElement('span');
    description.className = 'code-review-request-mode';
    description.textContent = mode.slice(0, 250) + ' · ' + changed;
    summary.append(title, description);
    const raw = document.createElement('pre');
    raw.className = 'code-review-request-source';
    raw.textContent = text;
    details.append(summary, raw);
    content.replaceChildren(details);
    return true;
  }
  window.renderCodeReviewRequest = renderCodeReviewRequest;
  window.createCodeReview = createCodeReview;
})();
