import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const routes = new Map([
    ['/', ['index.html', 'text/html']],
    ['/style.css', ['style.css', 'text/css']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/audio.js', ['audio.js', 'text/javascript']],
    ['/cloud.js', ['cloud.js', 'text/javascript']],
    ['/voice.js', ['voice.js', 'text/javascript']],
    ['/pitch.js', ['pitch.js', 'text/javascript']],
    ['/stems.js', ['stems.js', 'text/javascript']],
    ['/stems-worker.js', ['stems-worker.js', 'text/javascript']],
    ['/signalsmith-offline.mjs', ['signalsmith-offline.mjs', 'text/javascript']],
]);
const port = Number(process.env['PORT'] ?? 4173);
createServer(async (req, res) => {
    const route = routes.get((req.url ?? '').split('?')[0] ?? '');
    if (!route) {
        res.writeHead(404).end();
        return;
    }
    try {
        const contents = await readFile(new URL(route[0], import.meta.url));
        res.writeHead(200, { 'Content-Type': route[1] + '; charset=utf-8' }).end(contents);
    }
    catch {
        res.writeHead(500).end('Could not read the studio file.');
    }
}).listen(port, '127.0.0.1', () => console.log('Sound Notes Studio: http://localhost:' + port));
