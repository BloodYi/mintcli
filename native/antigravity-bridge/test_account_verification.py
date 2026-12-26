import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import account_routes
import account_store
import account_tier_refresh
import account_tiers
import bridge_settings as settings

VALIDATION = {"reasonCode": "VALIDATION_REQUIRED", "validationErrorMessage": "Verify your account to continue.",
              "validationUrl": "https://accounts.google.com/v3/signin/continue?plt=x", "validationLearnMoreUrl": "https://support.google.com/accounts?p=al_alert"}


class AccountVerificationTests(unittest.TestCase):
    def test_extract_validation(self):
        self.assertIsNone(account_tiers.extract_account_validation({"currentTier": {"id": "free-tier"}}))
        v = account_tiers.extract_account_validation({"ineligibleTiers": [{"reasonCode": "OTHER"}, VALIDATION]})
        self.assertEqual(v["url"], VALIDATION["validationUrl"])
        self.assertEqual(v["message"], "Verify your account to continue.")
        self.assertEqual(account_tiers.extract_account_validation({"ineligibleTiers": [dict(VALIDATION, validationUrl="javascript:x")]})["url"], "")

    def _run_refresh(self, lca):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            accounts = root / "accounts"; accounts.mkdir()
            active = root / "antigravity-oauth-token"
            (accounts / "blk@example.com.json").write_text(json.dumps({"auth_method": "oauth", "id_token_email": "blk@example.com", "token": {"access_token": "t"}}))
            with patch.object(settings, "ACCOUNTS_DIR", accounts), patch.object(settings, "ACTIVE_TOKEN_FILE", active), \
                    patch.object(account_tier_refresh, "_http_post_json", lambda *a, **k: lca):
                # A stale tier from before Google demanded verification must not survive the re-check.
                account_tiers.save_tier_cache_entry("blk@example.com", {"v": account_tiers.ACCOUNT_TIER_CACHE_VERSION, "tier": "Ultra 20x", "checked_at": 1})
                account_tier_refresh._tier_refresh_sem = None
                tier = asyncio.run(account_tier_refresh.refresh_account_tier("blk@example.com"))
                listed = account_store.list_stored_accounts()
                result = asyncio.run(account_routes.account_verification_ep("blk@example.com"))
            return tier, listed[0], result

    def test_blocked_account_replaces_stale_tier(self):
        tier, listed, result = self._run_refresh({"ineligibleTiers": [VALIDATION]})
        self.assertIsNone(tier)
        self.assertIsNone(listed["subscription_tier"])
        self.assertTrue(listed["verification_required"])
        self.assertTrue(listed["verification_blocked"])
        self.assertNotIn("verification_url", listed)
        self.assertEqual(result["verification_url"], VALIDATION["validationUrl"])
        self.assertTrue(result["verification_blocked"])

    def test_verified_account_clears_flag(self):
        tier, listed, result = self._run_refresh({"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-ultra-tier"}})
        self.assertEqual(tier, "Ultra 20x")
        self.assertFalse(listed["verification_required"])
        self.assertFalse(result["verification_required"])
        self.assertIsNone(result["verification_url"])

    def test_paid_account_with_validation_is_not_blocked(self):
        with patch.object(account_store, "fetch_account_models", lambda *_: asyncio.sleep(0, [])):
            tier, listed, _ = self._run_refresh({"currentTier": {"id": "standard-tier"}, "paidTier": {"id": "g1-pro-tier"}, "ineligibleTiers": [VALIDATION]})
        self.assertEqual(tier, "Pro")
        self.assertTrue(listed["verification_required"])
        self.assertFalse(listed["verification_blocked"])


if __name__ == "__main__":
    unittest.main()
