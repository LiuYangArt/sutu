import { it, expect } from 'vitest';
import { queueDraft } from '../switchDrafts';
it('orders operations within each draft, frees failed queues and allows independent progress', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const seen: string[] = [];
  const blocked = queueDraft('a', async () => {
    await gate;
    throw Error('write');
  });
  const next = queueDraft('a', async () => {
    seen.push('a');
  });
  await queueDraft('b', async () => {
    seen.push('b');
  });
  expect(seen).toEqual(['b']);
  release();
  await expect(blocked).rejects.toThrow('write');
  await next;
  expect(seen).toEqual(['b', 'a']);
});
