'use server';

import { headers } from 'next/headers';
import { createAdminClient } from '@/lib/supabase/server';

// Limit repeated lookups per client on this server instance. Never return
// profile, payment, or order details to an unauthenticated browser.
const attempts = new Map<string, number>();
let resetAt = 0;

function allowed() {
  const ip = headers().get('x-real-ip') || headers().get('x-forwarded-for')?.split(',')[0] || 'local';
  const now = Date.now();
  if (now >= resetAt) {
    attempts.clear();
    resetAt = now + 60_000;
  }
  const count = attempts.get(ip) ?? 0;
  if (count >= 10 || attempts.size >= 10000) return false;
  attempts.set(ip, count + 1);

  return true;
}

export async function checkCheckoutEmail(value: string) {
  if (typeof value !== 'string') return 'unknown';
  const email = value.trim().toLowerCase();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'unknown';
  if (!allowed()) return 'unknown';
  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('customers')
      .select('glass_fee_paid_at,auth_user_id')
      .ilike('email', email.replace(/[\\%_]/g, '\\$&'))
      .limit(2);
    if (error || !data || data.length > 1) return 'unknown';
    if (data[0]?.glass_fee_paid_at) return 'signin';
    const credit = await admin.from('glass_deposit_credits').select('email').eq('email', email).limit(1);
    if (credit.error) return 'unknown';
    if (credit.data?.length) return 'signin';
    return data[0]?.auth_user_id ? 'account' : 'guest';
  } catch {
    return 'unknown';
  }
}
