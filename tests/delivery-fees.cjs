const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, overrides = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, Error, process: { env: { STRIPE_SECRET_KEY: 'test-only' } }, require(name) {
    return name in overrides ? overrides[name] : require(name);
  } });
  return exports;
}
const constants = load('src/lib/constants.ts');
const tax = load('src/lib/sales-tax.ts');
const minimum = load('src/lib/minimum-order.ts');
const subscriptionPolicy = load('src/lib/account/subscription-policy.ts');
const subscriptionCheckout = load('src/lib/account/subscription-checkout.ts', {
  'server-only': {}, '@/lib/supabase/server': {},
});

test('new one-time and subscription checkouts store zero delivery despite browser fee values', async () => {
  for (const mode of ['one_time', 'subscription']) {
    for (const browserFee of [0, 99999]) {
      let prepared;
      const q = { select() { return q; }, eq() { return q; }, update() { return q; }, not() { return q; }, limit() { return q; },
        single: async () => ({ data: { id: 'customer', customer_id: 'customer', delivery_fee_cents: 0, glass_fee_cents: 0, tax_cents: 0, total_cents: 6000 }, error: null }),
        then: resolve => Promise.resolve({ data: [], error: null }).then(resolve),
      };
      const db = { from: () => q, rpc: async (name, params) => {
        prepared = params;
        if (name === 'prepare_subscription_checkout') return { data: 'order', error: null };
        return { data: { order_id: 'order', subtotal_cents: 6000, delivery_fee_cents: params.p_delivery_fee_cents }, error: null };
      } };
      const { POST } = load('src/app/api/checkout/route.ts', {
        '@/lib/account/payments': { createOrderCheckout: async () => 'https://checkout.example.test' },
        '@/app/auth/after-auth': { afterAuth: async () => {} },
        '@/lib/account/subscription-access': {}, '@/lib/account/server': { stripeClient: () => ({}) },
        '@/lib/account/subscription-checkout': subscriptionCheckout,
        '@/lib/account/subscription-policy': subscriptionPolicy,
        '@/lib/account/stripe-subscriptions': { reconcileCustomerSubscriptions: async () => false }, '@/lib/minimum-order': minimum,
        '@/lib/account/minimum-order': { assertSelectionMinimum: async () => {} },
        '@/lib/account/ordering-policy': { assertWeeklyOrderingOpen: async () => {} },
        '@/lib/sales-tax': tax, '@/lib/constants': { ...constants, ORDERING_PAUSED: false, SUBSCRIPTIONS_PAUSED: false },
        'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
        '@/lib/supabase/server': { createAdminClient: () => db, createSessionClient: () => ({ auth: { getUser: async () => ({ data: { user: mode === 'subscription' ?
          { id: 'user', email: 'verified@example.test', email_confirmed_at: 'yes' } : null } }) } }) },
      });
      const uuid = '11111111-1111-4111-8111-111111111111';
      const result = await POST({ json: async () => ({ mode, checkoutPreparationId: uuid,
        subscriptionPlanId: mode === 'subscription' ? uuid : null,
        deliveryFeeCents: browserFee,
        customer: { name: 'Test Customer', email: 'test@example.test', address_line1: '12 Test Street', city: 'Durham', zip: '27701' },
        items: [{ mealId: uuid, mealSizeId: uuid, quantity: 6 }],
      }) });
      assert.equal(result.status, 200);
      assert.equal(prepared.p_delivery_fee_cents, 0);
      assert.equal(result.body.deliveryFeeCents, 0);
      if (mode === 'subscription') assert.equal(prepared.p_contact_email, 'verified@example.test');
    }
  }
});

test('Stripe omits delivery for new free-delivery orders and preserves saved historical fees', async () => {
  for (const orderType of ['one_time', 'subscription']) {
  for (const delivery of [0, 1000]) {
    let sent;
    const subtotal = 6000, glass = 5000;
    const base = subtotal + glass + delivery;
    const taxCents = tax.orderTaxCents([subtotal, glass, delivery]);
    const order = { id: 'order', status: 'pending', order_type: orderType, subtotal_cents: subtotal,
      subscription_checkout_guarded_at: new Date().toISOString(), glass_fee_cents: glass, delivery_fee_cents: delivery, tax_rate_bps: 825, total_cents: base + taxCents };
    const db = { from(table) {
      const q = { select() { return q; }, eq() { return q; }, update() { return q; }, not() { return q; }, limit() { return q; },
        single: async () => ({ data: table === 'orders' ? order : { email: 'test@example.test', auth_user_id: 'user' }, error: null }),
        then: resolve => Promise.resolve({ data: table === 'subscriptions' ? [] : [order], error: null }).then(resolve),
      }; return q;
    } };
    const payments = load('src/lib/account/payments.ts', {
      '@/lib/constants': { SUBSCRIPTIONS_PAUSED: false }, 'server-only': {}, './plan-prices': {},
      './subscription-checkout': subscriptionCheckout, './subscription-policy': subscriptionPolicy, '@/lib/minimum-order': minimum,
      '@/lib/sales-tax': tax, '@/lib/stripe-sales-tax': { ensureSalesTaxRate: async () => 'txr_test' },
      './ordering-policy': { assertWeeklyOrderingOpen: async () => {} },
      '@/lib/supabase/server': { createAdminClient: () => db },
      './server': { siteOrigin: () => 'https://example.test', stripeClient: () => ({ checkout: { sessions: { create: async input => {
        sent = input;
        return { id: 'session', url: 'https://checkout.example.test', expires_at: 1800000000,
          amount_subtotal: base, amount_total: base + taxCents, total_details: { amount_tax: taxCents } };
      } } } }) },
    });
    await payments.createOrderCheckout('order', 'customer');
    const line = sent.line_items.find(item => item.price_data.product_data.name === 'Delivery');
    assert.equal(Boolean(line), delivery > 0);
    if (line) assert.equal(line.price_data.unit_amount, delivery);
    assert.equal(sent.mode, orderType === 'subscription' ? 'subscription' : 'payment');
  }
  }
});

 test('holiday delivery still costs $10 and pickup remains free', () => {
  const { holidayQuote, HOLIDAY_DRAFT_SETTINGS } = load('src/lib/holiday-menu.ts', { './sales-tax': tax });
  assert.equal(constants.DELIVERY_FEE_CENTS, 1000);
  assert.equal(holidayQuote(HOLIDAY_DRAFT_SETTINGS, 18, false, true).deliveryCents, 1000);
  assert.equal(holidayQuote(HOLIDAY_DRAFT_SETTINGS, 18, false, false).deliveryCents, 0);
});

test('subscription checkout requires verified sign-in and stops if Stripe finds an existing plan', async () => {
  const uuid = '11111111-1111-4111-8111-111111111111';
  const verified = { id: 'user', email: 'verified@example.test', email_confirmed_at: 'yes' };
  for (const [user, paused] of [[null, false], [{ ...verified, email_confirmed_at: null }, false], [verified, false], [verified, true]]) {
    let stripeChecks = 0;
    const q = { select() { return q; }, eq() { return q; }, not() { return q; },
      limit: async () => ({ data: [], error: null }),
      single: async () => ({ data: { id: 'customer' }, error: null }),
    };
    const { POST } = load('src/app/api/checkout/route.ts', {
      '@/lib/account/payments': { createOrderCheckout() { assert.fail('Should not open payment'); } },
      '@/app/auth/after-auth': { afterAuth: async () => {} },
      '@/lib/account/subscription-access': {}, '@/lib/account/server': { stripeClient: () => ({}) },
      '@/lib/account/subscription-checkout': subscriptionCheckout,
      '@/lib/account/subscription-policy': subscriptionPolicy,
      '@/lib/account/stripe-subscriptions': {
        reconcileCustomerSubscriptions: async () => { stripeChecks++; return true; },
      },
      '@/lib/minimum-order': minimum, '@/lib/account/minimum-order': {},
      '@/lib/account/ordering-policy': { assertWeeklyOrderingOpen: async () => {} },
      '@/lib/sales-tax': tax, '@/lib/constants': { ...constants, ORDERING_PAUSED: false, SUBSCRIPTIONS_PAUSED: paused },
      'next/server': { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
      '@/lib/supabase/server': {
        createAdminClient: () => ({ from: () => q, rpc() { assert.fail('Should not reserve checkout'); } }),
        createSessionClient: () => ({ auth: { getUser: async () => ({ data: { user } }) } }),
      },
    });
    const result = await POST({ json: async () => ({
      mode: 'subscription', checkoutPreparationId: uuid, subscriptionPlanId: uuid,
      customer: { name: 'Customer', email: 'other@example.test', address_line1: '12 Test Street', city: 'Durham', zip: '27701' },
      items: [{ mealId: uuid, mealSizeId: uuid, quantity: 6 }],
    }) });
    if (paused) {
      assert.equal(result.status, 400);
      assert.equal(result.body.error, constants.PLAN_NOTICE);
      assert.equal(stripeChecks, 0);
      continue;
    }
    assert.equal(result.status, user === verified ? 409 : 401);
    assert.equal(stripeChecks, user === verified ? 1 : 0);
    assert.equal(result.body.redirect, user === verified ? '/account#subscriptions' : '/login?redirect=/checkout');
  }
});
