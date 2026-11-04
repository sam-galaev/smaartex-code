import importlib.util
import pathlib
import unittest


MODULE_PATH = pathlib.Path(__file__).parents[1] / "http-diagnostic.py"
SPEC = importlib.util.spec_from_file_location("http_diagnostic", MODULE_PATH)
diagnostic = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(diagnostic)


class Response:
    def __init__(self, status, headers):
        self.status = status
        self.headers = headers
        self.closed = False

    def close(self):
        self.closed = True


class Opener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class HttpDiagnosticTests(unittest.TestCase):
    def test_reports_only_status_mime_and_hostname(self):
        response = Response(200, {"Content-Type": "text/html; charset=utf-8"})
        result = diagnostic.diagnose("https://rutube.ru/video/private-token", Opener(response))
        self.assertEqual(result, {
            "hostname": "rutube.ru", "status": 200, "content_type": "text/html",
            "redirect_hosts": [], "error_class": None,
        })
        self.assertTrue(response.closed)
        self.assertEqual("https://rutube.ru/video/private-token", diagnostic.checked_url("https://rutube.ru/video/private-token")[0].geturl())

    def test_tracks_redirect_host_without_path_or_query(self):
        first = Response(302, {"Location": "https://player.rutube.ru/embed/private-secret?token=hidden"})
        second = Response(200, {"Content-Type": "application/json"})
        result = diagnostic.diagnose("https://rutube.ru/watch", Opener(first, second))
        self.assertEqual(result["redirect_hosts"], ["player.rutube.ru"])
        self.assertEqual(result["content_type"], "application/json")
        self.assertNotIn("private-secret", repr(result))
        self.assertNotIn("hidden", repr(result))

    def test_blocks_redirect_to_local_host_without_following_it(self):
        response = Response(302, {"Location": "http://127.0.0.1/admin?token=hidden"})
        opener = Opener(response)
        result = diagnostic.diagnose("https://rutube.ru/", opener)
        self.assertEqual(result["error_class"], "BlockedRedirect")
        self.assertEqual(len(opener.requests), 1)
        self.assertNotIn("127.0.0.1", repr(result))

    def test_rejects_credentials_and_local_destinations(self):
        for value in ("https://user:password@example.org/", "http://localhost/", "http://192.168.1.2/"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                diagnostic.checked_url(value)

    def test_network_failure_exposes_only_error_class(self):
        result = diagnostic.diagnose("https://rutube.ru/private?token=hidden", Opener(OSError("https://secret.example/token=hidden")))
        self.assertEqual(result["error_class"], "OSError")
        self.assertNotIn("secret.example", repr(result))
        self.assertNotIn("hidden", repr(result))


if __name__ == "__main__":
    unittest.main()
