"""Fernet encryption for per-user iVAS API keys.

The raw key is never stored in the database and never printed in a log.
Only a Fernet token (from BOT_ENCRYPTION_KEY) is stored, in
user_ivas_keys.api_key_encrypted.

BOT_ENCRYPTION_KEY must be a Fernet key, generated once with:
    python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
If it is lost, saved keys cannot be decrypted and every user must re-send
their key. That is by design: the keys are not recoverable without it.
"""
import os

from cryptography.fernet import Fernet, InvalidToken

_ENV_NAME = "BOT_ENCRYPTION_KEY"


def get_fernet() -> Fernet:
    raw = os.environ.get(_ENV_NAME, "")
    if not raw:
        raise RuntimeError(
            "BOT_ENCRYPTION_KEY is not set. Generate one and set it as an "
            "environment variable; never put it in code or in chat."
        )
    try:
        return Fernet(raw.encode("utf-8"))
    except Exception as exc:  # invalid base64 / wrong length
        raise RuntimeError("BOT_ENCRYPTION_KEY is not a valid Fernet key.") from exc


def encrypt_api_key(api_key: str) -> str:
    """Encrypt a raw iVAS API key. Returns a Fernet token (text)."""
    return get_fernet().encrypt(api_key.encode("utf-8")).decode("utf-8")


def decrypt_api_key(token: str) -> str:
    """Decrypt a Fernet token back to the raw iVAS API key."""
    try:
        return get_fernet().decrypt(token.encode("utf-8")).decode("utf-8")
    except InvalidToken as exc:
        raise ValueError(
            "Stored API key cannot be decrypted. BOT_ENCRYPTION_KEY may "
            "have changed; the user must send their key again."
        ) from exc
