#!/usr/bin/env node
// Run with: node test/fixtures/fake-upstream.js <port> <record-file>
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const [portArg, recordFile] = process.argv.slice(2);
const port = Number(portArg);
if (!Number.isInteger(port) || port < 0 || port > 65535 || !recordFile) {
  throw new Error('Usage: fake-upstream.js <port> <record-file>');
}

const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
  const { method, url, headers } = request;
  appendFileSync(recordFile, JSON.stringify({ method, url, authorization: headers.authorization ?? null, body }) + '\n', { mode: 0o600 });
  response.setHeader('Content-Type', 'application/json');
  if (method === 'GET' && url === '/v1/models') {
    response.end(JSON.stringify({ data: [{ id: 'fixture/vision' }, { id: 'fixture/text' }] }));
  } else if (method === 'POST' && url === '/v1/chat/completions') {
    response.end(JSON.stringify({
      model: body.model, choices: [{ message: { content: '{"answer":"ok"}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2 },
    }));
  } else {
    response.writeHead(404).end('{}');
  }
});

server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/v1`));
