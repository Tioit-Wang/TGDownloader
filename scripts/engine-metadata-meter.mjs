// Only inject into build-engine's disposable, revision-checked copy. Attribute
// replies via the very same request handles and msg_ids used for delivery.
import {copyFileSync} from 'node:fs';
import {join} from 'node:path';

export default function injectMetadataMeter(modify, build) {
  const mtp = 'third_party/grammers/grammers-mtproto/src/mtp';
  const sender = 'third_party/grammers/grammers-mtsender/src';
  copyFileSync(new URL('../engine/metadata_meter.rs', import.meta.url), join(build, sender, 'metadata_meter.rs'));
  modify(`${sender}/lib.rs`, [['mod sender_pool;', 'mod sender_pool;\npub mod metadata_meter;']]);
  // Measure exactly one rpc_result body before its optional gzip envelope
  // is expanded. Do not count the decoded copy, OwnUpdate, or container.
  modify(`${mtp}/mod.rs`, [['pub enum Deserialization {', `pub enum Deserialization {
    /// Serialized RPC result including the constructor and request id.
    RpcBytes { msg_id: MsgId, bytes: usize },`]]);
  modify(`${mtp}/encrypted.rs`, [['let manual_tl::RpcResult { req_msg_id, result } = rpc_result;',
    `let manual_tl::RpcResult { req_msg_id, result } = rpc_result;
        self.deserialization.push(Deserialization::RpcBytes {
            msg_id: MsgId(req_msg_id), bytes: message.body.len(),
        });`]]);
  const meter = 'Option<crate::metadata_meter::Meter>';
  modify(`${sender}/sender_pool.rs`, [
    ['    Invoke {\n        dc_id: i32,', `    Invoke {\n        meter: ${meter},\n        dc_id: i32,`],
    ['struct Rpc {\n    body:', `struct Rpc {\n    meter: ${meter},\n    body:`],
    ['Request::Invoke { dc_id, body, tx }', 'Request::Invoke { dc_id, body, tx, meter: crate::metadata_meter::Meter::capture() }'],
    ['Self::Invoke { dc_id, body, tx } => f', 'Self::Invoke { dc_id, body, tx, .. } => f'],
    ['                mut tx,\n            } => {', '                mut tx, meter,\n            } => {'],
    ['dispatch_rpc(&connection.rpc_tx, body, tx);', 'dispatch_metered_rpc(&connection.rpc_tx, body, tx, meter);'],
    ['fn dispatch_rpc(rpc_tx: &mpsc::UnboundedSender<Rpc>, body: Vec<u8>, tx: Reply) {',
      `#[cfg(test)]
fn dispatch_rpc(rpc_tx: &mpsc::UnboundedSender<Rpc>, body: Vec<u8>, tx: Reply) {
    dispatch_metered_rpc(rpc_tx, body, tx, None);
}
fn dispatch_metered_rpc(rpc_tx: &mpsc::UnboundedSender<Rpc>, body: Vec<u8>, tx: Reply, meter: ${meter}) {`],
    ['rpc_tx.send(Rpc { body, tx })', 'rpc_tx.send(Rpc { body, tx, meter })'],
    ['sender.enqueue_from_pool(rpc.body, rpc.tx)', 'sender.enqueue_metered(rpc.body, rpc.tx, rpc.meter)'],
    ['.send(Request::Invoke {\n                dc_id,', '.send(Request::Invoke {\n                meter: None, dc_id,'],
  ]);
  modify(`${sender}/sender.rs`, [
    ['struct Request {\n    body:', `struct Request {\n    meter: ${meter},\n    body:`],
    ['self.requests.push(Request {', 'self.requests.push(Request {\n            meter: None,'],
    ['    pub(crate) fn enqueue_from_pool(', '    #[cfg(test)]\n    pub(crate) fn enqueue_from_pool('],
    ['        if !tx.is_closed() {\n            self.enqueue(body, tx, Source::Pool);',
      `        self.enqueue_metered(body, tx, None);
    }

    pub(crate) fn enqueue_metered(
        &mut self, body: Vec<u8>, tx: oneshot::Sender<Result<Vec<u8>, InvocationError>>,
        meter: ${meter},
    ) {
        if !tx.is_closed() {
            self.enqueue(body, tx, Source::Pool);
            self.requests.last_mut().unwrap().meter = meter;`],
    ['                mtp::Deserialization::RpcResult(result) => self.process_result(result),',
      `                mtp::Deserialization::RpcBytes { msg_id, bytes } => {
                    if let Some(meter) = self.peek_request(msg_id).and_then(|r| r.meter.as_ref()) {
                        meter.received(bytes);
                    }
                }
                mtp::Deserialization::RpcResult(result) => self.process_result(result),`],
  ]);
  modify('src/ipc/mod.rs', [['    async fn read(&self, id: u64, query: Query) -> Result<Value> {',
    `    async fn read(&self, id: u64, query: Query) -> Result<Value> {
        if !matches!(&query, Query::History { .. } | Query::Dialogs { .. }) {
            return self.read_inner(id, query).await;
        }
        let (result, n) = grammers_client::sender::metadata_meter::measure(self.read_inner(id, query)).await;
        let mut data = result?;
        data["rpc_meter_v1"] = json!({"bytes":n.bytes, "replies":n.replies, "attempts":n.attempts});
        Ok(data)
    }

    async fn read_inner(&self, id: u64, query: Query) -> Result<Value> {`]]);
}
