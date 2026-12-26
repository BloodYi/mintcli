import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

import account_files
import account_quota
import account_store
import account_tier_refresh
import account_tiers
import agy_homes
import bridge_settings as settings
import bridge_state as state


class AccountStorageTests(unittest.TestCase):
    def test_sync_and_list_ignore_null_or_empty_tokens(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            accounts_dir = root / "accounts"
            accounts_dir.mkdir()
            active_file = root / "antigravity-oauth-token"
            active_file.write_text(json.dumps({"token": None}))
            (accounts_dir / "account_74234e98afe7.json").write_text(json.dumps({"token": None}))
            (accounts_dir / "empty_dict.json").write_text(json.dumps({"token": {}}))
            (accounts_dir / "valid@example.com.json").write_text(
                json.dumps({
                    "auth_method": "oauth",
                    "id_token_email": "valid@example.com",
                    "token": {"access_token": "tok-1", "refresh_token": "ref-1"},
                })
            )

            with patch.object(settings, "ACCOUNTS_DIR", accounts_dir), patch.object(settings, "ACTIVE_TOKEN_FILE", active_file):
                account_files.sync_active_account_to_storage()
                # Must not create another placeholder file from the null active token.
                self.assertEqual(
                    sorted(p.name for p in accounts_dir.glob("*.json")),
                    ["account_74234e98afe7.json", "empty_dict.json", "valid@example.com.json"],
                )
                accounts = account_store.list_stored_accounts()
                self.assertEqual(len(accounts), 1)
                self.assertEqual(accounts[0]["email"], "valid@example.com")
                self.assertFalse(accounts[0]["active"])

                with self.assertRaises(HTTPException) as ctx:
                    account_store.switch_to_account("account_74234e98afe7")
                self.assertEqual(ctx.exception.status_code, 400)

    def test_save_new_account_rejects_empty_token_payloads(self):
        with tempfile.TemporaryDirectory() as directory:
            accounts_dir = Path(directory) / "accounts"
            accounts_dir.mkdir()
            with patch.object(settings, "ACCOUNTS_DIR", accounts_dir):
                for bad in ({"token": None}, {"token": ""}, {"token": {}}, {"token": {"access_token": ""}}):
                    with self.assertRaises(HTTPException) as ctx:
                        account_store.save_new_account(bad)
                    self.assertEqual(ctx.exception.status_code, 400)

    def test_switch_account_allowed_while_another_turn_is_running_with_isolated_homes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source_home = root / "home"
            cli_dir = source_home / ".gemini" / "antigravity-cli"
            accounts_dir = cli_dir / "accounts"
            accounts_dir.mkdir(parents=True)
            active_file = cli_dir / "antigravity-oauth-token"
            scratch = root / "scratch"
            scratch.mkdir()

            token_a = {
                "auth_method": "oauth",
                "id_token_email": "alice@example.com",
                "token": {"access_token": "tok-a", "refresh_token": "ref-a"},
            }
            token_b = {
                "auth_method": "oauth",
                "id_token_email": "bob@example.com",
                "token": {"access_token": "tok-b", "refresh_token": "ref-b"},
            }
            (accounts_dir / "alice@example.com.json").write_text(json.dumps(token_a))
            (accounts_dir / "bob@example.com.json").write_text(json.dumps(token_b))
            active_file.write_text(json.dumps(token_a))

            class DummyTurn:
                status = "running"

            with (
                patch.object(settings, "HOME", str(source_home)),
                patch.object(settings, "SCRATCH", scratch),
                patch.object(settings, "ACCOUNTS_DIR", accounts_dir),
                patch.object(settings, "ACTIVE_TOKEN_FILE", active_file),
                patch.dict(state.web_turns.turns, {"running-turn": DummyTurn()}, clear=False),
                patch.dict(agy_homes.active_account_turns, {"alice@example.com": 1}, clear=True),
            ):
                env_a = agy_homes.agy_environment(account_id="alice@example.com")
                home_a = Path(env_a["HOME"])
                token_file_a = home_a / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
                self.assertTrue(token_file_a.is_file())
                self.assertFalse(token_file_a.is_symlink())
                self.assertEqual(json.loads(token_file_a.read_text())["token"]["access_token"], "tok-a")
                self.assertTrue((home_a / ".gemini" / "antigravity-cli" / "conversations").is_symlink())

                # Switching to account B must succeed even while account A has a running turn.
                result = account_store.switch_to_account("bob@example.com")
                self.assertTrue(result["ok"])
                self.assertEqual(result["active_account"], "bob@example.com")

                # Account A's isolated token must remain untouched after switching to B.
                self.assertEqual(json.loads(token_file_a.read_text())["token"]["access_token"], "tok-a")

                # Account B gets its own separate isolated HOME with its own token.
                env_b = agy_homes.agy_environment(account_id="bob@example.com")
                home_b = Path(env_b["HOME"])
                self.assertNotEqual(home_a, home_b)
                token_file_b = home_b / ".gemini" / "antigravity-cli" / "antigravity-oauth-token"
                self.assertEqual(json.loads(token_file_b.read_text())["token"]["access_token"], "tok-b")

                # Deleting account A while its turn is still active must be rejected.
                with self.assertRaises(HTTPException) as ctx:
                    account_store.delete_stored_account("alice@example.com")
                self.assertEqual(ctx.exception.status_code, 409)

                # Simulating a token refresh inside A's isolated home syncs back to A's stored file
                # without clobbering B's active token file.
                refreshed_a = {
                    **token_a,
                    "token": {"access_token": "tok-a-refreshed", "refresh_token": "ref-a"},
                }
                token_file_a.write_text(json.dumps(refreshed_a))
                agy_homes.sync_account_home_token_to_storage("alice@example.com")
                self.assertEqual(
                    json.loads((accounts_dir / "alice@example.com.json").read_text())["token"]["access_token"],
                    "tok-a-refreshed",
                )
                self.assertEqual(json.loads(active_file.read_text())["token"]["access_token"], "tok-b")

    def test_antigravity_tier_classification_and_cache(self):
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-ultra-tier", "name": "Google AI Ultra"}}
            ),
            "Ultra 20x",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-ultra-lite-tier", "name": "Google AI Ultra Lite"}}
            ),
            "Ultra 5x",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "ws-ai-ultra-business-tier"}}
            ),
            "Ultra Business",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-plus-tier", "name": "Google AI Plus"}}
            ),
            "Plus",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-pro-tier", "name": "Google AI Pro"}},
                {"models": {"claude-opus-5-5-high": {}, "claude-sonnet-5-5-medium": {}, "gemini-3.8-flash-tiered": {}}},
            ),
            "PaidPro",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-pro-tier", "name": "Google AI Pro"}},
                {"models": {"claude-opus-4-6-thinking": {}, "claude-sonnet-4-6": {}, "gemini-3.8-flash-tiered": {}}},
            ),
            "FreePro",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier(
                {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-pro-tier", "name": "Google AI Pro"}},
                None,
            ),
            "Pro",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier({"currentTier": {"id": "free-tier", "name": "Antigravity"}}),
            "Free",
        )
        self.assertEqual(
            account_tiers.classify_antigravity_tier({"currentTier": {"id": "standard-tier", "name": "Antigravity"}}),
            "Standard",
        )
        age_validation = account_tiers.extract_account_validation({
            "ineligibleTiers": [{
                "reasonCode": "RESTRICTED_AGE",
                "reasonMessage": "To use Antigravity you must be 18 years old or older.",
                "tierId": "free-tier",
            }],
        })
        self.assertIsNotNone(age_validation)
        self.assertEqual(age_validation["reason_code"], "RESTRICTED_AGE")
        self.assertEqual(age_validation["url"], account_tiers.GOOGLE_AGE_VERIFICATION_URL)
        self.assertIn("18 years old", age_validation["message"])
        wrapped_age = account_tiers.wrap_google_verification_url_for_email(age_validation["url"], "fixture1@example.test")
        self.assertEqual(
            wrapped_age,
            "https://accounts.google.com/AccountChooser?Email=fixture1%40example.test&continue=https%3A%2F%2Fmyaccount.google.com%2Fage-verification",
        )
        signed_link = "https://accounts.google.com/v3/signin/continue?plt=secret"
        self.assertEqual(
            account_tiers.wrap_google_verification_url_for_email(signed_link, "fixture1@example.test"),
            signed_link,
        )
        self.assertEqual(
            account_tiers.resolve_cached_tier({"tier": "Ultra", "paid_tier_id": "g1-ultra-tier"}),
            "Ultra 20x",
        )
        self.assertEqual(
            account_tiers.resolve_cached_tier({"tier": "Ultra", "paid_tier_id": "g1-ultra-lite-tier"}),
            "Ultra 5x",
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            accounts_dir = root / "accounts"
            accounts_dir.mkdir()
            active_file = root / "antigravity-oauth-token"
            token_a = {
                "token": {"access_token": "tok-a", "refresh_token": "ref-a"},
                "id_token_email": "alice@example.com",
            }
            (accounts_dir / "alice@example.com.json").write_text(json.dumps(token_a))
            active_file.write_text(json.dumps(token_a))

            with patch.object(settings, "ACCOUNTS_DIR", accounts_dir), patch.object(
                settings, "ACTIVE_TOKEN_FILE", active_file
            ):
                account_tiers.save_tier_cache_entry("alice@example.com", {"tier": "PaidPro", "checked_at": 1700000000})
                listed = account_store.list_stored_accounts()
                self.assertEqual(len(listed), 1)
                self.assertEqual(listed[0]["subscription_tier"], "PaidPro")
                account_tiers.remove_tier_cache_entry("alice@example.com")
                self.assertIsNone(account_store.list_stored_accounts()[0]["subscription_tier"])

    def test_pro_tier_refresh_uses_cli_model_list(self):
        # loadCodeAssist says g1-pro-tier for both kinds of Pro; only the CLI model list differs.
        lca = {"currentTier": {"id": "free-tier"}, "paidTier": {"id": "g1-pro-tier", "name": "Google AI Pro"}}
        hydrogen = {"id": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)"}
        opus = {"id": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)"}
        for cli_models, expected in (([hydrogen], "FreePro"), ([hydrogen, opus], "PaidPro"), ([], "Pro")):
            with self.subTest(expected=expected), tempfile.TemporaryDirectory() as tmp:
                accounts_dir = Path(tmp) / "accounts"
                accounts_dir.mkdir()
                (accounts_dir / "pro@example.com.json").write_text(
                    json.dumps({"token": {"access_token": "tok", "refresh_token": "ref"}})
                )
                posted: list[str] = []

                def fake_post(url, *_args, **_kwargs):
                    posted.append(url.rsplit(":", 1)[-1])
                    return lca

                async def fake_models(account_id):
                    self.assertEqual(account_id, "pro@example.com")
                    return cli_models

                with patch.object(settings, "ACCOUNTS_DIR", accounts_dir), patch.object(
                    account_tier_refresh, "_tier_refresh_sem", None
                ), patch.object(account_tier_refresh, "egress_environment", new=lambda env: env), patch.object(
                    account_tier_refresh, "_http_post_json", new=fake_post
                ), patch.object(account_store, "fetch_account_models", new=fake_models):
                    self.assertEqual(asyncio.run(account_tier_refresh.refresh_account_tier("pro@example.com")), expected)
                    self.assertEqual(account_tiers.load_tier_cache()["pro@example.com"]["tier"], expected)
                self.assertEqual(posted, ["loadCodeAssist"])

    def test_unified_token_isolated_home_switch_and_sync(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source_home = root / "home"
            cli_dir = source_home / ".gemini" / "antigravity-cli"
            accounts_dir = cli_dir / "accounts"
            accounts_dir.mkdir(parents=True)
            active_file = cli_dir / "antigravity-oauth-token"
            scratch = root / "scratch"
            scratch.mkdir()

            legacy_token = {
                "auth_method": "consumer",
                "id_token_email": "legacy@example.com",
                "token": {"access_token": "tok-legacy", "refresh_token": "ref-legacy"},
            }
            unified_token = {
                "auth_method": "consumer",
                "id_token_email": "unified@example.com",
                "unified": True,
                "token": {"access_token": "tok-unified", "refresh_token": "ref-unified"},
            }
            (accounts_dir / "legacy@example.com.json").write_text(json.dumps(legacy_token))
            active_file.write_text(json.dumps(legacy_token))

            with (
                patch.object(settings, "HOME", str(source_home)),
                patch.object(settings, "SCRATCH", scratch),
                patch.object(settings, "ACCOUNTS_DIR", accounts_dir),
                patch.object(settings, "ACTIVE_TOKEN_FILE", active_file),
            ):
                saved = account_store.save_new_account(json.dumps(unified_token), alias="mintcutee", switch_now=False)
                self.assertTrue(saved["ok"])
                self.assertEqual(saved["id"], "mintcutee")

                # Switching to a unified account writes -unified + -unified-session and removes legacy file.
                account_store.switch_to_account("mintcutee")
                unified_active = cli_dir / "antigravity-oauth-token-unified"
                unified_flag = cli_dir / "antigravity-oauth-token-unified-session"
                self.assertTrue(unified_active.is_file())
                self.assertTrue(unified_flag.is_file())
                self.assertFalse(active_file.exists())

                listed = account_store.list_stored_accounts()
                by_id = {item["id"]: item for item in listed}
                self.assertTrue(by_id["mintcutee"]["active"])
                self.assertFalse(by_id["legacy@example.com"]["active"])

                # Isolated home for unified account uses unified slot + flag file.
                env_u = agy_homes.agy_environment(account_id="mintcutee")
                home_u = Path(env_u["HOME"]) / ".gemini" / "antigravity-cli"
                iso_unified = home_u / "antigravity-oauth-token-unified"
                self.assertTrue(iso_unified.is_file())
                self.assertTrue((home_u / "antigravity-oauth-token-unified-session").is_file())
                self.assertFalse((home_u / "antigravity-oauth-token").exists())

                # Refreshing token inside unified isolated home preserves unified=True back to storage & active slot.
                refreshed = {
                    "auth_method": "consumer",
                    "id_token_email": "unified@example.com",
                    "token": {"access_token": "tok-unified-2", "refresh_token": "ref-unified"},
                }
                iso_unified.write_text(json.dumps(refreshed))
                agy_homes.sync_account_home_token_to_storage("mintcutee")
                stored = json.loads((accounts_dir / "mintcutee.json").read_text())
                self.assertTrue(stored.get("unified"))
                self.assertEqual(stored["token"]["access_token"], "tok-unified-2")
                self.assertEqual(json.loads(unified_active.read_text())["token"]["access_token"], "tok-unified-2")

                # Switching back to legacy removes unified slot + flag and restores legacy file.
                account_store.switch_to_account("legacy@example.com")
                self.assertTrue(active_file.is_file())
                self.assertFalse(unified_active.exists())
                self.assertFalse(unified_flag.exists())

                # Pasting an OAuth authorization code into manual import returns a clear 400 error.
                with self.assertRaises(HTTPException) as ctx:
                    account_store.save_new_account("4/0Abco6ExampleAuthCode")
                self.assertEqual(ctx.exception.status_code, 400)
                self.assertIn("授权码", ctx.exception.detail)

    def test_workspace_enterprise_usage_groups_parsing_and_caching(self):
        tsv_output = (
            "Gemini Models\t\tYour Gemini usage draws from your quota, with optional pay-as-you-go overages "
            "managed by your administrator. Contact your administrator for usage details.\t\n"
            "Third-Party Models\t\tNot included in base quota. Usage is billed pay-as-you-go. "
            "Contact your administrator for access.\t\n"
        )
        self.assertEqual(account_quota._parse_usage_output(tsv_output), [])
        groups = account_quota._parse_usage_groups(tsv_output)
        self.assertEqual(len(groups), 2)
        self.assertEqual(groups[0]["model"], "Gemini Models")
        self.assertTrue(groups[0]["included"])
        self.assertTrue(groups[0]["payg"])
        self.assertEqual(groups[1]["model"], "Third-Party Models")
        self.assertFalse(groups[1]["included"])
        self.assertTrue(groups[1]["payg"])

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli_dir = root / ".gemini" / "antigravity-cli"
            accounts_dir = cli_dir / "accounts"
            accounts_dir.mkdir(parents=True)
            scratch = root / "scratch"
            scratch.mkdir()
            (accounts_dir / "agy-team.json").write_text(
                json.dumps({
                    "id_token_email": "admin@example.com",
                    "token": {"access_token": "tok", "refresh_token": "ref"},
                })
            )
            calls: list[list[str]] = []

            class FakeProc:
                returncode = 0
                stdin = None
                pid = 12345

                async def communicate(self):
                    return (tsv_output.encode("utf-8"), b"")

                async def wait(self):
                    return 0

            async def fake_exec(*args, **_kwargs):
                calls.append(list(args))
                return FakeProc()

            with (
                patch.object(settings, "HOME", str(root)),
                patch.object(settings, "SCRATCH", scratch),
                patch.object(settings, "ACCOUNTS_DIR", accounts_dir),
                patch.object(settings, "ACTIVE_TOKEN_FILE", cli_dir / "antigravity-oauth-token"),
                patch.object(account_quota, "_account_quota_sem", None),
                patch.dict(account_quota._account_quota_cache, {}, clear=True),
                patch.dict(account_quota._account_quota_locks, {}, clear=True),
                patch.object(asyncio, "create_subprocess_exec", side_effect=fake_exec),
            ):
                account_tiers.save_tier_cache_entry("agy-team", {
                    "v": account_tiers.ACCOUNT_TIER_CACHE_VERSION,
                    "tier": "Gemini Teams Premium",
                    "paid_tier_id": "ws-gemini-teams-premium-tier",
                    "current_tier_id": "free-tier",
                    "checked_at": 1700000000,
                })
                first = asyncio.run(account_quota.fetch_quota_for_account("agy-team", force=False, include_credits=True))
                self.assertEqual(first["quota_mode"], "managed")
                self.assertEqual(first["subscription_tier"], "Gemini Teams Premium")
                self.assertEqual(first["dashboard_url"], account_quota.GEMINI_ADMIN_CONSOLE_URL)
                self.assertEqual(len(first["usage_groups"]), 2)
                self.assertFalse(first["cached"])
                # Must skip /credits for Workspace/Teams accounts.
                self.assertEqual(len(calls), 1)
                self.assertIn("-p=/usage", calls[0])

                # Second call hits memory cache without spawning another CLI process.
                second = asyncio.run(account_quota.fetch_quota_for_account("agy-team", force=False, include_credits=True))
                self.assertTrue(second["cached"])
                self.assertEqual(len(calls), 1)

                # Disk cache persists managed usage_groups across in-memory cache resets.
                account_quota._account_quota_cache.clear()
                third = asyncio.run(account_quota.fetch_quota_for_account("agy-team", force=False, include_credits=True))
                self.assertTrue(third["cached"])
                self.assertEqual(len(third["usage_groups"]), 2)
                self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
