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
- `http://localhost:3100/radar-marketplace-links.html`

## Recommended Extraction Rule

| Field | Value |
| --- | --- |
| `selector_type` | `css` |
| `selector_text` | `.game-name[href]` |

For `radar-marketplace-links.html`, use either link selector:

| Type | Selector |
| --- | --- |
| CSS | `a[href^="/market/"]` |
| XPath | `//a[starts-with(@href, "/market/")]` |

## Test Purposes

| Page | Purpose |
| --- | --- |
| `radar-game-list-a.html` | First collection, repeated collection, and new-discovery checks. |
| `radar-game-list-b.html` | A second source for cross-site distribution checks. |
| `radar-game-list-empty.html` | Verify selector no-match behavior does not write junk raw items. |
| `radar-login-like.html` | Verify login or captcha-like page detection. |
| `radar-short-valid-list.html` | Verify short content with a valid extracted item is not rejected as a login or verification page. |
| `radar-marketplace-links.html` | Verify repeated display text such as `Gold` remains separate when links differ, and can map to granular `unique_name` values. |

The marketplace page should yield six raw links. Map `/market/wow-gold` to
`World of Warcraft Gold` and `/market/wow-accounts` to
`World of Warcraft Accounts`; they must remain distinct in distribution results.
