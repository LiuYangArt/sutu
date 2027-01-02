"""Generate an ambiguous legacy board ONLY from the synthetic shipping-writer oracle."""
import hashlib
import json
import pathlib
import sqlite3
import sys

source = pathlib.Path(sys.argv[1]).resolve(strict=True)
out = pathlib.Path(sys.argv[2]).resolve()
raw = source.read_bytes()
assert hashlib.sha256(raw).hexdigest() == "7cc4a57d0d25435bbbbb534a63a0ab81426aa2bcb39fe1dd8f7ba9d995a54981", "not the archived synthetic fixture"
out.mkdir(parents=True, exist_ok=False)
target = out / "ambiguous.sutu"
target.write_bytes(raw)
external = out / "not-a-real-psd.psd"
external.write_bytes(b"External card sentinel; never import")
with sqlite3.connect(target) as db:
    board = json.loads(db.execute("SELECT board_json FROM artboard_document").fetchone()[0])
    first = board["items"][0]
    board["items"] = [first, {
        "id": "item_second", "name": first["name"], "kind": "canvas",
        "source": {"format": "ora", "ownership": "managed", "runtime": "desktop-file"},
        "documentSize": {"width": 512, "height": 384, "dpi": 300},
    }, {
        "id": "external", "name": "External card", "kind": "canvas",
        "source": {"ownership": "external", "format": "psd", "path": str(external)},
    }]
    db.execute("UPDATE artboard_document SET board_json=?", (json.dumps(board),))
    db.execute("INSERT INTO canvas_snapshots VALUES('item_second',512,384,300,2,NULL,NULL,2)")
    db.execute("INSERT INTO canvas_layers VALUES('item_second',0,'base2','Second base','raster',1,1,1.0,'normal',0,0,0,NULL)")
    db.execute("INSERT INTO canvas_layers VALUES('item_second',1,'paint2','Second paint','raster',1,0,1.0,'normal',0,0,0,NULL)")
    pixels = bytes([80, 120, 180, 255]) * (256 * 256)
    digest = hashlib.sha256(pixels).hexdigest()
    db.execute("INSERT INTO tile_blobs VALUES(?,'solid_rgba',256,256,?,0,1,'5078b4ff',0,NULL,1)", (digest, digest))
    revision = db.execute("SELECT commit_id FROM project_heads WHERE head_kind='active'").fetchone()[0]
    for x in range(2):
        for y in range(2):
            db.execute("INSERT INTO layer_tile_heads VALUES('item_second','base2',?,?,?,?,1)", (x, y, digest, revision))
    db.commit()
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
db.close()
assert not any(pathlib.Path(str(target) + suffix).exists() for suffix in ("-wal", "-shm", "-journal"))
assert source.read_bytes() == raw
print(hashlib.sha256(target.read_bytes()).hexdigest(), target)
