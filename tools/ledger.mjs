// 把接管单、实际服务区和供水账单接起来。
// 纯函数核心：不读时钟、不含随机数，同一批来源记录永远算出同一份账，
// 接管员、抄表端和付款核对可以并行工作，每条结论都带来源记录标识。

const RESIDENT = 'resident';
const HOUSEHOLD = 'household';
const BACKUP = 'backup';

// costPerUnit 是每百升的分数；每一收费条目按实际升数换算后四舍五入到分。
export function roundToFen(liters, costPerUnit) {
    return Math.round((liters * costPerUnit) / 100);
}

function normalize(input) {
    const plain = input instanceof Map
        ? Object.fromEntries([...input].map(([name, stream]) => [name, stream.records]))
        : input;
    return {
        houses: plain.houses ?? [],
        handover: plain.handover ?? [],
        meters: plain.meters ?? [],
        terms: plain.terms ?? [],
        balance: plain.balance ?? [],
        deliveries: plain['backup-deliveries'] ?? [],
    };
}

// 换表编号相同，只有在自己的站点和装表周期内才指同一表。
const meterKey = row => `${row.station}#${row.number}#${row.cycle}`;
const pairId = (a, b) => `${a.id}|${b.id}`;

// 同一户同一站在 [t0, t1] 的用量。
// 边界必须都有确切读数（户表或临时水罐换装单），换表链按时间首尾相接累加；
// 缺边界、链有缺口、表计并行或踩到倒退读数，都先不成单。
function usageBetween(series, t0, t1, tainted) {
    if (!series.some(r => r.time === t0) || !series.some(r => r.time === t1)) {
        return { ok: false, reason: 'missing-boundary' };
    }
    const byKey = new Map();
    for (const r of series) {
        const key = meterKey(r);
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(r);
    }
    const pairs = [];
    for (const list of byKey.values()) {
        for (let i = 0; i + 1 < list.length; i++) {
            const a = list[i];
            const b = list[i + 1];
            if (a.time >= t0 && b.time <= t1) pairs.push({ a, b });
        }
    }
    pairs.sort((x, y) => x.a.time - y.a.time);
    let cursor = t0;
    let liters = 0;
    const evidence = [];
    for (const { a, b } of pairs) {
        if (b.time <= cursor) return { ok: false, reason: 'overlap', evidence: [a.id, b.id] };
        if (a.time > cursor) return { ok: false, reason: 'gap', evidence: [a.id, b.id] };
        if (a.time < cursor) return { ok: false, reason: 'overlap', evidence: [a.id, b.id] };
        if (tainted.has(pairId(a, b))) return { ok: false, reason: 'manual-review', evidence: [a.id, b.id] };
        liters += b.amount - a.amount;
        evidence.push(a.id, b.id);
        cursor = b.time;
    }
    if (cursor !== t1) return { ok: false, reason: 'gap' };
    return { ok: true, liters, evidence: [...new Set(evidence)] };
}

function stationAt(points, t) {
    let station = points[0].station;
    for (const p of points) {
        if (p.at <= t) station = p.station;
    }
    return station;
}

function buildHomeLedger(home, data, routes) {
    const readings = data.meters
        .filter(row => row.home === home.id)
        .map(row => ({ ...row, time: Date.parse(row.at) }))
        .sort((a, b) => a.time - b.time);
    const handovers = data.handover.filter(row => row.home === home.id);
    const confirmed = handovers
        .filter(row => row.approval === 'both')
        .sort((a, b) => Date.parse(a.fromAt) - Date.parse(b.fromAt));
    const unconfirmed = handovers.filter(row => row.approval !== 'both');

    const segments = [];
    const pendingSegments = [];
    const charges = [];
    const investigations = [];
    const requests = [];
    const adjustments = [];
    const payable = [];

    const labels = new Map();
    for (const r of readings) labels.set(r.time, r.at);
    for (const h of confirmed) labels.set(Date.parse(h.fromAt), h.fromAt);
    const label = t => labels.get(t) ?? new Date(t).toISOString();
    const hhmm = t => label(t).slice(11, 16);

    const request = (party, needs) => {
        if (!requests.some(r => r.party === party && r.needs === needs)) {
            requests.push({ party, needs });
        }
    };

    // 读数倒退：同一 站点+编号+装表周期 内倒退且没有换表或报修记载，转人工。
    const tainted = new Set();
    const byKey = new Map();
    for (const r of readings) {
        const key = meterKey(r);
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(r);
    }
    for (const list of byKey.values()) {
        for (let i = 0; i + 1 < list.length; i++) {
            const a = list[i];
            const b = list[i + 1];
            if (b.amount < a.amount) {
                tainted.add(pairId(a, b));
                investigations.push({
                    type: 'reading-regression',
                    reason: `表 ${a.station} 编号 ${a.number}（${a.cycle}）读数由 ${a.amount} 升退为 ${b.amount} 升，无换表或报修记载，转人工`,
                    evidence: [a.id, b.id],
                });
                request(a.station, '提供换表或报修记载以核对读数倒退');
            }
        }
    }

    // 代供只作注记：家庭仍按服务合同缴一笔，站际另有应收记录。
    const backupNote = (station, t0, t1) => {
        const hit = routes.find(route =>
            route.receiver === station &&
            route.sender !== station &&
            route.zone === home.zone &&
            route.from < hhmm(t1) &&
            route.until > hhmm(t0));
        return hit ? {
            sender: hit.sender,
            window: { from: hit.from, until: hit.until },
            note: `该时段由 ${hit.sender} 代供，家庭仍按服务合同向 ${station} 缴一笔`,
            evidence: hit.evidence,
        } : null;
    };

    const settleSegment = (station, t0, t1) => {
        const series = readings.filter(r => r.station === station);
        const usage = usageBetween(series, t0, t1, tainted);
        const base = { station, from: label(t0), until: label(t1) };
        if (!usage.ok) {
            pendingSegments.push({ ...base, reason: usage.reason, evidence: usage.evidence ?? [] });
            if (usage.reason === 'missing-boundary' || usage.reason === 'gap') {
                request(station, '提供户表或临时水罐换装单的边界表底');
            }
            if (usage.reason === 'manual-review') {
                request(station, '人工核对读数倒退后再结算该段');
            }
            return;
        }
        const term = data.terms.find(row =>
            row.payer === RESIDENT && row.payee === station &&
            row.purpose === HOUSEHOLD && row.scope === home.zone);
        if (!term) {
            pendingSegments.push({ ...base, liters: usage.liters, reason: 'missing-term', evidence: usage.evidence });
            request(station, '确认该服务区家庭用水计价约定');
            return;
        }
        const segment = { ...base, liters: usage.liters, status: 'billed', evidence: usage.evidence };
        const note = backupNote(station, t0, t1);
        if (note) segment.backup = note;
        const charge = {
            ref: `chg-${home.id}-${charges.length + 1}`,
            station,
            liters: usage.liters,
            costPerUnit: term.costPerUnit,
            amount: roundToFen(usage.liters, term.costPerUnit),
            term: term.id,
            evidence: usage.evidence,
        };
        segment.charge = charge.ref;
        segments.push(segment);
        charges.push(charge);
    };

    let responsibility;
    if (confirmed.length > 0) {
        // 双方确认的接管按 fromAt 切换责任方；入户站点只处理自己的住户和有效时段。
        const points = [{ at: Number.NEGATIVE_INFINITY, station: confirmed[0].old }];
        for (const h of confirmed) points.push({ at: Date.parse(h.fromAt), station: h.new });
        const last = confirmed[confirmed.length - 1];
        responsibility = {
            status: 'confirmed',
            current: last.new,
            since: last.fromAt,
            evidence: confirmed.map(h => h.id),
        };
        if (readings.length > 0) {
            const start = readings[0].time;
            const end = readings[readings.length - 1].time;
            const cuts = confirmed.map(h => Date.parse(h.fromAt)).filter(t => t > start && t < end);
            const bounds = [start, ...cuts, end];
            for (let i = 0; i + 1 < bounds.length; i++) {
                if (bounds[i] < bounds[i + 1]) {
                    settleSegment(stationAt(points, bounds[i]), bounds[i], bounds[i + 1]);
                }
            }
            // 新站已开表但形不成可结算段时，该段先不成单。
            for (const h of confirmed) {
                const cut = Date.parse(h.fromAt);
                if (cut < start || cut > end) continue;
                const opened = readings.filter(r => r.station === h.new);
                const touched = segments.concat(pendingSegments).some(s => s.station === h.new);
                if (!touched && opened.length > 0) {
                    pendingSegments.push({
                        station: h.new,
                        from: h.fromAt,
                        until: null,
                        reason: 'missing-boundary',
                        note: '新站已开表，缺少结算边界读数',
                        evidence: opened.map(r => r.id),
                    });
                    request(h.new, '提供结算边界读数');
                }
            }
        }
    } else if (unconfirmed.length > 0) {
        // 欠接管确认：不能把全期归给最后一次上报方。
        const last = unconfirmed[unconfirmed.length - 1];
        responsibility = {
            status: 'pending-confirmation',
            contractual: last.old,
            reported: last.new,
            evidence: unconfirmed.map(h => h.id),
        };
        pendingSegments.push({
            station: last.old,
            reason: 'unconfirmed-handover',
            note: '接管未获双方确认，缺少原站边界表底',
            evidence: unconfirmed.map(h => h.id),
        });
        const reported = readings.filter(r => r.station === last.new);
        pendingSegments.push({
            station: last.new,
            reason: 'unconfirmed-handover',
            note: reported.length > 0 ? '新站读数在接管确认前不能单独成账' : '缺少新站表底',
            evidence: [...unconfirmed.map(h => h.id), ...reported.map(r => r.id)],
        });
        request(last.new, `双方确认接管 ${unconfirmed.map(h => h.id).join('、')} 并提供结算边界读数`);
        request(last.old, '提供户表或临时水罐换装单的边界表底');
    } else if (readings.length > 0) {
        const stations = [...new Set(readings.map(r => r.station))];
        if (stations.length === 1) {
            responsibility = { status: 'incumbent', current: stations[0] };
            const start = readings[0].time;
            const end = readings[readings.length - 1].time;
            if (start < end) {
                settleSegment(stations[0], start, end);
            } else {
                pendingSegments.push({
                    station: stations[0],
                    reason: 'missing-boundary',
                    note: '仅有单次读数，缺少结算边界',
                    evidence: readings.map(r => r.id),
                });
                request(stations[0], '提供户表或临时水罐换装单的边界表底');
            }
        } else {
            responsibility = { status: 'undetermined', reported: stations };
            investigations.push({
                type: 'conflicting-stations',
                reason: '无接管记录但出现多站读数，归属待查',
                evidence: readings.map(r => r.id),
            });
            request('stations', '补登接管记录以确认归属');
        }
    } else {
        responsibility = { status: 'none' };
        request('stations', '确认服务责任并补登接管与表底记录');
    }

    const credits = data.balance
        .filter(row => row.home === home.id && row.kind === 'credit')
        .map(row => ({
            id: row.id,
            station: row.station,
            amount: row.amount,
            transferable: row.transferable === true,
            applied: [],
            remaining: row.amount,
        }));
    const payments = data.balance
        .filter(row => row.home === home.id && row.kind === 'payment')
        .map(row => ({ id: row.id, station: row.station, amount: row.amount, status: 'recorded' }));

    // 正式账已付的站：原付款保留可核，补来表底后的差异生成待确认的补扣或可退。
    const settled = new Set();
    for (const payment of payments) {
        const related = charges.filter(c => c.station === payment.station);
        if (related.length === 0) {
            investigations.push({
                type: 'payment-unverified',
                reason: `已付 ${payment.amount} 分给 ${payment.station}，缺少可核对的表底`,
                evidence: [payment.id],
            });
            request(payment.station, '提供户表或临时水罐换装单表底以核对已付款项');
            continue;
        }
        const computed = related.reduce((sum, c) => sum + c.amount, 0);
        const diff = computed - payment.amount;
        payment.reconciled = diff === 0;
        for (const c of related) settled.add(c.ref);
        if (diff > 0) {
            adjustments.push({
                kind: 'supplementary',
                station: payment.station,
                amount: diff,
                status: 'pending-confirmation',
                evidence: [payment.id, ...related.map(c => c.ref)],
            });
        } else if (diff < 0) {
            adjustments.push({
                kind: 'refundable',
                station: payment.station,
                amount: -diff,
                status: 'pending-confirmation',
                evidence: [payment.id, ...related.map(c => c.ref)],
            });
        }
    }

    // 账单从实际服务方的计价规则及已交的可转预付款分配，同一用量不同时进入两边。
    for (const charge of charges) {
        if (settled.has(charge.ref)) continue;
        let left = charge.amount;
        const draw = (credit, via) => {
            const take = Math.min(credit.remaining, left);
            if (take > 0) {
                credit.applied.push({ charge: charge.ref, toStation: charge.station, amount: take, via });
                credit.remaining -= take;
                left -= take;
            }
        };
        for (const credit of credits.filter(c => c.station === charge.station)) draw(credit, 'direct');
        for (const credit of credits.filter(c => c.station !== charge.station && c.transferable)) draw(credit, 'transfer');
        if (left > 0) payable.push({ charge: charge.ref, station: charge.station, amount: left });
    }

    return {
        home: home.id,
        zone: home.zone,
        label: home.label,
        responsibility,
        segments,
        pendingSegments,
        charges,
        credits,
        payments,
        adjustments,
        payable,
        investigations,
        requests,
    };
}

function groupRoutes(deliveries) {
    const groups = new Map();
    for (const row of deliveries) {
        const key = [row.sender, row.receiver, row.zone, row.from, row.until].join('|');
        if (!groups.has(key)) {
            groups.set(key, {
                sender: row.sender,
                receiver: row.receiver,
                zone: row.zone,
                from: row.from,
                until: row.until,
                dispatch: 0,
                received: 0,
                kinds: new Set(),
                evidence: [],
            });
        }
        const g = groups.get(key);
        if (row.kind === 'dispatch') g.dispatch += row.liters;
        if (row.kind === 'received') g.received += row.liters;
        g.kinds.add(row.kind);
        g.evidence.push(row.id);
    }
    return [...groups.values()];
}

function confirmedRoutes(deliveries) {
    return groupRoutes(deliveries)
        .filter(g => g.kinds.has('dispatch') && g.kinds.has('received'))
        .map(g => ({
            sender: g.sender,
            receiver: g.receiver,
            zone: g.zone,
            from: g.from,
            until: g.until,
            evidence: g.evidence,
        }));
}

// 站际代供：只按双方确认的换装单结算（出入站一致部分），
// 未确认的水路不能用于站际结算，也不把家庭没耗用的部分凑进来。
export function settleBackup(deliveries, terms) {
    const receivables = [];
    const investigations = [];
    for (const g of groupRoutes(deliveries)) {
        const route = { sender: g.sender, receiver: g.receiver, zone: g.zone, from: g.from, until: g.until };
        if (!g.kinds.has('dispatch') || !g.kinds.has('received')) {
            investigations.push({
                type: 'backup-unconfirmed',
                route,
                reason: '出站与入站记录不齐，水路未确认，不参与站际结算',
                evidence: g.evidence,
            });
            continue;
        }
        const liters = Math.min(g.dispatch, g.received);
        if (g.dispatch !== g.received) {
            investigations.push({
                type: 'backup-mismatch',
                route,
                reason: `出站 ${g.dispatch} 升与入站 ${g.received} 升不符，差 ${Math.abs(g.dispatch - g.received)} 升待查`,
                disputedLiters: Math.abs(g.dispatch - g.received),
                evidence: g.evidence,
            });
        }
        const term = terms.find(row =>
            row.payer === g.receiver && row.payee === g.sender &&
            row.purpose === BACKUP && row.scope === g.zone);
        if (!term) {
            investigations.push({
                type: 'missing-backup-term',
                route,
                reason: '缺少代供计价约定，暂不能结算',
                evidence: g.evidence,
            });
            continue;
        }
        receivables.push({
            payer: g.receiver,
            payee: g.sender,
            zone: g.zone,
            window: { from: g.from, until: g.until },
            liters,
            costPerUnit: term.costPerUnit,
            amount: roundToFen(liters, term.costPerUnit),
            term: term.id,
            evidence: g.evidence,
        });
    }
    return { receivables, investigations };
}

export function buildLedger(input) {
    const data = normalize(input);
    const routes = confirmedRoutes(data.deliveries);
    return {
        homes: data.houses.map(home => buildHomeLedger(home, data, routes)),
        interStation: settleBackup(data.deliveries, data.terms),
    };
}
