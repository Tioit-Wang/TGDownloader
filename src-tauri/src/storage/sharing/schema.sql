CREATE TABLE sharing_policy(
 account INTEGER NOT NULL REFERENCES accounts(id), peer INTEGER NOT NULL,
 policy TEXT NOT NULL CHECK(policy IN ('mark','review')), PRIMARY KEY(account,peer)
) STRICT;

-- Receipts are the source edges. Keep the identity even after the final edge
-- disappears, but fence pre-detach candidates; never collect a file on detach.
CREATE TABLE sharing_entities(
 account INTEGER NOT NULL REFERENCES accounts(id), path TEXT NOT NULL,
 bytes INTEGER NOT NULL, digest TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(account,path)
) STRICT;
INSERT INTO sharing_entities(account,path,bytes,digest)
 SELECT account,path,bytes,digest FROM receipts WHERE true ORDER BY finished,rowid
 ON CONFLICT(account,path) DO UPDATE SET bytes=excluded.bytes,digest=excluded.digest;
CREATE VIEW sharing_register AS SELECT account,path,bytes,digest FROM sharing_entities;
CREATE TRIGGER sharing_register_entity INSTEAD OF INSERT ON sharing_register BEGIN
 INSERT INTO sharing_entities(account,path,bytes,digest) VALUES(NEW.account,NEW.path,NEW.bytes,NEW.digest)
 ON CONFLICT(account,path) DO UPDATE SET bytes=excluded.bytes,digest=excluded.digest,generation=generation+1
 WHERE bytes<>excluded.bytes OR digest<>excluded.digest;
END;
CREATE TRIGGER sharing_insert AFTER INSERT ON receipts BEGIN
 INSERT INTO sharing_register VALUES(NEW.account,NEW.path,NEW.bytes,NEW.digest);
END;
CREATE TRIGGER sharing_update AFTER UPDATE ON receipts BEGIN
 UPDATE sharing_entities SET generation=generation+1 WHERE account=OLD.account AND path=OLD.path;
 INSERT INTO sharing_register VALUES(NEW.account,NEW.path,NEW.bytes,NEW.digest);
END;
CREATE TRIGGER sharing_detach AFTER DELETE ON receipts BEGIN
 UPDATE sharing_entities SET generation=generation+1 WHERE account=OLD.account AND path=OLD.path
 AND NOT EXISTS(SELECT 1 FROM receipts WHERE account=OLD.account AND path=OLD.path);
END;
CREATE TRIGGER sharing_root_change AFTER UPDATE ON catalog_roots BEGIN
 UPDATE sharing_entities SET generation=generation+1 WHERE account=NEW.account;
END;
CREATE TRIGGER sharing_root_new AFTER INSERT ON catalog_roots BEGIN
 UPDATE sharing_entities SET generation=generation+1 WHERE account=NEW.account;
END;
CREATE TRIGGER sharing_login_change AFTER UPDATE ON login_generation BEGIN
 UPDATE sharing_entities SET generation=generation+1;
END;

-- Only paths explicitly reverified for this lease can replace the allocated
-- relative path in the catalog. Never infer a binding from a path suffix.
CREATE TABLE sharing_bindings(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, message INTEGER NOT NULL,
 media TEXT NOT NULL, path TEXT NOT NULL, digest TEXT NOT NULL, relative TEXT NOT NULL,
 PRIMARY KEY(account,peer,message,media,path)
) STRICT;
CREATE TRIGGER sharing_unbind AFTER DELETE ON receipts BEGIN
 DELETE FROM sharing_bindings WHERE account=OLD.account AND peer=CAST(OLD.peer AS INTEGER)
  AND message=OLD.message AND media=OLD.media AND path=OLD.path;
END;
DROP VIEW catalog_matched;
CREATE VIEW catalog_matched AS
 SELECT c.local_id,c.account,c.peer,c.message,c.media,c.attempt,c.receipt_copy,c.task_root,
        c.bytes,c.path,c.digest,coalesce(b.relative,c.relative) AS relative,c.root,
        i.id AS resource,s.version,s.source
 FROM catalog_completed c JOIN catalog_groups g ON g.account=c.account AND g.peer=c.peer
 JOIN catalog_items i ON i.scope=g.id AND i.message=c.message AND i.item=0
 JOIN catalog_sources s ON s.resource=i.id AND s.source=c.media
 LEFT JOIN sharing_bindings b USING(account,peer,message,media,path,digest)
 WHERE c.path=CASE WHEN substr(c.root,1,1)='/' THEN rtrim(c.root,'/')||'/'||coalesce(b.relative,c.relative)
                   WHEN substr(c.root,1,4)='\\?\' THEN rtrim(c.root,'\')||'\'||replace(coalesce(b.relative,c.relative),'/','\') END
 AND (NOT EXISTS(SELECT 1 FROM catalog_sources x WHERE x.resource=i.id AND x.source=s.source AND x.version<>s.version)
      OR EXISTS(SELECT 1 FROM catalog_files f WHERE f.resource=i.id AND f.version=s.version
        AND f.source=s.source AND f.root=c.root AND f.relative=coalesce(b.relative,c.relative) AND f.digest=c.digest));
