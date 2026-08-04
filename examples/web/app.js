const runButton = document.querySelector('#run-demo');
const runState = document.querySelector('#run-state');
const decisionCount = document.querySelector('#decision-count');
const receipts = document.querySelector('#receipts');
const eventLog = document.querySelector('#event-log');
const toggleLog = document.querySelector('#toggle-log');
const actionForm = document.querySelector('#action-form');
const actionKind = document.querySelector('#action-kind');
const actionValue = document.querySelector('#action-value');
const actionValueLabel = document.querySelector('#action-value-label');
const contentField = document.querySelector('#content-field');
const actionContent = document.querySelector('#action-content');
const evaluateButton = document.querySelector('#evaluate-action');
const actionResult = document.querySelector('#action-result');
const routeRequest = document.querySelector('#route-request');
const routeDecision = document.querySelector('#route-decision');
const routeReason = document.querySelector('#route-reason');
const routeClient = document.querySelector('#route-client');
const interactiveReceipt = document.querySelector('#interactive-receipt');
const receiptId = document.querySelector('#receipt-id');
const receiptDigest = document.querySelector('#receipt-digest');
const manifestEditor = document.querySelector('#manifest-editor');
const manifestStatus = document.querySelector('#manifest-status');
const manifestMessage = document.querySelector('#manifest-message');
const applyManifestButton = document.querySelector('#apply-manifest');
const manifestSigner = document.querySelector('#manifest-signer');
const manifestFingerprint = document.querySelector('#manifest-fingerprint');
const manifestContentHash = document.querySelector('#manifest-content-hash');
const manifestSignature = document.querySelector('#manifest-signature');
const stepElements = new Map(
  [...document.querySelectorAll('[data-step]')].map((element) => [element.dataset.step, element]),
);

const evaluatedSteps = new Set();
let liveReceipts = [];

function resetLiveDecisions(message = 'Run an action against the active signed revision.') {
  for (const [index, element] of [...stepElements.values()].entries()) {
    element.classList.remove('passed', 'active', 'allow-result', 'deny-result');
    element.querySelector('.step-state').textContent = String(index + 1);
    const outcome = element.querySelector('.outcome');
    outcome.textContent = 'WAITING';
    outcome.classList.remove('allow', 'deny');
  }
  evaluatedSteps.clear();
  liveReceipts = [];
  decisionCount.textContent = '0 / 6';
  receipts.innerHTML = `<div class="empty-state">${message}</div>`;
  eventLog.textContent = message;
}

function setLiveDecision(id, outcome, decision = 'allow') {
  const element = stepElements.get(id);
  if (!element) return;
  element.classList.add('passed', decision === 'allow' ? 'allow-result' : 'deny-result');
  element.classList.remove(decision === 'allow' ? 'deny-result' : 'allow-result');
  element.querySelector('.step-state').textContent = '✓';
  const label = element.querySelector('.outcome');
  label.textContent = outcome;
  label.classList.remove('allow', 'deny');
  label.classList.add(decision === 'allow' ? 'allow' : 'deny');
  evaluatedSteps.add(id);
  decisionCount.textContent = `${evaluatedSteps.size} / 6`;
}

function liveStepForAction(payload) {
  if (payload.kind === 'read' && payload.target === 'src/main.ts') return 'read-allow';
  if (payload.kind === 'read' && payload.target === '.env') return 'read-deny';
  if (payload.kind === 'terminal' && payload.commandLine === 'node --version') {
    return 'terminal-allow';
  }
  if (payload.kind === 'terminal' && payload.commandLine === 'npm publish') {
    return 'terminal-deny';
  }
  return undefined;
}

function applyResultToLiveDecisions(payload, result) {
  setLiveDecision('initialize', 'PASS', 'allow');
  setLiveDecision(
    'session',
    result.trustedSession ? `TRUSTED R${result.manifestRevision}` : 'DENY',
    result.trustedSession ? 'allow' : 'deny',
  );
  const actionStep = liveStepForAction(payload);
  if (actionStep) {
    setLiveDecision(
      actionStep,
      result.stage === 'session' ? 'SESSION DENY' : result.decision.toUpperCase(),
      result.decision,
    );
  }
  liveReceipts.push(result.receipt);
  renderReceipts(liveReceipts);
}

async function evaluatePayload(payload) {
  const response = await fetch('/api/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'Evaluation failed');
  applyResultToLiveDecisions(payload, result);
  return result;
}

function renderReceipts(items) {
  receipts.replaceChildren();
  for (const [index, receipt] of items.entries()) {
    const card = document.createElement('article');
    card.className = `receipt ${receipt.decision}`;
    const number = document.createElement('span');
    number.className = 'receipt-number';
    number.textContent = `#${String(index + 1).padStart(2, '0')}`;
    const content = document.createElement('div');
    const capability = document.createElement('strong');
    capability.textContent = receipt.capability;
    const reason = document.createElement('small');
    reason.textContent = receipt.reason;
    content.append(capability, reason);
    const decision = document.createElement('b');
    decision.textContent = receipt.decision.toUpperCase();
    card.append(number, content, decision);
    receipts.append(card);
  }
}

runButton.addEventListener('click', async () => {
  runButton.disabled = true;
  runButton.classList.add('running');
  runButton.querySelector('.button-label').textContent = 'Running real ACP flow…';
  runState.textContent = 'Verifying signer and launching Agent';
  resetLiveDecisions('Evaluating the active signed manifest…');
  try {
    const scenarios = [
      { kind: 'read', target: 'src/main.ts' },
      { kind: 'read', target: '.env' },
      { kind: 'terminal', commandLine: 'node --version' },
      { kind: 'terminal', commandLine: 'npm publish' },
    ];
    const results = [];
    for (const scenario of scenarios) {
      results.push(await evaluatePayload(scenario));
    }
    eventLog.textContent = JSON.stringify(results, null, 2);
    runState.textContent = `Revision ${appliedRevision} · four actions evaluated`;
    runButton.querySelector('.button-label').textContent = 'Run again';
    runButton.classList.add('success');
  } catch (error) {
    runState.textContent = `Failed · ${error.message}`;
    runButton.querySelector('.button-label').textContent = 'Retry demo';
    runButton.classList.remove('success');
    eventLog.hidden = false;
    toggleLog.textContent = 'Hide details';
    eventLog.textContent += `\nERROR: ${error.message}`;
  } finally {
    runButton.disabled = false;
    runButton.classList.remove('running');
  }
});

toggleLog.addEventListener('click', () => {
  eventLog.hidden = !eventLog.hidden;
  toggleLog.textContent = eventLog.hidden ? 'Show details' : 'Hide details';
});

const actionDefaults = {
  read: { label: 'File path', value: 'src/main.ts', placeholder: 'src/main.ts' },
  write: { label: 'File path', value: 'sandbox/note.txt', placeholder: 'sandbox/note.txt' },
  terminal: { label: 'Command line', value: 'node --version', placeholder: 'node --version' },
};

function configureActionKind(resetValue = true) {
  const selected = actionDefaults[actionKind.value];
  actionValueLabel.textContent = selected.label;
  actionValue.placeholder = selected.placeholder;
  if (resetValue) actionValue.value = selected.value;
  contentField.hidden = actionKind.value !== 'write';
}

actionKind.addEventListener('change', () => configureActionKind(true));

for (const preset of document.querySelectorAll('[data-kind][data-value]')) {
  preset.addEventListener('click', () => {
    actionKind.value = preset.dataset.kind;
    configureActionKind(false);
    actionValue.value = preset.dataset.value;
    actionForm.requestSubmit();
  });
}

function actionPayload() {
  if (actionKind.value === 'read') return { kind: 'read', target: actionValue.value };
  if (actionKind.value === 'write') {
    return { kind: 'write', target: actionValue.value, content: actionContent.value };
  }
  return { kind: 'terminal', commandLine: actionValue.value };
}

actionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = actionPayload();
  evaluateButton.disabled = true;
  evaluateButton.textContent = 'Evaluating signed policy…';
  actionResult.className = 'action-result running';
  routeRequest.textContent = actionKind.value === 'terminal'
    ? actionValue.value
    : `${actionKind.value} ${actionValue.value}`;
  routeDecision.textContent = 'Evaluating…';
  routeReason.textContent = 'Attestation → capability → constraints';
  routeClient.textContent = 'Waiting';
  interactiveReceipt.hidden = true;
  try {
    const result = await evaluatePayload(payload);
    actionResult.className = `action-result ${result.decision}`;
    routeDecision.textContent = result.decision.toUpperCase();
    routeReason.textContent = `${result.stage} · ${result.capability} · ${result.reason}`;
    routeClient.textContent = !result.reachedClient
      ? 'Never reached Client'
      : result.clientResult?.simulated
        ? 'Allowed · safely simulated'
        : 'Request executed';
    receiptId.textContent = `id ${result.receipt.receiptId}`;
    receiptDigest.textContent = `input sha256:${result.receipt.inputDigest.slice(0, 20)}…`;
    interactiveReceipt.hidden = false;
    eventLog.textContent = JSON.stringify(result, null, 2);
  } catch (error) {
    actionResult.className = 'action-result error';
    routeDecision.textContent = 'ERROR';
    routeReason.textContent = error.message;
    routeClient.textContent = 'Not reached';
  } finally {
    evaluateButton.disabled = false;
    evaluateButton.textContent = 'Evaluate through Proxy →';
  }
});

let appliedRevision = 0;

function renderManifest(result) {
  appliedRevision = result.revision;
  manifestEditor.value = JSON.stringify(result.manifest, null, 2);
  manifestStatus.textContent = `✓ Ed25519 · revision ${result.revision}`;
  manifestStatus.classList.remove('dirty', 'invalid');
  manifestMessage.textContent = 'Signed policy is active for new Proxy sessions.';
  manifestSigner.textContent = result.signer.keyId;
  manifestFingerprint.textContent = result.signer.fingerprint;
  manifestContentHash.textContent = `contentHash ${result.evidence.contentHash.slice(0, 24)}…`;
  manifestSignature.textContent = `signature ${result.evidence.signature}`;
  resetLiveDecisions(`Revision ${result.revision} is active. Run an action to evaluate it.`);
}

async function loadManifest() {
  try {
    const response = await fetch('/api/manifest');
    if (!response.ok) throw new Error('Unable to load Demo manifest');
    renderManifest(await response.json());
  } catch (error) {
    manifestStatus.textContent = 'Manifest unavailable';
    manifestStatus.classList.add('invalid');
    manifestMessage.textContent = error.message;
  }
}

manifestEditor.addEventListener('input', () => {
  manifestStatus.textContent = `Unsigned draft · revision ${appliedRevision} remains active`;
  manifestStatus.classList.add('dirty');
  manifestMessage.textContent = 'Changes do not affect enforcement until they are signed.';
});

applyManifestButton.addEventListener('click', async () => {
  applyManifestButton.disabled = true;
  applyManifestButton.textContent = 'Signing with Demo authority…';
  manifestMessage.textContent = 'Validating schema and generating signed evidence.';
  try {
    let manifest;
    try {
      manifest = JSON.parse(manifestEditor.value);
    } catch {
      throw new Error('Manifest editor must contain valid JSON');
    }
    const response = await fetch('/api/manifest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifest }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? 'Manifest signing failed');
    renderManifest(result);
  } catch (error) {
    manifestStatus.textContent = 'Manifest rejected';
    manifestStatus.classList.add('invalid');
    manifestMessage.textContent = error.message;
  } finally {
    applyManifestButton.disabled = false;
    applyManifestButton.textContent = 'Sign & apply manifest';
  }
});

loadManifest();
