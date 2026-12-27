import unittest
from transition import Lane, compile_plan


class LinkedMoves(unittest.TestCase):
    def test_drop_and_delayed_return_have_independent_resets(self):
        lift = Lane('Bow', 'send:1', .22, 'db', ((-4, None), (-1, 6), (-.25, -10), (0, None)))
        thin = Lane('Low', 'volume', .55, 'db', ((-1.5, None), (-.5, -18), (0, None)))
        cutoff = Lane('Keys', 'device:0:Filter_Frequency', 400, 'raw',
                      ((-8, None), (-2, 1400), (-.5, 6200), (0, None)))
        sends, bass, keys = compile_plan([(32, [lift, thin, cutoff]), (58, [lift, thin])])
        self.assertEqual([p[0] for p in sends['points']], [28, 31, 31.75, 32, 54, 57, 57.75, 58])
        self.assertAlmostEqual(sends['points'][1][1], .439, places=3)
        self.assertEqual(sends['points'][3:5], [[32, .22], [54, .22]])
        self.assertLess(bass['points'][-2][1], .07)
        self.assertEqual(bass['points'][-1], [58, .55])
        self.assertEqual(keys['points'][-2], [31.5, 6200])

    def test_no_leaked_moves_or_ambiguous_collisions(self):
        def curve(pts):
            return Lane('Keys', 'send:1', .6, 'db', pts)
        valid = curve([(-4, None), (-1, 3), (0, None)])
        with self.assertRaisesRegex(ValueError, 'overlapping'):
            compile_plan([(32, [valid]), (33, [valid])])
        for pts in [[(-4, None), (-1, 3), (0, 2)], [(-3, None), (-1, 10), (0, None)],
                    [(-3, None), (-3, 1), (0, None)], [(-5, None), (-2, float('nan')), (0, None)]]:
            with self.assertRaises(ValueError):
                compile_plan([(32, [curve(pts)])])
