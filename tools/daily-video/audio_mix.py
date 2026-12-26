"""Quiet page-turn effects mixed under one continuous narration master."""
import html
from common import VIDEO, read, run

PROFILE = VIDEO / 'templates/terminal/audio-profile.json'


def page_turn_events(scenes):
    settings = read(PROFILE)['page_turn']
    if not settings['enabled']:
        return []
    return [{'source': settings['source'], 'start': round(scene['start'] + settings['start_offset'], 6),
             'duration': settings['duration'], 'gain': settings['gain'], 'fade_out': settings['fade_out']}
            for scene in scenes[1:]]


def effect_elements(events):
    return ''.join(f'<audio id="page-turn-{i}" class="clip" src="{html.escape(e["source"])}" data-start="{e["start"]}" data-duration="{e["duration"]}" data-volume="{e["gain"]}" data-fade-out="{e["fade_out"]}" data-track-index="4"></audio>' for i, e in enumerate(events))


def mux_audio(root, picture, master, target, duration, events):
    command = ['ffmpeg', '-y', '-v', 'error', '-i', picture, '-i', master]
    filters = ['[1:a]aresample=48000,asetpts=PTS-STARTPTS[voice]']
    labels = ['[voice]']
    for i, effect in enumerate(events, 2):
        source = (root / effect['source']).resolve()
        if not source.is_relative_to((root / 'assets').resolve()) or not source.is_file():
            raise ValueError('Page-turn sound must be an existing episode asset')
        command += ['-i', source]
        fade_start = max(0, effect['duration'] - effect['fade_out'])
        filters.append(f'[{i}:a]atrim=duration={effect["duration"]},asetpts=PTS-STARTPTS,aresample=48000,'
                       f'volume={effect["gain"]},afade=t=out:st={fade_start}:d={effect["fade_out"]},'
                       f'adelay={round(effect["start"]*1000)}:all=1[fx{i}]')
        labels.append(f'[fx{i}]')
    filters.append(''.join(labels) + f'amix=inputs={len(labels)}:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true[mix]')
    command += ['-filter_complex', ';'.join(filters), '-map', '0:v:0', '-map', '[mix]', '-c:v', 'copy',
                '-c:a', 'aac', '-b:a', '192k', '-t', duration, '-movflags', '+faststart', target]
    run(command)
