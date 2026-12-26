"""Tests for per-account AGY AI Credits (`useG1Credits`) isolation and API routes."""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import account_quota
import account_routes
import account_tiers
import agy_homes
import bridge_settings as settings


def _make_token(email: str) -> str:
    return json.dumps({
        "auth_method": "oauth",
        "id_token_email": email,
        "token": {"access_token": f"tok-{email}", "refresh_token": f"ref-{email}"},
    })


class AccountCreditsTests(unittest.TestCase):
    def test_per_account_use_g1_credits_materializes_isolated_settings_json(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            fake_home = tmp_path / "home"
            base_cli = fake_home / ".gemini" / "antigravity-cli"
            accounts_dir = base_cli / "accounts"
            accounts_dir.mkdir(parents=True)
            (base_cli / "settings.json").write_text(
                json.dumps({"permissions": {"v2Migrated": True}, "trustedWorkspaces": ["/home/user"]}),
                encoding="utf-8",
            )
            (accounts_dir / "acct-a.json").write_text(_make_token("a@example.com"), encoding="utf-8")
            (accounts_dir / "acct-b.json").write_text(_make_token("b@example.com"), encoding="utf-8")

            env_patch = {
                "AGY_ACCOUNT_HOMES_DIR": str(tmp_path / "homes"),
                "AGY_CREDITS_SETTINGS_FILE": str(tmp_path / "credits_settings.json"),
            }
            with (
                patch.object(settings, "HOME", str(fake_home)),
                patch.object(settings, "ACCOUNTS_DIR", accounts_dir),
                patch.object(settings, "ACTIVE_TOKEN_FILE", base_cli / "antigravity-oauth-token"),
                patch.dict(os.environ, env_patch),
            ):
                self.assertFalse(agy_homes.get_account_use_g1_credits("acct-a"))
                self.assertFalse(agy_homes.get_account_use_g1_credits("acct-b"))

                res = agy_homes.set_account_use_g1_credits("acct-a", True)
                self.assertEqual(res, {"account_id": "acct-a", "use_g1_credits": True})
                self.assertTrue(agy_homes.get_account_use_g1_credits("acct-a"))
                self.assertFalse(agy_homes.get_account_use_g1_credits("acct-b"))

                home_a = agy_homes.prepare_account_home("acct-a")
                home_b = agy_homes.prepare_account_home("acct-b")
                settings_a = home_a / ".gemini" / "antigravity-cli" / "settings.json"
                settings_b = home_b / ".gemini" / "antigravity-cli" / "settings.json"

                self.assertFalse(settings_a.is_symlink())
                parsed_a = json.loads(settings_a.read_text(encoding="utf-8"))
                self.assertTrue(parsed_a["useG1Credits"])
                self.assertEqual(parsed_a["trustedWorkspaces"], ["/home/user"])
                self.assertTrue(settings_b.is_symlink())
                self.assertIsNone(json.loads((base_cli / "settings.json").read_text(encoding="utf-8")).get("useG1Credits"))

                agy_homes.set_account_use_g1_credits("acct-a", False)
                parsed_a_off = json.loads(settings_a.read_text(encoding="utf-8"))
                self.assertFalse(parsed_a_off["useG1Credits"])

    def test_parse_credits_details_handles_remaining_disabled_and_ineligible(self) -> None:
        d1 = account_quota._parse_credits_details("Model credits\nRemaining credits  1250\n")
        self.assertEqual(d1["credits"], 1250)
        self.assertTrue(d1["credits_reported"])
        self.assertFalse(d1["ineligible"])

        d2 = account_quota._parse_credits_details("AI Credits not enabled (enable in /settings)")
        self.assertIsNone(d2["credits"])
        self.assertTrue(d2["cli_disabled_notice"])
        self.assertFalse(d2["ineligible"])

        d3 = account_quota._parse_credits_details("AI credits aren't available for this account.")
        self.assertTrue(d3["ineligible"])

    def test_account_credits_routes_toggle_personal_and_protect_managed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            fake_home = tmp_path / "home"
            base_cli = fake_home / ".gemini" / "antigravity-cli"
            accounts_dir = base_cli / "accounts"
            accounts_dir.mkdir(parents=True)
            (base_cli / "settings.json").write_text("{}", encoding="utf-8")
            (accounts_dir / "personal.json").write_text(_make_token("p@example.com"), encoding="utf-8")
            (accounts_dir / "workspace.json").write_text(_make_token("w@corp.example"), encoding="utf-8")

            tiers = {
                "personal": {"tier": "PaidPro", "paid_tier_id": "g1-pro-tier"},
                "workspace": {"tier": "Gemini Teams Premium", "paid_tier_id": "ws-team-premium"},
            }
            env_patch = {
                "AGY_ACCOUNT_HOMES_DIR": str(tmp_path / "homes"),
                "AGY_CREDITS_SETTINGS_FILE": str(tmp_path / "credits_settings.json"),
            }
            with (
                patch.object(settings, "HOME", str(fake_home)),
                patch.object(settings, "ACCOUNTS_DIR", accounts_dir),
                patch.object(settings, "ACTIVE_TOKEN_FILE", base_cli / "antigravity-oauth-token"),
                patch.dict(os.environ, env_patch),
                patch.object(account_tiers, "load_tier_cache", return_value=tiers),
                patch.object(account_quota, "load_quota_disk_cache", return_value={"personal": {"credits": 420, "credits_reported": True}}),
            ):
                r_get = asyncio.run(account_routes.get_account_credits_ep("personal"))
                self.assertFalse(r_get["use_g1_credits"])
                self.assertEqual(r_get["credits"], 420)
                self.assertFalse(r_get["managed"])

                r_on = asyncio.run(
                    account_routes.set_account_credits_ep("personal", account_routes.AccountCreditsRequest(use_g1_credits=True))
                )
                self.assertTrue(r_on["use_g1_credits"])
                self.assertTrue(agy_homes.get_account_use_g1_credits("personal"))

                r_ws = asyncio.run(
                    account_routes.set_account_credits_ep("workspace", account_routes.AccountCreditsRequest(use_g1_credits=True))
                )
                self.assertTrue(r_ws["managed"])
                self.assertFalse(r_ws["use_g1_credits"])


if __name__ == "__main__":
    unittest.main()
