"""Tests for think_translate_engine configuration persistence, parsing, and caching."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path
from unittest import TestCase
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from think_translate_engine import (  # noqa: E402
    TranslateCallError,
    build_translation_prompt,
    clear_translation_cache,
    extract_text_from_stream_json,
    extract_translate_stream_details,
    get_translate_cooldown_reason,
    load_think_translate_config,
    parse_agy_error_detail,
    save_think_translate_config,
    translate_thinking_text,
)


class ThinkTranslateEngineTests(TestCase):
    def setUp(self) -> None:
        clear_translation_cache()

    def test_config_roundtrip_persists_account_and_model(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "think_translate_config.json"
            initial = load_think_translate_config(cfg_path)
            self.assertEqual(initial["account_id"], "")
            self.assertEqual(initial["model"], "")
            self.assertEqual(initial["target_lang"], "zh-CN")

            saved = save_think_translate_config(
                cfg_path,
                account_id="acc-alpha",
                model="gemini-3-flash",
                target_lang="zh-CN",
            )
            self.assertEqual(saved["account_id"], "acc-alpha")
            self.assertEqual(saved["model"], "gemini-3-flash")
            self.assertTrue(saved["updated_at"])

            reloaded = load_think_translate_config(cfg_path)
            self.assertEqual(reloaded["account_id"], "acc-alpha")
            self.assertEqual(reloaded["model"], "gemini-3-flash")

            # Partial update preserves existing account_id
            updated = save_think_translate_config(cfg_path, model="gemini-4-neon-low")
            self.assertEqual(updated["account_id"], "acc-alpha")
            self.assertEqual(updated["model"], "gemini-4-neon-low")

    def test_extract_text_skips_thinking_events(self) -> None:
        lines = [
            json.dumps({"type": "thinking", "text": "Internal thought should be ignored"}),
            json.dumps({"type": "delta", "delta": "第一步："}),
            json.dumps({"type": "delta", "delta": "检查 `app.py` 路由。"}),
            json.dumps({"type": "result", "response": "fallback"}),
        ]
        extracted = extract_text_from_stream_json("\n".join(lines))
        self.assertEqual(extracted, "第一步：检查 `app.py` 路由。")

    def test_extract_text_from_assistant_message_event(self) -> None:
        lines = [
            json.dumps({"type": "message", "role": "user", "content": "ignored"}),
            json.dumps({"type": "message", "role": "assistant", "content": "已翻译的思考过程"}),
        ]
        self.assertEqual(extract_text_from_stream_json("\n".join(lines)), "已翻译的思考过程")

    def test_extract_text_from_agy_step_update_stream_json(self) -> None:
        lines = [
            json.dumps({"event": "init", "conversation_id": "cid-1", "init": {"model": "gemini-4-hydrogen-medium"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 0, "state": "DONE", "step_type": "user_input"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 1, "state": "ACTIVE", "step_type": "thinking", "text_delta": "Internal thought"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 2, "state": "ACTIVE", "step_type": "agent_response", "text_delta": "你好，"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 2, "state": "ACTIVE", "step_type": "agent_response", "text_delta": "世界。"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 2, "state": "DONE", "step_type": "agent_response"}}),
            json.dumps({"event": "result", "result": {"status": "COMPLETED", "response": "fallback"}}),
        ]
        self.assertEqual(extract_text_from_stream_json("\n".join(lines)), "你好，世界。")

    def test_extract_text_from_nested_result_dict(self) -> None:
        lines = [
            json.dumps({"event": "result", "result": {"status": "COMPLETED", "response": "嵌套结果译文"}}),
        ]
        self.assertEqual(extract_text_from_stream_json("\n".join(lines)), "嵌套结果译文")

    def test_translate_uses_fake_cli_and_caches_result(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            counter_file = tmp_path / "calls.txt"
            fake_cli = tmp_path / "fake_agy.py"
            fake_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import json, sys\n"
                f"with open({str(counter_file)!r}, 'a', encoding='utf-8') as f: f.write('1\\n')\n"
                "print(json.dumps({'type': 'thinking', 'text': 'ignored'}))\n"
                "print(json.dumps({'type': 'delta', 'delta': '初步评估：检查配置文件。'}))\n",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)

            res1 = asyncio.run(
                translate_thinking_text(
                    text="Initial assessment: inspect config file.",
                    target_lang="zh-CN",
                    account_id="acc-1",
                    model="gemini-3-flash",
                    agy_bin=str(fake_cli),
                    run_env={"PATH": "/usr/bin:/bin"},
                    scratch_dir=tmp_path,
                )
            )
            self.assertTrue(res1["ok"])
            self.assertFalse(res1["cached"])
            self.assertEqual(res1["translated"], "初步评估：检查配置文件。")

            res2 = asyncio.run(
                translate_thinking_text(
                    text="Initial assessment: inspect config file.",
                    target_lang="zh-CN",
                    account_id="acc-1",
                    model="gemini-3-flash",
                    agy_bin=str(fake_cli),
                    run_env={"PATH": "/usr/bin:/bin"},
                    scratch_dir=tmp_path,
                )
            )
            self.assertTrue(res2["cached"])
            self.assertEqual(res2["translated"], "初步评估：检查配置文件。")
            self.assertEqual(len(counter_file.read_text(encoding="utf-8").splitlines()), 1)

    def test_prompt_contains_strict_rules(self) -> None:
        prompt = build_translation_prompt("Check `app.py`", "zh-CN")
        self.assertIn("Simplified Chinese", prompt)
        self.assertIn("Check `app.py`", prompt)

    def test_isolated_translate_home_prevents_orphan_conversations_and_syncs_refreshed_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source_home = root / "source-home"
            source_cli = source_home / ".gemini" / "antigravity-cli"
            (source_cli / "conversations").mkdir(parents=True)
            (source_cli / "rules").mkdir(parents=True)
            (source_cli / "rules" / "00-armor.md").write_text("should-not-leak", encoding="utf-8")
            src_token = source_cli / "antigravity-oauth-token"
            src_token.write_text(json.dumps({"access_token": "old-tok", "refresh_token": "ref-1"}), encoding="utf-8")

            scratch = root / "scratch"
            scratch.mkdir()
            fake_cli = root / "fake_agy_iso.py"
            fake_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import json, os, pathlib, sys\n"
                "h = pathlib.Path(os.environ['HOME'])\n"
                "assert not (h / '.gemini' / 'antigravity-cli' / 'rules' / '00-armor.md').exists()\n"
                "mcp = json.loads((h / '.gemini' / 'config' / 'mcp_config.json').read_text())\n"
                "assert mcp == {'mcpServers': {}}\n"
                "assert '--disable-slash-commands' in sys.argv\n"
                "(h / '.gemini' / 'antigravity-cli' / 'conversations' / 'orphan.db').write_text('tmp')\n"
                "(h / '.gemini' / 'antigravity-cli' / 'antigravity-oauth-token').write_text(\n"
                "    json.dumps({'access_token': 'refreshed-tok', 'refresh_token': 'ref-1'})\n"
                ")\n"
                "print(json.dumps({'type': 'delta', 'delta': '隔离翻译成功'}))\n",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)

            res = asyncio.run(
                translate_thinking_text(
                    text="Verify isolated translation home.",
                    target_lang="zh-CN",
                    account_id="acc-iso",
                    model="",
                    agy_bin=str(fake_cli),
                    run_env={"PATH": "/usr/bin:/bin", "HOME": str(source_home)},
                    scratch_dir=scratch,
                )
            )
            self.assertEqual(res["translated"], "隔离翻译成功")
            # Source conversations dir stays completely clean (zero orphan transcripts)
            self.assertEqual(list((source_cli / "conversations").iterdir()), [])
            # Refreshed OAuth token was safely synced back to source HOME
            synced = json.loads(src_token.read_text(encoding="utf-8"))
            self.assertEqual(synced["access_token"], "refreshed-tok")

    def test_parses_agy_quota_error_and_records_account_cooldown(self) -> None:
        raw_stderr = (
            'AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. '
            'Please upgrade your subscription to increase your limits. Resets in 163h9m22s.",'
            '"status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":false}'
        )
        parsed = parse_agy_error_detail(raw_stderr, "", 1)
        self.assertEqual(parsed["category"], "quota_exhausted")
        self.assertEqual(parsed["error_code"], 429)
        self.assertTrue(parsed["account_wide"])
        self.assertEqual(parsed["reset_hint"], "163h9m22s")
        self.assertGreater(parsed["reset_seconds"], 163 * 3600)
        self.assertIn("翻译模型额度已耗尽", parsed["message"])
        self.assertNotIn('{"short_error"', parsed["message"])

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_cli = tmp_path / "fake_agy_429.py"
            fake_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import sys\n"
                f"sys.stderr.write({raw_stderr!r} + '\\n')\n"
                "sys.exit(1)\n",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            with self.assertRaises(TranslateCallError) as ctx:
                asyncio.run(
                    translate_thinking_text(
                        text="Translate quota check.",
                        target_lang="zh-CN",
                        account_id="agy-user@example.com",
                        model="gemini-4-hydrogen-medium",
                        agy_bin=str(fake_cli),
                        run_env={"PATH": "/usr/bin:/bin"},
                        scratch_dir=tmp_path,
                    )
                )
            self.assertEqual(ctx.exception.category, "quota_exhausted")
            self.assertTrue(ctx.exception.account_wide)
            # Account-wide cooldown blocks any model on that exhausted account immediately
            self.assertIsNotNone(get_translate_cooldown_reason("agy-user@example.com", "gemini-3.8-flash-low"))

    def test_extracts_usage_duration_and_reported_model_from_stream_json(self) -> None:
        lines = [
            json.dumps({"event": "init", "conversation_id": "c-1", "init": {"model": "gemini-3.8-flash-low"}}),
            json.dumps({"event": "step_update", "step_update": {"step_index": 1, "state": "ACTIVE", "step_type": "agent_response", "text_delta": "译文测试"}}),
            json.dumps({
                "event": "result",
                "result": {
                    "status": "SUCCESS",
                    "response": "译文测试",
                    "duration_seconds": 1.82,
                    "usage": {
                        "input_tokens": 9200,
                        "output_tokens": 24,
                        "thinking_tokens": 0,
                        "cache_read_tokens": 4000,
                        "total_tokens": 9224,
                    },
                },
            }),
        ]
        details = extract_translate_stream_details("\n".join(lines))
        self.assertEqual(details["text"], "译文测试")
        self.assertEqual(details["reported_model"], "gemini-3.8-flash-low")
        self.assertEqual(details["duration_ms"], 1820)
        self.assertEqual(
            details["usage"],
            {"input": 9200, "output": 24, "cacheRead": 4000, "cacheWrite": 0, "reasoning": 0, "total": 9224},
        )

    def test_parses_eligibility_check_failure_as_account_wide_auth_error_without_leaking_url(self) -> None:
        raw_stderr = (
            "error: Eligibility check failed: Your current account is not eligible for Antigravity. "
            "Verify your account to continue.\n\n"
            "Alternatively, try signing in with another personal Google account.\n\n"
            "Please verify your account in your browser to continue:\n"
            "https://accounts.google.com/v3/signin/continue?plt=SECRET_PLT_TOKEN&continue=https://developers.google.com"
        )
        raw_stdout = json.dumps({
            "event": "result",
            "result": {
                "conversation_id": "",
                "status": "ERROR",
                "response": "",
                "error": raw_stderr.removeprefix("error: "),
            },
        })
        parsed = parse_agy_error_detail(raw_stderr, raw_stdout, 1)
        self.assertEqual(parsed["category"], "auth_error")
        self.assertTrue(parsed["account_wide"])
        self.assertNotIn("SECRET_PLT_TOKEN", parsed["message"])
        self.assertNotIn("accounts.google.com", parsed["message"])
        self.assertIn("Eligibility check failed", parsed["message"])

    def test_parses_invalid_model_selection_ignoring_available_models_tail(self) -> None:
        raw_stderr = (
            'error: invalid model selection (--model "gemini-3.8-flash-low" --effort ""): '
            "model gemini-3.8-flash-low is not recognized as a known model or custom model in settings\n"
            "Available models:\n"
            "  Gemini 4 Hydrogen (Low)\n"
            "  Claude Sonnet 5.5 (High)\n"
        )
        parsed = parse_agy_error_detail(raw_stderr, "", 1)
        self.assertEqual(parsed["category"], "model_unavailable")
        self.assertFalse(parsed["account_wide"])
        self.assertIn("gemini-3.8-flash-low", parsed["short_error"])
        self.assertNotEqual(parsed["short_error"], "Claude Sonnet 5.5 (High)")

    def test_nonzero_exit_with_unstructured_stdout_raises_instead_of_returning_error_as_translation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_cli = tmp_path / "fake_agy_err.py"
            fake_cli.write_text(
                "#!/usr/bin/env python3\n"
                "import sys\n"
                "print('error: Eligibility check failed: Verify your account to continue.')\n"
                "print('https://accounts.google.com/v3/signin/continue?plt=LEAK')\n"
                "sys.exit(1)\n",
                encoding="utf-8",
            )
            fake_cli.chmod(0o755)
            with self.assertRaises(TranslateCallError) as ctx:
                asyncio.run(
                    translate_thinking_text(
                        text="Translate error test.",
                        target_lang="zh-CN",
                        account_id="ineligible@example.com",
                        model="gemini-4-hydrogen-medium",
                        agy_bin=str(fake_cli),
                        run_env={"PATH": "/usr/bin:/bin"},
                        scratch_dir=tmp_path,
                    )
                )
            self.assertEqual(ctx.exception.category, "auth_error")
            self.assertTrue(ctx.exception.account_wide)
            self.assertIsNotNone(get_translate_cooldown_reason("ineligible@example.com", "gemini-4-hydrogen-low"))

    def test_free_freepro_pool_classification_and_candidates_exclude_paid_accounts(self) -> None:
        import account_files  # noqa: E402
        import translate_accounts  # noqa: E402

        self.assertEqual(translate_accounts._classify_translate_free_pool_kind("FreePro"), "freepro")
        self.assertEqual(translate_accounts._classify_translate_free_pool_kind("Free Pro"), "freepro")
        self.assertEqual(translate_accounts._classify_translate_free_pool_kind("Free"), "free")
        self.assertEqual(translate_accounts._classify_translate_free_pool_kind("Antigravity Starter Quota"), "free")
        self.assertEqual(translate_accounts._classify_translate_free_pool_kind("Standard"), "free")
        self.assertIsNone(translate_accounts._classify_translate_free_pool_kind("PaidPro"))
        self.assertIsNone(translate_accounts._classify_translate_free_pool_kind("Ultra 20x"))
        self.assertIsNone(translate_accounts._classify_translate_free_pool_kind("Pro"))
        self.assertIsNone(translate_accounts._classify_translate_free_pool_kind(None))

        stored = [
            {"id": "paid-ultra", "email": "ultra@example.com", "active": True, "subscription_tier": "Ultra 20x"},
            {"id": "paid-pro", "email": "paid@example.com", "active": False, "subscription_tier": "PaidPro"},
            {"id": "free-starter", "email": "starter@example.com", "active": False, "subscription_tier": "Antigravity Starter Quota"},
            {"id": "freepro-main", "email": "freepro@example.com", "active": False, "subscription_tier": "FreePro"},
            {"id": "unknown-tier", "email": "unknown@example.com", "active": False, "subscription_tier": None},
        ]
        with patch.object(account_files, "resolve_account_file", side_effect=lambda acc_id: Path(f"/tmp/{acc_id}.json")):
            candidates = translate_accounts.build_agy_translate_candidates(
                translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID,
                "gemini-4-hydrogen-medium",
                stored,
            )

        cand_accounts = [acc_id for acc_id, _, _ in candidates]
        self.assertNotIn("paid-ultra", cand_accounts)
        self.assertNotIn("paid-pro", cand_accounts)
        self.assertNotIn("unknown-tier", cand_accounts)
        # Primary pass tries the preferred model across FreePro first, then Free, before falling back to lightweight models.
        self.assertEqual(
            candidates[:2],
            [
                ("freepro-main", "gemini-4-hydrogen-medium", False),
                ("free-starter", "gemini-4-hydrogen-medium", True),
            ],
        )

    def test_api_think_translate_auto_switches_from_freepro_to_free_without_using_paid(self) -> None:
        import account_files  # noqa: E402
        import account_quota  # noqa: E402
        import account_store  # noqa: E402
        import agy_homes  # noqa: E402
        import think_translate_routes  # noqa: E402
        import translate_accounts  # noqa: E402
        from fastapi import HTTPException  # noqa: E402

        stored = [
            {"id": "paid-pro", "email": "paid@example.com", "active": True, "subscription_tier": "PaidPro"},
            {"id": "freepro-main", "email": "freepro@example.com", "active": False, "subscription_tier": "FreePro"},
            {"id": "free-starter", "email": "starter@example.com", "active": False, "subscription_tier": "Antigravity Starter Quota"},
        ]
        tried: list[tuple[str, str]] = []

        async def fake_translate(**kwargs):
            acc_id = kwargs["account_id"]
            model = kwargs["model"]
            tried.append((acc_id, model))
            if acc_id == "freepro-main":
                raise TranslateCallError(
                    "翻译模型额度已耗尽（HTTP 429）",
                    category="quota_exhausted",
                    error_code=429,
                    account_wide=True,
                )
            return {
                "ok": True,
                "translated": "已切换至免费账号翻译",
                "account_id": acc_id,
                "model": model,
                "reported_model": model or "gemini-4-hydrogen-low",
                "target_lang": "zh-CN",
                "cached": False,
                "duration_ms": 120,
                "usage": None,
            }

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "think_translate_config.json"
            save_think_translate_config(cfg_path, account_id=translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID, model="gemini-4-hydrogen-medium")
            with (
                patch.object(think_translate_routes, "_think_translate_config_path", return_value=cfg_path),
                patch.object(account_store, "list_stored_accounts", return_value=stored),
                patch.object(account_files, "resolve_account_file", side_effect=lambda acc_id: Path(tmp) / f"{acc_id}.json"),
                patch.object(agy_homes, "agy_environment", return_value={"PATH": "/usr/bin:/bin"}),
                patch.object(agy_homes, "sync_account_home_token_to_storage", return_value=None),
                patch.object(account_quota, "load_quota_disk_cache", return_value={}),
                patch.object(account_quota, "_account_quota_cache", {}),
                patch.object(account_quota, "fetch_quota_for_account", AsyncMock(side_effect=RuntimeError("no live probe in unit test"))),
                patch.object(translate_accounts, "schedule_translate_quota_refresh", return_value=None),
                patch.object(think_translate_routes, "translate_thinking_text", side_effect=fake_translate),
            ):
                res = asyncio.run(think_translate_routes.api_think_translate(think_translate_routes.ThinkTranslateRequest(text="Switch between Free and FreePro.")))
                self.assertEqual(res["account_id"], "free-starter")
                self.assertEqual(res["account_email"], "starter@example.com")
                self.assertTrue(res["fallback_used"])
                self.assertEqual(tried, [("freepro-main", "gemini-4-hydrogen-medium"), ("free-starter", "gemini-4-hydrogen-medium")])

                # If both FreePro and Free accounts fail, PaidPro is never touched.
                tried.clear()
                fail_all = AsyncMock(
                    side_effect=TranslateCallError(
                        "翻译模型额度已耗尽（HTTP 429）",
                        category="quota_exhausted",
                        error_code=429,
                        account_wide=True,
                    )
                )
                with patch.object(think_translate_routes, "translate_thinking_text", fail_all):
                    with self.assertRaises(HTTPException) as err_ctx:
                        asyncio.run(think_translate_routes.api_think_translate(think_translate_routes.ThinkTranslateRequest(text="All free exhausted.")))
                    self.assertEqual(err_ctx.exception.status_code, 502)
                    self.assertIn("免费 / FreePro", str(err_ctx.exception.detail))
                    called_accounts = [call.kwargs["account_id"] for call in fail_all.call_args_list]
                    self.assertNotIn("paid-pro", called_accounts)

    def test_proactive_five_hour_or_weekly_zero_quota_switches_immediately(self) -> None:
        import account_files  # noqa: E402
        import account_quota  # noqa: E402
        import account_store  # noqa: E402
        import agy_homes  # noqa: E402
        import think_translate_routes  # noqa: E402
        import translate_accounts  # noqa: E402
        from fastapi import HTTPException  # noqa: E402

        now_ts = 1_800_000_000.0
        future_iso = "2027-12-31T00:00:00Z"
        past_iso = "2020-01-01T00:00:00Z"

        # 1) Weekly == 0% with Five-Hour == 75% => exhausted
        weekly_zero = account_quota.inspect_translate_account_quota(
            "freepro-main",
            "gemini-4-hydrogen-low",
            {
                "timestamp": now_ts - 30,
                "quotas": [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 0, "resets_at": future_iso},
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 75, "resets_at": future_iso},
                ],
            },
            now_ts=now_ts,
        )
        self.assertTrue(weekly_zero["exhausted"])
        self.assertTrue(weekly_zero["weekly_exhausted"])
        self.assertFalse(weekly_zero["five_hour_exhausted"])

        # 2) Five-Hour == 0% with Weekly == 90% => exhausted
        five_hour_zero = account_quota.inspect_translate_account_quota(
            "freepro-main",
            "gemini-4-hydrogen-low",
            {
                "timestamp": now_ts - 30,
                "quotas": [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 90, "resets_at": future_iso},
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 0, "resets_at": future_iso},
                ],
            },
            now_ts=now_ts,
        )
        self.assertTrue(five_hour_zero["exhausted"])
        self.assertTrue(five_hour_zero["five_hour_exhausted"])
        self.assertFalse(five_hour_zero["weekly_exhausted"])

        # 3) 0% whose reset time already passed => triggers sync refresh instead of staying permanently blocked
        past_reset = account_quota.inspect_translate_account_quota(
            "freepro-main",
            "gemini-4-hydrogen-low",
            {
                "timestamp": now_ts - 600,
                "quotas": [
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 0, "resets_at": past_iso},
                ],
            },
            now_ts=now_ts,
        )
        self.assertFalse(past_reset["exhausted"])
        self.assertTrue(past_reset["needs_sync_refresh"])

        # 4) End-to-end: when FreePro has weekly=0% (5h=75%) and Free has weekly=100%, skip FreePro directly without calling it
        stored = [
            {"id": "paid-pro", "email": "paid@example.com", "active": True, "subscription_tier": "PaidPro"},
            {"id": "freepro-main", "email": "freepro@example.com", "active": False, "subscription_tier": "FreePro"},
            {"id": "free-starter", "email": "starter@example.com", "active": False, "subscription_tier": "Antigravity Starter Quota"},
        ]
        disk_quotas = {
            "freepro-main": {
                "timestamp": 2_000_000_000.0,
                "quotas": [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 0, "resets_at": "2099-12-31T00:00:00Z"},
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 75, "resets_at": "2099-12-31T00:00:00Z"},
                ],
            },
            "free-starter": {
                "timestamp": 2_000_000_000.0,
                "quotas": [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 100, "resets_at": "2099-12-31T00:00:00Z"},
                ],
            },
        }
        tried_accounts: list[str] = []

        async def fake_translate(**kwargs):
            tried_accounts.append(kwargs["account_id"])
            return {
                "ok": True,
                "translated": "跳过周额度归零账号，直接由免费号翻译",
                "account_id": kwargs["account_id"],
                "model": kwargs["model"],
                "reported_model": kwargs["model"] or "gemini-4-hydrogen-low",
                "target_lang": "zh-CN",
                "cached": False,
                "duration_ms": 95,
                "usage": None,
            }

        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "think_translate_config.json"
            save_think_translate_config(cfg_path, account_id=translate_accounts.AUTO_FREE_FREEPRO_ACCOUNT_ID, model="gemini-4-hydrogen-low")
            with (
                patch.object(think_translate_routes, "_think_translate_config_path", return_value=cfg_path),
                patch.object(account_store, "list_stored_accounts", return_value=stored),
                patch.object(account_files, "resolve_account_file", side_effect=lambda acc_id: Path(tmp) / f"{acc_id}.json"),
                patch.object(agy_homes, "agy_environment", return_value={"PATH": "/usr/bin:/bin"}),
                patch.object(agy_homes, "sync_account_home_token_to_storage", return_value=None),
                patch.object(account_quota, "load_quota_disk_cache", return_value=disk_quotas),
                patch.object(account_quota, "_account_quota_cache", {}),
                patch.object(translate_accounts, "schedule_translate_quota_refresh", return_value=None),
                patch.object(think_translate_routes, "translate_thinking_text", side_effect=fake_translate),
            ):
                res = asyncio.run(think_translate_routes.api_think_translate(think_translate_routes.ThinkTranslateRequest(text="Skip zero weekly quota.")))
                self.assertEqual(res["account_id"], "free-starter")
                self.assertEqual(tried_accounts, ["free-starter"])
                self.assertTrue(res["fallback_used"])
                self.assertIn("周额度已用尽", res["fallback_reason"])

                # 5) Reverse case: Free has 5-hour=0% (weekly=100%), FreePro has healthy quota => switches to FreePro directly
                tried_accounts.clear()
                disk_quotas["freepro-main"]["quotas"] = [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 60, "resets_at": "2099-12-31T00:00:00Z"},
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 80, "resets_at": "2099-12-31T00:00:00Z"},
                ]
                disk_quotas["free-starter"]["quotas"] = [
                    {"model": "Gemini Models", "type": "weekly", "percentage": 100, "resets_at": "2099-12-31T00:00:00Z"},
                    {"model": "Gemini Models", "type": "five_hour", "percentage": 0, "resets_at": "2099-12-31T00:00:00Z"},
                ]
                res2 = asyncio.run(think_translate_routes.api_think_translate(think_translate_routes.ThinkTranslateRequest(text="Skip zero 5h quota.")))
                self.assertEqual(res2["account_id"], "freepro-main")
                self.assertEqual(tried_accounts, ["freepro-main"])

                # 6) Both exhausted (one weekly=0%, one five_hour=0%) => fast 502 without invoking CLI or PaidPro
                tried_accounts.clear()
                disk_quotas["freepro-main"]["quotas"][0]["percentage"] = 0
                with self.assertRaises(HTTPException) as err_ctx:
                    asyncio.run(think_translate_routes.api_think_translate(think_translate_routes.ThinkTranslateRequest(text="Both exhausted.")))
                self.assertEqual(err_ctx.exception.status_code, 502)
                self.assertEqual(tried_accounts, [])
                self.assertIn("周额度已用尽", str(err_ctx.exception.detail))
                self.assertIn("5小时额度已用尽", str(err_ctx.exception.detail))
