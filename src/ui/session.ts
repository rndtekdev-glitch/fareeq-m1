// Signs the page in and adds the session to every dashboard API call.
// Served as a classic script that runs before the dashboard bundle (see src/app.ts).
(() => {
  const API = '/app-api/v1/';
  const STORAGE_KEY = 'fareeq-session';

  interface SallaEmbedded {
    init(): Promise<unknown>;
    ready(): void;
    auth: { refresh(): void };
  }

  const embedded = (window as { SallaEmbeddedSDK?: { embedded?: SallaEmbedded } }).SallaEmbeddedSDK?.embedded;
  const insideSalla = window.parent !== window;
  const nativeFetch = window.fetch.bind(window);

  // Browsers can block storage inside an iframe. The session then lasts for this page only.
  function readStored(): string | null {
    try {
      return window.sessionStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function store(session: string | null): void {
    try {
      if (session) window.sessionStorage.setItem(STORAGE_KEY, session);
      else window.sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing to do: see readStored().
    }
  }

  function cleanUrl(change: (url: URL) => void): void {
    const url = new URL(window.location.href);
    change(url);
    window.history.replaceState(window.history.state, '', url);
  }

  async function signIn(): Promise<string | null> {
    // `npm run dev:login` prints a localhost link that carries a session after the "#".
    const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);
    const localSession = isLocal ? new URLSearchParams(window.location.hash.slice(1)).get('session') : null;
    if (localSession) {
      store(localSession);
      cleanUrl((url) => { url.hash = ''; });
      return localSession;
    }

    const token = new URLSearchParams(window.location.search).get('token');
    if (!token) return readStored();

    // A Salla token always wins over a stored session, which may belong to another user.
    store(null);
    const response = await nativeFetch(`${API}session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (
      !response.ok ||
      result === null ||
      typeof result !== 'object' ||
      !('session' in result) ||
      typeof result.session !== 'string'
    ) {
      return null;
    }
    store(result.session);
    cleanUrl((url) => url.searchParams.delete('token'));
    return result.session;
  }

  function showSignInNotice(): void {
    if (document.getElementById('fareeq-sign-in')) return;
    const notice = document.createElement('div');
    notice.id = 'fareeq-sign-in';
    notice.setAttribute('role', 'alert');
    Object.assign(notice.style, {
      position: 'fixed',
      insetInline: '0',
      top: '0',
      zIndex: '2000',
      display: 'flex',
      flexWrap: 'wrap',
      gap: '0.75rem',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '0.75rem 1rem',
      background: '#14254a',
      color: '#fff',
      font: '16px/1.5 system-ui, sans-serif',
    });
    const text = document.createElement('span');
    text.textContent = insideSalla
      ? 'You are signed out. انتهت جلستك.'
      : 'Please open Fareeq from your Salla dashboard. يرجى فتح فريق من لوحة تحكم سلة.';
    notice.append(text);
    if (insideSalla && embedded) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Sign in again · تسجيل الدخول';
      Object.assign(button.style, { padding: '0.4rem 0.9rem', borderRadius: '0.4rem', background: '#fff', color: '#14254a' });
      // Never automatic: a reload would lose a half-written reply, and could loop.
      button.addEventListener('click', () => embedded.auth.refresh());
      notice.append(button);
    }
    document.body.append(notice);
  }

  function whenPageLoaded(action: () => void): void {
    if (document.readyState === 'complete') action();
    else window.addEventListener('load', action, { once: true });
  }

  const sessionReady = signIn().catch(() => null);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(API)) {
      return nativeFetch(input, init);
    }
    const session = await sessionReady;
    if (!session) {
      return Response.json({ error: 'Please sign in from your Salla dashboard.' }, { status: 401 });
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('Authorization', `Bearer ${session}`);
    const response = await nativeFetch(input, { ...init, headers });
    if (response.status === 401) {
      store(null);
      whenPageLoaded(showSignInNotice);
    }
    return response;
  };

  void sessionReady.then((session) => {
    if (!session) whenPageLoaded(showSignInNotice);
  });

  // Salla covers the page with a loader until ready() is called, so call it even when signed out:
  // the notice must be visible.
  if (insideSalla && embedded) {
    void Promise.all([embedded.init(), sessionReady])
      .then(() => embedded.ready())
      .catch((error: unknown) => console.error('Salla embedded page did not start', error));
  }
})();
