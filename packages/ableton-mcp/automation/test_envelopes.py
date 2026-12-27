"""Synthetic offline tests: python3 -B -m unittest discover -s packages/ableton-mcp/automation"""

import gzip
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import envelopes


def control(tag, manual, pid, extra=''):
    return (f'<{tag}><Manual Value="{manual}"/>{extra}'
            f'<AutomationTarget Id="{pid}"><LockEnvelope Value="0"/></AutomationTarget>'
            f'<ModulationTarget Id="{pid + 1}"/></{tag}>')


def track(track_id, name, base, existing=''):
    sends = ''.join(
        f'<TrackSendHolder Id="{i}">{control("Send", 0.1, base + i)}'
        '<EnabledByUser Value="true"/></TrackSendHolder>' for i in (2, 6))
    limits = '<MidiControllerRange><Min Value="-4"/><Max Value="4"/></MidiControllerRange>'
    container = f'<Envelopes>\n{existing}\n</Envelopes>' if existing else '<Envelopes />'
    return f'''<AudioTrack Id="{track_id}">
        <Name><UserName Value="{name}"/><EffectiveName Value="{name} bus"/></Name>
        <Freeze Value="false"/>
        <AutomationEnvelopes>{container}</AutomationEnvelopes>
        <DeviceChain><Mixer><Sends>{sends}</Sends>{control('Volume', 0.5, base)}</Mixer>
          <DeviceChain><Devices><Effect Id="8">
            {control('Depth', 2, base + 8, limits)}
            {control('Mix.0', 0, base + 10)}
            <Mode><Manual Value="0"/>{limits}<AutomationTarget Id="{base+12}">
            <LockEnvelope Value="0"/></AutomationTarget></Mode>
          </Effect></Devices></DeviceChain>
        </DeviceChain>
    </AudioTrack>'''


EXISTING = ('<AutomationEnvelope Id="12"><EnvelopeTarget><PointeeId Value="22"/>'
            '</EnvelopeTarget><Automation><Events/></Automation></AutomationEnvelope>')
XML = f'''<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" MinorVersion="12.0_10000">
<LiveSet><NextPointeeId Value="100"/><Tracks>
{track(3, 'Keys', 20, EXISTING)}
{track(7, 'Bäss', 40)}
</Tracks><!-- <Envelopes /> --><Other Value='&amp;&#33;'/></LiveSet></Ableton>'''.encode()


def lane(track='Keys', parameter='volume', initial=0.5, peak=0.75):
    return dict(track=track, parameter=parameter, initial=initial,
                points=[[0, initial], [4.125, peak], [8, initial]])


class AutomationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.source = self.folder / 'source.als'
        self.dest = self.folder / 'result.als'
        self.original = gzip.compress(XML)
        self.source.write_bytes(self.original)

    def reject(self, plan, xml=XML):
        original = gzip.compress(xml)
        self.source.write_bytes(original)
        with self.assertRaises((ValueError, OSError)):
            envelopes.write_automation(self.source, plan, self.dest)
        self.assertEqual(self.source.read_bytes(), original)
        self.assertEqual(list(self.folder.iterdir()), [self.source])

    def test_native_envelopes_and_exact_unrelated_bytes(self):
        plan = [lane(), lane('Keys bus', 'send:1', 0.1),
                lane('Bäss', 'device:0:Depth', 2, -4), lane('Bäss', 'device:0:Mix.0', 0)]
        envelopes.write_automation(self.source, plan, self.dest)
        self.assertEqual(self.source.read_bytes(), self.original)
        data = gzip.decompress(self.dest.read_bytes())
        root = ET.fromstring(data)
        tracks = root.find('LiveSet/Tracks')
        containers = [t.find('AutomationEnvelopes/Envelopes') for t in tracks]
        self.assertEqual([len(c) for c in containers], [3, 2])
        added = containers[0][1:] + containers[1][:]
        self.assertEqual([e.get('Id') for e in added], ['13', '14', '0', '1'])
        for e, pid, item in zip(added, [20, 26, 48, 50], plan):
            self.assertEqual(e.find('EnvelopeTarget/PointeeId').get('Value'), str(pid))
            events = e.find('Automation/Events')
            self.assertEqual([n.tag for n in events], ['FloatEvent'] * 4)
            self.assertEqual([n.get('Id') for n in events], ['0', '1', '2', '3'])
            self.assertEqual([[float(n.get('Time')), float(n.get('Value'))] for n in events],
                             [[-63072000, item['initial']]] + item['points'])
            state = e.find('Automation/AutomationTransformViewState')
            self.assertEqual(state.find('IsTransformPending').get('Value'), 'false')
            self.assertIsNotNone(state.find('TimeAndValueTransforms'))
            data = data.replace(ET.tostring(e), b'', 1)
        self.assertEqual(data.replace(b'<Envelopes></Envelopes>', b'<Envelopes />'), XML)

    def test_reject_invalid_plans(self):
        for plan in ([], {}, [{}], [lane(), lane('Keys bus')], [lane(), lane('Missing')],
                     [lane('')], [lane(initial=0.5000001)], [lane(initial=True)],
                     [lane(peak=-0.01)], [lane(peak=1.01)], [lane(peak=False)],
                     [lane(peak=float('nan'))], [lane(peak=float('inf'))],
                     [lane(peak='0.5')], [dict(lane(), unknown=True)],
                     [lane(parameter='device:0:Depth', initial=2, peak=4.01)],
                     [lane(parameter='device:0:Mix.0', initial=0, peak=-0.1)],
                     [lane(parameter='device:0:Mode', initial=0)],
                     [lane(parameter='send:0', initial=0.1)],
                     [lane(parameter='send:1', initial=0.1, peak=2)]):
            with self.subTest(plan=plan):
                self.reject(plan)
        for selector in ('pan', 'send:2', 'send:-1', 'send:01', 'device:1:Depth',
                         'device:0:../Depth', 'device:0:*', 'device:0:Unknown', None):
            with self.subTest(selector=selector):
                self.reject([lane(parameter=selector)])

    def test_reject_invalid_points(self):
        for points in ([], None, [[0, 0.5]], [[0, 0.5], [2]], [[0, 0.4], [2, 0.5]],
                       [[0, 0.5], [2, 0.4]], [[-1, 0.5], [0, 0.5]], [[1, 0.5], [1, 0.5]],
                       [[2, 0.5], [1, 0.5]], [[0, 0.5], [float('inf'), 0.5]],
                       [[False, 0.5], [2, 0.5]], [[0, 0.5], [float('nan'), 0.5]]):
            with self.subTest(points=points):
                self.reject([dict(lane(), points=points)])

    def test_reject_ambiguous_or_unsafe_xml(self):
        for old, new in ((b'12.0_', b'11.0_'), (b'B\xc3\xa4ss bus', b'Keys'),
                         (b'AudioTrack Id="7"', b'AudioTrack Id="3"'),
                         (b'Freeze Value="false"', b'Freeze Value="true"'),
                         (b'NextPointeeId Value="100"', b'NextPointeeId Value="20"'),
                         (b'ModulationTarget Id="41"', b'ModulationTarget Id="20"'),
                         (b'PointeeId Value="22"', b'PointeeId Value="20"'),
                         (b'AutomationTarget Id="20"', b'AutomationTarget'),
                         (b'AutomationTarget Id="20"', b'AutomationTarget Id="-1"'),
                         (b'LockEnvelope Value="0"', b'LockEnvelope Value="1"'),
                         (b'<Manual Value="0.5"/>', b'<Manual Value="nan"/>'),
                         (b'<Volume>', b'<Volume><Manual Value="0.5"/>'),
                         (b'<Ableton ', b'<!DOCTYPE Ableton><Ableton ')):
            with self.subTest(old=old, new=new):
                self.assertIn(old, XML)
                self.reject([lane()], XML.replace(old, new))
        self.reject([lane(parameter='send:1', initial=0.1)],
                    XML.replace(b'EnabledByUser Value="true"', b'EnabledByUser Value="false"'))
        self.reject([lane()], XML.replace(b'<Other ', b'<EnvelopeTarget><PointeeId Value="20"/></EnvelopeTarget><Other '))

    def test_exclusive_sibling_files(self):
        other = self.folder / 'other'
        other.mkdir()
        link = self.folder / 'link.als'
        link.symlink_to(self.source)
        dangling = self.folder / 'dangling.als'
        dangling.symlink_to(other / 'missing.als')
        self.dest.write_bytes(b'keep')
        for destination in (self.source, self.dest, link, dangling, other / 'new.als', other.with_suffix('.xml')):
            with self.subTest(destination=destination), self.assertRaises((ValueError, OSError)):
                envelopes.write_automation(self.source, [lane()], destination)
        with self.assertRaises(OSError):
            envelopes.write_automation(link, [lane()], self.folder / 'new.als')
        self.assertTrue(link.is_symlink() and dangling.is_symlink())
        self.assertEqual(self.source.read_bytes(), self.original)
        self.assertEqual(self.dest.read_bytes(), b'keep')
        self.assertEqual(list(other.iterdir()), [])

    def test_corruption_and_write_failure_leave_no_output(self):
        with patch.object(envelopes, '_splice', return_value=XML):
            self.reject([lane()])
        with patch('os.fsync', side_effect=OSError('write failure')):
            self.reject([lane()])
        with patch('os.fsync', side_effect=lambda fd: self.dest.write_bytes(b'corrupted')):
            self.reject([lane()])

    def test_cli(self):
        plan = self.folder / 'plan.json'
        cmd = [sys.executable, '-B', envelopes.__file__, self.source, plan, self.dest]
        plan.write_text(json.dumps([lane()]).replace('"track":', '"track":"Keys", "track":'))
        result = subprocess.run(cmd, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'duplicate JSON key', result.stderr)
        self.assertFalse(self.dest.exists())
        plan.write_text(json.dumps([lane()]))
        result = subprocess.run(cmd, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(b'<PointeeId Value="20"', gzip.decompress(self.dest.read_bytes()))
        self.assertEqual(self.source.read_bytes(), self.original)


if __name__ == '__main__':
    unittest.main()
