'use server';

import type { MenuEmailCopy } from '@/lib/email/menu-announcement';
import { requireAdminContext } from '@/lib/auth/require-admin';
import { reviewAnnouncement, confirmAnnouncement, checkAnnouncement, type AnnouncementReview } from '@/lib/email/menu-broadcasts';

export async function reviewMenuAnnouncement(menuId: string, copy?: MenuEmailCopy): Promise<{ review?: AnnouncementReview; error?: string }> {
  try { return { review: await reviewAnnouncement(await requireAdminContext(), menuId, copy) }; }
  catch (error) { return { error: error instanceof Error ? error.message : 'Unable to review this announcement.' }; }
}

export async function publishAndNotify(menuId: string, token: string, confirmed: boolean, copy?: MenuEmailCopy): Promise<{ queued: boolean; message?: string; error?: string }> {
  try { return await confirmAnnouncement(await requireAdminContext(), menuId, token, confirmed, copy); }
  catch (error) { return { queued: false, error: error instanceof Error ? error.message : 'Unable to confirm the announcement. Check its status before retrying.' }; }
}

export async function checkMenuAnnouncement(menuId: string): Promise<{ queued: boolean; message?: string; error?: string }> {
  try { return await checkAnnouncement(await requireAdminContext(), menuId); }
  catch (error) { return { queued: false, error: error instanceof Error ? error.message : 'Unable to check the announcement status.' }; }
}
