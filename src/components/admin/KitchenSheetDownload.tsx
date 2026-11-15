'use client';

import { useState } from 'react';

export default function KitchenSheetDownload() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/admin/orders/kitchen-sheet', { cache: 'no-store' });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || 'The kitchen PDF could not be downloaded.');
      }
      if (!response.headers.get('content-type')?.includes('application/pdf')) {
        throw new Error('Please sign in again before downloading kitchen orders.');
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || 'nettas-pantry-kitchen-orders.pdf';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The kitchen PDF could not be downloaded.');
    } finally {
      setLoading(false);
    }
  }

  return <div className="mt-5 rounded-panel border border-brand-plum/15 bg-white p-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h3 className="font-bold text-brand-plum">Kitchen fulfillment sheet</h3>
        <p className="mt-1 max-w-2xl text-sm text-ink/65">One combined PDF of all orders in Needs attention, across every page and order type. Includes unpaid orders, labeled for review.</p>
      </div>
      <button type="button" disabled={loading} onClick={download} className="admin-primary-button disabled:opacity-50">
        {loading ? 'Preparing PDF…' : 'Download kitchen PDF'}
      </button>
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-brand-brick">{error}</p>}
  </div>;
}
