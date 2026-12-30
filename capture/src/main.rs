// Captures the sound of one Windows program (and its child processes) and
// writes it to stdout as 48 kHz stereo 16-bit little-endian PCM.
//
//     app-audio-capture <process id> [--local-volume <0..1>]
//
// Uses WASAPI process loopback (Windows 10 build 20348 or newer), so only the
// target program is captured, not other sounds on the PC.
//
// While the program is silent nothing is written: Windows either delivers no
// packets or packets of silence. Short silences inside the music are passed
// through; a silence longer than SILENCE_PASSTHROUGH is treated as "stopped".
//
// --local-volume controls how loud the program is on this PC without changing
// what is captured. The capture is taken after the program's slider in the
// Windows volume mixer, so muting it there would silence the capture too.
// Instead the slider is held at the given level (for example 0.0001, which is
// inaudible) and the captured audio is multiplied back up by the same factor.
// The capture is 32-bit floating point, so no detail is lost on the way.
// Windows remembers the slider per program; --local-volume 1 restores it.

use std::collections::VecDeque;
use std::error::Error;
use std::io::Write;
use std::time::{Duration, Instant};

use wasapi::{AudioClient, Direction, SampleType, StreamMode, WaveFormat};
use windows::core::Interface;
use windows::Win32::Media::Audio::{
    eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume,
    MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};

const SAMPLE_RATE: usize = 48000;
const CHANNELS: usize = 2;
const BYTES_PER_SAMPLE_IN: usize = 4;
// Keep forwarding silence for this long before treating it as a stop.
const SILENCE_PASSTHROUGH_FRAMES: usize = SAMPLE_RATE * 2;
// Loudest output sample (out of 32767) still counted as silence.
const SILENCE_THRESHOLD: i16 = 2;
// How often to check the program's slider in the volume mixer.
const MIXER_CHECK_INTERVAL: Duration = Duration::from_millis(250);
// After the slider is corrected, audio captured at the old level is still in
// the pipeline. Output is held back this long so it is never amplified wrongly.
const MIXER_SETTLE_TIME: Duration = Duration::from_millis(300);
// A sample this far past full scale after amplification means the slider was
// raised behind our back, and the audio must not be passed on at that gain.
const OVERLOAD_LEVEL: f32 = 1.5;
const MIN_LOCAL_VOLUME: f32 = 0.00001;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let pid = args.first().and_then(|arg| arg.parse::<u32>().ok());
    let local_volume = match args.get(1).map(String::as_str) {
        None => Some(None),
        Some("--local-volume") => args
            .get(2)
            .and_then(|value| value.parse::<f32>().ok())
            .filter(|volume| (MIN_LOCAL_VOLUME..=1.0).contains(volume))
            .map(Some),
        Some(_) => None,
    };
    let (Some(pid), Some(local_volume)) = (pid, local_volume) else {
        eprintln!("usage: app-audio-capture <process id> [--local-volume <{MIN_LOCAL_VOLUME}..1>]");
        std::process::exit(2);
    };
    if let Err(error) = capture(pid, local_volume) {
        eprintln!("capture failed: {error}");
        std::process::exit(1);
    }
}

/// Hold every volume-mixer slider that belongs to the process at `target`, on
/// every active output device, and make sure none is muted. Returns whether
/// anything had to be changed.
fn hold_mixer_volume(pid: u32, target: f32) -> windows::core::Result<bool> {
    let mut changed = false;
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        for device_index in 0..devices.GetCount()? {
            let device = devices.Item(device_index)?;
            let manager: IAudioSessionManager2 = device.Activate(CLSCTX_ALL, None)?;
            let sessions = manager.GetSessionEnumerator()?;
            for session_index in 0..sessions.GetCount()? {
                let control: IAudioSessionControl2 = sessions.GetSession(session_index)?.cast()?;
                if control.GetProcessId().unwrap_or(0) != pid {
                    continue;
                }
                let volume: ISimpleAudioVolume = control.cast()?;
                if volume.GetMute()?.as_bool() {
                    volume.SetMute(false, std::ptr::null())?;
                    changed = true;
                }
                let current = volume.GetMasterVolume()?;
                if (current - target).abs() > target * 0.001 {
                    volume.SetMasterVolume(target, std::ptr::null())?;
                    changed = true;
                }
            }
        }
    }
    Ok(changed)
}

fn capture(pid: u32, local_volume: Option<f32>) -> Result<(), Box<dyn Error>> {
    windows_core::init_mta()?;

    let format = WaveFormat::new(32, 32, SampleType::Float, SAMPLE_RATE, CHANNELS, None);
    let mut client = AudioClient::new_application_loopback_client(pid, true).join()?;
    client.initialize_client(
        &format,
        Direction::Capture,
        StreamMode::EventsShared {
            // Let Windows convert whatever the program plays to our format.
            autoconvert: true,
            buffer_duration_hns: 0,
        },
        None,
    )?;
    let event = client.set_get_eventhandle()?;
    let capture_client = client.get_audiocaptureclient()?;
    client.start_stream()?;
    eprintln!("capturing process {pid}");

    let gain = local_volume.map_or(1.0, |volume| 1.0 / volume);
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let mut packet: VecDeque<u8> = VecDeque::new();
    let mut pcm: Vec<u8> = Vec::new();
    // Start in the "stopped" state so the silence before the first song is not forwarded.
    let mut silent_frames: usize = SILENCE_PASSTHROUGH_FRAMES + 1;
    let mut last_mixer_check: Option<Instant> = None;
    let mut hold_output_until: Option<Instant> = None;

    loop {
        let mut check_mixer_now = false;

        while capture_client.get_next_packet_size()?.unwrap_or(0) > 0 {
            packet.clear();
            capture_client.read_from_device_to_deque(&mut packet)?;
            let bytes = packet.make_contiguous();

            pcm.clear();
            let mut loudest: i16 = 0;
            let mut overloaded = false;
            for sample in bytes.chunks_exact(BYTES_PER_SAMPLE_IN) {
                let value = f32::from_le_bytes([sample[0], sample[1], sample[2], sample[3]]) * gain;
                overloaded |= value.abs() > OVERLOAD_LEVEL;
                let value = (value.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                loudest = loudest.max(value.saturating_abs());
                pcm.extend_from_slice(&value.to_le_bytes());
            }
            if pcm.is_empty() {
                continue;
            }
            if overloaded && local_volume.is_some() {
                check_mixer_now = true;
                hold_output_until = Some(Instant::now() + MIXER_SETTLE_TIME);
            }
            if hold_output_until.is_some_and(|until| Instant::now() < until) {
                continue;
            }

            if loudest <= SILENCE_THRESHOLD {
                silent_frames = silent_frames.saturating_add(pcm.len() / (CHANNELS * 2));
                if silent_frames > SILENCE_PASSTHROUGH_FRAMES {
                    continue;
                }
            } else {
                silent_frames = 0;
            }

            // A failed write means the bot that started us is gone.
            if out.write_all(&pcm).and_then(|_| out.flush()).is_err() {
                return Ok(());
            }
        }

        if let Some(target) = local_volume {
            if check_mixer_now || last_mixer_check.map_or(true, |at| at.elapsed() >= MIXER_CHECK_INTERVAL) {
                last_mixer_check = Some(Instant::now());
                match hold_mixer_volume(pid, target) {
                    Ok(false) => {}
                    Ok(true) => {
                        hold_output_until = Some(Instant::now() + MIXER_SETTLE_TIME);
                        eprintln!("volume mixer level set to {target}");
                    }
                    Err(error) => eprintln!("could not set the volume mixer level: {error}"),
                }
            }
        }

        // No event just means the program is not playing anything right now.
        let _ = event.wait_for_event(100);
    }
}
