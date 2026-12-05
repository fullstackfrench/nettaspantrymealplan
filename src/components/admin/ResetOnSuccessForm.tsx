'use client';

import { useRef, useState, type FormEvent, type ReactNode } from 'react';

export default function ResetOnSuccessForm({ action, children, className }: {
  action: (data: FormData) => Promise<{ error?: string }>;
  children: ReactNode;
  className?: string;
}) {
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      const result = await action(data);
      if (result.error) setError(result.error);
      else form.reset();
    } catch {
      setError('Unable to confirm the submission. Refresh to check whether it saved.');
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} aria-busy={pending} className={className}>
      <fieldset disabled={pending} className="contents">{children}</fieldset>
      {error && <p role="alert" className="col-span-full mt-2 text-sm text-brand-brick">{error}</p>}
    </form>
  );
}
