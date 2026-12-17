# Panodash hosted service

This notice covers the bridge Panodash operates. The extension's own behavior is described in [privacy.md](privacy.md). A store listing for a build that opens already pointed at this bridge uses this page as its privacy policy.

## What stays on the device

Dashboard layout, theme, widget settings, metric snapshots, and history stay in the extension's local storage. Panodash does not run a metrics database, and the extension does not send those payloads to the bridge.

The short-lived access token a bridge returns stays in memory and is cleared when the browser closes.

## What the extension sends the bridge

The extension sends the provider name, its own OAuth redirect URL, a PKCE challenge, and later the opaque session handle. It does not send metrics, dashboard settings, or browsing history.

When the bridge requires an account, the extension opens the account site in a normal tab and shows a short code. The password and any other account-site entry go to that site, not to the extension.

## What the bridge stores

The bridge stores the provider refresh token, and an access token when the provider returned one, encrypted under a key Panodash holds. It also stores the account email, a password hash, the subscription status, and the link between an approved pairing and that account.

Some providers require their own identifier for the connected account in order to revoke access. Withings returns that identifier with every token. WHOOP exposes it only through a profile permission, which this service leaves off unless that permission is deliberately enabled. The bridge does not store the person's name or email from the provider.

## Google API integrations

The hosted bridge holds only encrypted Google OAuth refresh and access tokens for the Google services the user explicitly connects. It never receives, proxies, caches, or inspects Google Sheets, Analytics, Search Console, Calendar, Gmail, YouTube, Ads, or Play Console data—all API calls run directly from the user's Chrome extension to Google. Use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. Disconnecting a Google service deletes the stored session immediately and revokes the OAuth token at Google.

## Store builds

A Chrome Web Store build may open with a Panodash bridge URL already filled in. One listing uses the production bridge. A separate unlisted listing uses the development bridge. Either URL can be replaced or removed in the extension. Removing it stops new connections to that bridge. The extension does not treat these bridges differently from a bridge the person typed in.

## Accounts

The account site is email and a password. A new account has no subscription. Approving a pairing requires an active subscription. Declining one does not. The extension never sees the password.
