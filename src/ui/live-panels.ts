// Replaces the static lists of the built dashboard with live approvals, calls and handoffs.
// The Next.js source is not in this repo, so this script adds them to the built page.
const API = '/app-api/v1';
const POLL_MS = 30_000;
const CONFIRM_MS = 5_000;

interface Approval {
  id: string;
  title: string;
  agent: string;
  risk: string;
  requested_at: string;
  details: Array<{ label: string; value: string }> | null;
}

interface StaffCall {
  id: string;
  source: 'cod_flow' | 'expired_approval' | 'failed_action';
  state: string;
  details: Approval['details'];
  order_id: string | null;
  title: string | null;
  name: string | null;
  phone: string | null;
  amount: string | null;
  currency: string | null;
  created_at: string;
}

interface Handoff {
  id: number;
  status: 'pending' | 'assigned';
  customerPhone: string;
  reason: string;
  claimedByMe: boolean;
  updatedAt: string;
}

interface LiveData {
  approvals: Approval[];
  staffCallList: StaffCall[];
  handoffs: Handoff[];
}

const COPY = {
  en: {
    approvals: 'Approval Queue',
    approvalsHint: 'Actions waiting for your review.',
    calls: 'Staff Call List',
    callsHint: 'Customers to call, and approved actions that need your check.',
    handoffs: 'Customer Conversations',
    handoffsHint: 'Customers who asked to speak with staff.',
    empty: 'Nothing waiting',
    waiting: 'Waiting for you',
    loading: 'Loading…',
    approve: 'Approve',
    reject: 'Reject',
    noDetails: 'The details of this request cannot be read, so it can only be rejected.',
    agent: 'Agent',
    risk: 'Risk',
    order: 'Order',
    notConfirmed: 'Cash on delivery, not confirmed',
    expired: 'Approval expired',
    notDone: 'Approved, but Fareeq did not do it. Please do it yourself if it is still needed.',
    unclear: 'Approved, but we are not sure it worked. Check first, so that it is not done twice.',
    noPhone: 'No phone number saved',
    confirmed: 'Confirmed',
    wantsCancel: 'Wants to cancel',
    dismiss: 'Dismiss',
    claim: 'Claim',
    open: 'Open',
    mine: 'Claimed by you',
    taken: 'With another staff member',
    pressAgain: 'Press again to confirm',
    retry: 'Try again',
    loadFailed: 'Live data could not be loaded.',
    approvedDone: 'Approved. Fareeq is doing it now. If it does not work, it will appear in the staff call list.',
    rejectedDone: 'Rejected.',
    confirmedDone: 'Order marked as confirmed in Salla.',
    cancelDone: 'Order tagged in Salla. It is not cancelled: please cancel it in Salla yourself.',
    dismissedDone: 'Removed from the list.',
    claimedDone: 'Claimed. Open the conversation to reply.',
  },
  ar: {
    approvals: 'قائمة الموافقات',
    approvalsHint: 'إجراءات بانتظار مراجعتك.',
    calls: 'قائمة اتصالات الفريق',
    callsHint: 'عملاء يحتاجون إلى اتصال، وإجراءات معتمدة تحتاج إلى مراجعتك.',
    handoffs: 'محادثات العملاء',
    handoffsHint: 'عملاء طلبوا التحدث مع موظف.',
    empty: 'لا يوجد شيء بالانتظار',
    waiting: 'بانتظارك',
    loading: 'جارٍ التحميل…',
    approve: 'موافقة',
    reject: 'رفض',
    noDetails: 'تعذرت قراءة تفاصيل هذا الطلب، لذا يمكن رفضه فقط.',
    agent: 'الوكيل',
    risk: 'المخاطرة',
    order: 'الطلب',
    notConfirmed: 'دفع عند الاستلام، غير مؤكد',
    expired: 'انتهت مهلة الموافقة',
    notDone: 'تمت الموافقة، لكن فريق لم ينفذ الإجراء. يرجى تنفيذه بنفسك إذا كان لا يزال مطلوباً.',
    unclear: 'تمت الموافقة، لكننا غير متأكدين من التنفيذ. تحقق أولاً حتى لا يتكرر الإجراء.',
    noPhone: 'لا يوجد رقم هاتف محفوظ',
    confirmed: 'تم التأكيد',
    wantsCancel: 'يريد الإلغاء',
    dismiss: 'إزالة',
    claim: 'استلام',
    open: 'فتح',
    mine: 'مستلمة من قبلك',
    taken: 'مع موظف آخر',
    pressAgain: 'اضغط مرة أخرى للتأكيد',
    retry: 'حاول مرة أخرى',
    loadFailed: 'تعذر تحميل البيانات.',
    approvedDone: 'تمت الموافقة. يقوم فريق بالتنفيذ الآن. إذا تعذر ذلك فسيظهر الإجراء في قائمة اتصالات الفريق.',
    rejectedDone: 'تم الرفض.',
    confirmedDone: 'تم تأكيد الطلب في سلة.',
    cancelDone: 'تم وضع وسم على الطلب في سلة ولم يتم إلغاؤه. يرجى إلغاؤه في سلة بنفسك.',
    dismissedDone: 'تمت الإزالة من القائمة.',
    claimedDone: 'تم الاستلام. افتح المحادثة للرد.',
  },
} as const;

type Copy = Record<keyof (typeof COPY)['en'], string>;

const STYLE = `
[data-fareeq-live] > :not(#fareeq-live) { display: none; }
#fareeq-live { display: grid; gap: 1.5rem; padding-bottom: 4rem; }
#fareeq-live section { background: #fff; border: 1px solid #e2e8f0; border-radius: .75rem; scroll-margin-top: 1rem; }
#fareeq-live header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: 1rem; border-bottom: 1px solid #e2e8f0; }
#fareeq-live h2 { font-weight: 600; }
#fareeq-live .hint { font-size: .8rem; color: #526077; }
#fareeq-live .count { font-size: .8rem; font-weight: 600; background: #f1f5f9; border-radius: 1rem; padding: .15rem .6rem; }
#fareeq-live ul { display: grid; gap: .75rem; padding: 1rem; }
#fareeq-live li { border: 1px solid #e2e8f0; border-radius: .5rem; padding: .75rem; font-size: .875rem; overflow-wrap: anywhere; }
#fareeq-live .title { font-weight: 600; }
#fareeq-live .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .6rem; }
#fareeq-live button, #fareeq-live a.button { border: 1px solid #94a3b8; border-radius: .4rem; padding: .35rem .75rem; background: #fff; color: #14254a; font-weight: 500; }
#fareeq-live button.primary { background: #14254a; border-color: #14254a; color: #fff; }
#fareeq-live button.armed { background: #92400e; border-color: #92400e; color: #fff; }
#fareeq-live button:disabled { opacity: .55; cursor: not-allowed; }
#fareeq-live .phone { color: #1d4ed8; text-decoration: underline; }
#fareeq-live .empty { padding: 1.5rem 1rem; text-align: center; color: #526077; font-size: .875rem; }
#fareeq-live .notice { padding: .75rem 1rem; border-radius: .5rem; font-size: .875rem; }
#fareeq-live .notice.ok { background: #ecfdf5; color: #065f46; }
#fareeq-live .notice.bad { background: #fef2f2; color: #991b1b; }
`;

let data: LiveData | null = null;
let shown = '';
let loadError: string | null = null;
let notice: { text: string; ok: boolean } | null = null;
let busy = false;
let signedOut = false;
/** Rises with every action, so that an older answer never overwrites newer data. */
let version = 0;

function language(): 'en' | 'ar' {
  const pressed = document.querySelector('[aria-label="Language"] button[aria-pressed="true"]');
  return pressed?.textContent?.trim().toLowerCase() === 'ar' ? 'ar' : 'en';
}

async function call(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`${API}${path}`, init);
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return body;
  if (response.status === 401) signedOut = true;
  const message = body !== null && typeof body === 'object' && 'error' in body ? body.error : null;
  throw new Error(typeof message === 'string' ? message : `Request failed (${response.status}).`);
}

function isLiveData(value: unknown): value is LiveData {
  if (value === null || typeof value !== 'object') return false;
  const lists = value as Record<string, unknown>;
  return ['approvals', 'staffCallList', 'handoffs'].every((key) => Array.isArray(lists[key]));
}

async function load(): Promise<void> {
  const startedAt = version;
  try {
    const result = await call('/dashboard');
    if (!isLiveData(result)) throw new Error('The server returned an invalid answer.');
    if (startedAt !== version) return;
    data = { approvals: result.approvals, staffCallList: result.staffCallList, handoffs: result.handoffs };
    loadError = null;
  } catch (error: unknown) {
    if (startedAt !== version) return;
    loadError = error instanceof Error ? error.message : 'Unknown error';
  }
  render();
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

async function act(path: string, body: object, done: string): Promise<void> {
  if (busy) return;
  busy = true;
  version += 1;
  notice = null;
  render();
  try {
    await call(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    notice = { text: done, ok: true };
  } catch (error: unknown) {
    notice = { text: error instanceof Error ? error.message : 'The action failed.', ok: false };
  } finally {
    busy = false;
    version += 1;
  }
  render();
  await load();
}

/** `confirm` asks for a second press. Browsers block window.confirm() inside Salla's iframe. */
function actionButton(t: Copy, label: string, run: () => void, options: { primary?: boolean; confirm?: boolean } = {}): HTMLButtonElement {
  const button = element('button', options.primary ? 'primary' : '', label);
  button.type = 'button';
  button.disabled = busy;
  let armed = false;
  button.addEventListener('click', () => {
    if (!options.confirm || armed) {
      run();
      return;
    }
    armed = true;
    button.classList.add('armed');
    button.textContent = `${label}: ${t.pressAgain}`;
    window.setTimeout(() => {
      armed = false;
      button.classList.remove('armed');
      button.textContent = label;
    }, CONFIRM_MS);
  });
  return button;
}

function when(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleString(language() === 'ar' ? 'ar' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
}

function phoneLink(phone: string): HTMLAnchorElement {
  const link = element('a', 'phone', `+${phone}`);
  link.href = `tel:+${phone}`;
  link.dir = 'ltr';
  return link;
}

function actionsRow(...nodes: HTMLElement[]): HTMLDivElement {
  const row = element('div', 'actions');
  row.append(...nodes);
  return row;
}

function approvalItem(t: Copy, item: Approval): HTMLLIElement {
  const li = element('li');
  li.append(element('p', 'title', item.title));
  li.append(element('p', 'hint', `${t.agent}: ${item.agent} · ${t.risk}: ${item.risk} · ${when(item.requested_at)}`));
  if (item.details) {
    for (const { label, value } of item.details) li.append(element('p', '', `${label}: ${value}`));
  } else {
    li.append(element('p', '', t.noDetails));
  }
  const decide = (decision: 'approved' | 'rejected', done: string) => () =>
    void act(`/approvals/${encodeURIComponent(item.id)}/decide`, { decision }, done);
  const approve = actionButton(t, t.approve, decide('approved', t.approvedDone), { primary: true, confirm: true });
  // Nobody should approve something they cannot see.
  if (!item.details) approve.disabled = true;
  li.append(actionsRow(approve, actionButton(t, t.reject, decide('rejected', t.rejectedDone), { confirm: true })));
  return li;
}

function callItem(t: Copy, item: StaffCall): HTMLLIElement {
  const li = element('li');
  const id = encodeURIComponent(item.id);
  if (item.source !== 'cod_flow') {
    const failed = item.source === 'failed_action';
    li.append(
      element('p', 'title', item.title ?? ''),
      element('p', 'hint', `${failed ? '' : `${t.expired} · `}${when(item.created_at)}`),
      ...(failed ? [element('p', '', item.state === 'not_done' ? t.notDone : t.unclear)] : []),
      ...(item.details ?? []).map(({ label, value }) => element('p', 'hint', `${label}: ${value}`)),
      actionsRow(actionButton(t, t.dismiss, () => void act(`/staff-call-list/approval/${id}/dismiss`, {}, t.dismissedDone))),
    );
    return li;
  }
  const amount = item.amount ? ` · ${item.amount} ${item.currency ?? ''}`.trimEnd() : '';
  li.append(element('p', 'title', `${t.order} ${item.title ?? item.order_id ?? ''}${amount}`));
  li.append(element('p', 'hint', `${t.notConfirmed} · ${when(item.created_at)}`));
  const contact = element('p');
  if (item.name) contact.append(`${item.name} · `);
  contact.append(item.phone ? phoneLink(item.phone) : t.noPhone);
  li.append(contact);
  const resolve = (outcome: 'confirmed' | 'cancel_requested', done: string) => () =>
    void act(`/staff-call-list/cod/${id}/resolve`, { outcome }, done);
  li.append(
    actionsRow(
      actionButton(t, t.confirmed, resolve('confirmed', t.confirmedDone), { primary: true, confirm: true }),
      actionButton(t, t.wantsCancel, resolve('cancel_requested', t.cancelDone), { confirm: true }),
    ),
  );
  return li;
}

function handoffItem(t: Copy, item: Handoff): HTMLLIElement {
  const li = element('li');
  const title = element('p', 'title');
  title.append(phoneLink(item.customerPhone));
  li.append(title, element('p', '', item.reason));
  const state = item.status === 'pending' ? '' : `${item.claimedByMe ? t.mine : t.taken} · `;
  li.append(element('p', 'hint', `${state}${when(item.updatedAt)}`));
  const open = element('a', 'button', t.open);
  open.href = `/inbox?handoff=${item.id}`;
  li.append(
    item.status === 'pending'
      ? actionsRow(actionButton(t, t.claim, () => void act(`/handoffs/${item.id}/claim`, {}, t.claimedDone), { primary: true }), open)
      : actionsRow(open),
  );
  return li;
}

function panel(t: Copy, id: string, title: string, hint: string, items: HTMLLIElement[] | null): HTMLElement {
  const section = element('section');
  section.id = `live-${id}`;
  const headingId = `live-${id}-title`;
  section.setAttribute('aria-labelledby', headingId);
  const header = element('header');
  const words = element('div');
  const heading = element('h2', '', title);
  heading.id = headingId;
  words.append(heading, element('p', 'hint', hint));
  header.append(words);
  if (items) header.append(element('span', 'count', String(items.length)));
  section.append(header);
  if (!items || items.length === 0) {
    section.append(element('p', 'empty', items ? t.empty : loadError ? '—' : t.loading));
  } else {
    const list = element('ul');
    list.append(...items);
    section.append(list);
  }
  return section;
}

function updateTotals(t: Copy): void {
  if (!data) return;
  const values = document.querySelectorAll<HTMLElement>('main ul li > p.tabular-nums');
  [data.approvals.length, data.staffCallList.length].forEach((count, index) => {
    const value = values[index + 1]; // The first card counts agents.
    if (!value) return;
    value.textContent = String(count);
    if (value.nextElementSibling) value.nextElementSibling.textContent = count > 0 ? t.waiting : t.empty;
  });
}

function render(): void {
  const root = document.getElementById('fareeq-live');
  if (!root) return;
  const lang = language();
  // Redraw only on a real change: a redraw takes the keyboard focus off a button.
  const next = JSON.stringify([lang, data, loadError, notice, busy]);
  if (next === shown) return;
  shown = next;

  const t: Copy = COPY[lang];
  const parts: HTMLElement[] = [];
  if (notice) {
    const box = element('p', `notice ${notice.ok ? 'ok' : 'bad'}`, notice.text);
    box.setAttribute('role', notice.ok ? 'status' : 'alert');
    parts.push(box);
  }
  if (loadError) {
    const box = element('div', 'notice bad', `${t.loadFailed} ${loadError} `);
    box.setAttribute('role', 'alert');
    box.append(actionButton(t, t.retry, () => void load()));
    parts.push(box);
  }
  parts.push(
    panel(t, 'approvals', t.approvals, t.approvalsHint, data?.approvals.map((item) => approvalItem(t, item)) ?? null),
    panel(t, 'staff', t.calls, t.callsHint, data?.staffCallList.map((item) => callItem(t, item)) ?? null),
    panel(t, 'handoffs', t.handoffs, t.handoffsHint, data?.handoffs.map((item) => handoffItem(t, item)) ?? null),
  );
  root.replaceChildren(...parts);
  updateTotals(t);
}

/** The dashboard draws itself after its own data arrives, so wait for the column to appear. */
function mount(): void {
  if (document.getElementById('fareeq-live')) return;
  const column = document.querySelector<HTMLElement>('main .lg\\:col-span-2');
  if (!column) return;
  if (!document.getElementById('fareeq-live-style')) {
    const style = element('style', '', STYLE);
    style.id = 'fareeq-live-style';
    document.head.append(style);
  }
  column.dataset.fareeqLive = '';
  const root = element('div');
  root.id = 'fareeq-live';
  column.append(root);
  shown = '';
  render();
  void load();
}

new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
mount();

document.addEventListener('click', (event) => {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest('[aria-label="Language"]')) window.setTimeout(render, 0);
  // The menu points at #approvals and #staff, which the built page never defined.
  const link = event.target.closest<HTMLAnchorElement>('a[href="#approvals"], a[href="#staff"]');
  const target = link && document.getElementById(`live-${link.hash.slice(1)}`);
  if (target) {
    event.preventDefault();
    target.scrollIntoView({ behavior: 'smooth' });
  }
});

function refreshIfIdle(): void {
  if (!document.hidden && !busy && !signedOut && document.getElementById('fareeq-live')) void load();
}
window.setInterval(refreshIfIdle, POLL_MS);
document.addEventListener('visibilitychange', refreshIfIdle);
