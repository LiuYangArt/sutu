"""Inject SQLite faults into a private copy of a Sutu benchmark DB."""
from pathlib import Path
import hashlib
import json
import os
import sqlite3
import subprocess
import sys

def connect(db):
    con = sqlite3.connect(db, timeout=0.15, isolation_level=None)
    assert con.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    con.execute("PRAGMA synchronous=NORMAL")
    return con

def snapshot(db):
    with connect(db) as c:
        assert c.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        h = hashlib.sha256()
        for line in c.iterdump():
            h.update(line.encode())
        return h.hexdigest()

def child(db, mode):
    con = connect(db)
    if mode == "lock":
        try:
            con.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError as e:
            assert e.sqlite_errorcode == sqlite3.SQLITE_BUSY
            return
        raise AssertionError("writer unexpectedly acquired the lock")
    assert mode == "exit"
    con.execute("PRAGMA cache_size=8")
    con.execute("BEGIN IMMEDIATE")
    con.execute("UPDATE artboard_document SET board_json=zeroblob(2097152)")
    os._exit(71)

def main():
    source, dst = map(Path,sys.argv[1:3])
    assert source.name.startswith("metadata_only_layout_")
    dst.mkdir(parents=True,exist_ok=False)
    db = dst / "private.sutu"
    with sqlite3.connect(source.resolve().as_uri()+"?mode=ro",uri=True) as original:
        copy = sqlite3.connect(db)
        original.backup(copy)
        copy.close()
    before = snapshot(db)
    assert subprocess.run([sys.executable,__file__,db,"exit","child"]).returncode == 71
    assert snapshot(db)==before
    print("PASS abrupt exit before commit; logical dump and integrity unchanged")
    c = connect(db)
    c.execute("BEGIN IMMEDIATE")
    subprocess.run([sys.executable,__file__,db,"lock","child"],check=True)
    c.rollback()
    assert snapshot(db)==before
    print("PASS concurrent writer excluded during transaction")
    pages = c.execute("PRAGMA page_count").fetchone()[0]
    c.execute(f"PRAGMA max_page_count={pages}")
    try:
        c.execute("BEGIN IMMEDIATE")
        c.execute("UPDATE artboard_document SET board_json=zeroblob(33554432)")
    except sqlite3.OperationalError as e:
        assert e.sqlite_errorcode == sqlite3.SQLITE_FULL, e
        c.rollback()
    else:
        raise AssertionError("expected SQLITE_FULL")
    assert snapshot(db)==before
    print("PASS SQLITE_FULL from page quota; old snapshot preserved")
    r = connect(db)
    r.execute("BEGIN")
    sql = "SELECT board_json FROM artboard_document"
    prior = r.execute(sql).fetchone()[0]
    c.execute("UPDATE artboard_document SET board_json=?", (json.dumps({"items":[]}),))
    assert r.execute(sql).fetchone()[0]==prior
    r.commit()
    assert json.loads(r.execute(sql).fetchone()[0])=={"items":[]}
    r.close()
    c.execute("UPDATE artboard_document SET board_json=?", (prior,))
    assert c.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0]==0
    c.close()
    assert snapshot(db)==before
    print("PASS reader snapshot isolation and WAL checkpoint; dump SHA256",before)

if __name__=="__main__":
    if len(sys.argv)==4 and sys.argv[3]=="child":
        child(Path(sys.argv[1]),sys.argv[2])
    else:
        main()
