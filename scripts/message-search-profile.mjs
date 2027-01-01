// Build a disposable desktop profile from the Rust ingestion fixture, never from a real account.
import {mkdtemp,mkdir,copyFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
export async function createProfile(){
  const base=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'message-search-'));
  const root=join(base,'media'),profile=join(base,'profile');
  await mkdir(root);await mkdir(profile);
  const output=join(base,'response.json');
  await promisify(execFile)('cargo',['test','--locked','-p','tg-downloader','--lib','export_message_search_fixture'],
    {env:{...process.env,TGD_SEARCH_FIXTURE_OUT:output},timeout:240000,windowsHide:true});
  const {page}=JSON.parse(await readFile(output,'utf8'));
  assert.equal(page.matched,3);assert.equal(page.posts[0].rows.length,6);
  const file=join(profile,'tasks.db');
  await copyFile(join(base,'fixture.db'),file);
  const db=new DatabaseSync(file);
  try{
    assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n,0);
    db.prepare('INSERT OR REPLACE INTO workspace_roots(account,root) VALUES(1,?)').run(root);
    db.exec(`INSERT OR REPLACE INTO account_proxy VALUES(1,1);
      INSERT OR REPLACE INTO platform_wait VALUES(1,unixepoch()+3600);`);
    // Separate test topic, with equal timestamps at the page boundary.
    const scope=db.prepare('SELECT id FROM catalog_groups WHERE account=1 AND peer=-11').get().id;
    db.exec('BEGIN');
    for(let i=0;i<27;i++){
      const id=200+i, media=`document:${2000+i}`,date=1740000000+Math.floor(i/2);
      const row={name:`分页_${i}.mp4`,media_id:media,message_id:id,peer:'-11',date,size:12345,kind:'video',caption:'测试分页'};
      const rid=db.prepare(`INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote) VALUES(?,?,0,?,'video',?,'-11',?,'normal')`).run(scope,id,date,row.name,media).lastInsertRowid;
      db.prepare('INSERT INTO catalog_versions(resource,version) VALUES(?,?)').run(rid,media);
      db.prepare('INSERT INTO catalog_sources VALUES(?,?,?,?)').run(rid,media,media,'original');
      db.prepare('INSERT INTO catalog_display VALUES(?,?,?)').run(rid,media,JSON.stringify(row));
    }
    // Keep the six-member album in the middle of a real multi-page feed.
    // Equal timestamps stress the stable tie-break without changing search totals.
    for(let i=0;i<340;i++){
      const id=500+i,media=`document:${4000+i}`,date=i<170?1760000000:1730000000;
      const row={name:`context_${i}.mp4`,media_id:media,message_id:id,peer:'-11',date,size:12000,kind:'video'};
      const rid=db.prepare(`INSERT INTO catalog_items(scope,message,item,published,kind,title,origin,current_version,remote) VALUES(?,?,0,?,'video',?,'-11',?,'normal')`).run(scope,id,date,row.name,media).lastInsertRowid;
      db.prepare('INSERT INTO catalog_versions(resource,version) VALUES(?,?)').run(rid,media);
      db.prepare('INSERT INTO catalog_sources VALUES(?,?,?,?)').run(rid,media,media,'original');
      db.prepare('INSERT INTO catalog_display VALUES(?,?,?)').run(rid,media,JSON.stringify(row));
    }
    db.exec('COMMIT');
  }finally{db.close()}
  return profile;
}
