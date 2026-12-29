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

    def test_public_table_has_60_real_wss_rows_or_no_result(self):
        import aws_gust
        rows = [{"tm": row.split()[0], "awsStnId": 108, "awsWss": row.split()[5],
                 "awsTroblKnd": "", "awsWs10": "99.5", "awsWs1": "95.0"} for row in self.rows]
        payload = dict(db="MINDB_01M", stnId="108", dataTm=rows[0]["tm"], windUnit="m/s", items=rows)
        result = aws_gust.public_hour(payload, 108, self.end)
        self.assertEqual((result["speed_mps"], result["sample_count"]), (5.9, 60))
        self.assertEqual(result["status"], "reference_only")
        self.assertFalse(matches_hour(result, 108, self.end))
        for change in [dict(db="DAYDB"), dict(stnId="112"), dict(dataTm="bad"), dict(windUnit="km/h"),
                       dict(items=rows[:59]), dict(items=rows[1:] + [rows[1]])]:
            self.assertIsNone(aws_gust.public_hour({**payload, **change}, 108, self.end))
        for change in [dict(awsStnId=119), dict(awsTroblKnd="점검"), dict(awsWss=None),
                       dict(awsWss="NaN"), dict(awsWss="-9"), dict(tm="bad")]:
            altered = [{**rows[0], **change}] + rows[1:]
            self.assertIsNone(aws_gust.public_hour(dict(payload, items=altered), 108, self.end))

    def test_tied_peaks_use_first_minute_regardless_of_provider_order(self):
        from aws_gust import public_hour
        rows = [line.split() for line in self.rows]
        rows[2][5] = rows[13][5] = "6.1"
        expected = (self.end - timedelta(minutes=13)).isoformat()
        for ordered in (rows, rows[::-1]):
            api = self.parse([" ".join(r) for r in ordered])
            portal = public_hour(dict(db="MINDB_01M", stnId="108", dataTm=rows[0][0], windUnit="m/s",
                items=[dict(tm=r[0], awsStnId=108, awsTroblKnd="", awsWss=r[5]) for r in ordered]), 108, self.end)
            self.assertEqual((api["peak_utc"], portal["peak_utc"]), (expected, expected))
            self.assertEqual((api["speed_mps"], portal["speed_mps"]), (6.1, 6.1))
            self.assertFalse(matches_hour(portal, 108, self.end))
