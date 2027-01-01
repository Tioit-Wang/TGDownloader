//! libmpv render.h: software output only. Poll updates on the owning worker;
//! never call into mpv from a Tauri command or hold the mailbox during FFI.
use super::{Api, FAILED, Ptr, Result, Session, URI, check};
use std::{
    ffi::{CStr, CString},
    ptr::{from_mut, null, null_mut},
    sync::{Mutex, atomic::Ordering},
    time::{Duration, Instant},
};

#[repr(C)]
pub(super) struct Param(i32, Ptr);
struct Renderer<'a>(&'a Api, Ptr);
impl Drop for Renderer<'_> {
    fn drop(&mut self) {
        unsafe { (self.0.render_free)(self.1) }
    }
}
impl Renderer<'_> {
    fn draw(&self, w: u32, h: u32) -> Result<Vec<u8>> {
        let mut size = [w as i32, h as i32];
        let mut stride = w as usize * 4;
        let mut bytes = vec![0; 48 + stride * h as usize];
        // SW_SIZE, SW_FORMAT, SW_STRIDE (size_t*), SW_POINTER (direct buffer).
        let mut params = [
            Param(17, size.as_mut_ptr().cast()),
            Param(18, c"rgb0".as_ptr().cast_mut().cast()),
            Param(19, from_mut(&mut stride).cast()),
            Param(20, bytes[48..].as_mut_ptr().cast()),
            Param(0, null_mut()),
        ];
        check(unsafe { (self.0.render)(self.1, params.as_mut_ptr()) })?;
        for alpha in bytes[51..].iter_mut().step_by(4) {
            *alpha = 255;
        }
        bytes[..4].copy_from_slice(&w.to_le_bytes());
        bytes[4..8].copy_from_slice(&h.to_le_bytes());
        Ok(bytes)
    }
}

#[derive(Default)]
struct Stall {
    since: Option<Instant>,
    bypass: bool,
}

impl Stall {
    fn sample(&mut self, now: Instant, starving: bool, skip: bool) {
        if !starving {
            *self = Self::default();
            return;
        }
        let since = *self.since.get_or_insert(now);
        self.bypass |= skip || now.duration_since(since) >= Duration::from_secs(25);
    }
}

#[test]
fn timeout_and_skip_are_per_stall() {
    let mut stall = Stall::default();
    let now = Instant::now();
    stall.sample(now, false, true);
    stall.sample(now, true, false);
    stall.sample(now + Duration::from_millis(24999), true, false);
    assert!(!stall.bypass);
    let later = now + Duration::from_secs(25);
    stall.sample(later, true, false);
    assert!(stall.bypass);
    stall.sample(later, false, false);
    stall.sample(later, true, false);
    assert!(!stall.bypass);
    stall.sample(later, true, true);
    assert!(stall.bypass);
    stall.sample(later, false, true);
    assert!(!stall.bypass && stall.since.is_none());
}

pub(super) fn play(api: &Api, handle: Ptr, player: &Session, remote: bool) -> Result<()> {
    let mut ctx = null_mut();
    let mut params = [
        Param(1, c"sw".as_ptr().cast_mut().cast()),
        Param(0, null_mut()),
    ];
    check(unsafe { (api.render_create)(&mut ctx, handle, params.as_mut_ptr()) })?;
    let renderer = Renderer(api, ctx);
    let command = |a: &CStr, b: &CStr, c: Option<&CStr>| {
        let args = [
            a.as_ptr(),
            b.as_ptr(),
            c.map_or(null(), CStr::as_ptr),
            null(),
        ];
        check(unsafe { (api.command)(handle, args.as_ptr()) })
    };
    let number = |name: &CStr| {
        let mut value = 0.0_f64;
        if unsafe { (api.property)(handle, name.as_ptr(), 5, from_mut(&mut value).cast()) } >= 0
            && value.is_finite()
        {
            value.max(0.)
        } else {
            0.
        }
    };
    let flag = |name: &CStr| {
        let mut value = 0_i32;
        unsafe {
            (api.property)(handle, name.as_ptr(), 3, from_mut(&mut value).cast()) >= 0 && value != 0
        }
    };
    // Hold only through presentation: the previous worker pauses before giving
    // up audio ownership, but may still be joining blocked stream reads.
    static OUTPUT: Mutex<()> = Mutex::new(());
    let _output = OUTPUT.lock().map_err(|_| FAILED)?;
    if player.stop.load(Ordering::Acquire) {
        return Ok(());
    }
    command(c"loadfile", URI, None)?;
    let mut loaded = false;
    let mut started = false;
    let mut last = (0, 0);
    let mut dirty = false;
    let mut refresh = Instant::now();
    let mut source = (0, 0);
    let mut display = (0, 0);
    let mut position = 0.;
    let mut stall = Stall::default();
    let mut level = 0usize;
    let mut speed = number(c"speed").max(0.1);
    let mut applied = None;
    let set = |name: &CStr, value: f64| {
        command(
            c"set",
            name,
            Some(&CString::new(value.to_string()).map_err(|_| FAILED)?),
        )
    };
    while !player.stop.load(Ordering::Acquire) {
        let event = unsafe { &*(api.wait)(handle, 0.006) };
        match event.id {
            1 | 7 => return Err(FAILED), // shutdown or unexpected end-file (keep-open)
            8 => loaded = true,
            17 => {
                source = (0, 0);
            } // video-reconfig
            20 => started = false,
            21 => {
                started = true;
                dirty = true;
            } // playback-restart
            _ => {}
        }
        dirty |= unsafe { (api.update)(ctx) } & 1 != 0;
        if !loaded {
            continue;
        }
        let (target, controls) = {
            let mut state = player.state.lock().map_err(|_| FAILED)?;
            (state.target, std::mem::take(&mut state.controls))
        };
        for (name, v) in [(c"pause", controls.pause), (c"mute", controls.mute)] {
            if let Some(v) = v {
                command(c"set", name, Some(if v { c"yes" } else { c"no" }))?;
            }
        }
        for (name, v) in [
            (c"speed", controls.speed),
            (c"volume", controls.volume.map(|v| v * 100.)),
        ] {
            if let Some(v) = v {
                set(name, v)?;
            }
        }
        let reset = controls.seek.is_some() || controls.pause.is_some() || event.id == 20;
        if reset {
            stall = Stall::default();
        }
        if reset || controls.skip_buffer || controls.speed.is_some() || controls.buffer.is_some() {
            refresh = Instant::now();
        }
        if let Some(v) = controls.seek {
            command(
                c"seek",
                &CString::new(v.to_string()).map_err(|_| FAILED)?,
                Some(c"absolute+exact"),
            )?;
            started = false;
        }
        if !dirty && last == target && Instant::now() < refresh {
            continue;
        }
        refresh = Instant::now() + Duration::from_millis(30);
        if source.0 == 0 || source.1 == 0 {
            source = (number(c"width") as u32, number(c"height") as u32);
            display = (number(c"dwidth") as u32, number(c"dheight") as u32);
            if display.0 == 0 || display.1 == 0 {
                display = source;
            }
            if started && (source.0 == 0 || source.1 == 0) {
                return Err(FAILED);
            }
        }
        let seeking = !started || flag(c"seeking");
        let ended = !seeking && flag(c"eof-reached");
        let paused = flag(c"pause");
        let starving = remote && !seeking && !paused && !ended && flag(c"paused-for-cache");
        let buffering = seeking || starving;
        if remote {
            if let Some(next) = controls.buffer {
                level = usize::from(next);
            }
            if let Some(next) = controls.speed {
                speed = next;
            }
            stall.sample(Instant::now(), starving, controls.skip_buffer && !reset);
            let scale = speed.max(1.);
            let policy = (level, scale, stall.bypass);
            if applied != Some(policy) {
                let wait = if stall.bypass {
                    0.
                } else {
                    [1.5, 4., 8., 15.][level] * scale
                };
                for (name, value) in [
                    (
                        c"demuxer-max-bytes",
                        ((16_u32 << level) * 1024 * 1024) as f64,
                    ),
                    (c"demuxer-readahead-secs", (10_u32 << level) as f64 * scale),
                    (c"cache-pause-wait", wait),
                ] {
                    set(name, value)?;
                    #[cfg(test)]
                    assert!(
                        (number(name) - value).abs() < 0.001,
                        "{name:?}: expected {value}, got {}",
                        number(name)
                    );
                }
                applied = Some(policy);
            }
        }
        if started {
            position = number(c"time-pos");
        }
        let duration = number(c"duration");
        let mut buffered = position + number(c"demuxer-cache-duration");
        if duration > 0. {
            buffered = buffered.min(duration);
        }
        let flags = 1u32
            | (paused as u32) << 1
            | (buffering as u32) << 2
            | (ended as u32) << 3
            | (starving as u32) << 4;
        let mut header = [0u8; 48];
        header[8..16].copy_from_slice(&position.to_le_bytes());
        header[16..24].copy_from_slice(&duration.to_le_bytes());
        header[24..32].copy_from_slice(&buffered.to_le_bytes());
        header[32..36].copy_from_slice(&flags.to_le_bytes());
        header[36..40].copy_from_slice(&source.0.to_le_bytes());
        header[40..44].copy_from_slice(&source.1.to_le_bytes());
        let mut frame = None;
        if started && target.0 > 0 && (dirty || last != target) && display.0 > 0 && display.1 > 0 {
            let scale = (target.0 as f64 / display.0 as f64)
                .min(target.1 as f64 / display.1 as f64)
                .min(1.);
            let w = (display.0 as f64 * scale).round().max(1.) as u32;
            let h = (display.1 as f64 * scale).round().max(1.) as u32;
            frame = Some(renderer.draw(w, h)?);
            dirty = false;
            last = target;
        }
        let mut state = player.state.lock().map_err(|_| FAILED)?;
        state.status.copy_from_slice(&header);
        if state.controls.seek.is_none() {
            if frame.is_some() {
                state.frame = frame;
                player.ready.notify_all();
            }
            if let Some(bytes) = &mut state.frame {
                bytes[8..48].copy_from_slice(&header[8..]);
            }
        }
    }
    let _ = command(c"set", c"pause", Some(c"yes"));
    Ok(())
}
