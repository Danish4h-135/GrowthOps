// GrowthOps dashboard – vanilla ES modules, no build step.
// Talks only to the GrowthOps backend (same origin). Never calls Booking.com.
// All untrusted text is inserted as text nodes only (never parsed as HTML) to prevent XSS.
import { toIntegrationCardViewModel } from '/shared/integrationCardViewModel.js';

const root = document.getElementById('app');
let me = null;

// ------------------------------------------------------------------ helpers
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && me) { me = null; render(); } // session expired mid-use
  return { ok: res.ok, status: res.status, data };
}

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const isAdmin = () => ['owner', 'admin'].includes(me?.role);

// ------------------------------------------------------------------- shell
async function render() {
  if (!me) {
    const r = await api('/api/me');
    if (!r.ok) return renderLogin();
    me = r.data;
  }
  const page = (location.hash.replace('#/', '') || 'integrations').split('/')[0];
  const link = (id, label) => h('a', { href: `#/${id}`, class: page === id ? 'active' : '' }, label);
  const orgSelect = me.organizations.length > 1
    ? h('select', { onchange: async (e) => { await api('/api/auth/switch-organization', { method: 'POST', body: { organizationId: e.target.value } }); me = null; render(); } },
      me.organizations.map((o) => h('option', { value: o.id, selected: o.id === me.organization.id }, o.name)))
    : h('span', { class: 'muted' }, me.organization.name);
  const main = h('main');
  root.replaceChildren(
    h('header', { class: 'topbar' },
      h('span', { class: 'brand' }, 'GrowthOps'),
      h('nav', { class: 'nav' }, link('integrations', 'Integrations'), link('inbox', 'Inbox'), link('reservations', 'Reservations')),
      h('span', { class: 'spacer' }),
      orgSelect,
      h('span', { class: 'muted small' }, `${me.user.email} · ${me.role}`),
      h('button', { onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); me = null; render(); } }, 'Sign out')),
    main);
  const pages = { integrations: renderIntegrations, inbox: renderInbox, reservations: renderReservations };
  await (pages[page] ?? renderIntegrations)(main);
}

function renderLogin() {
  const err = h('p', { class: 'banner bad', hidden: true });
  const email = h('input', { type: 'email', placeholder: 'Email', required: true, autocomplete: 'username' });
  const password = h('input', { type: 'password', placeholder: 'Password', required: true, autocomplete: 'current-password' });
  root.replaceChildren(h('div', { class: 'login panel' },
    h('h1', {}, 'Sign in to GrowthOps'),
    h('form', { onsubmit: async (e) => {
      e.preventDefault();
      const r = await api('/api/auth/login', { method: 'POST', body: { email: email.value, password: password.value } });
      if (!r.ok) { err.textContent = r.data.message ?? 'Sign-in failed.'; err.hidden = false; return; }
      me = null; render();
    } }, err, email, password, h('button', { class: 'primary', type: 'submit' }, 'Sign in'))));
}

// ------------------------------------------------------------ integrations
async function renderIntegrations(main) {
  main.append(h('h1', {}, 'Integrations'));
  if (me.manualActions?.length) main.append(h('div', { class: 'banner' }, h('strong', {}, 'Setup notes: '), me.manualActions.join(' · ')));
  const [props, integs] = await Promise.all([api('/api/properties'), api('/api/integrations')]);
  if (!props.data.length) main.append(h('p', { class: 'muted' }, 'No properties in this organization yet.'));
  for (const p of props.data) {
    const section = h('section', {}, h('h2', { class: 'muted small' }, `Property: ${p.name}`));
    main.append(section);
    const forProp = integs.data.filter((i) => i.propertyIdInternal === p.id);
    for (const i of forProp) section.append(integrationCard(i));
    const used = new Set(forProp.map((i) => `${i.provider}|${i.environment}`));
    const options = Object.entries(me.providers ?? {}).flatMap(([prov, envs]) => envs.filter((e) => !used.has(`${prov}|${e}`)).map((e) => ({ prov, env: e })))
      .sort((a, b) => (a.prov === 'CHANNEX' ? 0 : 1) - (b.prov === 'CHANNEX' ? 0 : 1));
    if (isAdmin() && options.length) section.append(connectForm(p, options));
  }
}

const PROVIDER_NAMES = { CHANNEX: 'Channex – Booking.com & other OTAs', BOOKING_COM: 'Booking.com (direct)' };
const ENV_NAMES = { MOCK: 'MOCK (simulated)', TEST: 'TEST', PRODUCTION: 'PRODUCTION' };

function connectForm(property, options) {
  const choice = h('select', {}, options.map((o, i) => h('option', { value: String(i) },
    `${PROVIDER_NAMES[o.prov] ?? o.prov} · ${o.prov === 'CHANNEX' && o.env === 'TEST' ? 'TEST (Channex staging)' : ENV_NAMES[o.env] ?? o.env}`)));
  const slot = h('span', { class: 'row' });
  const out = h('div', { class: 'result', hidden: true });
  const show = (t) => { out.textContent = t; out.hidden = false; };
  let getExt = () => '';
  const renderField = async () => {
    const o = options[Number(choice.value)];
    if (o.prov === 'CHANNEX') {
      const sel = h('select', { required: true }, h('option', { value: '' }, 'Loading Channex properties…'));
      slot.replaceChildren(sel);
      getExt = () => sel.value;
      const r = await api('/api/providers/channex/properties');
      if (!r.ok) { sel.replaceChildren(h('option', { value: '' }, 'Could not load properties')); show(`${r.data.category}: ${r.data.message}`); return; }
      if (!r.data.length) { sel.replaceChildren(h('option', { value: '' }, 'No properties in your Channex account')); show('Create a property in Channex staging first (staging.channex.io → Properties).'); return; }
      sel.replaceChildren(...r.data.map((p) => h('option', { value: p.id }, `${p.title ?? p.id}${p.currency ? ` (${p.currency})` : ''}`)));
    } else {
      const input = h('input', { placeholder: 'Booking.com property ID', inputmode: 'numeric', pattern: '[0-9]{1,12}', required: true });
      slot.replaceChildren(input);
      getExt = () => input.value.trim();
    }
  };
  choice.addEventListener('change', renderField);
  renderField();
  return h('div', { class: 'panel' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Connect an OTA'), h('span', { class: 'badge' }, 'Not connected')),
    h('form', { class: 'row', onsubmit: async (e) => {
      e.preventDefault();
      const o = options[Number(choice.value)];
      if (!getExt()) return show('Choose a property first.');
      show('Connecting…');
      const c = await api('/api/integrations', { method: 'POST', body: { propertyId: property.id, provider: o.prov, environment: o.env, externalPropertyId: getExt() } });
      if (!c.ok) return show(`${c.data.category}: ${c.data.message}`);
      const k = await api(`/api/integrations/${c.data.id}/connect`, { method: 'POST' });
      if (!k.ok) show(`Created, but connecting failed – ${k.data.category}: ${k.data.message}`);
      render();
    } }, choice, slot, h('button', { class: 'primary', type: 'submit' }, 'Connect')),
    out);
}

function integrationCard(health) {
  const vm = toIntegrationCardViewModel(health);
  const out = h('div', { class: 'result', hidden: true });
  const show = (text) => { out.textContent = text; out.hidden = false; };
  const tone = vm.connection === 'Connected' ? 'success' : vm.connection === 'Error' ? 'danger' : '';
  const act = async (label, path, body) => {
    const r = await api(path, { method: 'POST', body });
    return r;
  };
  const buttons = [
    h('button', { onclick: async () => {
      show('Testing connection…');
      const r = await act('test', '/api/integrations/test-connection', { integrationId: health.integrationId });
      const d = r.data;
      show(d.status === 'ERROR' || !r.ok
        ? `Connection test failed\n${d.error?.category ?? d.category}: ${d.error?.message ?? d.message}${d.error?.providerRequestId ? `\nBooking.com request id: ${d.error.providerRequestId}` : ''}`
        : `Provider: ${d.provider === 'CHANNEX' ? 'Channex' : d.provider}\nEnvironment: ${d.environment}\nStatus: ${d.status}\nAuthentication: ${d.authentication}\nProperty: ${d.propertyName ?? ''} (${d.propertyId})\nCapabilities: ${(d.capabilities ?? []).join(', ') || 'none'}${d.simulated ? '\n(simulated provider – not Booking.com)' : ''}`);
      setTimeout(render, 1200);
    } }, 'Test connection'),
    h('button', { disabled: health.status !== 'CONNECTED', onclick: async () => {
      show('Syncing…');
      const r = await act('sync', `/api/integrations/${health.integrationId}/sync`);
      const part = (n, p) => (!p ? '' : p.skipped ? `${n}: skipped (${p.reason})` : p.ok ? `${n}: ${Object.entries(p.counts).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'no changes'}` : `${n}: FAILED – ${p.error.category}: ${p.error.message}`);
      show(r.ok ? [part('Reservations', r.data.reservations), part('Messages', r.data.messages)].join('\n') : `${r.data.category}: ${r.data.message}`);
      setTimeout(render, 1500);
    } }, 'Sync now'),
  ];
  if (isAdmin()) {
    buttons.push(health.status === 'CONNECTED' || health.status === 'ERROR'
      ? h('button', { class: 'danger', onclick: async () => { await act('d', `/api/integrations/${health.integrationId}/disconnect`); render(); } }, 'Disconnect')
      : h('button', { onclick: async () => { const r = await act('c', `/api/integrations/${health.integrationId}/connect`); if (!r.ok) show(`${r.data.category}: ${r.data.message}`); else render(); } }, health.status === 'DISCONNECTED' ? 'Reconnect' : 'Connect'));
  }
  const card = h('div', { class: 'panel' },
    h('div', { class: 'card-head' },
      h('h2', {}, vm.title),
      h('span', { class: `badge ${vm.environmentTone}` }, `Environment: ${vm.environment}`),
      h('span', { class: `badge ${tone}` }, `Connection: ${vm.connection}`)),
    vm.simulated ? h('p', { class: 'banner' }, 'Simulated provider — no data is exchanged with Booking.com.') : null,
    h('dl', { class: 'details' },
      h('dt', {}, 'Property'), h('dd', {}, vm.property),
      vm.connectedOtas ? [h('dt', {}, 'Connected OTAs'), h('dd', {}, vm.connectedOtas.join(', ') || 'None active – map a channel in Channex')] : null,
      h('dt', {}, 'Enabled capabilities'), h('dd', {}, vm.capabilities.join(', ') || 'None'),
      h('dt', {}, 'Connection health'), h('dd', {}, vm.health),
      h('dt', {}, 'Last successful sync'), h('dd', {}, vm.lastSuccessfulSync === 'Never' ? 'Never' : fmt(vm.lastSuccessfulSync)),
      h('dt', {}, 'Last error'), h('dd', {}, vm.lastError ?? 'None'),
      h('dt', {}, 'Token status'), h('dd', {}, vm.tokenStatus + (vm.tokenExpiresAt ? ` (expires ${fmt(vm.tokenExpiresAt)})` : ''))),
    h('div', { class: 'row' }, buttons),
    out);
  if (vm.simulated && isAdmin() && me.mockEnabled && health.status === 'CONNECTED') {
    const sim = (type, label, extra = {}) => h('button', { onclick: async () => {
      const r = await api(`/api/dev/mock/${health.integrationId}/simulate`, { method: 'POST', body: { type, ...extra } });
      show(r.ok ? `Simulated: ${r.data.simulated}. Click "Sync now" to ingest.` : `${r.data.category}: ${r.data.message}`);
    } }, label);
    card.append(h('div', { class: 'row mt' }, h('span', { class: 'muted small' }, 'Simulator:'),
      sim('reservation', 'New reservation + message'), sim('modification', 'Modify'), sim('cancellation', 'Cancel'), sim('failure', 'Fail next sync (500)', { kind: 'HTTP_500' })));
  }
  return card;
}

// ------------------------------------------------------------------- inbox
async function renderInbox(main) {
  main.append(h('h1', {}, 'Inbox'));
  const convs = (await api('/api/conversations')).data;
  if (!convs.length) { main.append(h('p', { class: 'muted' }, 'No conversations yet. Connect an integration and sync.')); return; }
  const thread = h('div', { class: 'panel thread' }, h('p', { class: 'muted' }, 'Select a conversation.'));
  const list = h('div', { class: 'panel conv-list' });
  const open = async (c, el) => {
    list.querySelectorAll('.conv').forEach((x) => x.classList.remove('active'));
    el.classList.add('active');
    const msgs = (await api(`/api/conversations/${c.id}/messages`)).data;
    const box = h('div', { class: 'messages' }, msgs.map((m) => h('div', { class: `msg ${m.direction}` },
      m.content,
      h('div', { class: 'meta' }, `${m.senderType === 'GUEST' ? (m.senderName ?? 'Guest') : 'Property'} · ${fmt(m.sentAt)}${m.direction === 'OUTBOUND' ? ` · ${m.deliveryStatus}` : ''}${m.failure ? ` – ${m.failure.message}` : ''}`))));
    const text = h('textarea', { placeholder: 'Write a reply…', maxlength: '10000' });
    const status = h('div', { class: 'muted small' });
    thread.replaceChildren(
      h('div', { class: 'card-head' }, h('h2', {}, c.guestName ?? 'Guest'), h('span', { class: 'badge' }, c.channel),
        c.reservation ? h('span', { class: 'muted small' }, `Booking ${c.reservation.externalBookingId} · ${c.reservation.checkIn} → ${c.reservation.checkOut} · ${c.reservation.status}`) : null),
      box,
      h('form', { class: 'reply', onsubmit: async (e) => {
        e.preventDefault();
        if (!text.value.trim()) return;
        status.textContent = 'Sending…';
        const r = await api(`/api/conversations/${c.id}/reply`, { method: 'POST', body: { content: text.value, idempotencyKey: crypto.randomUUID() } });
        status.textContent = r.ok ? `Sent (${r.data.deliveryStatus})` : `Not sent – ${r.data.category}: ${r.data.message}`;
        if (r.ok) text.value = '';
        open(c, el);
      } }, text, h('button', { class: 'primary', type: 'submit' }, 'Send')),
      status);
    box.scrollTop = box.scrollHeight;
  };
  for (const c of convs) {
    const el = h('div', { class: 'conv' },
      h('div', { class: 'row' }, h('strong', {}, c.guestName ?? 'Guest'), h('span', { class: 'spacer' }), h('span', { class: 'muted small' }, fmt(c.lastMessageAt))),
      h('div', { class: 'muted small' }, c.lastMessage?.content ?? ''));
    el.addEventListener('click', () => open(c, el));
    list.append(el);
  }
  main.append(h('div', { class: 'inbox' }, list, thread));
}

// ------------------------------------------------------------ reservations
async function renderReservations(main) {
  main.append(h('h1', {}, 'Reservations'), h('p', { class: 'muted small' }, 'Mirror of OTA reservations (read-only). GrowthOps does not manage inventory, rates or availability.'));
  const rows = (await api('/api/reservations')).data;
  if (!rows.length) { main.append(h('p', { class: 'muted' }, 'No reservations yet.')); return; }
  const tone = { CONFIRMED: 'success', MODIFIED: 'warning', CANCELLED: 'danger' };
  main.append(h('div', { class: 'panel table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, ['Booking', 'Channel', 'Guest', 'Check-in', 'Check-out', 'Rooms', 'Total', 'Status', 'Rev.'].map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.map((r) => h('tr', {},
      h('td', {}, r.otaReservationCode ?? r.externalBookingId), h('td', {}, r.channel ?? '—'), h('td', {}, r.guestName ?? '—'), h('td', {}, r.checkIn ?? '—'), h('td', {}, r.checkOut ?? '—'),
      h('td', {}, roomsLabel(r.rooms)),
      h('td', {}, r.total ? `${r.total.amount} ${r.total.currency}` : '—'),
      h('td', {}, h('span', { class: `badge ${tone[r.status] ?? ''}` }, r.status)),
      h('td', {}, String(r.revision))))))));
}

/** "Deluxe Double ×2, Suite" – never shows internal room-type ids. */
function roomsLabel(rooms = []) {
  if (!rooms.length) return '—';
  const counts = new Map();
  for (const x of rooms) { const k = x.roomName ?? 'Room'; counts.set(k, (counts.get(k) ?? 0) + 1); }
  return [...counts].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ');
}

window.addEventListener('hashchange', () => render());
render();
