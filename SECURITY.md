# Security

## Reporting

Please report security issues privately through GitHub Security Advisories for this repository
(or the repository owner's issue tracker if advisories are unavailable). Do not include live
tokens, private coordinator configuration, or personal data in public issues.

## Scope

- The default bot is single-user and should only be used with a private Telegram chat and a
  strict `TELEGRAM_ALLOWED_USER_ID`/chat configuration.
- AutoCal mode requires an owned private configuration file (`0600`), a private state directory
  (`0700`), an unprivileged POSIX account, and a running AutoCal coordinator bound to loopback.
  Never commit credentials, `.env` files, or service configs.
- The pinned status panel and `/recent` callbacks validate chat/message IDs and use stable session
  tokens; permission and question prompts take priority over panel actions.
- Containers, reverse proxies, or public tunnels are optional deployment choices and are outside
  the default security boundary; secure and audit them separately.
