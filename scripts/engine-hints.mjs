import {copyFileSync} from 'node:fs';
import {join} from 'node:path';

export default function injectHints(modify, build) {
  copyFileSync(new URL('../engine/discovery_hints.rs', import.meta.url), join(build, 'src/ipc/discovery_hints.rs'));
  modify('src/main.rs', [['    ipc::serve(\n        user,', '    ipc::serve(\n        user,\n        pool.updates,']]);
  modify('src/ipc/wire.rs', [['    "status",', '    "status",\n    "discovery_hints_v1",']]);
  modify('src/ipc/mod.rs', [
    ['mod download;', 'mod download;\nmod discovery_hints;'],
    ['    Ping,\n    Status,', '    Ping,\n    Status,\n    DiscoveryHints,'],
    ['struct Service<\'a> {', `struct Service<'a> {\n    hints: discovery_hints::Hints,`],
    [`    user: Account<'_>,\n    setup: wire::Setup,`, `    user: Account<'_>,
    updates: tokio::sync::mpsc::Receiver<grammers_session::updates::UpdatesLike>,
    setup: wire::Setup,`],
    ['    let service = Service {', '    let service = Service {\n        hints: discovery_hints::Hints::start(updates),'],
    ['                            Command::Status=>{', `                            Command::DiscoveryHints=>{
                                let result=self.user.pool.check_session().map(|_|self.hints.take());
                                self.out.finish(id,result).await?;
                            },
                            Command::Status=>{`],
  ]);
}
