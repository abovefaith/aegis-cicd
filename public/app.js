// Read-only dashboard. All dynamic values are inserted with textContent (never
// innerHTML) so data written by CI can't inject markup — defence in depth on
// top of the strict Content-Security-Policy.

const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
};

const ago = (iso) => {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleString();
};

const pill = (value) => el('span', { class: `pill ${value}`, text: value.replace('_', ' ') });
const mono = (value) => el('code', { text: value });
const td = (...children) => el('td', {}, children.map((c) => (typeof c === 'string' ? document.createTextNode(c) : c)));

async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

function renderState(state) {
  const root = document.getElementById('state');
  if (state.length === 0) return;
  root.replaceChildren(
    ...state.map((d) =>
      el('div', { class: 'card' }, [
        el('div', { class: 'env', text: d.environment }),
        el('div', { class: 'svc', text: d.service }),
        el('div', { class: 'ver', text: d.version }),
        el('div', { class: 'when', text: `${ago(d.createdAt)} by ${d.actor}` }),
      ]),
    ),
  );
}

function renderFreezes(freezes) {
  const root = document.getElementById('freezes');
  if (freezes.length === 0) {
    root.replaceChildren(el('p', { class: 'empty', text: 'No active or upcoming freezes.' }));
    return;
  }
  root.replaceChildren(
    ...freezes.map((f) =>
      el('div', { class: 'freeze' }, [
        el('strong', { text: `❄ ${f.environment}` }),
        document.createTextNode(` — ${f.reason} (${new Date(f.startsAt).toLocaleString()} → ${new Date(f.endsAt).toLocaleString()})`),
      ]),
    ),
  );
}

function renderDecisions(decisions) {
  document.getElementById('decisions').replaceChildren(
    ...decisions.map((d) =>
      el('tr', {}, [
        td(ago(d.createdAt)),
        td(d.service),
        td(d.environment),
        td(mono(d.version)),
        td(pill(d.allowed ? 'allowed' : 'denied')),
        Object.assign(td(d.violations.map((v) => `[${v.rule}] ${v.message}`).join(' · ') || '—'), { className: 'reasons' }),
        td(mono(d.ref)),
        td(d.actor),
      ]),
    ),
  );
}

function renderDeployments(deployments) {
  document.getElementById('deployments').replaceChildren(
    ...deployments.map((d) =>
      el('tr', {}, [
        td(ago(d.createdAt)),
        td(d.service),
        td(d.environment),
        td(mono(d.version)),
        td(pill(d.status)),
        td(mono(d.sha.slice(0, 7))),
        td(d.actor),
        td(d.runId ? mono(d.runId) : '—'),
      ]),
    ),
  );
}

async function refresh() {
  try {
    const [info, state, freezes, decisions, deployments] = await Promise.all([
      getJson('/api/v1/info'),
      getJson('/api/v1/state'),
      getJson('/api/v1/freezes'),
      getJson('/api/v1/gate/decisions?limit=20'),
      getJson('/api/v1/deployments?limit=30'),
    ]);
    document.getElementById('meta').textContent =
      `v${info.version} · ${info.gitSha.slice(0, 7)} · protected: ${info.policy.protectedEnvironments.join(', ')}`;
    renderState(state.state);
    renderFreezes(freezes.freezes);
    renderDecisions(decisions.decisions);
    renderDeployments(deployments.deployments);
  } catch (err) {
    document.getElementById('meta').textContent = `error: ${err.message}`;
  }
}

refresh();
setInterval(refresh, 5000);
