import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

// Dev-only, same-origin sink. No caller-supplied filenames or general filesystem access.
export function capturePlugin(profile, runtime, synthetic = false) {
  const endpoint = '/capture-' + randomUUID();
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return {
    name: 'v2-manual-capture',
    transformIndexHtml() {
      return [
        {
          tag: 'script',
          attrs: { type: 'module' },
          children: `import {arm} from '/scripts/v2/record-ingress.mjs';arm('${runtime}','${endpoint}');`,
        },
      ];
    },
    configureServer(server) {
      server.middlewares.use(endpoint, async (req, res) => {
        if (
          req.method !== 'POST' ||
          req.headers.origin !== 'http://127.0.0.1:' + server.httpServer.address().port
        ) {
          res.writeHead(403).end();
          return;
        }
        const chunks = [];
        let bytes = 0;
        try {
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > 64 * 1024 * 1024) {
              res.writeHead(413).end();
              return;
            }
            chunks.push(chunk);
          }
          const capture = JSON.parse(Buffer.concat(chunks).toString());
          if (!Array.isArray(capture.rows) || capture.host?.runtime !== runtime) {
            res.writeHead(400).end();
            return;
          }
          const file =
            profile + (synthetic ? '/synthetic-ingress-' : '/ingress-') + randomUUID() + '.json';
          await writeFile(
            file,
            JSON.stringify({ head, synthetic, endpoint: 'renderer-ingress', capture }),
            {
              flag: 'wx',
            }
          );
          console.log(file, capture.rows.length, 'ingress records');
          res.end('ok');
        } catch (error) {
          console.error(error);
          res.writeHead(500).end();
        }
      });
    },
  };
}
