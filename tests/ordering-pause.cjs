const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function loadPaused(file) {
  const exports = {};
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, {
    exports,
    require(name) {
      if (name === '@/lib/constants') return { ORDERING_PAUSED: true, ORDERING_NOTICE: 'Closed' };
      if (name === 'next/server') return { NextResponse: { json: (body, options) => ({ body, ...options }) } };
      return {};
    },
  });
  return exports;
}

for (const route of ['checkout', 'holiday/checkout']) {
  test(`paused ${route} rejects requests before reserving an order`, async () => {
    const { POST } = loadPaused(`src/app/api/${route}/route.ts`);
    const response = await POST({});
    assert.equal(response.status, 403);
    assert.equal(response.body.error, 'Closed');
  });
}

test('paused ordering blocks account payment retries before accessing Stripe', async () => {
  const { createOrderCheckout } = loadPaused('src/lib/account/payments.ts');
  await assert.rejects(createOrderCheckout('order', 'customer'), /Closed/);
});
