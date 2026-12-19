const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { PDFDocument, PDFArray, decodePDFRawStream } = require('pdf-lib');

function load(file, overrides = {}) {
  const exports = {};
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInThisContext(`(function(exports, require) { ${source}\n})`, { filename: file })(
    exports, (name) => name in overrides ? overrides[name] : require(name),
  );
  return exports;
}
const details = load('src/lib/admin/order-details.ts');
const kitchen = load('src/lib/admin/kitchen-sheet.ts', { './order-details': details });
const fixture = (index = 1, extra = {}) => ({
  id: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
  contact_name: `Customer ${index}`, customers: { full_name: 'Current profile name' },
  status: 'paid', payment_status: 'paid', fulfillment_status: 'unfulfilled', delivery_date: '2026-11-16',
  needs_meal_selection: false,
  order_items: [{ id: `item-${index}`, meal_name_snapshot: `Saved dish ${index}`, meals: { name: 'Changed meal name' },
    quantity: 3, size_label_snapshot: 'Half', servings_snapshot: 2 }],
  ...extra,
});

async function readPdf(bytes) {
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages().map((page) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => pdf.context.lookup(ref)) : [contents];
    const source = streams.map((stream) => Buffer.from(decodePDFRawStream(stream).decode()).toString()).join('\n');
    const text = [...source.matchAll(/<([0-9A-F]+)>\s*Tj/g)].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join('\n');
    return { text, source, page };
  });
  return { pdf, pages, text: pages.map((p) => p.text).join('\n') };
}

test('PDF includes saved customer, dish, quantity and portion snapshots without current profile substitutions', async () => {
  const { text, pages } = await readPdf(await kitchen.createKitchenPdf([fixture()]));
  for (const value of ['Customer 1', 'Saved dish 1', '\n3\n', 'Half (serves 2)', 'Needs Packing', 'Nov 16, 2026', 'Page 1 of 1']) assert(text.includes(value), value);
  assert(!text.includes('Changed meal name'));
  assert(!text.includes('Current profile name'));
  assert.equal(pages[0].page.getWidth(), 792);
  assert.equal(pages[0].page.getHeight(), 612);
});

test('all orders are printed together across readable pages with repeated headings and page numbers', async () => {
  const orders = Array.from({ length: 60 }, (_, i) => fixture(i + 1));
  const { text, pages } = await readPdf(await kitchen.createKitchenPdf(orders));
  assert(pages.length > 1);
  for (let i = 1; i <= 60; i++) assert(text.includes(`Saved dish ${i}\n`), `dish ${i}`);
  for (let i = 0; i < pages.length; i++) {
    assert(pages[i].text.includes('Kitchen fulfillment sheet'));
    assert(pages[i].text.includes(`Page ${i + 1} of ${pages.length}`));
    for (const m of pages[i].source.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm/g)) {
      assert(Number(m[2]) >= 30 && Number(m[2]) <= 575, `Text clipped at y=${m[2]}`);
    }
  }
});

test('oversized orders continue on following pages without losing items or shrinking the text', async () => {
  const order_items = Array.from({ length: 50 }, (_, i) => ({ ...fixture().order_items[0], id: String(i).padStart(3, '0'), meal_name_snapshot: `Dish marker ${i}` }));
  const { text, pages } = await readPdf(await kitchen.createKitchenPdf([fixture(1, { order_items })]));
  assert(pages.length > 1);
  assert(text.includes('continued'));
  for (let i = 0; i < 50; i++) assert(text.includes(`Dish marker ${i}\n`));
  for (const page of pages) assert(page.text.includes('Customer 1'));
});

test('unpaid and missing-selection orders remain visible with clear review labels and no invented sizes', async () => {
  const unpaid = fixture(1, { payment_status: 'unpaid', status: 'pending', order_items: [{ ...fixture().order_items[0], size_label_snapshot: null, servings_snapshot: null }] });
  const empty = fixture(2, { needs_meal_selection: true, order_items: [] });
  const { text } = await readPdf(await kitchen.createKitchenPdf([unpaid, empty]));
  assert(text.includes('Awaiting payment'));
  assert(text.includes('MEAL SELECTION NEEDED'));
  assert(text.includes('Portion not recorded'));
  assert(text.includes('review before prep'));
  assert(text.includes('2 require payment or meal-selection review'));
});

test('empty exports are valid PDFs, and long or unsupported names cannot break generation', async () => {
  assert((await readPdf(await kitchen.createKitchenPdf([]))).text.includes('No orders need attention.'));
  const long = fixture(1, { contact_name: 'José O’Connor 🥗', order_items: [{ ...fixture().order_items[0], meal_name_snapshot: 'LongDishName'.repeat(40) }] });
  const { text } = await readPdf(await kitchen.createKitchenPdf([long]));
  assert(text.includes('José'));
  assert(text.includes('LongDishName'));
});

test('loader includes every attention order across database batches, using the dashboard status filter', async () => {
  const rows = Array.from({ length: 503 }, (_, i) => fixture(i + 1));
  const calls = [];
  const db = { from(table) {
    assert.equal(table, 'orders');
    const q = {
      select(value) { calls.push(['select', value]); return q; },
      not(...args) { calls.push(['not', ...args]); return q; },
      order(...args) { calls.push(['order', ...args]); return q; },
      range: async (start, end) => { calls.push(['range', start, end]); return { data: rows.slice(start, end + 1), error: null }; },
    };
    return q;
  } };
  assert.equal((await kitchen.loadKitchenOrders(db)).length, 503);
  assert.deepEqual(calls.filter((c) => c[0] === 'range'), [['range', 0, 499], ['range', 500, 999]]);
  assert(calls.some((c) => c.join('|') === 'not|fulfillment_status|in|(delivered,canceled)'));
  const select = calls.find((c) => c[0] === 'select')[1];
  assert(!select.includes('email') && !select.includes('address'));
});

test('export requires admin access before loading data and prevents caching of customer PDFs', async () => {
  let reads = 0;
  function route(authorized) {
    return load('src/app/admin/orders/kitchen-sheet/route.ts', {
      '@/lib/auth/require-admin': { requireAdmin: async () => { if (!authorized) throw Error('Unauthorized'); return {}; } },
      '@/lib/admin/kitchen-sheet': { ...kitchen, loadKitchenOrders: async () => { reads++; return [fixture()]; } },
    });
  }
  const denied = await route(false).GET();
  assert.equal(denied.status, 403);
  assert.equal(reads, 0);
  const response = await route(true).GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('content-disposition'), /attachment; filename="nettas-pantry-kitchen-orders-.*\.pdf"/);
  assert.equal((await readPdf(new Uint8Array(await response.arrayBuffer()))).pdf.getPageCount(), 1);
});

test('database failures do not produce a partial kitchen sheet', async () => {
  const q = { select: () => q, not: () => q, order: () => q, range: async () => ({ error: { code: 'connection-failure' } }) };
  await assert.rejects(() => kitchen.loadKitchenOrders({ from: () => q }), /could not be loaded/);
});

// Optional synthetic PDF for visual review; no real customer data is written.
if (process.env.KITCHEN_SAMPLE_PDF) {
  kitchen.createKitchenPdf(Array.from({ length: 12 }, (_, i) => fixture(i + 1, {
    contact_name: ['Sample: Morgan Ellis', 'Sample: Alex Rivera', 'Sample: Taylor Brooks'][i % 3],
    payment_status: i === 2 ? 'unpaid' : 'paid',
    order_items: [
      { ...fixture(i + 1).order_items[0], meal_name_snapshot: 'Smoked Gouda Mac & Cheese' },
      { ...fixture(i + 1).order_items[0], id: `whole-${i}`, meal_name_snapshot: 'Homemade Ranch Style Beans', quantity: 1, size_label_snapshot: 'Whole', servings_snapshot: 4 },
    ],
  }))).then((bytes) => fs.writeFileSync(process.env.KITCHEN_SAMPLE_PDF, bytes));
}

test('kitchen sheet labels requests for individual portions of the same dish', async () => {
  const order = fixture();
  order.order_items[0].special_instructions = ['No onions', '', 'Sauce on side'];
  const { text } = await readPdf(await kitchen.createKitchenPdf([order]));
  assert.match(text, /Portion 1 - No onions/);
  assert.match(text, /Portion 3 - Sauce on side/);
  assert.doesNotMatch(text, /Portion 2/);
});
