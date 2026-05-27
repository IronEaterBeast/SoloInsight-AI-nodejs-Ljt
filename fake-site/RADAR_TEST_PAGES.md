# Vertical Market Radar Test Pages

These local pages are for manual testing of the "Vertical Market Radar" flow only. They are not real business collection sources.

## Start The Fake Site

From the repository root, run:

```powershell
node fake-site-server.js
```

## Pages

- `http://localhost:3100/radar-game-list-a.html`
- `http://localhost:3100/radar-game-list-b.html`
- `http://localhost:3100/radar-game-list-empty.html`
- `http://localhost:3100/radar-login-like.html`
- `http://localhost:3100/radar-short-valid-list.html`

## Recommended Extraction Rule

| Field | Value |
| --- | --- |
| `item_selector` | `.game-card` |
| `name_selector` | `.game-name` |
| `link_selector` | `.game-name` |
| `attr_name` | empty |

## Test Purposes

| Page | Purpose |
| --- | --- |
| `radar-game-list-a.html` | First collection, repeated collection, and new-discovery checks. |
| `radar-game-list-b.html` | A second source for cross-site distribution checks. |
| `radar-game-list-empty.html` | Verify selector no-match behavior does not write junk raw items. |
| `radar-login-like.html` | Verify login or captcha-like page detection. |
| `radar-short-valid-list.html` | Verify short content with a valid extracted item is not rejected as a login or verification page. |
