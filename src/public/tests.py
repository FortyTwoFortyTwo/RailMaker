from django.test import TestCase
from django.urls import reverse


class PageTests(TestCase):
    def test_home_page_renders(self):
        self.assertEqual(self.client.get(reverse("public:index")).status_code, 200)
