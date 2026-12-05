const statusText = document.getElementById('status');
const details = document.getElementById('details');
const executable = document.getElementById('executable');
const version = document.getElementById('version');
const rescan = document.getElementById('rescan');
const locate = document.getElementById('locate');
let busy = false;

function show(result) {
  if (result.status === 'canceled') return;
  details.hidden = result.status !== 'ready';
  statusText.className = 'status ' + result.status;
  if (result.status === 'ready') {
    statusText.textContent = 'OMP is available';
    executable.textContent = result.path;
    version.textContent = result.version;
  } else if (result.status === 'missing') {
    statusText.textContent = 'No OMP CLI found. Locate your existing installation or install the official CLI separately.';
  } else {
    statusText.textContent = result.message || 'Could not check the OMP CLI. Try again.';
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  const previous = statusText.textContent;
  rescan.disabled = locate.disabled = true;
  statusText.textContent = 'Checking omp…';
  try {
    const result = await action();
    if (result.status === 'canceled') statusText.textContent = previous;
    else show(result);
  } catch {
    show({ status: 'error', message: 'Could not check the CLI. Try again.' });
  } finally {
    rescan.disabled = locate.disabled = false;
    busy = false;
  }
}

rescan.addEventListener('click', () => run(() => window.ompDesktop.detect()));
locate.addEventListener('click', () => run(() => window.ompDesktop.locate()));
run(() => window.ompDesktop.detect());
