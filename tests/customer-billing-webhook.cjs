const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  vm = require('node:vm'),
  ts = require('typescript');
let event,
  processed = new Set(),
  applied = [];
const change = {
  id: 'change-1',
  stripe_checkout_session_id: 'cs_expected',
  old_total_cents: 2000,
  new_total_cents: 3000,
};
const admin = {
  from(table) {
    let values, filterId;
    const q = {
      select() {
        return q;
      },
      eq(key, value) {
        if (key === 'stripe_event_id') filterId = value;
        return q;
      },
      upsert(row) {
        values = row;
        filterId = row.stripe_event_id;
        return q;
      },
      update(row) {
        values = row;
        return q;
      },
      single: async () => ({ data: change, error: null }),
      maybeSingle: async () => ({
        data: processed.has(filterId)
          ? { processing_status: 'processed' }
          : null,
        error: null,
      }),
      then(resolve) {
        if (values?.processing_status === 'processed') processed.add(filterId);
        return Promise.resolve({ data: null, error: null }).then(resolve);
      },
    };
    return q;
  },
  rpc: async (name, args) => {
    applied.push({ name, args });
    return { data: null, error: null };
  },
};
const exportsObject = {};
vm.runInNewContext(
  ts.transpileModule(
    fs.readFileSync(
      path.join(__dirname, '../src/app/api/stripe/webhook/route.ts'),
      'utf8',
    ),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText,
  {
    exports: exportsObject,
    require(name) {
      if (name === 'next/server')
        return {
          NextResponse: {
            json: (data, options) =>
              new Response(JSON.stringify(data), options),
          },
        };
      if (name === 'next/cache') return { revalidatePath() {} };
      if (name.includes('supabase/server'))
        return { createAdminClient: () => admin };
      if (name.includes('account/server'))
        return {
          stripeClient: () => ({
            subscriptions: { retrieve: async () => ({metadata:{sales_tax_bps:'825'}}) },
            invoices: {
              retrieve: async id => ({
                id, currency:'usd', billing_reason:'subscription_cycle',
                subscription:id === 'in_nested' ? 'sub_nested' : null,
                payment_intent:'pi_nested', amount_paid:12449, total_tax_amounts:[{amount:949}],
              }),
              listLineItems: async () => ({data:[
              {amount:10500,price:{product:'prod_meal'}},
              {amount:1000,price:{product:'prod_delivery'}},
            ]}) },
            products: { retrieve: async id => ({id,metadata:{charge_type:id==='prod_delivery'?'delivery':'food'}}) },
            webhooks: {
              constructEvent(_body, signature) {
                if (signature === 'bad') throw new Error('Invalid signature');
                return event;
              },
            },
          }),
        };
      return {};
    },
    process: { env: { STRIPE_WEBHOOK_SECRET: 'test-secret' } },
    console: { error() {} },
    Date,
  },
);
function request(signature = 'valid') {
  return new Request('https://example.test/api/stripe/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body: 'event',
  });
}
function session(amount, sessionId = 'cs_expected') {
  return {
    type: 'checkout.session.completed',
    id: 'evt_' + amount + '_' + sessionId,
    data: {
      object: {
        id: sessionId,
        payment_status: 'paid',
        currency: 'usd',
        amount_total: amount,
        metadata: { order_change_id: 'change-1' },
      },
    },
  };
}
test('unsigned webhook cannot mutate orders', async () => {
  applied = [];
  assert.equal((await exportsObject.POST(request('bad'))).status, 400);
  assert.equal(applied.length, 0);
});
test('adjustment amount and session must match the reserved change', async () => {
  applied = [];
  event = session(999);
  assert.equal((await exportsObject.POST(request())).status, 500);
  event = session(1000, 'cs_wrong');
  assert.equal((await exportsObject.POST(request())).status, 500);
  assert.equal(applied.length, 0);
});
test('paid adjustment applies once despite duplicate webhook delivery', async () => {
  applied = [];
  event = session(1000);
  assert.equal((await exportsObject.POST(request())).status, 200);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].name, 'finish_customer_order_change');
  assert.equal((await exportsObject.POST(request())).status, 200);
  assert.equal(applied.length, 1);
});
test('renewal saves Stripe tax and delivery separately and ignores duplicate events', async () => {
  applied=[];
  event={id:'evt_invoice_tax',type:'invoice.paid',data:{object:{id:'in_tax',subscription:'sub_tax',
    billing_reason:'subscription_cycle',currency:'usd',payment_intent:'pi_tax',amount_paid:12449,
    total_tax_amounts:[{amount:949}]}}};
  assert.equal((await exportsObject.POST(request())).status,200);
  assert.equal(applied.length,1);
  assert.equal(applied[0].name,'record_customer_subscription_invoice');
  assert.equal(applied[0].args.p_tax_cents,949);
  assert.equal(applied[0].args.p_delivery_cents,1000);
  assert.equal(applied[0].args.p_tax_rate_bps,825);
  assert.equal((await exportsObject.POST(request())).status,200);
  assert.equal(applied.length,1);
});

test('renewals with nested subscription details use the pinned invoice format', async () => {
  applied = [];
  event = { id: 'evt_nested', type: 'invoice.paid', data: { object: {
    id: 'in_nested', currency: 'usd', billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: 'sub_nested' } },
  } } };
  assert.equal((await exportsObject.POST(request())).status, 200);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].args.p_stripe_subscription_id, 'sub_nested');
  assert.equal(applied[0].args.p_payment_intent_id, 'pi_nested');
  assert.equal(applied[0].args.p_tax_cents, 949);
});

test('unresolved renewal stays retryable', async () => {
  applied = [];
  event = { id: 'evt_missing', type: 'invoice.paid', data: { object: {
    id: 'in_missing', currency: 'usd', billing_reason: 'subscription_cycle',
  } } };
  assert.equal((await exportsObject.POST(request())).status, 500);
  assert.equal(processed.has(event.id), false);
  assert.equal(applied.length, 0);
});

test('only fully credited paid cycles create zero-dollar orders', async () => {
  const cycle = {
    currency: 'usd', subscription: 'sub_credit', billing_reason: 'subscription_cycle',
    status: 'paid', amount_paid: 0, amount_remaining: 0, subtotal: 10500, total: 0,
    total_discount_amounts: [{ amount: 10500 }], total_tax_amounts: [],
  };
  for (const [id, changes, expected] of [
    ['discount', {}, 1],
    ['balance', { total: 11366, starting_balance: -11366, total_discount_amounts: [],
      total_tax_amounts: [{ amount: 866 }] }, 1],
    ['trial', { subtotal: 0, total_discount_amounts: [] }, 0],
    ['update', { billing_reason: 'subscription_update' }, 0],
    ['open', { status: 'open' }, 0],
    ['uncredited', { total_discount_amounts: [] }, 0],
  ]) {
    applied = [];
    event = { id: 'evt_' + id, type: 'invoice.paid',
      data: { object: { ...cycle, id: 'in_' + id, ...changes } } };
    assert.equal((await exportsObject.POST(request())).status, 200);
    assert.equal(applied.length, expected, id);
    if (expected) {
      assert.equal(applied[0].args.p_credited_cycle, true);
      assert.equal(applied[0].args.p_amount, 0);
      assert.equal(applied[0].args.p_tax_cents, 0);
      assert.equal(applied[0].args.p_delivery_cents, 0);
      assert.equal(applied[0].args.p_payment_intent_id, null);
    }
  }
});
