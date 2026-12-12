'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { reviewMenuAnnouncement, publishAndNotify, checkMenuAnnouncement } from '@/app/admin/menus/announcement-actions';
import type { AnnouncementReview } from '@/lib/email/menu-broadcasts';
import Dialog from '@/components/ui/Dialog';
import { previewMenuEmail, sendMenuTestEmail } from '@/app/admin/menus/email-actions';
import type { MenuEmailCopy, MenuEmailPreview } from '@/lib/email/menu-announcement';

export default function MenuEmailPanel({ menuId, resendConfigured, initialCopy }: { initialCopy: MenuEmailCopy; menuId: string; resendConfigured: boolean }) {
  const [copy, setCopy] = useState(initialCopy);
  const router = useRouter();
  const [review, setReview] = useState<AnnouncementReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [preview, setPreview] = useState<MenuEmailPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);
  const requestId = useRef<string | null>(null);

  function closePreview() {
    if (busy.current) return;
    setPreview(null);
    setReview(null);
    setConfirmed(false);
    setError(null);
  }

  async function openPreview() {
    if (busy.current) return;
    busy.current = true;
    setLoading(true); setError(null); setNotice(null); setReview(null); setConfirmed(false);
    try {
      const result = await previewMenuEmail(menuId, copy);
      if (result.preview) setPreview(result.preview);
      else setError(result.error ?? 'Unable to preview this email.');
    } catch {
      setError('Unable to reach the server. Please try again.');
    } finally { busy.current = false; setLoading(false); }
  }

  async function openAnnouncement() {
    if (busy.current) return;
    busy.current = true;
    setLoading(true); setError(null); setNotice(null); setConfirmed(false);
    try {
      const result = await reviewMenuAnnouncement(menuId, copy);
      if (result.review) { setReview(result.review); setPreview(result.review.preview); }
      else setError(result.error ?? 'Unable to review the announcement.');
    } catch { setError('Unable to reach the server. Please try again.'); }
    finally { busy.current = false; setLoading(false); }
  }

  async function sendAnnouncement() {
    if (busy.current || !review?.token || !confirmed) return;
    busy.current = true;
    setSending(true); setError(null); setNotice(null);
    try {
      const result = await publishAndNotify(menuId, review.token, confirmed, copy);
      if (result.error) setError(result.error);
      else setNotice(result.message ?? 'Check announcement status for details.');
      // Every submitted confirmation is consumed in the UI. Review again before a retry.
      setReview({ ...review, token: null, status: result.queued ? 'queued' : 'needs_review' });
      setConfirmed(false);
      router.refresh();
    } catch {
      setReview({ ...review, token: null, status: 'needs_review' });
      setError('Unable to confirm the send. Check announcement status before taking further action.');
    } finally { busy.current = false; setSending(false); }
  }

  async function checkStatus() {
    if (busy.current) return;
    busy.current = true;
    setSending(true); setError(null);
    try {
      const result = await checkMenuAnnouncement(menuId);
      if (result.error) setError(result.error);
      else setNotice(result.message ?? 'Status checked.');
      if (result.queued && review) setReview({ ...review, token: null, status: 'queued' });
      router.refresh();
    } catch { setError('Unable to check the announcement. Please try again.'); }
    finally { busy.current = false; setSending(false); }
  }

  async function sendTest() {
    if (busy.current) return;
    busy.current = true;
    setSending(true); setError(null); setNotice(null);
    try {
      requestId.current ??= crypto.randomUUID();
      const result = await sendMenuTestEmail(menuId, requestId.current, copy);
      if (result.sent) {
        setNotice(`Resend accepted the test for ${result.to}. Check your inbox and spam folder.`);
        requestId.current = null;
      } else setError(result.error ?? 'Unable to send this test. Please retry.');
    } catch {
      setError('Unable to confirm the send. Retry to check the same test without sending a duplicate.');
    } finally { busy.current = false; setSending(false); }
  }

  return (
    <section aria-label="Menu announcement email" className="admin-card mt-5 p-4">
      <h3 className="font-bold text-brand-plum">Menu announcement</h3>
      <p className="mt-1 text-sm text-ink/60">Edit this week’s email before sending a test or notifying subscribed customers. Customer emails require a final confirmation.</p>
      <fieldset disabled={loading || !!preview} className="mt-4 space-y-3 border-t border-brand-plum/10 pt-4">
        <label className="admin-label block">Email subject
          <input className="admin-field" maxLength={150} value={copy.subject} onChange={(event) => setCopy({ ...copy, subject: event.target.value })} />
        </label>
        <label className="admin-label block">Headline
          <input className="admin-field" maxLength={150} value={copy.headline} onChange={(event) => setCopy({ ...copy, headline: event.target.value })} />
        </label>
        <label className="admin-label block">Message above the meals
          <textarea className="admin-field" rows={4} maxLength={3000} value={copy.message} onChange={(event) => setCopy({ ...copy, message: event.target.value })} />
        </label>
        <p className="text-sm text-ink/60">Both previews use these edits. They last until you reload or switch weeks.</p>
        <button type="button" className="admin-quiet-action" onClick={() => setCopy(initialCopy)}>Restore default text</button>
      </fieldset>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" aria-disabled={loading} onClick={openPreview} aria-haspopup="dialog" className="admin-secondary-button shrink-0 aria-disabled:opacity-50">
          {loading ? 'Loading…' : 'Preview test email'}
        </button>
        <button type="button" aria-disabled={loading} disabled={!resendConfigured} onClick={openAnnouncement} aria-haspopup="dialog" className="admin-primary-button disabled:opacity-50 aria-disabled:opacity-50">Publish &amp; Notify Customers</button>
      </div>
      {!preview && error && <p role="alert" className="mt-3 text-sm text-brand-brick">{error}</p>}
      {preview && (
        <Dialog titleId="menu-email-preview-title" onClose={closePreview}>
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-brand-plum/10 px-5 py-4">
            <div>
              <h2 id="menu-email-preview-title" className="font-display text-xl font-bold text-brand-plum">{review ? 'Confirm menu announcement' : 'Menu email preview'}</h2>
              <p className="mt-1 text-sm text-ink/60">{preview.mealCount} dishes · {preview.draft ? 'Draft menu' : 'Published menu'} · {review ? `${review.recipientCount} ${review.status === 'queued' ? 'recipients at confirmation' : 'eligible subscribers'}` : 'Test only'}</p>
            </div>
            <button type="button" aria-disabled={sending} onClick={closePreview} aria-label="Close email preview" className="admin-quiet-action aria-disabled:opacity-50">Close</button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <p className="mb-3 text-sm text-ink/70"><strong>Subject:</strong> {review ? '' : '[TEST] '}{preview.subject}</p>
            <iframe title="Menu announcement email content" srcDoc={preview.html} sandbox="" className="h-[50dvh] min-h-[260px] w-full rounded-control border border-brand-plum/10" />
            {review?.message && <p className="mt-3 text-sm text-ink/70">{review.message}</p>}
            {review?.token && <label className="mt-4 flex items-start gap-3 rounded-control bg-cream p-4 text-sm font-medium text-brand-plum">
              <input type="checkbox" checked={confirmed} disabled={sending} onChange={(event) => setConfirmed(event.target.checked)} className="mt-1 h-4 w-4 shrink-0" />
              <span>I approve this email and want to {preview.draft ? 'publish this menu and ' : ''}notify {review.recipientCount} subscribed customers. This announcement will be sent once for this week.</span>
            </label>}
            {error && <p role="alert" className="mt-3 rounded-control bg-clay-100 p-3 text-sm text-brand-brick">{error}</p>}
            {notice && <p role="status" className="mt-3 rounded-control bg-moss-50 p-3 text-sm text-moss-700">{notice}</p>}
            {!resendConfigured && <p className="mt-3 text-sm text-ink/60">Resend isn’t configured in this environment. The preview works; test sending will be available where RESEND_API_KEY is configured.</p>}
          </div>
          <footer className="shrink-0 border-t border-brand-plum/10 px-5 py-4">
            {review ? (
              <div className="flex flex-wrap gap-2">
                {review.token ? <button type="button" onClick={sendAnnouncement} disabled={!confirmed} aria-disabled={sending} className="admin-primary-button w-full disabled:opacity-50 aria-disabled:opacity-50 sm:w-auto">
                  {sending ? 'Confirming send…' : `${preview.draft ? 'Publish & Send' : 'Send'} to ${review.recipientCount} Customers`}
                </button> : <button type="button" onClick={checkStatus} aria-disabled={sending} className="admin-secondary-button aria-disabled:opacity-50">{sending ? 'Checking…' : 'Check announcement status'}</button>}
                {review.broadcastId && <a href={`https://resend.com/broadcasts/${review.broadcastId}`} target="_blank" rel="noreferrer" className="admin-quiet-action">View in Resend</a>}
              </div>
            ) : <button type="button" onClick={sendTest} disabled={!resendConfigured} aria-disabled={sending} className="admin-primary-button w-full disabled:opacity-50 aria-disabled:opacity-50 sm:w-auto">
              {sending ? 'Sending test…' : 'Send test to my inbox'}
            </button>}
          </footer>
        </Dialog>
      )}
    </section>
  );
}
