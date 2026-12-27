from datetime import datetime, timedelta, timezone
from unittest import TestCase
from aws_gust import parse_hour, matches_hour


class MinuteGustTests(TestCase):
    def setUp(self):
        self.end = datetime(2026, 12, 25, 15, 0, tzinfo=timezone.utc)
        self.header = "#START7777\n# YYMMDDHHMI STN WD1 WS1 WDS WSS WD10 WS10 TA\n"
        self.rows = [f'{self.end + timedelta(hours=9, minutes=-i):%Y%m%d%H%M} 108 30 90 70 {i/10} 60 55 20'
                     for i in range(60)]

    def parse(self, rows):
        return parse_hour(self.header + "\n".join(rows), 108, self.end)

    def test_midnight_and_wss_only(self):
        obs = self.parse(self.rows)
        self.assertTrue(matches_hour(obs, 108, self.end))
        self.assertEqual(obs["speed_mps"], 5.9)
        self.assertEqual(obs["peak_utc"], obs["start_utc"])

    def test_no_partial_hour_or_substitutions(self):
        for rows in (self.rows[1:], self.rows + self.rows[:1], self.rows[:59] + self.rows[:1],
                     [self.rows[0].replace("108", "112")] + self.rows[1:],
                     [self.rows[0].replace("0000 ", "0001 ")] + self.rows[1:]):
            self.assertFalse(matches_hour(self.parse(rows), 108, self.end))
        for bad in ["nan", "-9", "inf", "150", "missing"]:
            self.assertFalse(matches_hour(self.parse([self.rows[0].replace("0.0", bad)] + self.rows[1:]), 108, self.end))
        self.header = self.header.replace("WSS", "WS")
        self.assertFalse(matches_hour(self.parse(self.rows), 108, self.end))
