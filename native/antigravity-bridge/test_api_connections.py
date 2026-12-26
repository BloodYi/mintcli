import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
import agy_homes
import agy_stream
import bridge_settings as settings
import bridge_state as state
import chat_request
import turn_setup


class ApiConnectionTests(unittest.TestCase):
    def test_child_environment_pins_api_key_and_replaces_stale_proxy(self):
        api = chat_request.ApiConnection(base_url="http://127.0.0.1:12345", api_key="private-api-key", proxy_port=0)
        source = {"HTTPS_PROXY": "http://old-proxy", "http_proxy": "http://old-proxy", "GOOGLE_API_KEY": "wrong-key", "AGY_ADC_AUTH": "true", "OTHER_SETTING": "kept"}
        env = agy_stream._api_environment(source, api)
        self.assertNotIn("HTTPS_PROXY", env)
        self.assertNotIn("http_proxy", env)
        self.assertNotIn("GOOGLE_API_KEY", env)
        self.assertNotIn("AGY_ADC_AUTH", env)
        self.assertEqual(env["GEMINI_API_KEY"], "private-api-key")
        self.assertEqual(env["GOOGLE_GEMINI_BASE_URL"], "http://127.0.0.1:12345")
        self.assertEqual(env["OTHER_SETTING"], "kept")
        self.assertEqual(source["GOOGLE_API_KEY"], "wrong-key")
        self.assertNotIn("private-api-key", repr(api))

    def test_chat_conversion_uses_transient_cli_settings_and_keeps_credentials_out_of_argv(self):
        async def check():
            captured = {}

            async def spawn(*args, **kwargs):
                captured.update(args=args, env=kwargs["env"])
                raise RuntimeError("stop before spawning")

            with tempfile.TemporaryDirectory() as directory:
                api = chat_request.ApiConnection(base_url="http://127.0.0.1:12345", api_key="private-api-key", chat_compat=True)
                with patch.object(settings, "SCRATCH", Path(directory)), patch.object(agy_homes, "agy_environment", return_value={}), patch.object(app.asyncio, "create_subprocess_exec", side_effect=spawn):
                    with self.assertRaisesRegex(RuntimeError, "stop before spawning"):
                        async for _event in agy_stream.stream_agy("prompt", "custom-chat-model", api_connection=api):
                            pass
                args = captured["args"]
                self.assertEqual(args[args.index("--model") + 1], "gemini-3.1-pro")
                self.assertEqual(json.loads(args[args.index("--settings") + 1]), {"modelProvider": "gemini"})
                self.assertNotIn("private-api-key", json.dumps(args))
                self.assertEqual(captured["env"]["GEMINI_API_KEY"], "private-api-key")

        asyncio.run(check())

    def test_turn_redacts_before_persistence_and_does_not_serialize_api_configuration(self):
        async def check():
            captured = {}
            secret = "private-api-key"

            async def resolve(_req):
                return "prompt", None, False, "default"

            async def upstream(**_kwargs):
                yield {"event": "delta", "delta": "echo " + secret}
                raise RuntimeError("failure with " + secret)

            def start(factory, *args):
                captured.update(factory=factory, saved=args)
                return "test-turn"

            request = chat_request.ChatRequest(messages=[chat_request.Message(role="user", content="prompt")], model="custom-model", api_connection=chat_request.ApiConnection(base_url="http://127.0.0.1", api_key=secret, chat_compat=True))
            with patch.object(turn_setup, "resolve_prompt_and_session", side_effect=resolve), patch.object(agy_stream, "stream_agy", side_effect=upstream), patch.object(state.web_turns, "start", side_effect=start), patch.object(app, "_turn_response", return_value="response"):
                self.assertEqual(await app.chat(request), "response")
                self.assertNotIn(secret, json.dumps(captured["saved"]))
                self.assertNotIn("api_connection", json.dumps(captured["saved"]))
                events = []
                with self.assertRaisesRegex(RuntimeError, "连接或返回格式异常"):
                    async for event in captured["factory"]():
                        events.append(event)
                self.assertNotIn(secret, json.dumps(events))
                self.assertIn("密钥已隐藏", events[0]["delta"])

        asyncio.run(check())


if __name__ == "__main__":
    unittest.main()
