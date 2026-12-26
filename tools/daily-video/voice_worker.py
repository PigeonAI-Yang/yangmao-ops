"""Create one continuous master, or import an already processed recording unchanged."""
import argparse
import json
import os
import shutil
import time
from pathlib import Path
from common import AUDITION, COSY_SYNTHESIS, DAILY_SYNTHESIS, SYNTHESIS, audio_duration, digest, episode, narration_paragraphs, profile_for, require_voice, run, voice_key, write

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
p = argparse.ArgumentParser()
p.add_argument('episode')
p.add_argument('--device', default='cuda:0')
p.add_argument('--audio', type=Path)
p.add_argument('--audio-text', type=Path)
p.add_argument('--audio-state', choices=['raw', 'processed'])
args = p.parse_args()
root, data = episode(args.episode)
profile = profile_for(data, legacy=bool(args.audio))
folder = root/'assets/voice'; folder.mkdir(exist_ok=True)
started = time.perf_counter()

if args.audio:
    if not args.audio_text or not args.audio_state:
        raise ValueError('Import requires --audio-text and --audio-state raw|processed')
    if args.audio_text.read_text(encoding='utf-8-sig').strip() != data['narration'].strip():
        raise ValueError('Imported audio transcript does not match the episode narration')
    if args.audio.suffix.lower() not in {'.wav', '.mp3', '.flac', '.m4a'}:
        raise ValueError('Supported imported audio: WAV, MP3, FLAC, M4A')
    source_hash = digest(args.audio)
else:
    if args.audio_text or args.audio_state:
        raise ValueError('--audio-text/--audio-state require --audio')
    source_hash = None

try:
    existing = require_voice(root, data)
except ValueError:
    existing = None
if existing and (not args.audio or (existing.get('source_sha256') == source_hash and existing.get('source_state') == args.audio_state)):
    print('REUSE master audio (visual changes never regenerate speech)')
    raise SystemExit(0)

if args.audio and args.audio_state == 'processed':
    dest = folder/('master'+args.audio.suffix.lower())
    if args.audio.resolve() != dest.resolve():
        shutil.copy2(args.audio, dest)
    record = {'method': 'import-processed', 'source_sha256': source_hash, 'source_state': 'processed',
              'tempo_applications_this_run': 0, 'source_path': str(args.audio.resolve())}
else:
    raw = folder/'master-raw.wav'
    native_speed = False
    if args.audio:
        run(['ffmpeg', '-y', '-v', 'error', '-i', args.audio, '-c:a', 'pcm_s16le', raw])
        record = {'method': 'import-raw', 'source_sha256': source_hash, 'source_state': 'raw'}
    else:
        import torch
        import soundfile as sf
        torch.set_num_threads(6)
        if args.device.startswith('cuda') and torch.cuda.mem_get_info()[0] < 6*1024**3:
            raise RuntimeError('Less than 6 GiB free VRAM; do not stop other workloads')
        if profile['engine'] == 'CosyVoice 3':
            from cosyvoice_worker import synthesize_daily
            if args.device != 'cuda:0':
                raise ValueError('The local CosyVoice daily runtime uses cuda:0')
            samples, sr, groups = synthesize_daily(data, profile, COSY_SYNTHESIS)
            record = {'method': 'synthesize-grouped', 'synthesis': COSY_SYNTHESIS, 'groups': groups}
            native_speed = True
        else:
            from qwen_tts import Qwen3TTSModel
            torch.manual_seed(SYNTHESIS['seed'])
            model = Qwen3TTSModel.from_pretrained(os.environ.get('YANGMAO_QWEN_MODEL', str(AUDITION/'models/qwen-customvoice')),
                device_map=args.device, dtype=torch.float32 if args.device == 'cpu' else torch.bfloat16,
                attn_implementation='sdpa', local_files_only=True)
            paragraphs = narration_paragraphs(data)
            if data.get('mode', 'daily') in ('article', 'explainer'):
                waves, sr = model.generate_custom_voice(text='\n\n'.join(paragraphs), language=profile['language'],
                    speaker=profile['speaker'], instruct=profile['instruction'], max_new_tokens=SYNTHESIS['max_new_tokens'])
                samples = waves[0]
                record = {'method': 'synthesize-continuous', 'synthesis_calls': 1, 'synthesis': SYNTHESIS}
            else:
                from voice_chunks import synthesize_groups
                samples, sr, groups = synthesize_groups(model, paragraphs, profile, DAILY_SYNTHESIS)
                record = {'method': 'synthesize-grouped', 'synthesis': DAILY_SYNTHESIS, 'groups': groups}
        sf.write(raw, samples, sr, subtype='PCM_16')
    dest = folder/'master.wav'
    tempo = "anull" if native_speed else f'atempo={profile["postprocess"]["tempo"]}'
    loud = f'loudnorm=I={profile["postprocess"]["target_lufs"]}:TP={profile["postprocess"]["target_true_peak_db"]}:LRA=11'
    scan = run(['ffmpeg', '-hide_banner', '-i', raw, '-af', tempo+','+loud+':print_format=json', '-f', 'null', '-'], capture_output=True, text=True).stderr
    meter, _ = json.JSONDecoder().raw_decode(scan[scan.rfind('{'):])
    effect = (loud+f':linear=true:measured_I={meter["input_i"]}:measured_TP={meter["input_tp"]}:'
              f'measured_LRA={meter["input_lra"]}:measured_thresh={meter["input_thresh"]}:offset={meter["target_offset"]}')
    run(['ffmpeg', '-y', '-v', 'error', '-i', raw, '-af', tempo+','+effect, '-ar', '48000', '-c:a', 'pcm_s16le', dest])
    record.update({'raw_sha256': digest(raw), 'raw_duration': audio_duration(raw), 'tempo_applications_this_run': 1, 'tempo_stage': 'model' if native_speed else 'postprocess'})

length = audio_duration(dest)
if length <= 0:
    raise ValueError('Master audio is empty')
record.update({'key': voice_key(data, profile, record.get('synthesis', SYNTHESIS)), 'audio_src': dest.relative_to(root).as_posix(),
               'audio_sha256': digest(dest), 'duration': length, 'profile': profile,
               'processing_seconds': time.perf_counter()-started})
write(folder/'master.json', record)
print(f'MASTER {length:.3f}s; {record["method"]}')
