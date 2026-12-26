"""The objects the bridge has exactly one of: the running web turns and the updater."""
from __future__ import annotations

import logging
from pathlib import Path

from project_updates import ProjectUpdater
from detached_chat import TurnManager
import bridge_settings as settings

logger = logging.getLogger("antigravity-chat")

web_turns = TurnManager(settings.MESSAGES_DIR, logger)

project_updater = ProjectUpdater(Path(__file__).parent, settings.PORT)
