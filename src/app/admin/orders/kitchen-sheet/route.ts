import { requireAdmin } from '@/lib/auth/require-admin';
import { createKitchenPdf, loadKitchenOrders } from '@/lib/admin/kitchen-sheet';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

export async function GET() {
  let db;
  try {
    db = await requireAdmin();
  } catch {
    return Response.json({ error: 'Sign in as an administrator to download kitchen orders.' }, { status: 403, headers });
  }
  try {
    const orders = await loadKitchenOrders(db);
    const generatedAt = new Date();
    const pdf = await createKitchenPdf(orders, generatedAt);
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(generatedAt);
    return new Response(Buffer.from(pdf), {
      headers: {
        ...headers,
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="nettas-pantry-kitchen-orders-${date}.pdf"`,
      },
    });
  } catch {
    return Response.json({ error: 'The kitchen PDF could not be created. Please try again.' }, { status: 500, headers });
  }
}
