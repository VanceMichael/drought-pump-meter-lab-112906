import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecords } from '../tools/records.mjs';
import { buildLedger, roundToFen, settleBackup } from '../tools/ledger.mjs';

test('真实资料：分段归属、预付去向、待查与待补资料', async () => {
    const ledger = buildLedger(await loadRecords());
    const [h17, h18, h29] = ledger.homes;

    // h-17：接管双方确认，11:00 前井站、之后管网
    assert.equal(h17.responsibility.current, 'grid');
    assert.equal(h17.responsibility.since, '2026-12-03T11:00+08:00');
    assert.deepEqual(
        h17.charges.map(c => [c.station, c.liters, c.amount]),
        [['well', 1200, 300], ['grid', 530, 111]]);
    // 编号 33 在两站不同装表周期是不同的表，各自独立起算
    assert.deepEqual(h17.segments.map(s => s.liters), [1200, 530]);
    // 代供时段只作注记，家庭仍只按服务合同缴一笔
    assert.equal(h17.segments[1].backup.sender, 'well');
    assert.deepEqual(h17.segments[1].backup.evidence, ['tank-3', 'tank-4']);
    // 可转预付 12000 分：300 直扣井站账，111 转抵管网账，余 11589
    assert.equal(h17.credits[0].remaining, 11589);
    assert.deepEqual(
        h17.credits[0].applied.map(a => [a.toStation, a.amount, a.via]),
        [['well', 300, 'direct'], ['grid', 111, 'transfer']]);
    assert.deepEqual(h17.payable, []);

    // h-18：接管仅原站确认，全期不能归给最后上报的管网
    assert.equal(h18.responsibility.status, 'pending-confirmation');
    assert.equal(h18.responsibility.contractual, 'well');
    assert.equal(h18.charges.length, 0);
    // 已付凭据保留可核，但缺表底对不上，列入待查
    assert.equal(h18.payments[0].status, 'recorded');
    assert.ok(h18.investigations.some(i => i.type === 'payment-unverified' && i.evidence.includes('pay-18')));
    // 需要哪方补资料
    assert.ok(h18.requests.some(r => r.party === 'grid'));
    assert.ok(h18.requests.some(r => r.party === 'well'));

    // h-29：无任何服务记录，不影响其他户结算
    assert.equal(h29.responsibility.status, 'none');
    assert.equal(h29.charges.length, 0);

    // 站际：west 按出入站一致部分 1370 升结算，差 330 升待查；east 水路未确认不结算
    assert.deepEqual(
        ledger.interStation.receivables.map(r => [r.payer, r.payee, r.liters, r.amount]),
        [['grid', 'well', 1370, 178]]);
    assert.ok(ledger.interStation.investigations.some(i => i.type === 'backup-mismatch' && i.disputedLiters === 330));
    assert.ok(ledger.interStation.investigations.some(i => i.type === 'backup-unconfirmed' && i.evidence.includes('tank-6')));
});

test('站际结算只按双方确认的换装单，不凑家庭用量', async () => {
    const ledger = buildLedger(await loadRecords());
    const [receivable] = ledger.interStation.receivables;
    assert.ok(receivable.evidence.every(id => id.startsWith('tank-')));
    // 家庭账单与站际应收各自独立：h-17 两站合计 1730 升，站际按 1370 升
    const h17 = ledger.homes.find(h => h.home === 'h-17');
    assert.equal(h17.charges.reduce((sum, c) => sum + c.liters, 0), 1730);
    assert.equal(receivable.liters, 1370);
});

test('按实际升数换算后四舍五入到分', () => {
    assert.equal(roundToFen(1200, 25), 300);
    assert.equal(roundToFen(530, 21), 111);
    assert.equal(roundToFen(1370, 13), 178);
    assert.equal(roundToFen(50, 1), 1);
    assert.equal(roundToFen(49, 1), 0);
});

test('换表编号相同只在同站同周期指同一表，换表链首尾相接', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-7', zone: 'west', label: '合成7号' }],
        handover: [],
        meters: [
            { id: 's1', home: 'h-7', station: 'well', number: 7, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 100 },
            { id: 's2', home: 'h-7', station: 'well', number: 7, cycle: 'c1', at: '2026-12-03T10:00+08:00', amount: 160 },
            { id: 's3', home: 'h-7', station: 'well', number: 7, cycle: 'c2', at: '2026-12-03T10:00+08:00', amount: 20 },
            { id: 's4', home: 'h-7', station: 'well', number: 7, cycle: 'c2', at: '2026-12-03T12:00+08:00', amount: 95 },
        ],
        terms: [{ id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' }],
        balance: [],
        'backup-deliveries': [],
    });
    const home = ledger.homes[0];
    // (160-100) + (95-20) = 135 升，跨周期不倒退、不转人工
    assert.equal(home.charges[0].liters, 135);
    assert.equal(home.charges[0].amount, 34);
    assert.equal(home.investigations.length, 0);
});

test('同表读数倒退且无换表或报修记载时转人工，该段不成单', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-4', zone: 'west', label: '合成4号' }],
        handover: [],
        meters: [
            { id: 'r1', home: 'h-4', station: 'well', number: 9, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 1000 },
            { id: 'r2', home: 'h-4', station: 'well', number: 9, cycle: 'c1', at: '2026-12-03T12:00+08:00', amount: 900 },
        ],
        terms: [{ id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' }],
        balance: [],
        'backup-deliveries': [],
    });
    const home = ledger.homes[0];
    assert.equal(home.charges.length, 0);
    assert.equal(home.pendingSegments[0].reason, 'manual-review');
    assert.ok(home.investigations.some(i => i.type === 'reading-regression' && i.evidence.join(',') === 'r1,r2'));
    assert.ok(home.requests.some(r => r.party === 'well'));
});

test('接管未双方确认时，新站即使有完整读数对也不成账', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-5', zone: 'west', label: '合成5号' }],
        handover: [{ id: 'hf-5', home: 'h-5', old: 'well', new: 'grid', fromAt: '2026-12-03T11:00+08:00', approval: 'old-only' }],
        meters: [
            { id: 'g1', home: 'h-5', station: 'grid', number: 3, cycle: 'c1', at: '2026-12-03T11:00+08:00', amount: 100 },
            { id: 'g2', home: 'h-5', station: 'grid', number: 3, cycle: 'c1', at: '2026-12-03T14:00+08:00', amount: 400 },
        ],
        terms: [
            { id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' },
            { id: 'tg', payer: 'resident', payee: 'grid', purpose: 'household', costPerUnit: 21, scope: 'west' },
        ],
        balance: [],
        'backup-deliveries': [],
    });
    const home = ledger.homes[0];
    assert.equal(home.responsibility.status, 'pending-confirmation');
    assert.equal(home.charges.length, 0);
    assert.ok(home.requests.some(r => r.party === 'grid'));
    assert.ok(home.requests.some(r => r.party === 'well'));
});

test('新站有效时段前的读数不计入，缺边界的段不成单但不拖累别的段', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-8', zone: 'west', label: '合成8号' }],
        handover: [{ id: 'hf-8', home: 'h-8', old: 'well', new: 'grid', fromAt: '2026-12-03T11:00+08:00', approval: 'both' }],
        meters: [
            { id: 'w1', home: 'h-8', station: 'well', number: 1, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 0 },
            { id: 'w2', home: 'h-8', station: 'well', number: 1, cycle: 'c1', at: '2026-12-03T11:00+08:00', amount: 400 },
            { id: 'g1', home: 'h-8', station: 'grid', number: 2, cycle: 'c1', at: '2026-12-03T10:00+08:00', amount: 50 },
            { id: 'g2', home: 'h-8', station: 'grid', number: 2, cycle: 'c1', at: '2026-12-03T14:00+08:00', amount: 260 },
        ],
        terms: [
            { id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' },
            { id: 'tg', payer: 'resident', payee: 'grid', purpose: 'household', costPerUnit: 21, scope: 'west' },
        ],
        balance: [],
        'backup-deliveries': [],
    });
    const home = ledger.homes[0];
    // 井站段边界齐全照常成单；管网 10:00 的读数在有效时段前，缺 11:00 边界先不成单
    assert.deepEqual(home.charges.map(c => [c.station, c.amount]), [['well', 100]]);
    assert.ok(home.pendingSegments.some(s => s.station === 'grid' && s.reason === 'missing-boundary'));
    assert.ok(home.requests.some(r => r.party === 'grid'));
});

test('不可转预付不跨站抵扣，缺口列入能付的款', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-6', zone: 'west', label: '合成6号' }],
        handover: [{ id: 'hf-6', home: 'h-6', old: 'well', new: 'grid', fromAt: '2026-12-03T11:00+08:00', approval: 'both' }],
        meters: [
            { id: 'w1', home: 'h-6', station: 'well', number: 1, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 0 },
            { id: 'w2', home: 'h-6', station: 'well', number: 1, cycle: 'c1', at: '2026-12-03T11:00+08:00', amount: 400 },
            { id: 'g1', home: 'h-6', station: 'grid', number: 2, cycle: 'c1', at: '2026-12-03T11:00+08:00', amount: 0 },
            { id: 'g2', home: 'h-6', station: 'grid', number: 2, cycle: 'c1', at: '2026-12-03T14:00+08:00', amount: 200 },
        ],
        terms: [
            { id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' },
            { id: 'tg', payer: 'resident', payee: 'grid', purpose: 'household', costPerUnit: 21, scope: 'west' },
        ],
        balance: [{ id: 'c1', home: 'h-6', amount: 150, station: 'well', kind: 'credit', transferable: false }],
        'backup-deliveries': [],
    });
    const home = ledger.homes[0];
    assert.deepEqual(home.charges.map(c => c.amount), [100, 42]);
    assert.deepEqual(home.credits[0].applied, [{ charge: 'chg-h-6-1', toStation: 'well', amount: 100, via: 'direct' }]);
    assert.equal(home.credits[0].remaining, 50);
    assert.deepEqual(home.payable, [{ charge: 'chg-h-6-2', station: 'grid', amount: 42 }]);
});

test('正式账已付后补来表底：原付款保留可核，差异生成待确认补扣或可退', () => {
    const base = {
        houses: [{ id: 'h-3', zone: 'west', label: '合成3号' }],
        handover: [],
        meters: [
            { id: 'w1', home: 'h-3', station: 'well', number: 5, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 1000 },
            { id: 'w2', home: 'h-3', station: 'well', number: 5, cycle: 'c1', at: '2026-12-03T12:00+08:00', amount: 2000 },
        ],
        terms: [{ id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'west' }],
        'backup-deliveries': [],
    };
    // 重算 250 分，已付 200 分 → 待确认补扣 50 分
    const underpaid = buildLedger({
        ...base,
        balance: [{ id: 'p1', home: 'h-3', amount: 200, station: 'well', kind: 'payment', transferable: false }],
    });
    const home = underpaid.homes[0];
    assert.equal(home.charges[0].amount, 250);
    assert.equal(home.payments[0].status, 'recorded');
    assert.deepEqual(home.adjustments, [{
        kind: 'supplementary',
        station: 'well',
        amount: 50,
        status: 'pending-confirmation',
        evidence: ['p1', 'chg-h-3-1'],
    }]);
    assert.deepEqual(home.payable, []);
    // 已付 300 分 → 待确认可退 50 分
    const overpaid = buildLedger({
        ...base,
        balance: [{ id: 'p2', home: 'h-3', amount: 300, station: 'well', kind: 'payment', transferable: false }],
    });
    assert.deepEqual(overpaid.homes[0].adjustments, [{
        kind: 'refundable',
        station: 'well',
        amount: 50,
        status: 'pending-confirmation',
        evidence: ['p2', 'chg-h-3-1'],
    }]);
});

test('代供情况未知不妨碍已查清归属的家庭用量结算', () => {
    const ledger = buildLedger({
        houses: [{ id: 'h-9', zone: 'east', label: '合成9号' }],
        handover: [],
        meters: [
            { id: 'w1', home: 'h-9', station: 'well', number: 4, cycle: 'c1', at: '2026-12-03T08:00+08:00', amount: 0 },
            { id: 'w2', home: 'h-9', station: 'well', number: 4, cycle: 'c1', at: '2026-12-03T12:00+08:00', amount: 200 },
        ],
        terms: [{ id: 'tw', payer: 'resident', payee: 'well', purpose: 'household', costPerUnit: 25, scope: 'east' }],
        balance: [],
        'backup-deliveries': [
            { id: 't1', sender: 'well', receiver: 'grid', zone: 'east', from: '09:00', until: '10:00', liters: 700, kind: 'dispatch' },
        ],
    });
    // 家庭段照常成单
    assert.equal(ledger.homes[0].charges[0].amount, 50);
    // 只有出站记录的代供不结算，列入待查
    assert.equal(ledger.interStation.receivables.length, 0);
    assert.ok(ledger.interStation.investigations.some(i => i.type === 'backup-unconfirmed'));
});

test('出入站一致的代供按代供单价结算，与家庭账互不重入', () => {
    const { receivables, investigations } = settleBackup(
        [
            { id: 't1', sender: 'well', receiver: 'grid', zone: 'west', from: '11:20', until: '11:55', liters: 900, kind: 'dispatch' },
            { id: 't2', sender: 'well', receiver: 'grid', zone: 'west', from: '11:20', until: '11:55', liters: 900, kind: 'received' },
        ],
        [{ id: 'tb', payer: 'grid', payee: 'well', purpose: 'backup', costPerUnit: 13, scope: 'west' }]);
    assert.deepEqual(receivables.map(r => [r.payer, r.payee, r.liters, r.amount]), [['grid', 'well', 900, 117]]);
    assert.equal(investigations.length, 0);
});
