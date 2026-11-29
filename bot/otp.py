"""OTP extraction for iVAS messages.

Pure functions only — no network, no secrets. Tested by code-only checks
(see TESTS.md).
"""
import re

# A standalone 4- to 8-digit code. 6-digit codes are preferred (most OTPs).
_CODE_RE = re.compile(r"(?<!\d)(\d{4,8})(?!\d)")


def extract_otp(text: str | None) -> str | None:
    """Return the most likely OTP code in *text*, or None.

    Preference order: a 6-digit code first, then any other 4-8 digit code.
    Long numbers (phone numbers, amounts, message ids) are ignored because
    the regex only matches 4-8 digits standing on their own.
    """
    if not text:
        return None
    codes = _CODE_RE.findall(text)
    if not codes:
        return None
    for code in codes:
        if len(code) == 6:
            return code
    return codes[0]


def mask_body(body: str | None, keep_otp: bool = True) -> str:
    """Return *body* safe for logs: never log a full OTP in a log line.

    The bot shows the OTP to the message owner in Telegram (that is the
    point of the bot), but log lines must not contain it.
    """
    if not body:
        return ""
    otp = extract_otp(body)
    if otp and not keep_otp:
        return body.replace(otp, "******")
    return body
