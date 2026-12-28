const API = '/app-api/v1';
const AGENT_ID = 'r5-human-handoff';

interface Handoff {
  id: number;
  status: 'pending' | 'assigned' | 'resolved';
  customerPhone: string;
  reason: string;
  claimedByMe: boolean;
  claimedAt: string | null;
  notificationStatus: string;
  createdAt: string;
  updatedAt: string;
}

interface HandoffMessage {
  id: number;
  direction: 'inbound' | 'outbound';
  sender: string;
  type: string;
  text: string;
  status: string;
  createdAt: string;
}

const list = document.querySelector<HTMLDivElement>('#handoff-list')!;
const listError = document.querySelector<HTMLDivElement>('#list-error')!;
const detailError = document.querySelector<HTMLDivElement>('#detail-error')!;
const heading = document.querySelector<HTMLHeadingElement>('#conversation-title')!;
const meta = document.querySelector<HTMLDivElement>('#conversation-meta')!;
const messages = document.querySelector<HTMLDivElement>('#messages')!;
const actions = document.querySelector<HTMLDivElement>('#conversation-actions')!;
const replyForm = document.querySelector<HTMLFormElement>('#reply-form')!;
const replyText = document.querySelector<HTMLTextAreaElement>('#reply-text')!;
const statusMessage = document.querySelector<HTMLParagraphElement>('#status')!;
const toggle = document.querySelector<HTMLButtonElement>('#agent-toggle')!;
const agentState = document.querySelector<HTMLDivElement>('#agent-state')!;
const staffPhoneInput = document.querySelector<HTMLInputElement>('#staff-phone')!;
const staffList = document.querySelector<HTMLDivElement>('#staff-list')!;
const staffError = document.querySelector<HTMLDivElement>('#staff-error')!;
const staffCreateForm = document.querySelector<HTMLFormElement>('#staff-create-form')!;
const staffRefreshButton = document.querySelector<HTMLButtonElement>('#staff-refresh')!;
const staffNewName = document.querySelector<HTMLInputElement>('#staff-new-name')!;
const staffNewNumber = document.querySelector<HTMLInputElement>('#staff-new-number')!;
const staffNewRole = document.querySelector<HTMLInputElement>('#staff-new-role')!;

interface StaffMember {
  id: string;
  name: string;
  waNumber: string;
  role: string;
  isActive: boolean;
}

function readStaff(value: unknown): StaffMember {
  if (!isRecord(value) || typeof value.id !== 'string') {
    throw new Error('The server returned an invalid staff member.');
  }
  return {
    id: value.id,
    name: readString(value.name, 'name'),
    waNumber: readString(value.waNumber, 'waNumber'),
    role: readString(value.role, 'role'),
    isActive: value.isActive !== false,
  };
}
let currentHandoffs: Handoff[] = [];
// The dashboard links to one conversation with ?handoff=<id>.
let selectedHandoffId: number | null =
  Number(new URLSearchParams(window.location.search).get('handoff')) || null;
let agentEnabled = false;
let pendingReplyId: string | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid response field: ${field}`);
  return value;
}

function readHandoff(value: unknown): Handoff {
  if (!isRecord(value) || typeof value.id !== 'number') {
    throw new Error('The server returned an invalid handoff.');
  }
  const status = readString(value.status, 'status');
  if (status !== 'pending' && status !== 'assigned' && status !== 'resolved') {
    throw new Error('The server returned an unknown handoff status.');
  }
  return {
    id: value.id,
    status,
    customerPhone: readString(value.customerPhone, 'customerPhone'),
    reason: readString(value.reason, 'reason'),
    claimedByMe: value.claimedByMe === true,
    claimedAt: typeof value.claimedAt === 'string' ? value.claimedAt : null,
    notificationStatus: readString(value.notificationStatus, 'notificationStatus'),
    createdAt: readString(value.createdAt, 'createdAt'),
    updatedAt: readString(value.updatedAt, 'updatedAt'),
  };
}

function readMessage(value: unknown): HandoffMessage {
  if (!isRecord(value) || typeof value.id !== 'number') {
    throw new Error('The server returned an invalid conversation message.');
  }
  const direction = readString(value.direction, 'direction');
  if (direction !== 'inbound' && direction !== 'outbound') {
    throw new Error('The server returned an unknown message direction.');
  }
  return {
    id: value.id,
    direction,
    sender: readString(value.sender, 'sender'),
    type: readString(value.type, 'type'),
    text: readString(value.text, 'text'),
    status: readString(value.status, 'status'),
    createdAt: readString(value.createdAt, 'createdAt'),
  };
}

/** The server answered with an error, as opposed to a timeout or dropped connection. */
class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function errorText(value: unknown, fallback: string): string {
  return isRecord(value) && typeof value.error === 'string' ? value.error : fallback;
}

async function request(path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15000),
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    throw new HttpStatusError(
      response.status,
      errorText(result, `Request failed (${response.status}).`),
    );
  }
  return result;
}

function announce(message: string): void {
  statusMessage.textContent = message;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function renderList(): void {
  list.replaceChildren();
  if (currentHandoffs.length === 0) {
    list.textContent = 'No handoffs have been received.';
    return;
  }
  for (const handoff of currentHandoffs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'handoff-item';
    button.setAttribute('aria-current', String(handoff.id === selectedHandoffId));
    const title = document.createElement('strong');
    title.textContent = `#${handoff.id} · ${handoff.customerPhone}`;
    const state = document.createElement('span');
    state.className = 'status';
    state.textContent = handoff.status;
    const reason = document.createElement('span');
    reason.className = 'muted';
    reason.textContent = handoff.reason;
    const updated = document.createElement('span');
    updated.className = 'muted';
    updated.textContent = formatDate(handoff.updatedAt);
    button.append(title, state, reason, updated);
    button.addEventListener('click', () => {
      void loadDetail(handoff.id);
    });
    list.append(button);
  }
}

async function loadHandoffs(): Promise<void> {
  listError.textContent = '';
  list.textContent = 'Loading handoffs…';
  try {
    const response = await request('/handoffs');
    if (!isRecord(response) || !Array.isArray(response.handoffs)) {
      throw new Error('The server returned an invalid handoff list.');
    }
    currentHandoffs = response.handoffs.map(readHandoff);
    renderList();
    if (selectedHandoffId !== null && currentHandoffs.some((item) => item.id === selectedHandoffId)) {
      await loadDetail(selectedHandoffId, false);
    } else if (currentHandoffs[0]) {
      await loadDetail(currentHandoffs[0].id, false);
    } else {
      selectedHandoffId = null;
      heading.textContent = 'Select a conversation';
      meta.textContent = '';
      messages.textContent = 'No handoffs have been received.';
      actions.replaceChildren();
      replyForm.hidden = true;
    }
  } catch (error: unknown) {
    list.textContent = 'Handoffs could not be loaded.';
    listError.textContent = error instanceof Error ? error.message : 'Handoffs could not be loaded.';
  }
}

async function loadDetail(id: number, announceFailure = true): Promise<void> {
  detailError.textContent = '';
  messages.textContent = 'Loading conversation…';
  try {
    const response = await request(`/handoffs/${id}`);
    if (!isRecord(response) || !Array.isArray(response.messages)) {
      throw new Error('The server returned an invalid conversation.');
    }
    const handoff = readHandoff(response.handoff);
    const thread = response.messages.map(readMessage);
    if (selectedHandoffId !== id) {
      // Never carry a draft written for one customer into another customer's conversation.
      replyText.value = '';
      pendingReplyId = null;
    }
    selectedHandoffId = id;
    heading.textContent = `Conversation #${handoff.id}`;
    meta.textContent = `${handoff.customerPhone} · ${handoff.status} · ${handoff.notificationStatus}`;
    renderMessages(thread);
    renderActions(handoff);
    renderList();
  } catch (error: unknown) {
    messages.textContent = 'Conversation could not be loaded.';
    detailError.textContent = error instanceof Error ? error.message : 'Conversation could not be loaded.';
    if (announceFailure) announce(detailError.textContent);
  }
}

function renderMessages(thread: HandoffMessage[]): void {
  messages.replaceChildren();
  if (thread.length === 0) {
    messages.textContent = 'No messages have been recorded.';
    return;
  }
  for (const message of thread) {
    const item = document.createElement('article');
    item.className = `message ${message.direction}`;
    const author = document.createElement('strong');
    author.textContent = `${message.sender} · ${formatDate(message.createdAt)}`;
    const text = document.createElement('div');
    text.textContent = message.text;
    const delivery = document.createElement('small');
    delivery.textContent = message.status === 'failed' ? 'Send failed' : '';
    item.append(author, text, delivery);
    messages.append(item);
  }
}

function renderActions(handoff: Handoff): void {
  actions.replaceChildren();
  replyForm.hidden = true;
  if (handoff.status === 'pending') {
    addActionButton('Claim conversation', async () => {
      await request(`/handoffs/${handoff.id}/claim`, { method: 'POST', body: '{}' });
      announce(`Conversation #${handoff.id} claimed.`);
      await refresh();
    });
  } else if (handoff.status === 'assigned' && handoff.claimedByMe) {
    replyForm.hidden = false;
    addActionButton('Resolve / return to automation', async () => {
      await request(`/handoffs/${handoff.id}/resolve`, { method: 'POST', body: '{}' });
      announce(`Conversation #${handoff.id} resolved; automation may resume.`);
      await refresh();
    });
  }
}

function addActionButton(label: string, action: () => Promise<void>): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', () => {
    button.disabled = true;
    void action().catch((error: unknown) => {
      announce(error instanceof Error ? error.message : 'The action failed.');
    }).finally(() => {
      button.disabled = false;
    });
  });
  actions.append(button);
}

async function loadAgentSettings(): Promise<void> {
  agentState.textContent = 'Loading agent state…';
  try {
    const [agentResponse, settingsResponse] = await Promise.all([
      request('/agents'),
      request(`/agents/${AGENT_ID}/settings`),
    ]);
    if (!isRecord(agentResponse) || !Array.isArray(agentResponse.agents)) {
      throw new Error('The agent state response is invalid.');
    }
    const agent = agentResponse.agents.find(
      (item: unknown) => isRecord(item) && item.id === AGENT_ID,
    );
    if (!isRecord(agent) || (agent.status !== 'active' && agent.status !== 'paused')) {
      throw new Error('Human Handoff agent state is unavailable.');
    }
    agentEnabled = agent.status === 'active';
    updateToggle();
    if (!isRecord(settingsResponse) || (settingsResponse.staffPhone !== null && typeof settingsResponse.staffPhone !== 'string')) {
      throw new Error('The staff notification settings response is invalid.');
    }
    staffPhoneInput.value = settingsResponse.staffPhone ?? '';
  } catch (error: unknown) {
    agentState.textContent = 'Agent settings could not be loaded.';
    toggle.disabled = true;
    announce(error instanceof Error ? error.message : 'Agent settings could not be loaded.');
  }
}

function updateToggle(): void {
  toggle.disabled = false;
  toggle.setAttribute('aria-pressed', String(agentEnabled));
  toggle.textContent = agentEnabled ? 'Pause handoff' : 'Enable handoff';
  agentState.textContent = agentEnabled
    ? 'Enabled: new handoff requests are routed to this inbox.'
    : 'Paused: new handoff requests receive an unavailable message.';
}

async function toggleAgent(): Promise<void> {
  toggle.disabled = true;
  try {
    const enabled = !agentEnabled;
    await request(`/agents/${AGENT_ID}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
    agentEnabled = enabled;
    updateToggle();
    announce(enabled ? 'Human Handoff enabled.' : 'Human Handoff paused.');
  } catch (error: unknown) {
    toggle.disabled = false;
    announce(error instanceof Error ? error.message : 'Could not update Human Handoff.');
  }
}

async function saveStaffPhone(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const button = document.querySelector<HTMLButtonElement>('#save-staff-phone')!;
  button.disabled = true;
  try {
    const result = await request(`/agents/${AGENT_ID}/settings`, {
      method: 'PUT',
      body: JSON.stringify({ staffPhone: staffPhoneInput.value.trim() || null }),
    });
    if (!isRecord(result) || result.success !== true) {
      throw new Error('The staff notification number could not be saved.');
    }
    staffPhoneInput.value = typeof result.staffPhone === 'string' ? result.staffPhone : '';
    announce('Staff notification number saved.');
  } catch (error: unknown) {
    announce(error instanceof Error ? error.message : 'Could not save the staff notification number.');
  } finally {
    button.disabled = false;
  }
}

async function sendReply(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (selectedHandoffId === null) return;
  const handoffId = selectedHandoffId;
  const button = document.querySelector<HTMLButtonElement>('#send-reply')!;
  button.disabled = true;
  try {
    const result = await request(`/handoffs/${handoffId}/replies`, {
      method: 'POST',
      body: JSON.stringify({
        clientMessageId: pendingReplyId ?? (pendingReplyId = window.crypto.randomUUID()),
        text: replyText.value.trim(),
      }),
    });
    if (!isRecord(result) || result.success !== true) {
      throw new Error('The customer reply could not be sent.');
    }
    pendingReplyId = null;
    if (selectedHandoffId === handoffId) replyText.value = '';
    announce('Reply sent to the customer.');
    if (selectedHandoffId === handoffId) await loadDetail(handoffId, false);
  } catch (error: unknown) {
    // A definite rejection (4xx, or 502 for a failed send) ends this attempt, so the next click
    // is a new message. After a timeout or 500 the outcome is unknown: keep the ID so that a
    // retry cannot send the same reply twice.
    if (error instanceof HttpStatusError && (error.status < 500 || error.status === 502)) {
      pendingReplyId = null;
      if (selectedHandoffId === handoffId) await loadDetail(handoffId, false);
    }
    announce(error instanceof Error ? error.message : 'The customer reply could not be sent.');
  } finally {
    button.disabled = false;
  }
}

async function refresh(): Promise<void> {
  await loadHandoffs();
}

async function loadStaff(): Promise<void> {
  staffError.textContent = '';
  staffList.textContent = 'Loading staff…';
  try {
    const response = await request(`/agents/${AGENT_ID}/staff`);
    if (!isRecord(response) || !Array.isArray(response.staff)) {
      throw new Error('The server returned an invalid staff list.');
    }
    const staff = response.staff.map(readStaff);
    renderStaff(staff);
  } catch (error: unknown) {
    staffList.textContent = 'Staff could not be loaded.';
    staffError.textContent = error instanceof Error ? error.message : 'Staff could not be loaded.';
  }
}

function renderStaff(staff: StaffMember[]): void {
  staffList.replaceChildren();
  if (staff.length === 0) {
    staffList.textContent = 'No staff configured. Add one below to receive handoff alerts.';
    return;
  }
  const table = document.createElement('table');
  table.style.width = '100%';
  table.style.borderCollapse = 'collapse';
  const header = document.createElement('tr');
  ['Name', 'WhatsApp number', 'Role', ''].forEach((text) => {
    const th = document.createElement('th');
    th.textContent = text;
    th.style.textAlign = 'left';
    th.style.borderBottom = '1px solid #dce1eb';
    th.style.padding = '6px 4px';
    header.append(th);
  });
  table.append(header);
  for (const member of staff) {
    const row = document.createElement('tr');
    [member.name, member.waNumber, member.role].forEach((text) => {
      const td = document.createElement('td');
      td.textContent = text;
      td.style.padding = '6px 4px';
      td.style.borderBottom = '1px solid #f0f2f6';
      row.append(td);
    });
    const actions = document.createElement('td');
    actions.style.padding = '6px 4px';
    actions.style.borderBottom = '1px solid #f0f2f6';
    const deactivate = document.createElement('button');
    deactivate.type = 'button';
    deactivate.textContent = 'Deactivate';
    deactivate.addEventListener('click', () => {
      deactivate.disabled = true;
      void deactivateStaff(member.id).catch((error: unknown) => {
        announce(error instanceof Error ? error.message : 'Could not deactivate the staff member.');
      }).finally(() => {
        deactivate.disabled = false;
      });
    });
    actions.append(deactivate);
    row.append(actions);
    table.append(row);
  }
  staffList.append(table);
}

async function createStaff(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  const button = document.querySelector<HTMLButtonElement>('#staff-add')!;
  button.disabled = true;
  try {
    const name = staffNewName.value.trim();
    const waNumber = staffNewNumber.value.trim();
    const role = staffNewRole.value.trim();
    if (!name || !waNumber) throw new Error('Name and WhatsApp number are required.');
    const result = await request(`/agents/${AGENT_ID}/staff`, {
      method: 'POST',
      body: JSON.stringify({ name, waNumber, ...(role ? { role } : {}) }),
    });
    if (!isRecord(result) || result.success !== true) {
      throw new Error('The staff member could not be added.');
    }
    staffNewName.value = '';
    staffNewNumber.value = '';
    staffNewRole.value = '';
    announce('Staff member added.');
    await loadStaff();
  } catch (error: unknown) {
    announce(error instanceof Error ? error.message : 'Could not add the staff member.');
  } finally {
    button.disabled = false;
  }
}

async function deactivateStaff(id: string): Promise<void> {
  await request(`/agents/${AGENT_ID}/staff/${id}`, { method: 'DELETE' });
  announce('Staff member deactivated.');
  await loadStaff();
}

toggle.addEventListener('click', () => void toggleAgent());
document.querySelector<HTMLFormElement>('#staff-phone-form')!.addEventListener('submit', (event) => {
  void saveStaffPhone(event);
});
staffCreateForm.addEventListener('submit', (event) => void createStaff(event));
staffRefreshButton.addEventListener('click', () => void loadStaff());
replyForm.addEventListener('submit', (event) => void sendReply(event));
replyText.addEventListener('input', () => {
  pendingReplyId = null; // Edited text is a different message.
});
document.querySelector<HTMLButtonElement>('#refresh')!.addEventListener('click', () => void refresh());

void Promise.all([loadAgentSettings(), loadHandoffs(), loadStaff()]);
