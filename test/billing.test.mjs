import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { openBilling } from '../tools/billing.mjs';

test('账单接口按户号提供责任方、能付的款、已预付去向和待补资料', async t => {
    const server = await openBilling();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;

    const list = await fetch(base + '/homes');
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), ['h-17', 'h-18', 'h-29']);
    const entry = await fetch(base + '/');
    assert.deepEqual(await entry.json(), ['h-17', 'h-18', 'h-29']);

    const h17 = await (await fetch(base + '/homes/h-17')).json();
    assert.equal(h17.responsibility.current, 'grid');
    assert.deepEqual(h17.charges.map(c => [c.station, c.amount]), [['well', 300], ['grid', 111]]);
    assert.equal(h17.credits[0].remaining, 11589);
    assert.deepEqual(h17.payable, []);

    const h18 = await (await fetch(base + '/homes/h-18')).json();
    assert.equal(h18.responsibility.status, 'pending-confirmation');
    assert.ok(h18.requests.length > 0);

    const recon = await (await fetch(base + '/reconciliation')).json();
    assert.deepEqual(recon.receivables.map(r => [r.payer, r.payee, r.amount]), [['grid', 'well', 178]]);
    assert.ok(recon.investigations.length > 0);

    const missing = await fetch(base + '/homes/h-99');
    assert.equal(missing.status, 404);
    const write = await fetch(base + '/homes', { method: 'POST' });
    assert.equal(write.status, 405);
});
