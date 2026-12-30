"""Offline T3b: exercise production SQL against the project's actual SQLite DDL.
No profile access, external dependencies, generated build, or persistent fixture.
"""
from pathlib import Path
import re
import sqlite3

ROOT = Path(__file__).resolve().parents[1]
STORE = ROOT / 'src-tauri/src/storage'


def source(name):
    return (STORE / name).read_text(encoding='utf-8')


def extract(pattern, name):
    return re.search(pattern, source(name), re.S)[1]


with sqlite3.connect(':memory:') as db:
    db.executescript(extract(r'(CREATE TABLE tasks\(.*?\) STRICT;)', '../storage.rs'))
    db.executescript(extract(r'(ALTER TABLE tasks ADD COLUMN root TEXT;)', '../storage.rs'))
    db.executescript(extract(r'(CREATE TABLE video_features\(.*?)"#;', 'features.rs'))
    db.executescript(extract(r'(CREATE TABLE catalog_roots\(.*?)";', 'catalog.rs'))
    db.executescript(extract(r'(CREATE TABLE catalog_display\(.*?)";', 'catalog/feed.rs'))
    db.executescript(extract(r'(CREATE TABLE preview_slots\(.*?)";', 'preview_cache/playback.rs'))
    catalog, dedup = re.findall(r'prepare\("(WITH (?:payload|sources)[^"]+)"\)', source('preview_cache/manage.rs'))
    db.executescript('''
      INSERT INTO catalog_roots VALUES(1,'root',1),(2,'other',1);
      INSERT INTO catalog_groups(id,account,peer) VALUES(1,1,-1),(2,2,-2);
      INSERT INTO catalog_items VALUES(1,1,1,0,1,'video','测试','origin','v1','normal'),
                                       (2,2,1,0,1,'video','other','origin','v1','normal');
      INSERT INTO tasks(account,peer,message,media,bytes,root) VALUES(1,-1,1,'A',999999,'r'),(1,-2,1,'B',999999,'r');
      INSERT INTO video_features VALUES(1,'r','p','s',999999,'hash',1),(2,'r','p','s',999999,'foreign',1);
      INSERT INTO video_sources(account,root,local_id,media,receipt,path,stamp) VALUES
          (1,'r',1,'A','x','p','s'),(1,'r',2,'B','y','p','s');
    ''')
    assert db.execute(catalog, (1,)).fetchall() == [(-1,25,1)]
    print('FIXTURE catalog UTF8 payload=25 records=1 other_account_excluded=true')
    rows = db.execute(dedup, (1,)).fetchall()
    assert rows == [(None,7,0,0),('-1',5,7,2),('-2',5,7,2)], rows
    assert sum(r[1] for r in rows) == 17
    print('FIXTURE dedup text=5+5+7 shared=7 references=2 original_bytes_excluded=999999')
    db.execute('DELETE FROM tasks WHERE peer=-2')
    assert db.execute(dedup, (1,)).fetchall() == [('-1',12,0,2)]
    db.execute('DELETE FROM tasks')
    assert db.execute(dedup, (1,)).fetchall() == [('unassigned',7,0,1)]
    print('FIXTURE dedup shared->exclusive=12 orphan=7 foreign_excluded=true')
