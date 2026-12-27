"""Compile shared musical cues to independent, editable Live automation lanes.

`points` contain [beat offset from impact, target] and end at offset 0 or later.
A target of None restores the actual saved Manual, not an assumed default.
Use relative dB for gain controls or literal device values (Hz, ratio, etc.).
"""
from dataclasses import dataclass
from math import isfinite


def number(value):
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError('use finite numbers')
    return value


@dataclass(frozen=True)
class Lane:
    track: str
    parameter: str
    initial: float
    unit: str
    points: tuple

    def values(self, impact):
        if self.unit not in ('raw', 'db') or not self.track or not self.parameter:
            raise ValueError('invalid lane')
        if self.unit == 'db' and self.parameter != 'volume' and not self.parameter.startswith('send:'):
            raise ValueError('relative dB only applies to mixer gain')
        if len(self.points) < 3 or self.points[0][1] is not None or self.points[-1][1] is not None:
            raise ValueError('start and end at the saved setting')
        if self.points[0][0] >= 0 or self.points[-1][0] < 0:
            raise ValueError('curve must straddle the impact')
        result = []
        for offset, target in self.points:
            beat = number(impact) + number(offset)
            if beat < 0 or result and beat <= result[-1][0]:
                raise ValueError('unsorted or negative time')
            initial = number(self.initial)
            if target is None:
                value = initial
            elif self.unit == 'db':
                value = initial * 10 ** (number(target) / 20)
                if not .0003162277 <= value <= 1:
                    raise ValueError('mixer curve would exceed its permitted range')
            else:
                value = number(target)
            result.append([beat, number(value)])
        return result


def compile_plan(cues):
    """Each cue has one downbeat and any number of independent gestures."""
    channels = {}
    for impact, lanes in cues:
        for lane in lanes:
            key = (lane.track, lane.parameter)
            item = channels.setdefault(key, dict(track=lane.track, parameter=lane.parameter,
                                                 initial=lane.initial, points=[]))
            if lane.initial != item['initial']:
                raise ValueError('saved value changed between cues')
            points = lane.values(impact)
            if item['points'] and points[0][0] <= item['points'][-1][0]:
                raise ValueError('overlapping gestures on the same parameter')
            item['points'].extend(points)
    if not channels:
        raise ValueError('empty transition')
    return list(channels.values())
