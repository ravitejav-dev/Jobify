#!/usr/bin/env python3
"""Checks for the local server's read-only inbox helpers: message text and LinkedIn job alerts.
Run: python3 backend/test_server_inbox.py"""
import email
import importlib.util
import sys
import unittest
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path

spec = importlib.util.spec_from_file_location("jobify_server", Path(__file__).with_name("server.py"))
server = importlib.util.module_from_spec(spec)
sys.argv = sys.argv[:1]
spec.loader.exec_module(server)


def message(plain: str = "", html_body: str = "", sender: str = "LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>"):
    msg = MIMEMultipart("alternative")
    msg["From"] = sender
    msg["Subject"] = "software engineer: new jobs"
    if plain:
        msg.attach(MIMEText(plain, "plain"))
    if html_body:
        msg.attach(MIMEText(html_body, "html"))
    return email.message_from_bytes(msg.as_bytes())


class LinkedInAlertJobs(unittest.TestCase):
    def test_plain_text_alert_lists_each_job_once(self):
        msg = message(
            "Your job alert for software engineer\n\n"
            "Software Engineer, Backend\nExample Co\nAustin, TX (Remote)\n"
            "View job: https://www.linkedin.com/comm/jobs/view/3912345678/?trackingId=abc\n\n"
            "Machine Learning Engineer\nSample Labs\nNew York, NY\n3 applicants\n"
            "View job: https://www.linkedin.com/comm/jobs/view/3912345679/?trk=x\n\n"
            "See all jobs: https://www.linkedin.com/comm/jobs/search\n",
            '<a href="https://www.linkedin.com/comm/jobs/view/3912345678/">Software Engineer, Backend</a>',
        )
        jobs = server.linkedin_alert_jobs(msg)
        self.assertEqual([j["jobId"] for j in jobs], ["3912345678", "3912345679"])
        self.assertEqual(jobs[0]["title"], "Software Engineer, Backend")
        self.assertEqual(jobs[0]["company"], "Example Co")
        self.assertEqual(jobs[0]["location"], "Austin, TX (Remote)")
        self.assertEqual(jobs[1]["company"], "Sample Labs")
        self.assertEqual(jobs[1]["location"], "New York, NY")
        # Links are rebuilt from the job id alone, so no tracking parameters are kept.
        self.assertEqual(jobs[0]["url"], "https://www.linkedin.com/jobs/view/3912345678/")

    def test_html_only_alert_uses_link_text_and_skips_buttons(self):
        msg = message(html_body=(
            '<p><a href="https://www.linkedin.com/comm/jobs/view/111222333/?x=1"><b>Data Engineer</b></a></p>'
            '<a href="https://www.linkedin.com/comm/jobs/view/111222333/">View job</a>'
            '<a href="https://www.linkedin.com/comm/jobs/view/444555666/">Apply now</a>'
        ))
        jobs = server.linkedin_alert_jobs(msg)
        self.assertEqual([(j["jobId"], j["title"]) for j in jobs], [("111222333", "Data Engineer")])

    def test_mail_without_job_links_gives_nothing(self):
        self.assertEqual(server.linkedin_alert_jobs(message("Thanks for applying to Example Co.")), [])

    def test_only_linkedin_alert_senders_are_recognised(self):
        self.assertTrue(server.LINKEDIN_ALERT_SENDER.search("LinkedIn <jobalerts-noreply@linkedin.com>"))
        self.assertTrue(server.LINKEDIN_ALERT_SENDER.search("jobs-listings@linkedin.com"))
        self.assertFalse(server.LINKEDIN_ALERT_SENDER.search("Someone <jobalerts-noreply@linkedin.com.example.net>"))
        self.assertFalse(server.LINKEDIN_ALERT_SENDER.search("Recruiter <talent@example.com>"))


class MessageText(unittest.TestCase):
    def test_body_keeps_paragraphs_and_shortens_long_links(self):
        msg = message("Hi,\n\nWe'd like to schedule a call.\n\nhttps://example.com/" + "x" * 80, sender="talent@example.com")
        text = server._message_text(msg)
        self.assertIn("Hi,\n\nWe'd like to schedule a call.", text)
        self.assertIn("[link]", text)
        self.assertNotIn("x" * 80, text)

    def test_html_body_becomes_text(self):
        msg = message(html_body="<p>Thank you for applying.</p><p>We will be in touch.</p><script>bad()</script>", sender="talent@example.com")
        text = server._message_text(msg)
        self.assertEqual(text, "Thank you for applying.\nWe will be in touch.")
        self.assertEqual(server._message_snippet(msg), "Thank you for applying. We will be in touch.")


if __name__ == "__main__":
    unittest.main(verbosity=1)
