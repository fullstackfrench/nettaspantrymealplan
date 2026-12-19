import type { SupabaseClient } from '@supabase/supabase-js';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { fulfillmentLabel, formatDeliveryDate, portionLabel } from './order-details';
import type { Order } from '@/lib/types';

export type KitchenOrder = {
  id: string;
  contact_name: string | null;
  delivery_date: string | null;
  status: Order['status'];
  fulfillment_status: Order['fulfillment_status'];
  payment_status: Order['payment_status'];
  needs_meal_selection?: boolean;
  customers: { full_name: string | null } | null;
  order_items: {
    id: string;
    meal_name_snapshot: string | null;
    size_label_snapshot: string | null;
    servings_snapshot: number | null;
    quantity: number;
    special_instructions?: string[] | null;
    meals: { name: string } | null;
  }[];
};

// Fetch all matching orders, not just the page currently visible in the dashboard.
export async function loadKitchenOrders(db: SupabaseClient): Promise<KitchenOrder[]> {
  const orders: KitchenOrder[] = [];
  const batchSize = 500;
  for (let offset = 0; ; offset += batchSize) {
    const result = await db.from('orders')
      .select('id,contact_name,delivery_date,status,fulfillment_status,payment_status,needs_meal_selection,customers(full_name),order_items(id,meal_name_snapshot,size_label_snapshot,servings_snapshot,quantity,special_instructions,meals(name))')
      .not('fulfillment_status', 'in', '(delivered,canceled)')
      .order('delivery_date', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(offset, offset + batchSize - 1);
    if (result.error) throw new Error('Kitchen orders could not be loaded. Please try again.');
    const batch = (result.data ?? []) as unknown as KitchenOrder[];
    orders.push(...batch);
    if (batch.length < batchSize) return orders;
  }
}

const plum = rgb(104 / 255, 41 / 255, 82 / 255);
const ink = rgb(0.15, 0.15, 0.15);
const muted = rgb(0.4, 0.4, 0.4);
const gold = rgb(168 / 255, 139 / 255, 67 / 255);
const paper = rgb(250 / 255, 248 / 255, 244 / 255);
const red = rgb(0.65, 0.17, 0.12);
const widths = [405, 75, 252];

// Standard PDF fonts support accented Western names and smart punctuation.
// Unsupported glyphs are replaced rather than allowing one name to break an export.
function printable(value: string, font: PDFFont) {
  return Array.from(value.normalize('NFC')).map((character) => {
    if (/\s/.test(character)) return ' ';
    try { font.encodeText(character); return character; } catch { return '?'; }
  }).join('');
}

function wrap(value: string, width: number, size: number, font: PDFFont): string[] {
  const words = printable(value, font).trim().split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= width) { line = candidate; continue; }
    if (line) { lines.push(line); line = ''; }
    // Long names/labels must wrap too; never truncate order contents.
    for (const character of word) {
      if (line && font.widthOfTextAtSize(line + character, size) > width) {
        lines.push(line); line = '';
      }
      line += character;
    }
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

export async function createKitchenPdf(orders: KitchenOrder[], generatedAt = new Date()) {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Netta’s Pantry — Kitchen fulfillment sheet');
  pdf.setAuthor('Netta’s Pantry');
  pdf.setCreationDate(generatedAt);
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const timestamp = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/New_York',
  }).format(generatedAt);
  const paid = (order: KitchenOrder) => ['paid', 'partially_refunded'].includes(order.payment_status);
  const reviewCount = orders.filter((order) => !paid(order) || order.needs_meal_selection).length;
  const summary = `${orders.length} order${orders.length === 1 ? '' : 's'} needing attention${reviewCount ? ` · ${reviewCount} require payment or meal-selection review` : ''}`;
  let page = pdf.addPage([792, 612]); // Letter landscape; readable text across multiple pages.
  let y = 0;
  function text(value: string, x: number, top: number, size = 10, font = normal, color = ink) {
    page.drawText(printable(value, font), { x, y: top, size, font, color });
  }
  function startPage() {
    text('NETTA’S PANTRY', 30, 575, 17, bold, plum);
    text('Kitchen fulfillment sheet', 30, 554, 13, bold, plum);
    text(`Generated ${timestamp} Eastern`, 482, 575, 9, normal, muted);
    text(summary, 30, 536, 10, normal, muted);
    page.drawLine({ start: { x: 30, y: 525 }, end: { x: 762, y: 525 }, thickness: 1, color: gold });
    y = 511;
  }
  function newPage() { page = pdf.addPage([792, 612]); startPage(); }
  function customerHeight(order: KitchenOrder) {
    const name = order.contact_name?.trim() || order.customers?.full_name?.trim() || 'Customer name not recorded';
    return wrap(name, 710, 12, bold).length * 15 + 34;
  }
  function customer(order: KitchenOrder, continued: boolean) {
    const name = order.contact_name?.trim() || order.customers?.full_name?.trim() || 'Customer name not recorded';
    const lines = wrap(name, 710, 12, bold);
    const height = lines.length * 15 + 26;
    page.drawRectangle({ x: 30, y: y - height, width: 732, height, color: paper });
    let top = y - 15;
    for (const line of lines) { text(line, 38, top, 12, bold, plum); top -= 15; }
    const status = order.needs_meal_selection ? 'MEAL SELECTION NEEDED — REVIEW BEFORE PREP' : fulfillmentLabel(order);
    const details = `Order #${order.id} · ${order.delivery_date ? `Delivery ${formatDeliveryDate(order.delivery_date)}` : 'Delivery not scheduled'}${continued ? ' · continued' : ''}`;
    text(details, 38, top, 8, normal, muted);
    text(status, 38, top - 11, 9, bold, paid(order) && !order.needs_meal_selection ? plum : red);
    y -= height + 4;
    text('DISH', 38, y - 11, 9, bold, muted);
    text('QTY', 443, y - 11, 9, bold, muted);
    text('SIZE / SERVINGS PER PORTION', 518, y - 11, 9, bold, muted);
    y -= 21;
  }
  startPage();
  if (!orders.length) text('No orders need attention.', 30, y - 20, 12);

  for (const order of orders) {
    const items = [...(order.order_items ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    const rows = items.length ? items.map((item) => [
      [
        item.meal_name_snapshot?.trim() || item.meals?.name || 'Meal name not recorded',
        ...(item.special_instructions ?? []).map((note, index) =>
          note && `${item.quantity > 1 ? 'Portion ' + (index + 1) : 'Request'} - ${note}`),
      ].filter(Boolean).join(' / '),
      String(item.quantity), portionLabel(item.size_label_snapshot, item.servings_snapshot),
    ]) : [[order.needs_meal_selection ? 'Meal selection needed — review before prep' : 'No meal items recorded — review before prep', '—', '—']];
    const wrapped = rows.map((row) => row.map((cell, column) => wrap(cell, widths[column] - 16, 10, normal)));
    const heights = wrapped.map((cells) => Math.max(...cells.map((lines) => lines.length)) * 13 + 10);
    const headerHeight = customerHeight(order) + 21;
    const wholeHeight = headerHeight + heights.reduce((sum, height) => sum + height, 0) + 12;
    // Keep an entire order together whenever it fits on a fresh page.
    if (y - Math.min(wholeHeight, headerHeight + heights[0]) < 56 || (wholeHeight <= 455 && y - wholeHeight < 56)) newPage();
    customer(order, false);
    for (const cells of wrapped) {
      let lineIndex = 0;
      const count = Math.max(...cells.map((lines) => lines.length));
      while (lineIndex < count) {
        if (y - 23 < 56) { newPage(); customer(order, true); }
        const capacity = Math.max(1, Math.floor((y - 66) / 13));
        const linesOnPage = Math.min(count - lineIndex, capacity);
        let x = 30;
        for (let column = 0; column < cells.length; column++) {
          for (let index = 0; index < linesOnPage; index++) {
            const line = cells[column][lineIndex + index];
            if (line) text(line, x + 8, y - 13 - index * 13);
          }
          x += widths[column];
        }
        y -= linesOnPage * 13 + 10;
        page.drawLine({ start: { x: 30, y }, end: { x: 762, y }, thickness: 0.35, color: rgb(0.85, 0.85, 0.85) });
        lineIndex += linesOnPage;
      }
    }
    y -= 12;
  }

  const pages = pdf.getPages();
  for (let index = 0; index < pages.length; index++) {
    page = pages[index];
    text('Qty = portions ordered. Serving size is per portion. Unpaid orders are included and labeled for review.', 30, 30, 8, normal, muted);
    text(`Page ${index + 1} of ${pages.length}`, 700, 30, 8, normal, muted);
  }
  return pdf.save();
}
