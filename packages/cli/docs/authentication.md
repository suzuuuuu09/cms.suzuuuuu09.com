---
description: Read this topic to log in, check login status, or log out, and when authentication fails.
---
# Authentication

`cms` authentication is handled by `cloudflared`. The CLI has no credential store of its own. It assumes `cloudflared` is installed on the machine and executable from `PATH`. If it cannot be found, the result is `CLOUDFLARED_NOT_FOUND`.

## Login, status, and logout

```bash
cms auth login
cms auth status
cms auth logout
```

- `cms auth login` logs in with `cloudflared access login`. The user approves the displayed URL in a browser. The CLI never logs in automatically as part of a normal operation. The browser-approval wait is bounded by `--timeout` (default 300 seconds for `auth login`); pass a longer value such as `--timeout 600` when approval may take longer. On expiry, `cloudflared` is stopped and the result is `TIMEOUT`.
- `cms auth status` shows the login status and the destination.
- `cms auth logout` deletes the login information `cloudflared` saved on this machine. The Web login remains. Issued tokens are not invalidated. If you are logged in to another app in the same Access team with `cloudflared`, you will need to log in again there next time. If token leakage is suspected, end the session with the Access logout URL or the admin console.

Login information is selected by filename, without reading file contents.

## When login is required

If you are not logged in, the login has expired, or Access redirected you to login, the result is `AUTH_REQUIRED`.

Run `cms auth login` and have the user approve it in a browser. After approval, run the original operation again. The CLI does not automatically log in again or rerun the original operation.

## Other authentication errors

- `AUTH_FAILED`: `cloudflared` authentication failed, or the team could not be confirmed during logout. Check the connection and `CMS_API_URL`.
- `CLOUDFLARED_NOT_FOUND`: `cloudflared` was not found. Install it and add it to `PATH`.

## Token handling

- Do not print or share tokens, or include them in logs or distributions. `--debug` output does not contain credentials either.
- The default destination is `https://cms-cli.suzuuuuu09.com`, and it can be changed with `CMS_API_URL`. Only URLs starting with `https://` are accepted.
