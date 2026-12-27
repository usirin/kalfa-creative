"""Add native Arrangement envelopes to a NEW sibling Live 12 set, offline.

    python3 envelopes.py SOURCE.als PLAN.json DEST.als
    write_automation(source, plan, dest)  # plan is the decoded JSON array

Example item: {"track":"Keys", "parameter":"send:1", "initial":0.1,
               "points":[[0,0.1],[4,0.4],[8,0.1]]}

Use absolute Arrangement beats and raw Manual values, not dB or percentages.
Selectors: volume, send:N (B is 1), device:N:DirectXmlTag. Indices are
zero-based positions, not XML Ids. Only continuous top-level device controls
are supported. Work from a saved, closed set; open the copy after success.
"""

import argparse
import gzip
import json
import math
import os
from pathlib import Path
import re
import stat
import xml.etree.ElementTree as ET
from xml.parsers import expat
import zlib


_TRACKS = {'AudioTrack', 'MidiTrack', 'GroupTrack', 'ReturnTrack'}
_PREROLL = '-63072000'


def _one(parent, tag):
    matches = parent.findall(tag)
    if len(matches) != 1:
        raise ValueError(f'expected exactly one {tag} in {parent.tag}')
    return matches[0]


def _value(parent, tag):
    value = _one(parent, tag).get('Value')
    if value is None:
        raise ValueError(f'missing {tag} value')
    return value


def _id(text):
    if not re.fullmatch(r'0|[1-9][0-9]*', text or '') or int(text) > 2147483647:
        raise ValueError('invalid XML identifier')
    return int(text)


def _unique_ids(items):
    ids = [_id(item.get('Id')) for item in items]
    if len(set(ids)) != len(ids):
        raise ValueError('duplicate XML identifier')
    return ids


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError('expected a finite number')
    return float(value)


def _xml_number(text):
    if not re.fullmatch(r'[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?', text):
        raise ValueError('invalid XML number')
    return _number(float(text))


def _index(root):
    if (root.tag != 'Ableton' or root.get('MajorVersion') != '5' or
            not re.fullmatch(r'12\.[0-9]+_[0-9]+', root.get('MinorVersion', ''))):
        raise ValueError('expected a Live 12 set')
    live = _one(root, 'LiveSet')
    tracks = _one(live, 'Tracks')
    _unique_ids(tracks)
    names = {}
    for track in tracks:
        if track.tag not in _TRACKS:
            raise ValueError('unsupported track type')
        name = _one(track, 'Name')
        for tag in ('UserName', 'EffectiveName'):
            if name.find(tag) is not None:
                names.setdefault(_value(name, tag), set()).add(track)

    # Pointees are global. A new envelope references an existing target, so
    # it never consumes NextPointeeId. Envelope and event IDs are list-local.
    ids = _unique_ids(e for e in live.iter() if e.tag == 'Pointee' or
                      (e.tag.endswith('Target') and 'Id' in e.attrib))
    if _id(_value(live, 'NextPointeeId')) <= max(ids, default=0):
        raise ValueError('inconsistent NextPointeeId')
    for envelope in live.iter('AutomationEnvelope'):
        _one(envelope, 'EnvelopeTarget')
    used = {_id(_value(target, 'PointeeId')) for target in live.iter('EnvelopeTarget')}
    return names, used


def _track(names, key):
    if not isinstance(key, str) or not key.strip() or len(names.get(key, ())) != 1:
        raise ValueError('missing or ambiguous track name')
    track, = names[key]
    if track.tag != 'ReturnTrack' or track.find('Freeze') is not None:
        if _value(track, 'Freeze') != 'false':
            raise ValueError('frozen or unknown track state')
    return track


def _at(items, index):
    _unique_ids(items)
    if int(index) >= len(items):
        raise ValueError('parameter index out of range')
    return items[int(index)]


def _parameter(track, selector):
    if not isinstance(selector, str):
        raise ValueError('expected a parameter selector')
    chain = _one(track, 'DeviceChain')
    if selector == 'volume':
        return _one(_one(chain, 'Mixer'), 'Volume'), 0.0, 1.0
    send = re.fullmatch(r'send:(0|[1-9][0-9]*)', selector)
    if send:
        sends = _one(_one(chain, 'Mixer'), 'Sends')
        if any(item.tag != 'TrackSendHolder' for item in sends):
            raise ValueError('unknown send layout')
        holder = _at(sends, send[1])
        if _value(holder, 'EnabledByUser') != 'true':
            raise ValueError('disabled send')
        return _one(holder, 'Send'), 0.0, 1.0
    device = re.fullmatch(r'device:(0|[1-9][0-9]*):([A-Za-z_][A-Za-z0-9_.-]*)', selector)
    if not device:
        raise ValueError('unknown parameter selector')
    devices = _one(_one(chain, 'DeviceChain'), 'Devices')
    param = _one(_at(devices, device[1]), device[2])
    # Live also gives enum controls a numeric Manual and MidiControllerRange.
    # Continuous controls additionally have a ModulationTarget. Never write
    # FloatEvents to a switch or an enum, or target the modulation ID itself.
    _id(_one(param, 'ModulationTarget').get('Id'))
    if param.find('MidiCCOnOffThresholds') is not None:
        raise ValueError('not a continuous parameter')
    if param.find('MidiControllerRange') is None:
        return param, 0.0, 1.0
    limits = _one(param, 'MidiControllerRange')
    low, high = (_xml_number(_value(limits, tag)) for tag in ('Min', 'Max'))
    if not -3.402823466e38 <= low < high <= 3.402823466e38:
        raise ValueError('invalid device parameter limits')
    return param, low, high


def _points(item, manual, low, high):
    if _number(item['initial']) != manual:
        raise ValueError('initial does not match current Manual')
    points = item['points']
    if not isinstance(points, list) or len(points) < 2:
        raise ValueError('expected at least two points')
    result = []
    for point in points:
        if not isinstance(point, list) or len(point) != 2:
            raise ValueError('expected [beat, value]')
        beat, value = map(_number, point)
        if beat < 0 or (result and beat <= result[-1][0]):
            raise ValueError('beats must be nonnegative and strictly increasing')
        if not low <= value <= high:
            raise ValueError('value outside parameter limits')
        result.append((beat, value))
    if result[0][1] != manual or result[-1][1] != manual:
        raise ValueError('both endpoints must equal Manual')
    return result


def _envelope(index, target, manual, points):
    if index > 2147483647:
        raise ValueError('no available envelope ID')
    envelope = ET.Element('AutomationEnvelope', Id=str(index))
    link = ET.SubElement(envelope, 'EnvelopeTarget')
    ET.SubElement(link, 'PointeeId', Value=str(target))
    automation = ET.SubElement(envelope, 'Automation')
    events = ET.SubElement(automation, 'Events')
    ET.SubElement(events, 'FloatEvent', Id='0', Time=_PREROLL, Value=manual)
    for i, (beat, value) in enumerate(points, 1):
        ET.SubElement(events, 'FloatEvent', Id=str(i), Time=str(beat), Value=str(value))
    state = ET.SubElement(automation, 'AutomationTransformViewState')
    ET.SubElement(state, 'IsTransformPending', Value='false')
    ET.SubElement(state, 'TimeAndValueTransforms')
    return envelope


def _apply(root, plan):
    if not isinstance(plan, list) or not plan:
        raise ValueError('expected a nonempty automation plan array')
    names, used = _index(root)
    additions = {}
    for i, item in enumerate(plan):
        try:
            if not isinstance(item, dict) or item.keys() != {'track', 'parameter', 'initial', 'points'}:
                raise ValueError('expected track, parameter, initial, points')
            track = _track(names, item['track'])
            param, low, high = _parameter(track, item['parameter'])
            target = _one(param, 'AutomationTarget')
            if _value(target, 'LockEnvelope') != '0':
                raise ValueError('locked automation target')
            pid = _id(target.get('Id'))
            if pid in used:
                raise ValueError('existing or duplicate automation target')
            used.add(pid)
            manual = _value(param, 'Manual')
            points = _points(item, _xml_number(manual), low, high)
            container = _one(_one(track, 'AutomationEnvelopes'), 'Envelopes')
            if any(e.tag != 'AutomationEnvelope' for e in container):
                raise ValueError('unknown automation layout')
            index = max(_unique_ids(container), default=-1) + 1
            envelope = _envelope(index, pid, manual, points)
            container.append(envelope)
            additions.setdefault(track.get('Id'), []).append(ET.tostring(envelope))
        except (ValueError, OverflowError) as exc:
            raise ValueError(f'plan item {i}: {exc}') from exc
    return additions


def _splice(xml, additions):
    """Locate exact XML byte boundaries; don't reserialize unrelated set data."""
    parser = expat.ParserCreate()
    stack = []
    edits = []

    def start(tag, attrs):
        stack.append((tag, attrs.get('Id'), parser.CurrentByteIndex))

    def end(tag):
        if (tag == 'Envelopes' and len(stack) == 6 and stack[2][0] == 'Tracks'
                and stack[4][0] == 'AutomationEnvelopes' and stack[3][1] in additions):
            content = b''.join(additions[stack[3][1]])
            offset = stack[-1][2]
            empty = re.compile(rb'<Envelopes\s*/>').match(xml, offset)
            if empty:
                edits.append((offset, empty.end(), b'<Envelopes>' + content + b'</Envelopes>'))
            else:
                pos = parser.CurrentByteIndex
                edits.append((pos, pos, content))
        stack.pop()

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.Parse(xml, True)
    if len(edits) != len(additions):
        raise ValueError('unexpected track envelope layout')
    chunks = []
    cursor = 0
    for start, end, content in edits:
        chunks.extend((xml[cursor:start], content))
        cursor = end
    chunks.append(xml[cursor:])
    return b''.join(chunks)


def _render(xml, plan):
    if b'\0' in xml or b'<!DOCTYPE' in xml:
        raise ValueError('unsupported XML encoding or DTD')
    xml.decode('utf-8')
    root = ET.fromstring(xml)
    additions = _apply(root, plan)
    result = gzip.compress(_splice(xml, additions), mtime=0)
    # Compare the entire decoded copy against the independently edited tree.
    expected = ET.tostring(root)
    del root
    if ET.tostring(ET.fromstring(gzip.decompress(result))) != expected:
        raise ValueError('automation XML verification failed')
    return result


def write_automation(source, plan, dest):
    """Write a new sibling .als, refusing existing files and symlinks."""
    source, dest = Path(source), Path(dest)
    if any(p.suffix.lower() != '.als' for p in (source, dest)):
        raise ValueError('source and destination must be .als files')
    if not source.parent.samefile(dest.parent) or source.name == dest.name:
        raise ValueError('destination must be a new sibling')
    directory = os.open(source.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fd = os.open(source.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, 'rb') as stream:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError('source must be a regular file')
            data = _render(gzip.decompress(stream.read()), plan)
        flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        fd = os.open(dest.name, flags, 0o600, dir_fd=directory)
        created = os.fstat(fd)
        try:
            with os.fdopen(fd, 'w+b') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(fd)
                stream.seek(0)
                if stream.read() != data:
                    raise OSError('destination readback failed')
        except BaseException:
            current = os.stat(dest.name, dir_fd=directory, follow_symlinks=False)
            if os.path.samestat(created, current):
                os.unlink(dest.name, dir_fd=directory)
            raise
    finally:
        os.close(directory)


def _object(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError('duplicate JSON key')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('source')
    parser.add_argument('plan', type=Path)
    parser.add_argument('dest')
    args = parser.parse_args()
    try:
        plan = json.loads(args.plan.read_text(encoding='utf-8'), object_pairs_hook=_object)
        write_automation(args.source, plan, args.dest)
    except (OSError, EOFError, ValueError, ET.ParseError, expat.ExpatError, zlib.error) as exc:
        parser.error(str(exc))


if __name__ == '__main__':
    main()
