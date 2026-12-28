const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, requires = {}) {
 const exports = {};
 vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { exports, Number, Error, require: (name) => { if (!(name in requires)) throw new Error(name); return requires[name]; } });
 return exports;
}
const minimum = load('src/lib/minimum-order.ts');
const subscriptionPolicy = load('src/lib/account/subscription-policy.ts');
const subscriptionCheckout = load('src/lib/account/subscription-checkout.ts', {
 'server-only': {}, '@/lib/supabase/server': {},
});
const { assertSelectionMinimum } = load('src/lib/account/minimum-order.ts', { '../minimum-order': minimum });
test('the food minimum accepts $45 exactly and rejects $44.99 and invalid totals', () => {
 for (const total of [0, 4499, -1, NaN, Infinity, 4500.5]) assert.equal(minimum.meetsOrderMinimum(total), false);
 for (const total of [4500, 5000, 5499, 5500, 8100, 10500, 16500]) assert.equal(minimum.meetsOrderMinimum(total), true);
});
function database({ price = 1000, original = [], fail = false } = {}) {
 return { from(table) {
  const q = { select() { return q; }, in() { return q; }, eq() { return q; }, then(resolve) {
   return Promise.resolve({ error: fail ? { message: 'offline' } : null,
    data: table === 'meal_sizes' ? [{ id: 'size', meal_id: 'meal', price_cents: price }] : original }).then(resolve);
  } }; return q;
 } };
}
const items = (quantity) => [{ mealId: 'meal', mealSizeId: 'size', quantity }];
test('historical subscriptions retain their saved recurring delivery and one-time glass charge', async () => {
 let request;
 const order = { id: 'order', status: 'pending', order_type: 'subscription', subtotal_cents: 10500,
  subscription_checkout_guarded_at: new Date().toISOString(), tax_rate_bps:825, total_cents: 17862, glass_fee_cents: 5000, delivery_fee_cents: 1000 };
 const db = { from(table) {
  const q = { select() { return q; }, eq() { return q; }, update() { return q; }, not() { return q; }, limit() { return q; },
   single: async () => ({ data: table === 'orders' ? order : { email: 'test@example.com', auth_user_id: 'user' }, error: null }),
   then(resolve) { return Promise.resolve({error:null, data: table === 'subscriptions' ? [] : [order]}).then(resolve); } };
  return q;
 } };
 const payments = load('src/lib/account/payments.ts', {
  '@/lib/sales-tax': load('src/lib/sales-tax.ts'), '@/lib/stripe-sales-tax': { ensureSalesTaxRate: async () => 'txr_test' }, '@/lib/constants': { SUBSCRIPTIONS_PAUSED: false }, 'server-only': {}, './plan-prices': {}, './subscription-checkout': subscriptionCheckout, './subscription-policy': subscriptionPolicy, '@/lib/minimum-order': minimum,
  './ordering-policy': { assertWeeklyOrderingOpen: async () => {} },
  '@/lib/supabase/server': { createAdminClient: () => db },
  './server': { siteOrigin: () => 'https://example.com', stripeClient: () => ({ checkout: { sessions: {
   create: async (input) => { request=input; return { id:'session',url:'https://checkout.example.com',expires_at:1800000000, amount_subtotal:16500,amount_total:17862,total_details:{amount_tax:1362} }; },
  } } }) },
 });
 await payments.createOrderCheckout('order','customer');
 const delivery = request.line_items.find(line => line.price_data.product_data.name === 'Delivery');
 const glass = request.line_items.find(line => line.price_data.unit_amount === 5000);
 assert.equal(delivery.price_data.unit_amount,1000);
 assert.equal(delivery.tax_rates[0],'txr_test');
 assert.equal(request.subscription_data.default_tax_rates[0],'txr_test');
 assert.equal(delivery.price_data.recurring.interval,'week');
 assert.equal(glass.price_data.recurring,undefined);
});
test('checkout minimum uses database prices instead of any browser amount', async () => {
 await assert.rejects(assertSelectionMinimum(database(), items(4)), /minimum food order/);
 await assertSelectionMinimum(database({ price: 900 }), items(5));
 await assert.rejects(assertSelectionMinimum(database({ fail: true }), items(6)), /verify meal prices/);
});
test('edits preserve original line prices only when the quantity is unchanged', async () => {
 const db = database({ price: 500, original: [{ meal_id: 'meal', meal_size_id: 'size', quantity: 6, unit_price_cents: 1000 }] });
 await assertSelectionMinimum(db, items(6), 'order');
 await assert.rejects(assertSelectionMinimum(db, items(5), 'order'), /minimum food order/);
});
test('unknown sizes and invalid quantities do not pass the server check', async () => {
 for (const quantity of [0, -1, 1.5, 1001]) await assert.rejects(assertSelectionMinimum(database(), items(quantity)), /whole-number/);
 await assert.rejects(assertSelectionMinimum(database(), [{ mealId: 'other', mealSizeId: 'size', quantity: 6 }]), /unavailable/);
});
test('existing Stripe checkouts cannot bypass the server food minimum', async () => {
 for (const subtotal of [4499, 4500, 5000, 5499]) {
  let stripeCalls = 0;
  const q = { select() { return q; }, eq() { return q; }, single: async () => ({ error: null, data: {
   id: 'order', status: 'pending', subtotal_cents: subtotal, total_cents: 6500,
   stripe_checkout_session_id: 'cs_existing', customer_change_id: null,
  } }) };
  const payments = load('src/lib/account/payments.ts', {
   '@/lib/sales-tax': load('src/lib/sales-tax.ts'), '@/lib/stripe-sales-tax': { ensureSalesTaxRate: async () => 'txr_test' }, '@/lib/constants': { SUBSCRIPTIONS_PAUSED: false }, 'server-only': {}, './plan-prices': {}, './subscription-checkout': subscriptionCheckout, './subscription-policy': subscriptionPolicy, '@/lib/minimum-order': minimum, './ordering-policy': { assertWeeklyOrderingOpen: async () => {} },
   '@/lib/supabase/server': { createAdminClient: () => ({ from: () => q }) },
   './server': { stripeClient: () => { stripeCalls++; return { checkout: { sessions: {
    retrieve: async () => ({ status: 'open', url: 'https://checkout.example.test' }),
   } } }; } },
  });
  if (subtotal < 4500) {
   await assert.rejects(payments.createOrderCheckout('order', 'customer'), /minimum food order/);
   assert.equal(stripeCalls, 0);
  } else {
   assert.equal(await payments.createOrderCheckout('order', 'customer'), 'https://checkout.example.test');
  }
 }
});
