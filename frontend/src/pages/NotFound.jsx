import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Compass, ArrowLeft } from 'lucide-react';
import Logo from '../components/Logo';

/**
 * "Page not found". Inside the app (signed in) it sits in the main area; for
 * signed-out visitors (`standalone`) it fills the screen with the logo on top.
 */
export default function NotFound({ standalone = false }) {
  const location = useLocation();

  // Tell search engines not to index the address while this screen shows.
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  const card = (
    <div className="max-w-md w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6 text-center">
      <div className="flex items-center justify-center mb-3">
        <Compass size={28} className="text-[var(--color-accent)]" />
      </div>
      <h1 className="font-[var(--font-display)] text-xl font-semibold mb-1">Page not found</h1>
      <p className="text-sm text-[var(--color-text-muted)] mb-4">
        There's no page at <code className="font-[var(--font-mono)] break-all">{location.pathname}</code>. Check the address, or go back to the start.
      </p>
      <Link
        to="/"
        className="inline-flex items-center justify-center gap-1.5 text-sm font-medium min-h-[44px] px-4 rounded-md bg-[var(--color-accent)] text-white hover:brightness-110"
      >
        <ArrowLeft size={14} />
        {standalone ? 'Back to home' : 'Back to dashboard'}
      </Link>
    </div>
  );

  if (!standalone) {
    return <div className="min-h-full flex items-center justify-center p-6">{card}</div>;
  }
  return (
    <main className="min-h-dvh flex flex-col items-center justify-center gap-6 px-4 py-6 text-[var(--color-text)] font-[var(--font-body)]">
      <div className="flex items-center gap-2">
        <Logo size={26} />
        <span className="font-[var(--font-display)] font-semibold text-lg tracking-tight">CodeCraft</span>
      </div>
      {card}
    </main>
  );
}
