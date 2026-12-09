import { useEffect, useRef } from 'react';

type Turnstile = {
  render: (parent: HTMLElement, options: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove: (id: string) => void;
};

let apiPromise: Promise<Turnstile> | undefined;
function getTurnstile() {
  return (window as Window & { turnstile?: Turnstile }).turnstile;
}

function loadTurnstile(): Promise<Turnstile> {
  const api = getTurnstile();
  if (api) return Promise.resolve(api);
  if (apiPromise) return apiPromise;

  apiPromise = new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    const fail = () => {
      window.clearTimeout(timeout);
      script.remove();
      apiPromise = undefined;
      reject(new Error('Turnstile unavailable'));
    };
    const timeout = window.setTimeout(fail, 15_000);
    script.addEventListener('load', () => {
      window.clearTimeout(timeout);
      const loaded = getTurnstile();
      if (!loaded) fail();
      else resolve(loaded);
    }, { once: true });
    script.addEventListener('error', fail, { once: true });
    document.head.appendChild(script);
  });
  return apiPromise;
}

type Props = {
  siteKey: string;
  resetCount: number;
  onToken: (value: string) => void;
  onReady: (ready: boolean) => void;
  onError: (message: string) => void;
};

export default function ContactVerification({ siteKey, resetCount, onToken, onReady, onError }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<{ api: Turnstile; id: string } | null>(null);

  useEffect(() => {
    if (!siteKey || !container.current) return;
    let active = true;
    const element = container.current;
    onToken('');
    onReady(false);
    let observer: IntersectionObserver | undefined;

    const init = async () => {
      try {
        const api = await loadTurnstile();
        if (!active) return;
        const id = api.render(element, {
          sitekey: siteKey,
          action: 'contact',
          language: 'ja',
          theme: 'dark',
          appearance: 'interaction-only',
          size: 'flexible',
          'response-field': false,
          'refresh-expired': 'auto',
          'refresh-timeout': 'auto',
          callback: (token: string) => { onToken(token); onError(''); },
          'expired-callback': () => onToken(''),
          'timeout-callback': () => onToken(''),
          'error-callback': () => {
            onToken('');
            onError('確認を完了できませんでした。時間をおくか、下記のメールアドレスに直接ご連絡ください。');
          },
        });
        if (!id) throw new Error('Turnstile widget not rendered');
        widget.current = { api, id };
        onReady(true);
      } catch {
        if (active) onError('確認を読み込めませんでした。下記のメールアドレスに直接ご連絡ください。');
      }
    };

    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect();
          void init();
        }
      }, { rootMargin: '300px' });
      observer.observe(element);
    } else void init();

    return () => {
      active = false;
      observer?.disconnect();
      if (widget.current) {
        widget.current.api.remove(widget.current.id);
        widget.current = null;
      }
    };
  }, [siteKey, onToken, onReady, onError]);

  useEffect(() => {
    if (widget.current) widget.current.api.reset(widget.current.id);
  }, [resetCount]);

  return <div ref={container} className="md:col-span-2" />;
}
