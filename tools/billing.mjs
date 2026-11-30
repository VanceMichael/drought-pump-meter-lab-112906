import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadRecords } from './records.mjs';
import { buildLedger } from './ledger.mjs';

// 账单接口：从同一户号查当前责任方、能付的款、已预付去向和需要哪方补资料。
export async function openBilling() {
    const ledger = buildLedger(await loadRecords());
    const homes = new Map(ledger.homes.map(home => [home.home, home]));
    return createServer((request, response) => {
        const url = new URL(request.url, 'http://localhost');
        if (request.method !== 'GET') {
            response.writeHead(405, { Allow: 'GET' }).end();
            return;
        }
        const send = data => {
            response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
                .end(JSON.stringify(data));
        };
        if (url.pathname === '/' || url.pathname === '/homes') {
            send([...homes.keys()]);
            return;
        }
        if (url.pathname === '/reconciliation') {
            send(ledger.interStation);
            return;
        }
        const id = url.pathname.match(/^\/homes\/([a-z0-9-]+)$/)?.[1];
        if (id && homes.has(id)) {
            send(homes.get(id));
            return;
        }
        response.writeHead(404).end();
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8091);
    const server = await openBilling();
    server.listen(port, '127.0.0.1', () => {
        console.log(`账单接口 http://127.0.0.1:${server.address().port}/homes`);
    });
}
