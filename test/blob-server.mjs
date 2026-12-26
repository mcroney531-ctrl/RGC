// A stand-in for Netlify's storage service, used with the real @netlify/blobs
// client. Each conditional write is checked and applied in one step, as
// Netlify's service does. (The package's own test server isn't used here: it
// checks and writes in separate steps, and its ETags only change once a
// millisecond, so it can't test overlapping writes.)
import http from 'node:http';

export async function startBlobServer() {
  const entries = new Map(); // "/site/store/key" -> { body, etag }
  let version = 0;
  const control = { entries, requests: [], onPut: null };

  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString();
    control.requests.push({ method: req.method, path, ifMatch: req.headers['if-match'], ifNoneMatch: req.headers['if-none-match'] });

    if (req.method === 'GET') {
      const e = entries.get(path);
      if (!e) return res.writeHead(404).end();
      return res.writeHead(200, { etag: e.etag, 'content-type': 'application/json' }).end(e.body);
    }
    if (req.method === 'PUT') {
      const fault = control.onPut && control.onPut(path);
      if (fault === 'fail') return res.writeHead(403).end();
      const e = entries.get(path);
      if (req.headers['if-none-match'] === '*' && e) return res.writeHead(412).end();
      if (req.headers['if-match'] && (!e || e.etag !== req.headers['if-match'])) return res.writeHead(412).end();
      const etag = `"v${++version}"`;
      entries.set(path, { body, etag });
      if (fault === 'saved-but-looks-lost') return res.writeHead(412).end();
      return res.writeHead(200, { etag }).end();
    }
    res.writeHead(405).end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({
    edgeURL: url, uncachedEdgeURL: url, siteID: 'site', token: 'test'
  })).toString('base64');
  control.url = url;
  control.read = (store, key) => {
    const e = entries.get(`/site/site:${store}/${key}`);
    return e ? JSON.parse(e.body) : null;
  };
  control.write = (store, key, data) => entries.set(`/site/site:${store}/${key}`, { body: JSON.stringify(data), etag: `"v${++version}"` });
  control.stop = () => new Promise(r => { server.closeAllConnections(); server.close(r); });
  return control;
}
