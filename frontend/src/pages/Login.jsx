import { useEffect, useState } from 'react';
import { LogIn, Mail, KeyRound, AlertCircle, ShieldCheck, Loader2 } from 'lucide-react';
import Logo from '../components/Logo';
import PasswordInput from '../components/PasswordInput';
import { supabase } from '../services/supabaseClient';
import { api } from '../services/api';
import { useStore } from '../store/useStore';

export default function Login() {
  // Set when Supabase accepted the password but the CodeCraft server didn't let us in.
  const authError = useStore((s) => s.authError);
  const [mode, setMode] = useState('signin'); // 'signin' | 'forgot' | 'code'
  // Remembered for this tab, so it's still filled in if the page comes back after a failed sign-in.
  const [email, setEmailState] = useState(() => {
    try { return sessionStorage.getItem('cc_login_email') || ''; } catch { return ''; }
  });
  const setEmail = (value) => {
    setEmailState(value);
    try { sessionStorage.setItem('cc_login_email', value); } catch { /* storage unavailable */ }
  };
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [resetSent, setResetSent] = useState(false);
  // After a few wrong passwords: "we've emailed a reset link" (same text for every email).
  const [resetHint, setResetHint] = useState(false);
  // The account is locked: a calm note with who to contact ({ message, support }).
  const [locked, setLocked] = useState(null);
  const [codeSent, setCodeSent] = useState(false);
  // Whether the code went out through the CodeCraft server (then it's checked there too).
  const [codeViaServer, setCodeViaServer] = useState(true);
  const [code, setCode] = useState('');

  // The server sleeps when nobody has used it for a while and takes up to a
  // minute to wake. Check it as soon as the page opens (the same shared
  // /public-config request the app already makes) and say so if it's slow,
  // so nobody stares at a frozen page.
  const [server, setServer] = useState('checking'); // checking | slow | ready | down
  useEffect(() => {
    let settled = false;
    const slow = setTimeout(() => { if (!settled) setServer('slow'); }, 2500);
    api.getPublicConfig()
      .then(() => { settled = true; setServer('ready'); })
      .catch(() => { settled = true; setServer('down'); });
    return () => clearTimeout(slow);
  }, []);
  // A sign-in that takes more than a few seconds is almost always the server waking up.
  const [busySlow, setBusySlow] = useState(false);
  useEffect(() => {
    if (!busy) { setBusySlow(false); return undefined; }
    const t = setTimeout(() => setBusySlow(true), 4000);
    return () => clearTimeout(t);
  }, [busy]);
  const waking = 'Waking up the server…';

  // Email code sign-in: Supabase emails a one-time code. shouldCreateUser:false
  // means only existing (invited) accounts can sign in this way - it never
  // creates new accounts.
  async function handleSendCode(e) {
    e?.preventDefault();
    if (!email.trim()) return setError('Enter your email first.');
    setBusy(true);
    setError(null);
    try {
      // Through the CodeCraft server, which limits how often codes can be sent.
      const { status, body } = await api.sendEmailCode(email.trim());
      if (status === 200) {
        setCodeViaServer(true);
        setCodeSent(true);
        return;
      }
      // An older server without this route answers 404, or 401 (its login check
      // catches unknown /api paths); the new one never sends those here.
      const oldServer = status === 404 || status === 401 || (status === 503 && body.code === 'login_not_configured');
      if (!oldServer) {
        throw new Error(body.error || "Couldn't send the code. Please try again.");
      }
      // The server isn't set up for this yet: ask Supabase directly, as before.
      setCodeViaServer(false);
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { shouldCreateUser: false },
      });
      if (otpError) {
        // Don't reveal whether an account exists.
        if (/signups? not allowed|user not found/i.test(otpError.message || '')) {
          setCodeSent(true);
          return;
        }
        throw otpError;
      }
      setCodeSent(true);
    } catch (err) {
      setError(/rate limit|too many/i.test(err.message || '')
        ? 'Too many codes requested. Wait a minute and try again.'
        : err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyCode(e) {
    e.preventDefault();
    const token = code.replace(/\s+/g, '');
    if (!/^\d{6,10}$/.test(token)) return setError('Enter the code from the email.');
    setBusy(true);
    setError(null);
    setLocked(null);
    try {
      // Checked by the CodeCraft server (wrong codes count like wrong passwords),
      // unless the code itself was sent the old way.
      if (codeViaServer) {
        const { status, body } = await api.verifyEmailCode(email.trim(), token);
        if (status === 200 && body.access_token) {
          const { error: sessionError } = await supabase.auth.setSession({ access_token: body.access_token, refresh_token: body.refresh_token });
          if (sessionError) throw sessionError;
          return; // App.jsx picks up the new session via onAuthStateChange.
        }
        if (status === 429 && body.code === 'account_locked') {
          setLocked({ message: body.message, support: body.support });
          return;
        }
        if (!(status === 404 || (status === 503 && body.code === 'login_not_configured'))) {
          throw new Error(body.error || 'Sign-in failed. Please try again.');
        }
      }
      // The server isn't set up for this: check the code with Supabase directly, as before.
      const { error: verifyError } = await supabase.auth.verifyOtp({ email: email.trim(), token, type: 'email' });
      if (verifyError) throw verifyError;
    } catch (err) {
      setError(/expired|invalid/i.test(err.message || '')
        ? 'That code is wrong or has expired. Check the latest email or send a new code.'
        : err.message);
    } finally {
      setBusy(false);
    }
  }

  function backToSignIn() {
    setMode('signin');
    setError(null);
    setCodeSent(false);
    setCode('');
  }


    async function handleSubmit(e) {
    e.preventDefault();
    if (!email.trim() || !password) return setError('Enter both email and password.');
    setBusy(true);
    setError(null);
    setLocked(null);
    useStore.setState({ authError: null });
    try {
      // Sign-in goes through the CodeCraft server, so repeated wrong passwords can
      // be spotted and the account protected. It hands back the session tokens.
      const { status, body } = await api.login(email.trim(), password);
      if (status === 200 && body.access_token) {
        setResetHint(false);
        const { error: sessionError } = await supabase.auth.setSession({ access_token: body.access_token, refresh_token: body.refresh_token });
        if (sessionError) throw sessionError;
        // No manual redirect/state update needed here - App.jsx listens for
        // Supabase's onAuthStateChange and re-renders once the session lands.
        return;
      }
      if (status === 429 && body.code === 'account_locked') {
        setLocked({ message: body.message, support: body.support });
        return;
      }
      if (status === 401) {
        if (body.hint === 'reset_sent') setResetHint(true);
        setError('Incorrect email or password.');
        return;
      }
      if (status === 503 && body.code === 'login_not_configured') {
        // The server isn't set up for sign-in yet: sign in the previous way.
        const { error: signInError } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (signInError) throw signInError;
        return;
      }
      throw new Error(body.error || 'Sign-in failed. Please try again.');
    } catch (err) {
      setError(err.message === 'Invalid login credentials' ? 'Incorrect email or password.' : err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleForgotPassword(e) {
    e.preventDefault();
    if (!email.trim()) return setError('Enter your email first.');
    setBusy(true);
    setError(null);
    try {
      // Through the server, so nobody can flood an inbox with reset emails. Same screen as before.
      let viaServer = true;
      try {
        await api.forgotPassword(email.trim());
      } catch {
        viaServer = false; // server unreachable: ask Supabase directly, as before
      }
      if (!viaServer) {
        const { error: resetError } = await supabase.auth.resetPasswordForEmail(email.trim(), {
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (resetError) throw resetError;
      }
      setResetSent(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }



  return (
    <div className="min-h-dvh flex items-center justify-center text-[var(--color-text)] font-[var(--font-body)] px-4 py-6">
      <div className="w-full max-w-sm">
        <div className="flex items-center justify-center gap-2 mb-8">
          <Logo />
          <span className="font-[var(--font-display)] font-semibold tracking-tight text-xl">
            CodeCraft
          </span>
        </div>

        {authError && (
          <div role="alert" className="mb-4 flex items-start gap-2 rounded-lg border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/5 p-3 text-sm">
            <AlertCircle size={16} className="mt-0.5 shrink-0 text-[var(--color-danger)]" />
            <span className="flex-1">{authError}</span>
            <button type="button" onClick={() => useStore.setState({ authError: null })} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] text-xs shrink-0" aria-label="Dismiss">
              Dismiss
            </button>
          </div>
        )}

        {(server === 'slow' || server === 'down') && (
          <div role="status" className="mb-4 flex items-start gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-sm">
            {server === 'slow'
              ? <Loader2 size={16} className="mt-0.5 shrink-0 animate-spin text-[var(--color-accent)]" />
              : <AlertCircle size={16} className="mt-0.5 shrink-0 text-[var(--color-warning)]" />}
            <span className="flex-1 min-w-0">
              {server === 'slow'
                ? 'Waking up the server. The first visit after a quiet spell can take up to a minute - you can fill in your details meanwhile.'
                : "Can't reach the CodeCraft server right now. It may still be starting - wait a minute, then try signing in."}
            </span>
          </div>
        )}

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6">
          {mode === 'code' ? (
            <>
              <h1 className="font-[var(--font-display)] text-lg font-semibold mb-1">Sign in with an email code</h1>
              {!codeSent ? (
                <>
                  <p className="text-sm text-[var(--color-text-muted)] mb-6">
                    We'll email you a one-time code. No password needed.
                  </p>
                  <form onSubmit={handleSendCode} className="space-y-3">
                    <div>
                      <label className="text-xs text-[var(--color-text-muted)] mb-1 block">Email</label>
                      <input
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="you@example.com"
                        autoFocus
                        autoComplete="email"
                        className="w-full px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] text-sm outline-none focus:border-[var(--color-accent)]/50"
                      />
                    </div>
                    {error && <div className="text-xs text-[var(--color-danger)]">{error}</div>}
                    <button
                      type="submit"
                      disabled={busy}
                      className="w-full flex items-center justify-center gap-1.5 text-sm font-medium px-3 py-2 rounded-md bg-[var(--color-accent)] text-white hover:brightness-110 disabled:opacity-50 mt-2"
                    >
                      <Mail size={14} />
                      {busy ? (busySlow ? waking : 'Sending…') : 'Send code'}
                    </button>
                  </form>
                </>
              ) : (
                <>
                  <p className="text-sm text-[var(--color-text-muted)] mb-6">
                    If <strong>{email.trim()}</strong> has an account, a code is on its way. Enter it below.
                  </p>
                  <form onSubmit={handleVerifyCode} className="space-y-3">
                    <div>
                      <label className="text-xs text-[var(--color-text-muted)] mb-1 block">Code</label>
                      <input
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        value={code}
                        onChange={(e) => setCode(e.target.value.replace(/[^\d\s]/g, ''))}
                        placeholder="123456"
                        maxLength={12}
                        autoFocus
                        className="w-full px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] text-lg tracking-[0.4em] text-center font-[var(--font-mono)] outline-none focus:border-[var(--color-accent)]/50"
                      />
                    </div>
                    {error && <div className="text-xs text-[var(--color-danger)]">{error}</div>}
                    {locked && (
                      <div role="status" className="flex items-start gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-3 text-sm">
                        <ShieldCheck size={16} className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
                        <div className="min-w-0">
                          <div>{locked.message}</div>
                          {locked.support && <div className="mt-1 text-xs text-[var(--color-text-muted)] break-words">Contact: {locked.support}</div>}
                        </div>
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={busy}
                      className="w-full flex items-center justify-center gap-1.5 text-sm font-medium px-3 py-2 rounded-md bg-[var(--color-accent)] text-white hover:brightness-110 disabled:opacity-50 mt-2"
                    >
                      <LogIn size={14} />
                      {busy ? (busySlow ? waking : 'Checking…') : 'Sign in'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { setCode(''); handleSendCode(); }}
                      className="w-full text-center text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] pt-1"
                    >
                      Send a new code
                    </button>
                  </form>
                </>
              )}
              <button
                type="button"
                onClick={backToSignIn}
                className="w-full text-center text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] pt-2"
              >
                ← Sign in with password instead
              </button>
            </>
          ) : mode === 'forgot' ? (
            resetSent ? (
              <>
                <h1 className="font-[var(--font-display)] text-lg font-semibold mb-1">Check your email</h1>
                <p className="text-sm text-[var(--color-text-muted)] mb-4">
                  If an account exists for <strong>{email.trim()}</strong>, a password reset link is on its way.
                </p>
                <button
                  type="button"
                  onClick={() => { setMode('signin'); setResetSent(false); }}
                  className="text-xs text-[var(--color-accent)]"
                >
                  ← Back to sign in
                </button>
              </>
            ) : (
              <>
                <h1 className="font-[var(--font-display)] text-lg font-semibold mb-1">Reset your password</h1>
                <p className="text-sm text-[var(--color-text-muted)] mb-6">
                  Enter your email and we'll send you a reset link.
                </p>
                <form onSubmit={handleForgotPassword} className="space-y-3">
                  <div>
                    <label className="text-xs text-[var(--color-text-muted)] mb-1 block">Email</label>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      autoFocus
                      className="w-full px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] text-sm outline-none focus:border-[var(--color-accent)]/50"
                    />
                  </div>
                  {error && <div className="text-xs text-[var(--color-danger)]">{error}</div>}
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full flex items-center justify-center gap-1.5 text-sm font-medium px-3 py-2 rounded-md bg-[var(--color-accent)] text-white hover:brightness-110 disabled:opacity-50 mt-2"
                  >
                    <Mail size={14} />
                    {busy ? (busySlow ? waking : 'Sending…') : 'Send reset link'}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setMode('signin'); setError(null); }}
                    className="w-full text-center text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] pt-1"
                  >
                    ← Back to sign in
                  </button>
                </form>
              </>
            )
          ) : (
          <>
          <h1 className="font-[var(--font-display)] text-lg font-semibold mb-1">Sign in</h1>
          <p className="text-sm text-[var(--color-text-muted)] mb-6">
            Enter your credentials to access your dashboard.
          </p>

          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <label className="text-xs text-[var(--color-text-muted)] mb-1 block">Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoFocus
                className="w-full px-3 py-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] text-sm outline-none focus:border-[var(--color-accent)]/50"
              />
            </div>
            <div>
              <label className="text-xs text-[var(--color-text-muted)] mb-1 block">Password</label>
              <PasswordInput
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="current-password"
              />
            </div>

            {error && <div className="text-xs text-[var(--color-danger)]">{error}</div>}
            {resetHint && !locked && (
              <div className="text-xs text-[var(--color-text-muted)] rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-2.5">
                Having trouble signing in? If an account exists for this email, we've emailed it a link to reset the password. Check your inbox and spam folder.
              </div>
            )}
            {locked && (
              <div role="status" className="flex items-start gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-3 text-sm">
                <ShieldCheck size={16} className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
                <div className="min-w-0">
                  <div>{locked.message}</div>
                  {locked.support && <div className="mt-1 text-xs text-[var(--color-text-muted)] break-words">Contact: {locked.support}</div>}
                </div>
              </div>
            )}

                        <button
              type="submit"
              disabled={busy}
              className="w-full flex items-center justify-center gap-1.5 text-sm font-medium px-3 py-2 rounded-md bg-[var(--color-accent)] text-white hover:brightness-110 disabled:opacity-50 mt-2"
            >
              <LogIn size={14} />
              {busy ? (busySlow ? waking : 'Signing in…') : 'Sign in'}
            </button>

            <button
              type="button"
              onClick={() => { setMode('forgot'); setError(null); setResetSent(false); }}
              className="w-full text-center text-xs text-[var(--color-text-muted)] hover:text-[var(--color-accent)] pt-1"
            >
              Forgot password?
            </button>
                    </form>

          <div className="flex items-center gap-2 my-4 text-[10px] uppercase tracking-wide text-[var(--color-text-muted)]">
            <span className="flex-1 h-px bg-[var(--color-border)]" /> or <span className="flex-1 h-px bg-[var(--color-border)]" />
          </div>
          <button
            type="button"
            onClick={() => { setMode('code'); setError(null); setCodeSent(false); setCode(''); }}
            className="w-full flex items-center justify-center gap-1.5 text-sm font-medium px-3 py-2 rounded-md border border-[var(--color-border)] text-[var(--color-text)] hover:border-[var(--color-accent)]/50"
          >
            <KeyRound size={14} />
            Sign in with an email code
          </button>
          </>
          )}
        </div>

        <p className="text-center text-[11px] text-[var(--color-text-muted)] font-[var(--font-mono)] mt-6">          Build. Automate. Scale.
        </p>
      </div>
    </div>
  );
}