// Apply after the shared Pace has been added to Backend. Like Cancel, this
// command must run in dispatch, even when every download slot is occupied.
export default function injectPlayback(modify) {
  modify('src/ipc/wire.rs', [
    ['    "byte_pacing_v1",', '    "playback_cap_v1",\n    "byte_pacing_v1",'],
  ]);
  modify('src/ipc/engine.rs', [
    ['    pub async fn admit(&self, bytes: usize)', `    pub(super) fn set_playback_cap(&self, cap: usize) {
        self.1.set_playback_cap(cap);
    }
    pub async fn admit(&self, bytes: usize)`],
  ]);
  modify('src/ipc/mod.rs', [
    ['    Cancel { target: u64 },', `    PlaybackCap { bytes_per_second: usize },
    Cancel { target: u64 },`],
    ['                            Command::Cancel{target}=>{', `                            Command::PlaybackCap{bytes_per_second}=>{
                                self.backend.set_playback_cap(bytes_per_second);
                                self.out.finish(id,Ok(json!(bytes_per_second))).await?;
                            },
                            Command::Cancel{target}=>{`],
    ['impl Service<\'_> {', `#[test]
fn playback_cap_wire_contract() {
    assert!(wire::CAPS.contains(&"playback_cap_v1"));
    for cap in [0usize, 131072, 1048576] {
        let cmd: Command = serde_json::from_value(json!({"op":"playback_cap","args":{"bytes_per_second":cap}})).unwrap();
        assert!(matches!(cmd, Command::PlaybackCap { bytes_per_second } if bytes_per_second == cap));
    }
    for args in [json!({}), json!({"bytes_per_second":-1}), json!({"bytes_per_second":0,"target":1})] {
        assert!(serde_json::from_value::<Command>(json!({"op":"playback_cap","args":args})).is_err());
    }
}

impl Service<'_> {`],
  ]);
}
