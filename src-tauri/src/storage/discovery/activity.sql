-- Initial snapshots also cover a pre-migration gap. A fresh grant replaces
-- the baseline; restore keeps the timeline (including defaults changed offline).
CREATE TABLE discovery_rules(
 account INTEGER NOT NULL, peer INTEGER NOT NULL, revision INTEGER NOT NULL,
 effective INTEGER NOT NULL, rules TEXT CHECK(rules IS NULL OR json_valid(rules)),
 defaults TEXT CHECK(defaults IS NULL OR json_valid(defaults)),
 PRIMARY KEY(account,peer,revision)
) STRICT;
CREATE INDEX discovery_effective ON discovery_rules(account,peer,effective,revision);
-- Routing reserves revision zero for unconfigured, automatic quality.
INSERT INTO discovery_rules SELECT d.account,d.peer,(d.rules IS NOT NULL OR f.rules IS NOT NULL),0,d.rules,f.rules
 FROM discovery_state d LEFT JOIN discovery_defaults f USING(account);
CREATE TRIGGER discovery_initial AFTER INSERT ON discovery_state BEGIN
 INSERT INTO discovery_rules VALUES(NEW.account,NEW.peer,
  (NEW.rules IS NOT NULL OR EXISTS(SELECT 1 FROM discovery_defaults WHERE account=NEW.account)),0,NEW.rules,
  (SELECT rules FROM discovery_defaults WHERE account=NEW.account));
END;
CREATE TRIGGER discovery_new_grant AFTER UPDATE OF rules ON discovery_state
WHEN NEW.grant_revision<>OLD.grant_revision BEGIN
 INSERT INTO discovery_rules SELECT NEW.account,NEW.peer,max(revision)+1,
  (SELECT activated_at FROM tracking_grant_scope WHERE account=NEW.account AND peer=NEW.peer),
  NEW.rules,(SELECT rules FROM discovery_defaults WHERE account=NEW.account)
 FROM discovery_rules WHERE account=NEW.account AND peer=NEW.peer;
END;

-- No captions, filenames, directory, raw errors or request bodies. Version
-- identities come from verified intake, never from the activity request.
CREATE TABLE discovery_activity(
 id INTEGER PRIMARY KEY, account INTEGER NOT NULL, peer INTEGER NOT NULL,
 grant_revision INTEGER NOT NULL, message INTEGER NOT NULL, item INTEGER NOT NULL,
 version TEXT NOT NULL, published INTEGER NOT NULL, first_seen INTEGER NOT NULL DEFAULT(unixepoch()),
 rule_revision INTEGER NOT NULL, matched INTEGER NOT NULL, candidate INTEGER UNIQUE,
 UNIQUE(account,peer,grant_revision,message,item,version)
) STRICT;
CREATE INDEX discovery_dates ON discovery_activity(account,first_seen,peer);
CREATE TABLE discovery_events(
 id INTEGER PRIMARY KEY, activity INTEGER NOT NULL REFERENCES discovery_activity(id),
 at INTEGER NOT NULL DEFAULT(unixepoch()), result TEXT NOT NULL CHECK(result IN
 ('waiting','completed','duplicate','review','failed','filtered','withdrawn')),
 reason TEXT NOT NULL, attempt INTEGER, revision INTEGER
) STRICT;
CREATE INDEX discovery_timeline ON discovery_events(activity,id);
-- Existing candidates lack a first-seen clock; never attribute them to the
-- migration day. Surface these explicitly as undated in the unfiltered view.
INSERT OR IGNORE INTO discovery_activity(account,peer,grant_revision,message,item,version,published,first_seen,rule_revision,matched,candidate)
 SELECT account,peer,grant_revision,message,item,version,published,0,rule_revision,1,rowid FROM discovery_candidates ORDER BY rowid;
INSERT INTO discovery_events(activity,result,reason) SELECT id,'waiting','imported' FROM discovery_activity;
CREATE TRIGGER discovery_candidate_log AFTER INSERT ON discovery_candidates BEGIN
 INSERT OR IGNORE INTO discovery_activity(account,peer,grant_revision,message,item,version,published,rule_revision,matched,candidate)
 VALUES(NEW.account,NEW.peer,NEW.grant_revision,NEW.message,NEW.item,NEW.version,NEW.published,NEW.rule_revision,1,NEW.rowid);
 INSERT INTO discovery_events(activity,result,reason)
 SELECT a.id,'waiting',CASE WHEN NEW.event IS NOT NULL THEN 'replacement'
 WHEN EXISTS(SELECT 1 FROM tracking_interruptions i WHERE i.account=NEW.account AND i.peer=NEW.peer
 AND i.revoked+1=NEW.grant_revision AND i.catch_up AND NEW.published<=i.restored_at) THEN 'catchUp'
 ELSE 'matched' END FROM discovery_activity a WHERE a.candidate=NEW.rowid;
END;
CREATE TRIGGER discovery_detach AFTER DELETE ON discovery_candidates BEGIN
 UPDATE discovery_activity SET candidate=NULL WHERE candidate=OLD.rowid;
END;

-- Only constants survive the projection. Both INSERT and an UPSERT that
-- attaches a candidate after path allocation are supported.
CREATE VIEW discovery_job_event AS SELECT t.rowid AS job,a.id AS activity,t.attempt,
 CASE WHEN t.state='completed' THEN 'completed'
 WHEN t.reason='远端已删除' OR t.state IN ('failed','skipped') THEN 'failed'
 WHEN t.state IN ('cancelled','removed') THEN 'withdrawn' ELSE 'waiting' END AS result,
 CASE WHEN t.state='completed' THEN 'completed' WHEN t.reason='远端已删除' THEN 'deleted'
 WHEN t.state='failed' THEN 'failed' WHEN t.state='skipped' THEN 'unavailable'
 WHEN t.state IN ('cancelled','removed') THEN 'cancelled'
 WHEN t.user_blocked THEN 'userPaused' WHEN t.space_blocked THEN 'space'
 WHEN t.state='downloading' THEN CASE WHEN t.started THEN 'transferring' ELSE 'claimed' END
 WHEN t.reason IN ('失去访问权限','群组权限受限','权限待复核','群组访问暂停') THEN 'permission'
 WHEN t.reason='订阅授权已撤销' THEN 'revoked' WHEN t.reason='订阅暂停' THEN 'subscriptionPaused'
 WHEN t.state='paused' THEN 'paused' WHEN t.reason='平台等待' THEN 'platform'
 WHEN t.state='cooldown' OR t.available>unixepoch() THEN 'retry' ELSE 'queued' END AS reason
 FROM tasks t JOIN discovery_activity a ON a.candidate=t.candidate_id AND a.account=t.account
 AND a.peer=t.peer AND a.message=t.message WHERE t.origin='subscription';
CREATE TRIGGER discovery_job_insert AFTER INSERT ON tasks WHEN NEW.origin='subscription' BEGIN
 INSERT INTO discovery_events(activity,result,reason,attempt)
 SELECT activity,result,reason,attempt FROM discovery_job_event WHERE job=NEW.rowid;
END;
CREATE TRIGGER discovery_job_update AFTER UPDATE OF state,origin,candidate_id,started,reason,user_blocked,space_blocked,available ON tasks
WHEN NEW.origin='subscription' AND NOT (OLD.state='completed' AND NEW.state='removed')
 AND (OLD.state<>NEW.state OR OLD.origin<>NEW.origin
 OR OLD.candidate_id IS NOT NEW.candidate_id OR OLD.started<>NEW.started OR OLD.reason IS NOT NEW.reason
 OR OLD.user_blocked<>NEW.user_blocked OR OLD.space_blocked<>NEW.space_blocked OR OLD.available<>NEW.available) BEGIN
 INSERT INTO discovery_events(activity,result,reason,attempt)
 SELECT activity,result,reason,attempt FROM discovery_job_event WHERE job=NEW.rowid;
END;
-- A reuse decision is provisional until completion verifies the receipt.
-- Never copy the path, digest, or any part of that receipt into the log.
CREATE TRIGGER discovery_reused AFTER UPDATE OF receipt_copy ON tasks
WHEN NEW.origin='subscription' AND NEW.state='completed' AND OLD.receipt_copy IS NOT NEW.receipt_copy
 AND json_extract(NEW.receipt_copy,'$[2]')>0 BEGIN
 INSERT INTO discovery_events(activity,result,reason,attempt)
 SELECT activity,'duplicate','reused',attempt FROM discovery_job_event WHERE job=NEW.rowid;
END;
CREATE TRIGGER discovery_conflict AFTER INSERT ON dispatched_candidates
WHEN NOT EXISTS(SELECT 1 FROM tasks WHERE candidate_id=NEW.candidate_id) BEGIN
 INSERT INTO discovery_events(activity,result,reason)
 SELECT id,'duplicate','existing' FROM discovery_activity WHERE candidate=NEW.candidate_id;
END;
CREATE VIEW discovery_decision_event AS SELECT candidate_id,a.id AS activity,
 CASE action WHEN 'reuse' THEN 'duplicate' WHEN 'review' THEN 'review'
 WHEN 'ignored' THEN 'withdrawn' WHEN 'manual' THEN 'duplicate' ELSE 'waiting' END AS result,
 CASE action WHEN 'reuse' THEN 'reuse' WHEN 'review' THEN 'similar' WHEN 'ignored' THEN 'ignored'
 WHEN 'manual' THEN 'manual' ELSE 'routed' END AS reason
 FROM subscription_routes JOIN discovery_activity a ON a.candidate=candidate_id;
CREATE TRIGGER discovery_route_insert AFTER INSERT ON subscription_routes BEGIN
 INSERT INTO discovery_events(activity,result,reason)
 SELECT activity,result,reason FROM discovery_decision_event WHERE candidate_id=NEW.candidate_id;
END;
CREATE TRIGGER discovery_route_change AFTER UPDATE OF action ON subscription_routes WHEN OLD.action<>NEW.action BEGIN
 INSERT INTO discovery_events(activity,result,reason)
 SELECT activity,result,reason FROM discovery_decision_event WHERE candidate_id=NEW.candidate_id;
END;
CREATE TRIGGER discovery_removed AFTER INSERT ON tracking_interruptions BEGIN
 INSERT INTO discovery_events(activity,result,reason)
 SELECT a.id,'waiting','removed' FROM discovery_activity a JOIN discovery_events e
 ON e.id=(SELECT max(id) FROM discovery_events WHERE activity=a.id)
 WHERE a.account=NEW.account AND a.peer=NEW.peer AND a.grant_revision=NEW.revoked-1
 AND e.result='waiting' AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.candidate_id=a.candidate AND t.started=1);
END;
CREATE TRIGGER discovery_restored AFTER UPDATE OF restored_at ON tracking_interruptions
WHEN OLD.restored_at IS NULL AND NEW.restored_at IS NOT NULL BEGIN
 INSERT INTO discovery_events(activity,result,reason)
 SELECT a.id,'waiting',CASE WHEN NEW.catch_up THEN 'restoredCatchUp' WHEN NEW.subscription THEN 'restored' ELSE 'trackingOnly' END
 FROM discovery_activity a JOIN discovery_events e ON e.id=(SELECT max(id) FROM discovery_events WHERE activity=a.id)
 WHERE a.account=NEW.account AND a.peer=NEW.peer AND a.grant_revision=NEW.revoked-1 AND e.result='waiting';
END;
