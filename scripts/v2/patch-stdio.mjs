// MCP stdio, protocol 2025-06-18. No HTTP server, plugin loader, path or shell tools.
import { startFixture } from './patch-process.mjs';
const flags = process.argv.slice(2);
if (flags.length > 1 || flags.some((v) => v !== '--allow-fixture-write'))
  throw Error('Unknown flag');
const write = flags.includes('--allow-fixture-write');
const properties = {
  snapshotId: { type: 'string', format: 'uuid' },
  width: { type: 'integer', minimum: 1, maximum: 512 },
  height: { type: 'integer', minimum: 1, maximum: 512 },
  rgba: {
    type: 'string',
    description: 'Base64 straight RGBA8, row-major sRGB',
    maxLength: 1398104,
  },
  policy: { type: 'string', enum: ['fit', 'cover', 'reject'] },
};
function tool(name, description, fields = {}) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: fields,
      additionalProperties: false,
      required: Object.keys(fields),
    },
  };
}
const tools = [
  tool('spec', 'Get the granted fixture capabilities and pixel contract limits'),
  tool('events', 'Read observed committed document deltas after a cursor', {
    after: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  }),
  tool(
    'composite',
    'Read visible layers within the isolated selection, replacing the current lease'
  ),
  tool('release', 'Release the current snapshot', { snapshotId: properties.snapshotId }),
  tool('inspect', 'Inspect the isolated fixture only'),
  tool(
    'snapshot',
    'Capture selected layer region as base64 PNG and base64 R8 mask, replacing the previous 30 second lease'
  ),
];
if (write)
  tools.push(
    tool(
      'place',
      'Replace selected pixels on the isolated fixture using a fresh snapshot and its original R8 mask',
      properties
    )
  );
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const valid = (name, args) => {
  if (!object(args)) return false;
  if (name === 'events')
    return Object.keys(args).length === 1 && Number.isSafeInteger(args.after) && args.after >= 0;
  if (name === 'release')
    return (
      Object.keys(args).length === 1 &&
      typeof args.snapshotId === 'string' &&
      /^[0-9a-f-]{36}$/.test(args.snapshotId)
    );
  if (name !== 'place') return !Object.keys(args).length;
  if (
    Object.keys(args).length !== 5 ||
    !Object.keys(properties).every((k) => Object.hasOwn(args, k))
  )
    return false;
  const { width, height, rgba, policy, snapshotId } = args;
  return (
    [width, height].every((n) => Number.isInteger(n) && n >= 1 && n <= 512) &&
    properties.policy.enum.includes(policy) &&
    typeof snapshotId === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(snapshotId) &&
    typeof rgba === 'string' &&
    rgba.length === Math.ceil((width * height * 4) / 3) * 4 &&
    Buffer.from(rgba, 'base64').length === width * height * 4 &&
    Buffer.from(rgba, 'base64').toString('base64') === rgba
  );
};
let phase = 'initial',
  session;
const send = (id, value) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...value }) + '\n');
async function rpc(msg) {
  if (
    !object(msg) ||
    msg.jsonrpc !== '2.0' ||
    typeof msg.method !== 'string' ||
    ('id' in msg && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))
  )
    return send(null, { error: { code: -32600, message: 'Invalid Request' } });
  const { method, id, params = {} } = msg;
  if (id === undefined) {
    if (phase === 'negotiated' && method === 'notifications/initialized') phase = 'ready';
    return;
  }
  const fail = (code, message) => send(id, { error: { code, message } });
  const reply = (result) => send(id, { result });
  if (method === 'ping') return reply({});
  if (method === 'initialize' && phase === 'initial') {
    if (
      !object(params) ||
      typeof params.protocolVersion !== 'string' ||
      !object(params.clientInfo) ||
      !object(params.capabilities)
    )
      return fail(-32602, 'Invalid initialization');
    phase = 'negotiated';
    return reply({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'sutu-isolated-fixture', version: '0.1.0' },
    });
  }
  if (phase !== 'ready') return fail(-32002, 'Not initialized');
  if (method === 'tools/list') return reply({ tools });
  if (method !== 'tools/call') return fail(-32601, 'Method not found');
  if (
    !object(params) ||
    !tools.some((t) => t.name === params.name) ||
    !valid(params.name, params.arguments === undefined ? {} : params.arguments)
  ) {
    session?.audit('invalid_tool_call');
    return fail(-32602, 'Unknown or invalid fixture tool');
  }
  try {
    session ??= await startFixture(write);
    const result = await session.call(params.name, params.arguments);
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
  } catch (e) {
    const text = /^[A-Z_]+$/.test(e.message) ? e.message : 'HOST_FAILURE';
    return reply({ isError: true, content: [{ type: 'text', text }] });
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.stdin.destroy());
try {
  let pending = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      if (end > 1500000) throw Error('Message limit');
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send(null, { error: { code: -32700, message: 'Parse error' } });
        continue;
      }
      await rpc(msg);
    }
    if (pending.length > 1500000) throw Error('Message limit');
  }
} finally {
  await session?.close();
}
