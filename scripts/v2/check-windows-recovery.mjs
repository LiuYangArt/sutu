// Read the original database in place, including any WAL. No profile copying.
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  const head = db
    .prepare(
      `
    SELECT width, height, layer_count, count(l.layer_id) AS layers,
           sum(length(b.bytes)) AS bytes
    FROM checkpoint_heads h JOIN checkpoints c USING(checkpoint_id)
    JOIN checkpoint_layers l USING(checkpoint_id)
    LEFT JOIN binary_blobs b ON b.blob_id = l.layer_blob_id
    WHERE h.head_kind = 'recoverable' GROUP BY c.checkpoint_id
  `
    )
    .get();
  assert.ok(head && head.width > 0 && head.height > 0 && head.layers === head.layer_count);
  assert.ok(head.bytes > 0);
  console.log('Recoverable candidate checkpoint', head);
} finally {
  db.close();
}
