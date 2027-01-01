"""No subprocess or network access in quota-window tests."""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

import account_quota
import account_routes
import account_store
import account_tier_refresh
import account_window
import bridge_settings as settings


class QuotaWindowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        accounts = Path(temp.name)
        (accounts / "other.json").write_text(json.dumps({"token": {"access_token": "fixture-oauth"}}))
        self.now = time.time()
        self.group = "Gemini Models"
        self.window = {"model": self.group, "type": "five_hour", "percentage": 100}
        self.week = {"model": self.group, "type": "weekly", "percentage": 42}
        self.entry = {
            "account_id": "other", "timestamp": self.now, "quota_mode": "percentage",
            "quotas": [self.window, self.week, {"model": "Gemini 4 Argon", "type": "weekly", "percentage": 0}],
        }
        self.models = [
            {"id": "gemini-4-argon-low"}, {"id": "gemini-pro-orchestrator"}, {"id": "gemini-4-neon-high"},
            {"id": "gemini-4-hydrogen-low"}, {"id": "claude-sonnet-4-6"}, {"id": "gpt-oss-120b-medium"},
        ]
        self.account = {"cloudaicompanionProject": "test-project", "paidTier": {"id": "g1-pro-tier"}}
        self.disconnected = AsyncMock(return_value=False)
        self.calls = []

        def post(url, token, body, env):
            self.calls.append((url, token, body))
            if url.endswith(":loadCodeAssist"):
                return self.account
            return {"response": {"candidates": [{"finishReason": "MAX_TOKENS"}]}}

        for guard in (
            patch.object(settings, "ACCOUNTS_DIR", accounts),
            patch.object(account_window, "egress_environment", return_value={}),
            patch.object(account_store, "fetch_account_models", AsyncMock(return_value=self.models)),
            patch.object(account_quota, "get_cached_account_quota_entry", return_value=self.entry),
            patch.object(account_tier_refresh, "_http_post_json", side_effect=post),
        ):
            guard.start()
            self.addCleanup(guard.stop)

    async def test_exact_account_and_single_bounded_request_per_group(self):
        for group, model in (("Gemini Models", "gemini-4-hydrogen-low"), ("Claude and GPT models", "gpt-oss-120b-medium")):
            self.week["model"] = self.window["model"] = group
            self.window["resets_at"] = datetime.fromtimestamp(self.now + 18000, timezone.utc).isoformat()
            self.calls.clear()
            await account_window.start_window("other", group, self.disconnected)
            self.assertEqual(len(self.calls), 2)
            url, token, body = self.calls[-1]
            self.assertEqual(url, "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent")
            self.assertEqual(token, "fixture-oauth")
            self.assertEqual(body["project"], "test-project")
            self.assertEqual(body["model"], model)
            self.assertNotIn("allowedCreditTypes", body)
            self.assertEqual(body["request"], {
                "contents": [{"role": "user", "parts": [{"text": "."}]}],
                "generationConfig": {"maxOutputTokens": 1},
            })
        self.assertEqual(account_store.fetch_account_models.await_args.args, ("other",))

    async def test_skip_stale_running_exhausted_wrong_account_and_rounded_windows(self):
        usage = {"command": {"data": {"groups": [{
            "name": self.group, "buckets": [{"window": "5h", "remaining_fraction": 0.999}],
        }]}}}
        rounded, = account_quota._parse_usage_output(json.dumps(usage))
        self.assertEqual(rounded["percentage"], 100)
        for obj, change in (
            (self.entry, {"account_id": "active"}),
            (self.entry, {"timestamp": self.now - 3600}),
            (self.entry, {"quota_mode": "managed"}),
            (self.window, {"percentage": 90}),
            (self.window, rounded),
            (self.window, {"resets_at": datetime.fromtimestamp(self.now + 300, timezone.utc).isoformat()}),
            (self.week, {"percentage": 0}),
        ):
            with self.subTest(change=change), patch.dict(obj, change), self.assertRaises(ValueError):
                await account_window.start_window("other", self.group, self.disconnected)
        with self.assertRaises(ValueError):
            await account_window.start_window("missing", self.group, self.disconnected)
        self.assertFalse(self.calls)
        account_store.fetch_account_models.assert_not_awaited()

    async def test_no_model_fallback_no_managed_billing_no_send_after_cancellation(self):
        with patch.object(account_store, "fetch_account_models", AsyncMock(return_value=[{"id": "gemini-4-argon-low"}])):
            with self.assertRaises(ValueError):
                await account_window.start_window("other", self.group, self.disconnected)
        with patch.dict(self.account, paidTier={"id": "ws-team-premium"}), self.assertRaises(ValueError):
            await account_window.start_window("other", self.group, self.disconnected)
        self.disconnected.return_value = True
        with self.assertRaises(ValueError):
            await account_window.start_window("other", self.group, self.disconnected)
        self.assertTrue(all(call[0].endswith(":loadCodeAssist") for call in self.calls))

    async def test_route_sanitizes_errors_and_never_retries_generation(self):
        body = account_routes.QuotaWindowRequest(account_id="other", group=self.group)
        request = AsyncMock()
        request.is_disconnected.return_value = False
        with patch.object(account_tier_refresh, "_http_post_json", side_effect=[self.account, OSError("secret")]) as post:
            with self.assertRaises(HTTPException) as raised:
                await account_routes.start_quota_window_ep(body, request)
            self.assertEqual(raised.exception.status_code, 502)
            self.assertNotIn("secret", raised.exception.detail)
            self.assertEqual(post.call_count, 2)
