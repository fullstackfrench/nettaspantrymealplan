const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const vm = require('node:vm');

function load(path, globals) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports, ...globals });
  return exports;
}

function check(customers, credits = [], error = null) {
  const admin = {
    from(table) {
      return {
        select() { return this; },
        ilike(field, value) {
          assert.equal(value, 'a\\_b\\%@example.test');
          return this;
        },
        eq(field, value) { assert.equal(value, 'a_b%@example.test'); return this; },
        limit() { return { data: table === 'customers' ? customers : credits, error }; },
      };
    },
  };
  return load('src/app/checkout/account-check.ts', {
    require(name) {
      if (name === 'next/headers') return { headers: () => ({ get: () => 'client' }) };
      return { createAdminClient: () => admin };
    },
  }).checkCheckoutEmail;
}

const email = '  A_B%@Example.Test ';
test('guest email lookup distinguishes linked accounts, guest records and deposits', async () => {
  assert.equal(await check([])(email), 'guest');
  assert.equal(await check([{ auth_user_id: null }])(email), 'guest');
  assert.equal(await check([{ auth_user_id: 'linked' }])(email), 'account');
  assert.equal(await check([{ glass_fee_paid_at: 'paid' }])(email), 'signin');
  assert.equal(await check([], [{ email }])(email), 'signin');
  assert.equal(await check([], [], Error('offline'))(email), 'unknown');
  assert.equal(await check([])('invalid'), 'unknown');
});

test('repeated requests stop returning account hints', async () => {
  const lookup = check([{ auth_user_id: 'linked' }]);
  for (let i = 0; i < 10; i++) assert.equal(await lookup(email), 'account');
  assert.equal(await lookup(email), 'unknown');
});

test('sign-in return restores one-time cart once and keeps email out of browser storage', () => {
  let stored;
  const sessionStorage = {
    getItem: () => stored, setItem: (_, value) => { stored = value; }, removeItem: () => { stored = null; },
  };
  const module = () => load('src/lib/checkout-return.ts', { sessionStorage });
  const start = module();
  start.rememberCheckout([{ kind: 'one_time', quantity: 2, display: { unitPriceCents: 500 } }], email);
  assert.equal(start.checkoutEmail(), email);
  assert.ok(!stored.includes(email));
  const afterRedirect = module();
  assert.equal(afterRedirect.takeCheckoutCart().lines[0].quantity, 2);
  assert.equal(afterRedirect.takeCheckoutCart(), null);
});

test('subscription signup restores the selected plan and meals together, never as a guest order', () => {
  let stored;
  const sessionStorage = {
    getItem: () => stored, setItem: (_, value) => { stored = value; }, removeItem: () => { stored = null; },
  };
  const cart = load('src/lib/checkout-return.ts', { sessionStorage });
  const plan = { id: 'weekly-8', name: 'Weekly 8', includedCredits: 8, priceCents: 10500 };
  const lines = ['side', 'entree'].map(subscriptionKind => ({
    kind: 'subscription', subscriptionKind, quantity: 4, display: {},
  }));
  cart.rememberCheckout(lines, '', plan);
  const restored = cart.takeCheckoutCart();
  assert.equal(restored.plan.id, plan.id);
  assert.equal(restored.lines.length, 2);
  assert.equal(restored.lines[1].subscriptionKind, 'entree');
  assert.equal(cart.takeCheckoutCart(), null);
  cart.rememberCheckout(lines, '');
  assert.equal(cart.takeCheckoutCart(), null);
  cart.rememberCheckout(lines, '', plan);
  stored = JSON.stringify({ ...JSON.parse(stored), expires: Date.now() - 1 });
  assert.equal(cart.takeCheckoutCart(), null);
});
