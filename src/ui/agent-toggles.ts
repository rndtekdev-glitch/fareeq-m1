const COD_AGENT_ID = 'r1-cod-confirmation';
const THANK_YOU_AGENT_ID = 'l1-thank-you';
const HUMAN_HANDOFF_AGENT_ID = 'r5-human-handoff';
const THANK_YOU_SETTINGS_URL = `/app-api/v1/agents/${THANK_YOU_AGENT_ID}/settings`;
const DASHBOARD_AGENT_ORDER = [
  COD_AGENT_ID,
  THANK_YOU_AGENT_ID,
  'l1-low-stock',
  'r4-voice-ai',
  HUMAN_HANDOFF_AGENT_ID,
];
const DASHBOARD_LOAD_TIMEOUT_MS = 15000;

const THANK_YOU_COPY = {
  en: {
    agentDescription:
      'Sends a thank-you after delivery; requests a review only when your store has a valid review link configured.',
    title: 'Post-delivery review link',
    description:
      'Optional. When configured, enabled post-delivery messages include a review request. Without a link, customers receive only the thank-you.',
    label: 'Store review link (HTTPS)',
    help: 'Leave blank and save to remove the review request.',
    save: 'Save review link',
    saved: 'Review link saved. Future enabled post-delivery messages will include it.',
    removed: 'Review link removed. Future messages will contain only the thank-you.',
    invalid: 'Review links must use HTTPS.',
  },
  ar: {
    agentDescription:
      'يرسل رسالة شكر بعد التوصيل، ويطلب تقييمًا فقط عند إعداد رابط تقييم صالح للمتجر.',
    title: 'رابط تقييم ما بعد التوصيل',
    description:
      'اختياري. عند إعداد رابط صالح، تتضمن رسائل ما بعد التوصيل المفعّلة طلب تقييم. دون رابط، يتلقى العميل رسالة الشكر فقط.',
    label: 'رابط تقييم المتجر (HTTPS)',
    help: 'اترك الحقل فارغًا واحفظه لإزالة طلب التقييم.',
    save: 'حفظ رابط التقييم',
    saved: 'تم حفظ رابط التقييم. ستتضمن رسائل ما بعد التوصيل المفعّلة الرابط.',
    removed: 'تمت إزالة رابط التقييم. ستقتصر الرسائل على الشكر.',
    invalid: 'يجب أن يبدأ رابط التقييم بـ HTTPS.',
  },
} as const;

let replayingButton: HTMLButtonElement | null = null;
let statusTimer: number | undefined;
let dashboardHandlersAttached = false;

function announce(message: string): void {
  let status = document.getElementById('agent-toggle-status');
  if (!status) {
    status = document.createElement('div');
    status.id = 'agent-toggle-status';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    Object.assign(status.style, {
      position: 'fixed',
      top: '1rem',
      right: '1rem',
      zIndex: '1000',
      maxWidth: '24rem',
      padding: '0.75rem 1rem',
      border: '1px solid #cbd5e1',
      borderRadius: '0.5rem',
      background: '#fff',
      color: '#0f172a',
      boxShadow: '0 4px 12px rgb(15 23 42 / 12%)',
      fontSize: '0.875rem',
    });
    document.body.append(status);
  }

  status.textContent = message;
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => status?.remove(), 6000);
}

function decorateAgentSwitches(): void {
  const section = document.querySelector<HTMLElement>('#agents');
  if (!section) return;

  const buttons = Array.from(
    section.querySelectorAll<HTMLButtonElement>('ul > li button[role="switch"]'),
  );
  if (buttons.length !== DASHBOARD_AGENT_ORDER.length) return;

  buttons.forEach((button, index) => {
    const agentId = DASHBOARD_AGENT_ORDER[index];
    if (!agentId) {
      button.disabled = true;
      return;
    }

    button.dataset.agentId = agentId;
    if (agentId === HUMAN_HANDOFF_AGENT_ID) {
      button.disabled = true;
      button.title = 'Manage Human Handoff in the handoff inbox.';
      return;
    }
    if (agentId !== COD_AGENT_ID && agentId !== THANK_YOU_AGENT_ID) {
      button.disabled = true;
      button.title = 'This agent is not available yet.';
    }
  });

  attachReviewLinkSettings(section);
  updateThankYouCopy(section, buttons);
}

async function persistAgentState(
  button: HTMLButtonElement,
  agentId: string,
  enabled: boolean,
): Promise<void> {
  button.disabled = true;
  try {
    const response = await fetch(`/app-api/v1/agents/${agentId}`, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer demo-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ enabled }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (
      !response.ok ||
      result === null ||
      typeof result !== 'object' ||
      !('success' in result) ||
      result.success !== true ||
      !('enabled' in result) ||
      result.enabled !== enabled
    ) {
      const error =
        result !== null && typeof result === 'object' && 'error' in result
          ? result.error
          : undefined;
      throw new Error(
        typeof error === 'string' ? error : `Could not update agent (${response.status}).`,
      );
    }

    button.disabled = false;
    replayingButton = button;
    button.click();
    const name = agentId === COD_AGENT_ID ? 'COD Confirmation' : 'Post-Delivery Thank You';
    announce(`${name} Agent ${enabled ? 'activated' : 'paused'}.`);
  } catch (error: unknown) {
    button.disabled = false;
    announce(error instanceof Error ? error.message : 'Could not update agent.');
  }
}

function attachReviewLinkSettings(section: HTMLElement): void {
  if (section.querySelector('#thank-you-review-link-settings')) return;

  const form = document.createElement('form');
  form.id = 'thank-you-review-link-settings';
  Object.assign(form.style, {
    display: 'grid',
    gap: '0.5rem',
    marginTop: '1rem',
    padding: '1rem',
    border: '1px solid #cbd5e1',
    borderRadius: '0.5rem',
  });

  const title = document.createElement('strong');
  title.id = 'thank-you-review-link-title';
  title.textContent = 'Post-delivery review link';
  const description = document.createElement('p');
  description.id = 'thank-you-review-link-description';
  description.textContent =
    'Optional. When configured, enabled post-delivery messages include a review request. Without a link, customers receive only the thank-you.';
  const label = document.createElement('label');
  label.id = 'thank-you-review-link-label';
  label.htmlFor = 'thank-you-review-link';
  label.textContent = 'Store review link (HTTPS)';
  const input = document.createElement('input');
  input.id = label.htmlFor;
  input.type = 'url';
  input.inputMode = 'url';
  input.placeholder = 'https://your-store.example/reviews';
  input.setAttribute('aria-describedby', 'thank-you-review-link-help');
  Object.assign(input.style, {
    width: '100%',
    boxSizing: 'border-box',
    padding: '0.5rem',
    border: '1px solid #94a3b8',
    borderRadius: '0.375rem',
  });

  const help = document.createElement('span');
  help.id = 'thank-you-review-link-help';
  help.textContent = 'Leave blank and save to remove the review request.';
  const save = document.createElement('button');
  save.id = 'thank-you-review-link-save';
  save.type = 'submit';
  save.textContent = 'Save review link';
  form.append(title, description, label, input, help, save);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveReviewLink(input, save);
  });
  section.append(form);
  void loadReviewLink(input);
}

function updateThankYouCopy(
  section: HTMLElement,
  buttons: HTMLButtonElement[],
): void {
  const languageButton = document.querySelector<HTMLButtonElement>(
    '[aria-label="Language"] button[aria-pressed="true"]',
  );
  const language = languageButton?.textContent?.trim().toLowerCase() === 'ar' ? 'ar' : 'en';
  const copy = THANK_YOU_COPY[language];
  const thankYouButton = buttons[DASHBOARD_AGENT_ORDER.indexOf(THANK_YOU_AGENT_ID)];
  const paragraphs = thankYouButton?.closest('li')?.querySelectorAll('p');
  const agentDescription = paragraphs?.item(1);
  if (agentDescription) setTextIfChanged(agentDescription, copy.agentDescription);

  const form = section.querySelector<HTMLFormElement>('#thank-you-review-link-settings');
  if (!form) return;
  form.dir = language === 'ar' ? 'rtl' : 'ltr';
  const title = form.querySelector<HTMLElement>('#thank-you-review-link-title');
  const description = form.querySelector<HTMLElement>('#thank-you-review-link-description');
  const label = form.querySelector<HTMLLabelElement>('#thank-you-review-link-label');
  const help = form.querySelector<HTMLElement>('#thank-you-review-link-help');
  const save = form.querySelector<HTMLButtonElement>('#thank-you-review-link-save');
  if (title) setTextIfChanged(title, copy.title);
  if (description) setTextIfChanged(description, copy.description);
  if (label) setTextIfChanged(label, copy.label);
  if (help) setTextIfChanged(help, copy.help);
  if (save) setTextIfChanged(save, copy.save);
}

function setTextIfChanged(element: HTMLElement, value: string): void {
  if (element.textContent !== value) element.textContent = value;
}

async function loadReviewLink(input: HTMLInputElement): Promise<void> {
  try {
    const response = await fetch(THANK_YOU_SETTINGS_URL, {
      headers: { Authorization: 'Bearer demo-token' },
    });
    const result: unknown = await response.json().catch(() => null);
    if (
      !response.ok ||
      result === null ||
      typeof result !== 'object' ||
      !('reviewLink' in result) ||
      (result.reviewLink !== null && typeof result.reviewLink !== 'string')
    ) {
      throw new Error('Could not load the store review link.');
    }
    input.value = result.reviewLink ?? '';
  } catch (error: unknown) {
    announce(error instanceof Error ? error.message : 'Could not load the store review link.');
  }
}

async function saveReviewLink(input: HTMLInputElement, button: HTMLButtonElement): Promise<void> {
  const reviewLink = input.value.trim() || null;
  const languageButton = document.querySelector<HTMLButtonElement>(
    '[aria-label="Language"] button[aria-pressed="true"]',
  );
  const copy = languageButton?.textContent?.trim().toLowerCase() === 'ar'
    ? THANK_YOU_COPY.ar
    : THANK_YOU_COPY.en;
  button.disabled = true;
  try {
    if (reviewLink) {
      let protocol: string;
      try {
        protocol = new URL(reviewLink).protocol;
      } catch {
        throw new Error(copy.invalid);
      }
      if (protocol !== 'https:') throw new Error(copy.invalid);
    }
    const response = await fetch(THANK_YOU_SETTINGS_URL, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer demo-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reviewLink }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (
      !response.ok ||
      result === null ||
      typeof result !== 'object' ||
      !('success' in result) ||
      result.success !== true ||
      !('reviewLink' in result) ||
      result.reviewLink !== reviewLink
    ) {
      const error = result !== null && typeof result === 'object' && 'error' in result
        ? result.error
        : undefined;
      throw new Error(typeof error === 'string' ? error : `Could not save the review link (${response.status}).`);
    }
    announce(reviewLink ? copy.saved : copy.removed);
  } catch (error: unknown) {
    announce(error instanceof Error ? error.message : 'Could not save the review link.');
  } finally {
    button.disabled = false;
  }
}

function attachDashboardHandlers(): void {
  if (dashboardHandlersAttached) return;
  dashboardHandlersAttached = true;

  document.addEventListener(
    'click',
    (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const language = target.closest('button')?.textContent?.trim().toLowerCase();
      if (language === 'en' || language === 'ar') {
        window.setTimeout(() => {
          try {
            const section = document.querySelector<HTMLElement>('#agents');
            if (!section) return;
            const buttons = Array.from(
              section.querySelectorAll<HTMLButtonElement>('ul > li button[role="switch"]'),
            );
            updateThankYouCopy(section, buttons);
          } catch (error: unknown) {
            console.error('Could not update dashboard language copy.', error);
          }
        }, 0);
      }
    },
    true,
  );

  document.addEventListener(
    'click',
    (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const button = target.closest<HTMLButtonElement>(
        'button[role="switch"][data-agent-id]',
      );
      if (!button) return;
      if (button === replayingButton) {
        replayingButton = null;
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const agentId = button.dataset.agentId;
      if (
        button.disabled ||
        (agentId !== COD_AGENT_ID && agentId !== THANK_YOU_AGENT_ID)
      ) return;

      const enabled = button.getAttribute('aria-checked') !== 'true';
      void persistAgentState(button, agentId, enabled);
    },
    true,
  );
}

function showDashboardLoadError(): void {
  const loading = Array.from(
    document.querySelectorAll<HTMLElement>('div'),
  ).find((element) =>
    element.childElementCount === 0 &&
    element.textContent?.trim() === 'Loading Dashboard...',
  );
  if (!loading) return;

  const error = document.createElement('section');
  error.id = 'fareeq-dashboard-load-error';
  error.setAttribute('role', 'alert');
  const languageButton = document.querySelector<HTMLButtonElement>(
    '[aria-label="Language"] button[aria-pressed="true"]',
  );
  const isArabic = languageButton?.textContent?.trim().toLowerCase() === 'ar';
  Object.assign(error.style, {
    margin: '2rem auto',
    maxWidth: '36rem',
    padding: '1.5rem',
    textAlign: 'center',
    border: '1px solid #fca5a5',
    borderRadius: '0.75rem',
    background: '#fef2f2',
    color: '#7f1d1d',
  });
  const message = document.createElement('p');
  message.textContent = isArabic
    ? 'لم يكتمل تحميل لوحة التحكم. تحقق من اتصال API ثم حاول مرة أخرى.'
    : 'The dashboard did not finish loading. Check the API connection and try again.';
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = isArabic ? 'إعادة تحميل لوحة التحكم' : 'Reload dashboard';
  retry.addEventListener('click', () => window.location.reload());
  error.append(message, retry);
  loading.replaceWith(error);
}

function scheduleDashboardLoadError(): void {
  window.setTimeout(() => {
    try {
      showDashboardLoadError();
    } catch (error: unknown) {
      console.error('Could not show the dashboard load error state.', error);
    }
  }, DASHBOARD_LOAD_TIMEOUT_MS);
}

function initializeDashboardEnhancements(): void {
  try {
    const section = document.querySelector<HTMLElement>('#agents');
    const buttons = section
      ? Array.from(section.querySelectorAll<HTMLButtonElement>('ul > li button[role="switch"]'))
      : [];
    if (buttons.length !== DASHBOARD_AGENT_ORDER.length) return;

    attachDashboardHandlers();
    decorateAgentSwitches();
  } catch (error: unknown) {
    console.error('Could not initialize dashboard agent controls.', error);
  }
}

function deferDashboardEnhancements(): void {
  try {
    if (typeof document === 'undefined') return;

    const start = () => {
      try {
        scheduleDashboardLoadError();
        const root = document.body ?? document.documentElement;
        if (!root) return;

        const observer = new MutationObserver(() => {
          try {
            initializeDashboardEnhancements();
          } catch (error: unknown) {
            console.error('Dashboard enhancement observer failed.', error);
          }
        });
        observer.observe(root, { childList: true, subtree: true });
        initializeDashboardEnhancements();
      } catch (error: unknown) {
        console.error('Could not start dashboard enhancements.', error);
      }
    };

    if (document.readyState === 'loading') {
      document.addEventListener(
        'DOMContentLoaded',
        () => window.requestAnimationFrame(start),
        { once: true },
      );
    } else {
      window.requestAnimationFrame(start);
    }
  } catch (error: unknown) {
    console.error('Could not defer dashboard enhancements.', error);
  }
}

deferDashboardEnhancements();
