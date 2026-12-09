#!/usr/bin/env python3
"""Checks the web Hub's scoring-profile endpoint: only scoring fields leave, only this Hub page may read it.
Run: python3 backend/test_server_score_profile.py"""
import http.client
import importlib.util
import json
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

spec = importlib.util.spec_from_file_location("jobify_server", Path(__file__).with_name("server.py"))
server = importlib.util.module_from_spec(spec)
sys.argv = sys.argv[:1]
spec.loader.exec_module(server)

# A fictional person. Every value marked SECRET must never appear in the endpoint's answer.
PROFILE = {
    "profile": {
        "personal": {
            "fullName": "SECRET Pat Example", "email": "secret-pat@example.com", "phone": "SECRET-555-0100",
            "streetAddress": "SECRET 1 Main St", "postalCode": "SECRET-99999", "linkedin": "SECRET-linkedin",
            "totalYearsNumeric": 4, "yearsOfExperienceRange": "4 years"
        },
        "workAuthAndEEO": {
            "workAuthConfirmed": True, "authorizedUS": "Yes", "requireSponsorship": "Yes", "visaStatus": "H-1B",
            "gender": "SECRET-gender", "raceEthnicity": "SECRET-race", "veteranStatus": "SECRET-veteran",
            "disabilityStatus": "SECRET-disability", "desiredSalaryMin": 999123
        },
        "preferences": {"targetRoles": ["Backend Engineer"], "preferredLocations": ["Remote"]},
        "allSkillsFlat": ["Python", "PostgreSQL"],
        "workExperience": [{"company": "Acme", "title": "Engineer", "highlights": ["Built APIs"], "startMonth": "SECRET-month"}],
        "education": [{"school": "SECRET University"}],
        "resumes": [{"assetPath": "SECRET/resume.pdf"}]
    },
    "savedAnswers": [{"q": "SECRET question", "a": "SECRET answer"}]
}
EVIDENCE = {
    "identity": {"fullName": "SECRET Pat Example", "email": "secret-pat@example.com", "phone": "SECRET-555-0100"},
    "workAuthorization": {"status": "confirmed", "requiresSponsorship": True, "isUSCitizenOrPR": False},
    "experienceSummary": {"totalYearsText": "about 4 years"},
    "skills": [{"name": "Python", "aliases": [], "status": "confirmed"}],
    "evidence": [{"id": "e1", "text": "Built APIs in Python", "status": "confirmed"}],
    "roles": [{"id": "r1", "company": "Acme", "title": "Engineer", "location": "SECRET-city"}],
    "education": [{"school": "SECRET University", "gpa": "SECRET-gpa"}],
    "standardResume": {"pdfPath": "SECRET/standard.pdf"}
}


class ScoreProfileContents(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "local_profile.json").write_text(json.dumps(PROFILE), encoding="utf-8")
        (self.root / "local_evidence.json").write_text(json.dumps(EVIDENCE), encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def test_only_scoring_fields_leave(self):
        out = server.build_score_profile(self.root)
        self.assertTrue(out["ok"])
        blob = json.dumps(out)
        self.assertNotIn("SECRET", blob)
        self.assertNotIn("secret-pat@example.com", blob)
        self.assertNotIn("999123", blob)
        self.assertNotIn("identity", out["evidenceBank"])
        self.assertNotIn("education", out["profile"])
        self.assertEqual(out["profile"]["personal"], {"totalYearsNumeric": 4, "yearsOfExperienceRange": "4 years"})
        self.assertEqual(out["profile"]["workAuthAndEEO"]["requireSponsorship"], "Yes")
        self.assertEqual(out["profile"]["allSkillsFlat"], ["Python", "PostgreSQL"])
        self.assertFalse(out["evidenceBank"]["workAuthorization"]["isUSCitizenOrPR"])
        self.assertEqual(out["evidenceBank"]["roles"][0]["title"], "Engineer")

    def test_missing_files_say_so(self):
        out = server.build_score_profile(self.root / "nowhere")
        self.assertEqual(out, {"ok": False, "reason": "no_local_profile"})


class ScoreProfileAccess(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.JobifyHandler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def get(self, headers):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/score-profile", headers={"Host": f"127.0.0.1:{server.PORT}", **headers})
        resp = conn.getresponse()
        body = resp.read()
        conn.close()
        return resp.status, resp.getheader("Cache-Control"), resp.getheader("Access-Control-Allow-Origin"), body

    def test_hub_page_can_read_it(self):
        status, cache, cors, _ = self.get({"Sec-Fetch-Site": "same-origin"})
        self.assertEqual(status, 200)
        self.assertEqual(cache, "no-store")
        self.assertIsNone(cors)

    def test_other_sites_cannot(self):
        self.assertEqual(self.get({"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.get({"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.get({"Sec-Fetch-Site": "same-site"})[0], 403)

    def test_dns_rebinding_host_is_refused(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.request("GET", "/api/score-profile", headers={"Host": "attacker.example"})
        self.assertEqual(conn.getresponse().status, 403)
        conn.close()


if __name__ == "__main__":
    unittest.main()
