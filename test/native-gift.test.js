const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

// The fixture records ESC/POS calls without loading Electron or an OS printer driver.
const originalLoad = Module._load;
let buildThermalReceipt;
try {
  Module._load = function (name, ...args) {
    if (['electron', 'express', 'body-parser', 'ws', 'cors', 'node-thermal-printer',
      '@thesusheer/electron-printer'].includes(name)) return {};
    return originalLoad.call(this, name, ...args);
  };
  ({ buildThermalReceipt } = require('../printer-api'));
} finally {
  Module._load = originalLoad;
}

for (const width of [32, 44]) {
  test('native gift and standard receipts at ' + width + ' columns', async () => {
    const sale = { invoiceNumber: 'T-1', createdAt: '2026-12-01T06:00:00Z',
      customer: { addresses: [{ addressLine: 'Gulshan' }, { addressLine: 'Bashundhara' }] },
      sendingAddress: { area: { label: 'Bashundhara' } },
      items: [{ itemName: 'Cake', quantity: 2, unitPrice: 3567 }],
      scheduledDelivery: '3 Dec 2026', helpline: '01790890770',
      notes: [{ visibleOnInvoice: true, text: 'Write Happy Birthday' }] };
    const totals = { totalQuantity: 2, subtotal: 7134, grandTotal: 7134, charges: [], payments: [] };
    async function render(gift) {
      const calls = [];
      const printer = new Proxy({ config: { width } }, { get(target, key) {
        return key in target ? target[key] : (...args) => calls.push([key, ...args]);
      } });
      await buildThermalReceipt(printer, sale, gift ? undefined : totals, gift);
      assert.deepEqual(calls[0], ['bold', true]);
      assert.deepEqual(calls.at(-1), ['cut']);
      return JSON.stringify(calls);
    }
    const gift = await render(true);
    assert.match(gift, /Order as gift/);
    assert.match(gift, /Cake +2/);
    assert.match(gift, /Scheduled Delivery/);
    assert.match(gift, /Write Happy Birthday/);
    assert.doesNotMatch(gift, /Subtotal|TOTAL|Rate|Amount|3,567|7,134/);
    const standard = await render(false);
    for (const receipt of [gift, standard]) {
      assert.match(receipt, /Address: Bashundhara/);
      assert.doesNotMatch(receipt, /Gulshan/);
    }
    delete sale.sendingAddress;
    assert.match(await render(false), /Address: Gulshan/);
    assert.match(standard, /TOTAL/);
    assert.match(standard, /7,134/);
    assert.doesNotMatch(standard, /as gift/);
  });
}
